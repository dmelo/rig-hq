import { test } from "node:test";
import assert from "node:assert/strict";
import { needsScreen, screenVerdict, seatState } from "../seat-state.mjs";

// A Claude seat as the daemon lists it, with fields overridden per case.
function node(over = {}) {
  return {
    nodeKind: "agent",
    canonicalSessionName: "pm-lead@demo",
    runtime: "claude-code",
    lifecycleState: "running",
    startupStatus: "ready",
    heldReason: null,
    latestError: null,
    activityState: { display: "idle", needsInput: { count: 0, reason: null } },
    agentActivity: { state: "idle", evidenceSource: "runtime_hook", stale: false, generationProvenance: "resolved" },
    ...over,
  };
}
const flagged = (over = {}) => node({ lifecycleState: "attention_required", startupStatus: "attention_required", ...over });
const staleHook = { state: "unknown", reason: "stale_runtime_hook", evidenceSource: "runtime_hook", stale: true, generationProvenance: "resolved" };

const CLAUDE_IDLE = [
  "✻ Brewed for 35s · done 9:13 AM",
  "wrapper status line · another profile: login expired",
  "──────────────────────────────────── pm-lead@demo ─",
  "❯ ",
  "────────────────────────────────────",
  "  Model · usage",
  "  ⏵⏵ auto mode on (shift+tab to cycle) · ← 5 agents",
].join("\n");
const CODEX_WORKING = [
  "◦ Reading the diff (4m 33s • esc to interrupt)",
  "› Ask Codex to do anything",
  "  model · ~/project",
  "  ← for agents · ? for shortcuts",
].join("\n");
const AUTH_ERROR = [
  "  ⎿  Prompt is too long · automatic compaction failed: Please run /login · API Error: 401 API key expired.",
  "❯ Once fixed, resend your message",
  "  ⏵⏵ auto mode on (shift+tab to cycle) · ← 5 agents",
].join("\n");
const RESUME_PICKER = [
  "This session is old and large.",
  "❯ 1. Resume from summary (recommended)",
  "  2. Resume full session as-is",
].join("\n");
const PERMISSION = [
  " Read file",
  " Do you want to proceed?",
  " ❯ 1. Yes",
  "   2. Yes, and always allow",
  "   3. No",
].join("\n");
const DRAFT_IN_BOX = [
  "  4. Which option do you prefer?",
  "✻ Cooked for 1m 53s · done 9:20 AM",
  "────────────────────────────────────",
  "❯ 1. yes",
  "  2. and a second line of the draft",
  "────────────────────────────────────",
  "  ⏵⏵ auto mode on (shift+tab to cycle)",
].join("\n");
const RC_NOTICE_IDLE = [
  "Remote Control disconnected — OAuth token unavailable — run /login to restore Remote Control",
  "❯ ",
  "  ⏵⏵ auto mode on (shift+tab to cycle)",
].join("\n");

test("an unflagged seat shows the daemon's activity", () => {
  assert.equal(seatState(node()).state, "idle");
  assert.equal(seatState(node({ activityState: { display: "working", needsInput: { count: 0 } } })).state, "running");
});

test("a real needs-input always wins, flagged or not", () => {
  const waiting = { activityState: { display: "needs-input", needsInput: { count: 1, reason: "permission_prompt" } } };
  assert.deepEqual(seatState(node(waiting)), { state: "needs_input", reason: "permission_prompt", unverified: null });
  assert.equal(seatState(flagged(waiting)).state, "needs_input");
  assert.equal(seatState(flagged(waiting)).reason, "permission_prompt");
});

test("a held seat needs you even when its hooks are fresh", () => {
  const s = seatState(node({ heldReason: "operator hold" }));
  assert.equal(s.state, "needs_input");
  assert.equal(s.reason, "held: operator hold");
});

test("a flagged seat with a fresh hook keeps its real state and carries the flag", () => {
  const working = flagged({ activityState: { display: "working", needsInput: { count: 0 } },
    agentActivity: { state: "running", evidenceSource: "runtime_hook", stale: false, generationProvenance: "resolved" } });
  assert.deepEqual(seatState(working), { state: "running", reason: null, unverified: "attention required" });
  assert.equal(seatState(flagged()).state, "idle");
  assert.equal(needsScreen(working), false);
});

