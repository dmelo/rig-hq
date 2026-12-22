// How a seat is drawn: working, idle or "needs you", from one node of the
// daemon's seat list (GET /api/rigs/:id/nodes) and, for a flagged seat only,
// what its screen shows.
//
// Working vs idle comes from the daemon's reconciled activity
// (activityState.display), what `rig ps` and the TUI render.
//
// "Needs you" has two kinds of source, and they are kept apart:
//
//   - The seat is waiting for a person: a positive needsInput count from the
//     reconciled state, or otherwise the raw hook state (agentActivity), unless
//     the seat's runtime has a trusted needs-input source that already says
//     "no". Claude seats do (so an Esc-interrupted prompt doesn't stick); Codex
//     seats don't yet (their hooks are on trial), and the daemon then counts a
//     live PermissionRequest. The seat list doesn't expose that trust, so it's
//     mirrored by runtime. This always shows as "needs you".
//     The trusted "no" can be wrong: a permission prompt from a background
//     agent inside a Claude seat leaves the seat "working" (0.7.32). So when the
//     raw state says a prompt is up, the seat's screen settles it.
//
//   - The daemon flagged the seat: held, attention required, startup failed,
//     or an error. A hold always shows as "needs you". The other flags often
//     mean "after a restart or relaunch I couldn't prove this is the process I
//     launched" (a wrapper in front of the runtime is enough), not "this seat
//     is waiting for you". So a flagged seat that shows it is alive keeps its
//     real state, working or idle, and carries the flag as `unverified`. It is
//     alive when either
//       * its newest hook event belongs to the current occupant and is fresh
//         (the daemon marks it stale after 5 minutes, or when it came from a
//         previous occupant), or
//       * its screen shows the runtime's input box and footer, with no dialog
//         (a permission prompt, a resume picker) and no error on it.
//     A flagged seat that shows neither (back at a shell, stuck on a picker,
//     an auth error, a blank screen) stays "needs you", as before.

const DISPLAY = { working: "running", idle: "idle", "needs-input": "needs_input", unknown: "idle" };
const TRUSTED_NEEDS_INPUT = new Set(["claude-code"]);
const SHELLS = new Set(["bash", "zsh", "sh", "fish", "dash", "ksh", "tcsh"]);

export function seatFlag(node) {
  if (node.heldReason) return { flag: `held: ${node.heldReason}`, hard: true };
  const flag = node.lifecycleState === "attention_required" || node.startupStatus === "attention_required" ? "attention required"
    : node.startupStatus === "failed" ? "startup failed"
    : node.latestError ? `error: ${String(node.latestError).slice(0, 80)}`
    : null;
  return flag ? { flag, hard: false } : null;
}

// The newest hook event is the current occupant's and fresh: the seat ran a
// turn, or finished one, in the last few minutes.
export function hookAlive(node) {
  const raw = node.agentActivity;
  return raw != null && raw.evidenceSource === "runtime_hook" && raw.stale === false
    && raw.generationProvenance === "resolved" && (raw.state === "running" || raw.state === "idle");
}

// What a seat's screen says about it: "alive" (the runtime's input box with
// its footer), "dialog", "error", "shell", or "unknown". `text` is the
// plain-text tail of its tmux pane, `command` the pane's foreground command.
const DIALOG = /Do you want to|Resume from summary|Resume full session|Allow once|Do you trust|Press Enter to continue/;
const RULE = /^\s*─{10,}/;
// A selected numbered option ("❯ 1. Yes") that isn't the input box: the input
// box's line sits right under a horizontal rule, and may hold a person's draft
// that happens to start with "1.".
function optionList(lines) {
  return lines.some((l, i) => /^\s*[❯›]\s*1\.\s/.test(l) && !(i > 0 && RULE.test(lines[i - 1])));
}
const ERROR = /API Error|Please run \/login(?! to restore Remote)|Prompt is too long|Connection lost|Invalid API key/;
const CLAUDE_BOX = /^\s*❯(\s|$)/m;
const CLAUDE_FOOTER = /auto mode on|for shortcuts|shift\+tab to cycle|esc to interrupt|accept edits on|bypass permissions on|plan mode on/;
const CODEX_BOX = /^\s*›(\s|$)/m;
const CODEX_FOOTER = /for shortcuts|esc to interrupt|context left|for agents/;