test("startup failed and latestError are soft flags too", () => {
  assert.equal(seatState(node({ startupStatus: "failed" })).unverified, "startup failed");
  assert.match(seatState(node({ latestError: "Harness launch requires attention" })).unverified, /^error: Harness/);
});

test("a hook from a previous occupant does not vouch for the seat", () => {
  const n = flagged({ agentActivity: { state: "unknown", reason: "generation_mismatch", evidenceSource: "runtime_hook", stale: true, generationProvenance: "resolved" } });
  assert.equal(needsScreen(n), true);
  assert.equal(seatState(n).state, "needs_input");
});

test("a flagged seat with stale hooks is judged by its screen", () => {
  const n = flagged({ agentActivity: staleHook });
  assert.equal(needsScreen(n), true);
  assert.deepEqual(seatState(n, { command: "node", text: CLAUDE_IDLE }), { state: "idle", reason: null, unverified: "attention required" });
  assert.equal(seatState(n, { command: "node", text: RC_NOTICE_IDLE }).unverified, "attention required");
  // a person's draft starting with "1." in the input box is not an option list
  assert.equal(seatState(n, { command: "node", text: DRAFT_IN_BOX }).state, "idle");
  assert.equal(seatState(n, null).state, "needs_input"); // no pane to read
});

test("a flagged seat stuck on a picker, a prompt, an error or a shell needs you", () => {
  const n = flagged({ agentActivity: staleHook });
  const cases = [
    [{ command: "claude", text: RESUME_PICKER }, "attention required; waiting on a prompt"],
    [{ command: "node", text: PERMISSION }, "attention required; waiting on a prompt"],
    [{ command: "node", text: AUTH_ERROR }, "attention required; stopped on an error"],
    [{ command: "zsh", text: "user@host ~ % " }, "attention required; back at a shell"],
    [{ command: "node", text: "" }, "attention required"],
  ];
  for (const [screen, reason] of cases) assert.deepEqual(seatState(n, screen), { state: "needs_input", reason, unverified: null });
});

test("screenVerdict reads Codex too", () => {
  assert.equal(screenVerdict(CODEX_WORKING, "node"), "alive");
  assert.equal(screenVerdict("random output\nno box here", "node"), "unknown");
});

// A background agent's permission prompt: the reconciled state says "working,
// nothing pending" while the daemon's own look at the pane sees the prompt.
const disputedNode = { runtime: "claude-code", canonicalSessionName: "dev-web@demo", lifecycleState: "running", startupStatus: "ready",
  activityState: { display: "working", needsInput: { count: 0, reason: null } },
  agentActivity: { state: "needs_input", reason: "selection_prompt", evidenceSource: "pane_heuristic" } };
const agentPrompt = [" Bash command · from the code-review agent", " Do you want to proceed?", " ❯ 1. Yes", "   2. No", " esc to cancel"].join("\n");

test("a prompt the reconciled state missed shows as needs you when it is on the screen", () => {
  assert.equal(needsScreen(disputedNode), true);
  const s = seatState(disputedNode, { text: agentPrompt, command: "node" });
  assert.deepEqual([s.state, s.reason], ["needs_input", "selection_prompt"]);
});

test("a prompt that is no longer on the screen doesn't stick", () => {
  const typing = ["────────────────────", "❯ ", "────────────────────", "  esc to interrupt"].join("\n");
  assert.equal(seatState(disputedNode, { text: typing, command: "node" }).state, "running");
  assert.equal(seatState(disputedNode, null).state, "running"); // no screen to check: believe the daemon
});

test("agent text that reads like a prompt isn't one when the input box is back", () => {
  const dismissed = ["● Do you want to ship this today?", "  1. Yes, 2. No", "────────────────────", "❯ ", "────────────────────", "  ? for shortcuts"].join("\n");
  assert.equal(seatState(disputedNode, { text: dismissed, command: "node" }).state, "running");
  const second = agentPrompt.replace("❯ 1. Yes", "  1. Yes").replace("  2. No", "❯ 2. No");
  assert.equal(seatState(disputedNode, { text: second, command: "node" }).state, "needs_input");
});