export function screenVerdict(text, command) {
  if (command && SHELLS.has(command)) return "shell";
  const lines = String(text ?? "").replace(/\s+$/, "").split("\n");
  const tail = lines.slice(-15).join("\n");
  if (!tail.trim()) return "unknown";
  if (DIALOG.test(tail) || optionList(lines.slice(-15))) return "dialog";
  if (ERROR.test(tail)) return "error";
  if ((CLAUDE_BOX.test(tail) && CLAUDE_FOOTER.test(tail)) || (CODEX_BOX.test(tail) && CODEX_FOOTER.test(tail))) return "alive";
  return "unknown";
}

// A choice is waiting on this screen: a numbered list with the cursor on one of
// its options, and no input box after it. Stricter than screenVerdict's
// "dialog", which an agent's own words ("Do you want to…") can match.
function choiceUp({ text, command }) {
  if (command && SHELLS.has(command)) return false;
  const lines = String(text ?? "").replace(/\s+$/, "").split("\n").slice(-20);
  const at = lines.findLastIndex((l, i) => /^\s*[❯›]\s*\d+\.\s/.test(l) && !(i > 0 && RULE.test(lines[i - 1])));
  return at >= 0 && !lines.some((l, i) => i > at && /^\s*[❯›](\s|$)/.test(l));
}

const SCREEN_REASON = { shell: "back at a shell", dialog: "waiting on a prompt", error: "stopped on an error" };

// The seat's own state, before any daemon flag: working, idle or waiting for a person.
function liveState(node) {
  const as = node.activityState ?? {};
  const raw = node.agentActivity ?? {};
  let state = DISPLAY[as.display] ?? "idle";
  let reason = as.needsInput?.reason ?? null;
  const count = as.needsInput?.count ?? 0;
  const rawNeeds = raw.state === "needs_input" && !raw.stale;
  if (count > 0) state = "needs_input";
  // With no reconciled state at all (a seat outside the daemon's tracking), the
  // daemon has no trusted "no" either, and falls back to the raw hook for every runtime.
  const trustedNo = node.activityState != null && TRUSTED_NEEDS_INPUT.has(node.runtime);
  if (count === 0 && rawNeeds && !trustedNo) { state = "needs_input"; reason = raw.reason ?? "prompt"; }
  // Set when the raw state sees a prompt the trusted "no" denies.
  const disputed = count === 0 && rawNeeds && trustedNo ? raw.reason ?? "prompt" : null;
  return { state, reason, disputed };
}

// node: one entry of the daemon's seat list. screen: null, or
// { text, command } read from the seat's pane (only needed when needsScreen says so).
export function seatState(node, screen = null) {
  let { state, reason, disputed } = liveState(node);
  if (disputed && screen && choiceUp(screen)) { state = "needs_input"; reason = disputed; }
  const f = seatFlag(node);
  if (!f) return { state, reason, unverified: null };
  if (state === "needs_input") return { state, reason: reason ?? f.flag, unverified: null };
  if (f.hard) return { state: "needs_input", reason: f.flag, unverified: null };
  if (hookAlive(node)) return { state, reason, unverified: f.flag };
  const seen = screen ? screenVerdict(screen.text, screen.command) : "unknown";
  if (seen === "alive") return { state, reason, unverified: f.flag };
  return { state: "needs_input", reason: SCREEN_REASON[seen] ? `${f.flag}; ${SCREEN_REASON[seen]}` : f.flag, unverified: null };
}

// The daemon's two signals disagree about a prompt: only the screen as it is now tells.
export const isDisputed = (node) => liveState(node).disputed != null;

// Whether seatState needs this seat's screen to decide: the daemon's two
// signals disagree about a prompt, or it is flagged (not held), not waiting for
// a person, and no fresh hook vouches for it.
export function needsScreen(node) {
  const f = seatFlag(node), live = liveState(node);
  return live.disputed != null || (f != null && !f.hard && !hookAlive(node) && live.state !== "needs_input");
}
