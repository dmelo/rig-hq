// rig-hq: a pixel office for OpenRig rigs.
//
// Bridge between the OpenRig daemon and the browser. It keeps one upstream
// connection to the daemon's event stream, reads rigs and seats when that
// stream says they changed (and only while a page is open), and fans a small, normalised set of events out to every open page over SSE.
// It is read-only unless RIG_HQ_INPUT=on, which lets the page send a seat a
// message (through the daemon) or a key (straight to its tmux pane).
//
//   PORT         (default 7480)                    where the office is served
//   HOST         (default 127.0.0.1)               bind address
//   DAEMON       (default http://127.0.0.1:7433)   the OpenRig daemon
//   RIG_HQ_BOSS  (default "You")                   the name on the boss's door
//   RIG_HQ_SCREENS (default on)                    "off" hides seat screens (they show whatever the agent printed)
//   RIG_HQ_INPUT (default off)                     "on" lets the page type into seats (needs screens on)
//   RIG_HQ_ALLOWED_HOSTS                           extra Host names to accept, comma-separated (e.g. a reverse-proxy name)
//   RIG_HQ_BOARD (default ~/.config/rig-hq/board.json)  the work board's config; no file, no board
//   DEMO=1 or --demo                               invented rigs, no daemon needed

import http from "node:http";
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { hostname, networkInterfaces } from "node:os";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { isDisputed, needsScreen, seatState } from "./seat-state.mjs";
import { asksFrom } from "./asks.mjs";
import { pacer } from "./pace.mjs";
import { boardReader, CONFIG_PATH, readConfig } from "./board-source.mjs";

const PORT = Number(process.env.PORT ?? 7480);
const HOST = process.env.HOST ?? "127.0.0.1";
const DAEMON = process.env.DAEMON ?? "http://127.0.0.1:7433";
const PUBLIC = fileURLToPath(new URL("./public/", import.meta.url));
const BOSS = process.env.RIG_HQ_BOSS || "You";
const DEMO = process.env.DEMO === "1" || process.argv.includes("--demo");
const SCREENS = process.env.RIG_HQ_SCREENS !== "off";
const INPUT = process.env.RIG_HQ_INPUT === "on";
const INPUT_TOKEN = randomBytes(24).toString("hex"); // handed only to pages this server serves (see /api/input)
const REPLAY = 200; // events replayed on the first connect to the daemon's stream
const HISTORY = 60; // conversations kept for pages that open later
const HISTORY_WINDOW_MS = 6 * 3600 * 1000; // replayed conversations younger than this are kept

const state = { rigs: [], asks: [], updatedAt: null, daemonOk: false, error: null, slow: null, boss: BOSS, demo: DEMO, screens: SCREENS && !DEMO, input: INPUT && SCREENS && !DEMO };
const history = []; // recent conversation events, oldest first
const seenOutbox = new Set(); // outboxIds already turned into conversations
let lastEventId = null; // last SSE id from the daemon, sent back as Last-Event-ID on reconnect
const clients = new Set();

// ---------------------------------------------------------------- daemon poll

// The daemon is shared with the rigs and can take tens of seconds to answer
// when the host is busy; a slow answer is still better than none. How long the
// answers take sets how often everything below asks again (pace.mjs).
const READ_TIMEOUT_MS = 30000;
const pace = pacer();
const isTimeout = (e) => e?.name === "TimeoutError" || e?.name === "AbortError";
async function getJson(path, timeout = READ_TIMEOUT_MS) {
  const began = Date.now();
  let res, body;
  try {
    res = await fetch(DAEMON + path, { signal: AbortSignal.timeout(timeout) });
    if (res.ok) body = await res.json();
  } catch (e) { pace.saw(Infinity); throw e; }
  // A read that was given longer is a big one: slow on any day.
  if (timeout <= READ_TIMEOUT_MS) pace.saw(Date.now() - began);
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
  return body;
}

// Runs `read` again and again while a page is open, waiting `base` ms after each
// run, or up to `max` while the daemon is slow. Looked at every second, so a wait
// set while it was slow ends early when it gets quick; half a second early counts,
// or each wait would come out a second long.
const timed = [];
const every = (base, max, read) => timed.push({ base, max, read, ended: Date.now(), busy: false });
function tick() {
  if (!watching()) return;
  for (const t of timed) if (!t.busy && Date.now() - t.ended >= pace.gap(t.base, t.max) - 500) {
    t.busy = true;
    Promise.resolve(t.read()).finally(() => { t.busy = false; t.ended = Date.now(); });
  }
  schedule();
}

// Working, idle or "needs you": see seat-state.mjs. A flagged seat whose
// hooks don't vouch for it is judged from its screen, read here (plain text,
// no colours) at most once per SCREEN_CHECK_MS per seat; for a prompt the daemon
// is in two minds about, at every read of its rig.
const SCREEN_CHECK_MS = 20000;
const screenCache = new Map(); // session -> { at, screen }
async function screenOf(session, maxAge = SCREEN_CHECK_MS) {
  const hit = screenCache.get(session);
  if (hit && Date.now() - hit.at < maxAge) return hit.screen;
  let screen = null;
  try {
    const target = `=${session}:`;
    const [command, text] = await Promise.all([
      tmux(["display-message", "-p", "-t", target, "#{pane_current_command}"]),
      tmux(["capture-pane", "-p", "-t", target, "-S", "-40"]),
    ]);
    screen = { command: command.trim(), text };
  } catch { /* no pane: the seat stays "needs you" */ }
  screenCache.set(session, { at: Date.now(), screen });
  return screen;
}

let markReady;
const ready = new Promise((r) => (markReady = r)); // settles after the first read, success or not

// Reads are driven by the daemon's event stream, not a timer. Its events are
// change notifications only (a seat name, not its new state), so an event
// marks that seat's rig stale and the rig's seat list is read again. A busy
// rig emits many events a second; each rig is read at most once per
// RIG_MIN_MS, and every event in between is covered by that one read.
//   - rig.* events (created, deleted, archived…) and events naming a seat we
//     don't know yet ask for a full read (/api/ps plus every rig);
//   - a full read also runs every FULL_MS while a page is open (less often when
//     the daemon is slow), in case an event was missed or a change emitted none;
//   - nothing is read while no page is open: the state is refreshed when one
//     connects. The daemon is shared with the rigs themselves, and a polling
//     viewer nobody looks at competes with them for it.
// One read at a time, so an older read finishing last can't overwrite a newer one.
const RIG_MIN_MS = 5000, RIG_SLOW_MS = 40000, FULL_MS = 60000, FULL_SLOW_MS = 240000;
const watching = () => clients.size > 0;
const dirty = new Set(); // rig ids to read again
const lastRigRead = new Map(); // rig id -> when it was last read
let fullDue = true, lastFull = 0, reading = false, readTimer = null, timerAt = 0;
// A pass over the rigs that took long is followed by a rest as long as itself (at
// most RIG_SLOW_MS), or with several busy rigs one pass would follow another.
const LONG_PASS_MS = 3000;
let restUntil = 0, skipRest = false; // skipRest: a page connected during the pass
// A failed read (usually the daemon timing out under load) doubles the gap
// before the next one, up to FULL_MS, so a struggling daemon gets less traffic.
let gapMs = RIG_MIN_MS;
const readOk = () => { gapMs = RIG_MIN_MS; };
const readFailed = () => { gapMs = Math.min(FULL_MS, gapMs * 2); };
const rigGap = () => Math.max(gapMs, pace.gap(RIG_MIN_MS, RIG_SLOW_MS));

const rigOf = (session) => state.rigs.find((r) => r.seats.some((s) => s.session === session))?.id ?? null;

function markRig(rigId) {
  if (rigId && state.rigs.some((r) => r.id === rigId)) dirty.add(rigId);
  else fullDue = true;
  schedule();
}
function markSessions(sessions) {
  for (const s of sessions) if (s) markRig(rigOf(s));
}
function markFull() { fullDue = true; schedule(); }

function nextReadIn(now) {
  let wait = Infinity;
  const gap = rigGap();
  if (fullDue) wait = Math.max(0, lastFull + gap - now);
  for (const id of dirty) wait = Math.min(wait, Math.max(0, (lastRigRead.get(id) ?? 0) + gap - now));
  return Math.max(wait, restUntil - now);
}

function schedule() {
  if (reading || !watching()) return;
  const now = Date.now(), wait = nextReadIn(now);
  if (wait === Infinity || (readTimer && timerAt <= now + wait)) return;
  clearTimeout(readTimer); // something is due before what it was set for
  timerAt = now + wait;
  readTimer = setTimeout(() => { readTimer = null; if (watching()) pump(); }, wait);
}

async function pump() {
  if (reading) return;
  reading = true;
  const began = Date.now();
  try {
    const now = began, gap = rigGap();
    if (fullDue && now - lastFull >= gap) await readAll();
    else {
      const due = [...dirty].filter((id) => now - (lastRigRead.get(id) ?? 0) >= gap);
      for (const id of due) { dirty.delete(id); await readRig(id); }
      if (due.length) broadcast({ kind: "state", state });
    }
  } finally {
    reading = false;
    const took = Date.now() - began;
    if (took >= LONG_PASS_MS && !skipRest) restUntil = Date.now() + Math.min(took, RIG_SLOW_MS);
    skipRest = false;
    schedule();
  }
}

const cwdOf = new Map(); // session -> its working folder (for the work board; not sent to the page)
async function seatsOf(nodes) {
  const agents = nodes.filter((n) => n.nodeKind === "agent");
  for (const n of agents) if (n.cwd) cwdOf.set(n.canonicalSessionName, n.cwd);
  const screens = await Promise.all(agents.map((n) => (needsScreen(n) ? screenOf(n.canonicalSessionName, isDisputed(n) ? 0 : undefined) : null)));
  return agents
    .map((n, i) => ({
      session: n.canonicalSessionName,
      seat: n.canonicalSessionName.split("@")[0],
      logicalId: n.logicalId,
      pod: n.podNamespace,
      runtime: n.runtime,
      lifecycle: n.lifecycleState,
      ...seatState(n, screens[i]),
      pending: n.pendingWorkCount ?? 0,
      inProgress: n.inProgressWorkCount ?? 0,
      lastActivityAt: n.lastActivityAt ?? null,
      attach: n.tmuxAttachCommand ?? null,
    }))
    .sort((a, b) => a.logicalId.localeCompare(b.logicalId));
}

// A read that fails keeps what was last shown. A rig whose seats couldn't be
// read keeps its previous seats and is marked staleSince; the daemon is only
// "unreachable" when it refuses the connection or there is nothing to show yet.
// A timeout is "slow", not an error.
function readFailedWith(e) {
  const slow = isTimeout(e);
  const nothing = state.rigs.length === 0;
  Object.assign(state, {
    daemonOk: slow && !nothing,
    error: slow ? (nothing ? "the daemon is slow to answer; still trying" : null) : String(e.message ?? e),
    slow: slow ? new Date().toISOString() : state.slow,
  });
  readFailed();
}

async function readAll() {
  fullDue = false;
  lastFull = Date.now();
  try {
    const ps = await getJson("/api/ps");
    const rigs = [];
    let failed = null;
    for (const r of ps.filter((r) => !r.isArchived)) {
      dirty.delete(r.rigId);
      const prev = state.rigs.find((x) => x.id === r.rigId);
      try {
        rigs.push({ id: r.rigId, name: r.name, status: r.status, seats: await seatsOf(await getJson(`/api/rigs/${r.rigId}/nodes`)), staleSince: null });
      } catch (e) {
        failed = e;
        dirty.add(r.rigId); // read it again after the backoff gap
        rigs.push({ id: r.rigId, name: r.name, status: r.status, seats: prev?.seats ?? [], staleSince: prev?.staleSince ?? new Date().toISOString() });
      }
      lastRigRead.set(r.rigId, Date.now());
    }
    Object.assign(state, { rigs, updatedAt: new Date().toISOString(), daemonOk: true, error: null, slow: failed ? new Date().toISOString() : null });
    if (failed) readFailedWith(failed); else readOk();
  } catch (e) {
    readFailedWith(e);
    fullDue = true; // try again after the backoff gap
  }
  lastFull = Date.now();
  markReady();
  broadcast({ kind: "state", state });
}

async function readRig(id) {
  const rig = state.rigs.find((r) => r.id === id);
  try {
    const seats = await seatsOf(await getJson(`/api/rigs/${id}/nodes`));
    if (rig) Object.assign(rig, { seats, staleSince: null });
    Object.assign(state, { updatedAt: new Date().toISOString(), daemonOk: true, error: null,
      slow: state.rigs.some((r) => r.staleSince) ? state.slow : null });
    readOk();
  } catch (e) {
    if (rig && !rig.staleSince) rig.staleSince = new Date().toISOString();
    readFailedWith(e);
    dirty.add(id); // read it again after the backoff gap
  }
  lastRigRead.set(id, Date.now());
}

// ---------------------------------------------------------------------- asks

// Questions seats filed for a person (asks.mjs), read every ASKS_MS while a
// page is open. A failed read keeps the last list: the seats' own reads
// already report a slow or missing daemon.
const ASKS_MS = 15000, ASKS_SLOW_MS = 60000;
let asksBusy = false;
async function readAsks() {
  if (asksBusy) return;
  asksBusy = true;
  try {
    const asks = asksFrom(await getJson("/api/queue/list?attention=1"));
    if (JSON.stringify(asks) !== JSON.stringify(state.asks)) {
      state.asks = asks;
      broadcast({ kind: "state", state });
    }
  } catch { /* keep the last list */ } finally { asksBusy = false; }
}

// --------------------------------------------------------------- work board

// Which issues each team has in flight (rules in board.mjs, reads in
// board-source.mjs), read every BOARD_MS while a page is open. The config is
// read each time, so an edit shows up without a restart.
const BOARD_MS = 120000, BOARD_SLOW_MS = 300000, BOARD_RETRY_MS = 15000, BOARD_RETRY_SLOW_MS = 60000, BOARD_RETRIES = 3;
let board = null; // null: no config, no board
let boardBusy = false, boardAt = 0, boardRetry = null, boardRetries = 0;
const readBoard = boardReader({
  getJson, boss: BOSS,
  folders: () => Object.fromEntries(state.rigs.map((r) => [r.name,
    r.seats.filter((s) => cwdOf.has(s.session)).map((s) => ({ seat: s.seat, cwd: cwdOf.get(s.session) }))])),
});
async function refreshBoard() {
  if (boardBusy) return;
  boardBusy = true;
  boardAt = Date.now();
  try {
    const teams = await readConfig();
    board = teams && await readBoard(teams);
    // GitHub is still working out conflicts: ask again soon, a few times.
    boardRetries = board?.unsure ? boardRetries + 1 : 0;
    clearTimeout(boardRetry);
    if (boardRetries > 0 && boardRetries <= BOARD_RETRIES) boardRetry = setTimeout(() => { if (watching()) refreshBoard(); }, pace.gap(BOARD_RETRY_MS, BOARD_RETRY_SLOW_MS));
  } catch (e) {
    board = { teams: board?.teams ?? [], updatedAt: board?.updatedAt ?? null, stale: [], error: `${CONFIG_PATH}: ${String(e.message ?? e)}` };
  } finally { boardBusy = false; }
  broadcast({ kind: "board", board });
}

// ----------------------------------------------------------------- rig send

// `rig send` messages aren't in the event stream, but a send with a known
// sender session is recorded in that sender's outbox (OpenRig 0.6.5). Read the
// outboxes of seats that showed activity in the last ACTIVE_MS, or since theirs was
// last read (a seat that sends is a seat that is working), every OUTBOX_MS while a page is open, and
// every seat's once when a page connects; turn new entries into conversations.
const OUTBOX_MS = 5000, OUTBOX_SLOW_MS = 30000, ACTIVE_MS = 60000;
const OUTBOX_ROWS = 5, OUTBOX_SLOW_ROWS = 40; // the newest ones; more when rounds are further apart
const outboxRead = new Map(); // session -> when its last answered read began
const activeAt = new Map(); // session -> last event naming it
function touch(sessions) {
  const now = Date.now();
  for (const s of sessions) if (s) activeAt.set(s, now);
}
function outboxSummary(body) {
  const parts = String(body ?? "").split(/\n---\n?/);
  const text = (parts[1] ?? parts[0]).replace(/^[\w.-]+:\s*/, "").replace(/\s+/g, " ").trim();
  return text.slice(0, 200);
}

let outboxPrimed = false, outboxBusy = false;
async function pollOutboxes({ all = false } = {}) {
  if (outboxBusy) return;
  outboxBusy = true;
  try { await readOutboxes(all); } finally { outboxBusy = false; }
}
async function readOutboxes(all) {
  const now = Date.now(), rows = pace.gap(OUTBOX_ROWS, OUTBOX_SLOW_ROWS);
  const sessions = state.rigs.flatMap((r) => r.seats.map((s) => s.session))
    .filter((s) => all || now - (activeAt.get(s) ?? 0) < ACTIVE_MS || (activeAt.get(s) ?? 0) > (outboxRead.get(s) ?? 0));
  const fresh = [];
  await Promise.all(sessions.map(async (session) => {
    try {
      const sent = await getJson(`/api/queue/outbox/list?senderSession=${encodeURIComponent(session)}&limit=${rows}`);
      outboxRead.set(session, now);
      for (const row of sent) {
        if (!row.outboxId || seenOutbox.has(row.outboxId)) continue;
        seenOutbox.add(row.outboxId);
        const at = Date.parse(row.tsDispatched) || Date.now();
        if (at < Date.now() - HISTORY_WINDOW_MS) continue;
        fresh.push({ kind: "talk", verb: "says", from: row.senderSession, to: row.destinationSession, summary: outboxSummary(row.body), at });
      }
    } catch { /* a seat without an outbox, or a daemon hiccup: try again next round */ }
  }));
  fresh.sort((a, b) => a.at - b.at);
  for (const t of fresh) {
    history.push(t);
    if (outboxPrimed) broadcast(t); // the first round is history, not news
  }
  history.sort((a, b) => a.at - b.at);
  while (history.length > HISTORY) history.shift();
  outboxPrimed = true;
}

// ------------------------------------------------------- daemon event stream

// Daemon timestamps look like "2026-10-01 01:17:08" (UTC) or full ISO.
const ts = (s) => Date.parse(/Z|[+-]\d\d:?\d\d$/.test(s ?? "") ? s : `${s}Z`.replace(" ", "T"));

function normalise(ev) {
  const at = ts(ev.createdAt) || Date.now();
  switch (ev.type) {
    case "queue.created":
      return { kind: "talk", verb: "asks", from: ev.sourceSession, to: ev.destinationSession, summary: ev.summary, qitem: ev.qitemId, at };
    case "queue.handed_off":
      return { kind: "talk", verb: "hands back", from: ev.fromSession, to: ev.toSession, summary: ev.summary, qitem: ev.qitemId, at };
    case "transport.prompt_override": // one seat answered another seat's prompt
      return { kind: "talk", verb: "answers a prompt for", override: true, from: ev.actorSession, to: ev.sessionName, summary: ev.overrideReason, at };
    case "queue.updated":
      if (ev.toState !== "done" || ev.fromState === "done") return null;
      return { kind: "done", session: ev.actorSession, qitem: ev.qitemId, at };
    case "queue.claimed":
      return { kind: "claimed", session: ev.destinationSession, summary: ev.summary, qitem: ev.qitemId, at };
    default:
      return null;
  }
}

// What an event makes stale. The display isn't built from the event itself:
// "needs you" comes from the daemon's reconciled state, which only a read has.
const SESSION_FIELDS = ["sessionName", "canonicalSessionName", "sourceSession", "destinationSession",
  "fromSession", "toSession", "actorSession"];
function route(ev) {
  const type = String(ev.type ?? "");
  if (type.startsWith("rig.")) return markFull(); // a rig appeared, went or changed shape
  if (type === "seat.rung_health") return; // periodic health, not a change
  const sessions = SESSION_FIELDS.map((f) => ev[f]).filter((s) => typeof s === "string" && s);
  if (type === "agent.activity" || type.startsWith("seat.") || type.startsWith("node.")
      || type.startsWith("session.") || type.startsWith("queue.")) {
    touch(sessions);
    if (ev.rigId && state.rigs.some((r) => r.id === ev.rigId)) markRig(ev.rigId);
    else if (sessions.length) markSessions(sessions); // an unknown seat asks for a full read
    else markFull();
  }
}

async function follow() {
  const started = Date.now();
  for (;;) {
    try {
      // A reconnect resumes from Last-Event-ID. The first connect asks for the newest
      // REPLAY events only: without `replay` the daemon sends its whole log, which
      // on a long-lived daemon is hundreds of thousands of events and stalls it.
      // (Last-Event-ID wins over `replay` when both are sent.)
      const headers = { accept: "text/event-stream" };
      if (lastEventId) headers["last-event-id"] = lastEventId;
      const res = await fetch(`${DAEMON}/api/events?replay=${REPLAY}`, { headers });
      if (!res.ok || !res.body) throw new Error(`events: HTTP ${res.status}`);
      const dec = new TextDecoder();
      let buf = "";
      for await (const chunk of res.body) {
        buf += dec.decode(chunk, { stream: true });
        let i;
        while ((i = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, i).trimEnd();
          buf = buf.slice(i + 1);
          if (line.startsWith("id: ")) { lastEventId = line.slice(4).trim(); continue; }
          if (!line.startsWith("data: ")) continue;
          let ev;
          try { ev = JSON.parse(line.slice(6)); } catch { continue; }
          // The first connect replays the newest REPLAY events.
          const replay = (ts(ev.createdAt) || Date.now()) < started - 5000;
          if (!replay) route(ev);
          const n = normalise(ev);
          if (!n) continue;
          if (n.kind === "done" || n.kind === "claimed") {
            if (!replay) broadcast(n); // a moment's bubble, not history
          } else if (n.kind === "talk") {
            if (replay && n.at < Date.now() - HISTORY_WINDOW_MS) continue;
            history.push(n);
            if (history.length > HISTORY) history.shift();
            if (!replay) broadcast(n);
          }
        }
      }
    } catch (e) {
      state.error = `event stream: ${e.message ?? e}`;
    }
    await new Promise((r) => setTimeout(r, 3000)); // reconnect; the replay is filtered as above
  }
}

// ------------------------------------------------------------- seat screen

// View-only: a seat's screen, read from its tmux pane with colours and sent to
// the page when it changes. Read-only by construction (capture-pane never
// types), and only for seats the daemon lists, so a request can't name an
// arbitrary tmux session. Needs Rig HQ on the same host as the rigs.
const PANE_MS = 500, PANE_GONE_MS = 3000, PANE_LINES = 400;
const knownSession = (name) => state.rigs.some((r) => r.seats.some((x) => x.session === name));
const tmux = (args) => new Promise((resolve, reject) =>
  execFile("tmux", args, { maxBuffer: 8 * 1024 * 1024, timeout: 5000 }, (err, out) => (err ? reject(err) : resolve(out))));

function streamPane(req, res, session) {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
  const target = `=${session}:`; // exact session name; its current window's active pane
  const send = (frame) => { if (frame !== last) { last = frame; res.write(`data: ${frame}\n\n`); } };
  let last = "", busy = false, closed = false, timer = null;
  const tick = async () => {
    if (busy || closed) return;
    busy = true;
    let gone = false;
    if (!knownSession(session)) { // the daemon stopped listing it: stop reading it
      send(JSON.stringify({ kind: "gone", error: "the daemon no longer lists this seat" }));
      res.end();
      closed = true;
      busy = false;
      return;
    }
    try {
      const [size, screen] = await Promise.all([
        tmux(["display-message", "-p", "-t", target, "#{pane_width} #{pane_height}"]),
        tmux(["capture-pane", "-p", "-e", "-t", target, "-S", `-${PANE_LINES}`]),
      ]);
      const [cols, rows] = size.trim().split(" ").map(Number);
      send(JSON.stringify({ kind: "screen", cols, rows, screen }));
    } catch (e) {
      gone = true; // sent once (send() skips repeats); a returning pane differs from it, so it is redrawn
      send(JSON.stringify({ kind: "gone", error: String(e.message ?? e).split("\n")[0] }));
    }
    busy = false;
    if (!closed) timer = setTimeout(tick, gone ? PANE_GONE_MS : PANE_MS); // back off while the pane is missing
  };
  tick();
  req.on("close", () => { closed = true; clearTimeout(timer); });
}

// ------------------------------------------------------------- seat input

// Off unless RIG_HQ_INPUT=on. Two ways in, for seats the daemon lists only:
//   - a message goes through the daemon's own send route, exactly like
//     `rig send --raw`: pasted, then Enter, and refused while the seat is at a
//     prompt, so a message can never pick an option by accident;
//   - a key from a fixed list, or typed characters, go straight to the pane
//     with tmux send-keys (what the page sends while its screen has focus).
//     Keys are how you answer a prompt (or Esc a busy seat). They don't go
//     through the daemon: its prompt override only applies while it sees a
//     prompt, and otherwise it would paste the key as text and press Enter.
const KEYS = new Set(["Up", "Down", "Left", "Right", "Enter", "Escape", "Tab", "BTab", "BSpace", "DC",
  "Home", "End", "PPage", "NPage", ..."123456789"]);
const MAX_MESSAGE = 8000;
const MAX_TYPED = 500;
// Typed characters are printable only: a control character (a newline, Ctrl-C,
// an escape sequence) can only arrive as a named key from the list above.
const printable = (t) => !/[\u0000-\u001f\u007f-\u009f]/.test(t);

async function sendMessage(session, text) {
  const res = await fetch(DAEMON + "/api/transport/send", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ session, text, deliveryId: randomUUID() }),
    signal: AbortSignal.timeout(20000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) return { ok: false, error: data.error ?? `daemon answered HTTP ${res.status}` };
  if (data.outcome === "retained") return { ok: false, error: `retained, not delivered. ${data.warning ?? ""}`.trim() };
  return { ok: true, warning: data.warning ?? null };
}

// A cross-site page can POST here (its request would carry Host 127.0.0.1), so
// a write must also come from one of our own pages: an Origin we answer to, a
// JSON body (which a cross-site form can't send without a preflight we never
// grant), and the token that only our pages receive.
function inputAllowed(req) {
  let origin;
  try { origin = new URL(req.headers.origin ?? ""); } catch { return false; }
  const name = origin.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return allowedHosts.has(name)
    && String(req.headers["content-type"] ?? "").startsWith("application/json")
    && req.headers["x-rig-hq-token"] === INPUT_TOKEN;
}

async function readJson(req, limit) {
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (body.length > limit) throw new Error("request too large");
  }
  return JSON.parse(body);
}

async function handleInput(req, res) {
  const reply = (status, obj) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
  if (req.method !== "POST") return reply(405, { ok: false, error: "POST only" });
  if (!state.input) return reply(403, { ok: false, error: "input is off (start Rig HQ with RIG_HQ_INPUT=on)" });
  if (!inputAllowed(req)) return reply(403, { ok: false, error: "not from a Rig HQ page; reload it" });
  let body;
  try { body = await readJson(req, 4 * MAX_MESSAGE); } catch (e) { return reply(400, { ok: false, error: String(e.message ?? e) }); }
  const { session, text, key, typed } = body ?? {};
  await ready;
  if (typeof session !== "string" || !knownSession(session)) return reply(404, { ok: false, error: "unknown seat" });
  try {
    if (typeof key === "string") {
      if (!KEYS.has(key)) return reply(400, { ok: false, error: `key ${key} isn't one Rig HQ sends` });
      await tmux(["send-keys", "-t", `=${session}:`, key]);
      console.log(`input: ${key} → ${session}`);
      return reply(200, { ok: true });
    }
    if (typeof typed === "string" && typed) {
      if (typed.length > MAX_TYPED || !printable(typed)) return reply(400, { ok: false, error: "typed text must be printable and short; use the message box" });
      await tmux(["send-keys", "-t", `=${session}:`, "-l", typed]);
      console.log(`input: typed ${typed.length} chars → ${session}`);
      return reply(200, { ok: true });
    }
    if (typeof text === "string" && text.trim()) {
      if (text.length > MAX_MESSAGE) return reply(400, { ok: false, error: `messages are capped at ${MAX_MESSAGE} characters` });
      const result = await sendMessage(session, text);
      console.log(`input: message (${text.length} chars) → ${session}: ${result.ok ? "sent" : result.error}`);
      return reply(result.ok ? 200 : 409, result);
    }
    return reply(400, { ok: false, error: "nothing to send" });
  } catch (e) {
    return reply(502, { ok: false, error: String(e.message ?? e).split("\n")[0] });
  }
}

// ---------------------------------------------------------------- host check

// Only answer requests addressed to this machine by a name it actually has, so
// a web page on another domain can't reach the API through DNS rebinding (it
// would arrive with its own Host). Allowed: loopback, the OS hostname, every
// local interface address, and RIG_HQ_ALLOWED_HOSTS (for a reverse proxy name).
const allowedHosts = new Set([
  "localhost", "127.0.0.1", "::1", hostname().toLowerCase(), hostname().split(".")[0].toLowerCase(),
  ...Object.values(networkInterfaces()).flat().map((i) => i.address.toLowerCase()),
  ...(process.env.RIG_HQ_ALLOWED_HOSTS ?? "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean),
]);
function hostAllowed(req) {
  const h = String(req.headers.host ?? "").toLowerCase();
  const name = h.startsWith("[") ? h.slice(1, h.indexOf("]")) : h.replace(/:\d+$/, "");
  return allowedHosts.has(name);
}

// ------------------------------------------------------------------ browser

function broadcast(msg) {
  const data = `data: ${JSON.stringify(msg)}\n\n`;
  for (const res of clients) res.write(data);
}

const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png" };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  if (!hostAllowed(req)) {
    res.writeHead(421, { "content-type": "text/plain" });
    res.end(`rig-hq does not answer to Host "${req.headers.host ?? ""}"; add it to RIG_HQ_ALLOWED_HOSTS if it is yours\n`);
    return;
  }
  if (url.pathname === "/api/stream") {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
    res.write(`data: ${JSON.stringify({ kind: "hello", state, history, board, token: state.input ? INPUT_TOKEN : null })}\n\n`);
    const first = !watching();
    clients.add(res);
    req.on("close", () => clients.delete(res));
    if (first && !DEMO) { // nothing was read while nobody watched: catch up
      if (Date.now() - lastFull >= RIG_MIN_MS) { fullDue = true; lastFull = restUntil = 0; skipRest = reading; }
      schedule();
      readAsks();
      pollOutboxes({ all: true });
      const boardDue = Date.now() - boardAt >= BOARD_MS;
      if (boardDue) ready.then(refreshBoard);
      // That was a round of everything: the timers, late by now, start over.
      for (const t of timed) if (t.read !== refreshBoard || boardDue) t.ended = Date.now();
    }
    return;
  }
  if (url.pathname === "/api/pane") {
    const session = url.searchParams.get("session") ?? "";
    await ready; // a freshly started server knows no seats until its first poll
    if (!state.screens || !knownSession(session)) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: !state.screens ? "seat screens are off" : "unknown seat" }));
      return;
    }
    streamPane(req, res, session);
    return;
  }
  if (url.pathname === "/api/input") {
    await handleInput(req, res);
    return;
  }
  if (url.pathname === "/api/state") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ state, history }));
    return;
  }
  const rel = normalize(url.pathname === "/" ? "/index.html" : url.pathname).replace(/^(\.\.[/\\])+/, "");
  try {
    const body = await readFile(join(PUBLIC, rel));
    res.writeHead(200, { "content-type": TYPES[extname(rel)] ?? "application/octet-stream" });
    res.end(body);
  } catch {
    res.writeHead(404).end("not found");
  }
});

setInterval(() => broadcast({ kind: "ping" }), 25000); // keeps proxies from closing idle streams
server.listen(PORT, HOST, () => console.log(`rig-hq on http://${HOST}:${PORT} (${DEMO ? "demo mode" : `daemon ${DAEMON}`})`));
if (DEMO) {
  const { startDemo } = await import("./demo.mjs");
  board = startDemo({ state, history, broadcast, HISTORY });
  markReady();
} else {
  // One read at start, watched or not, so seat screens and input know the seats.
  pump().then(() => pollOutboxes({ all: true })).then(readAsks).then(refreshBoard);
  every(FULL_MS, FULL_SLOW_MS, markFull);
  every(ASKS_MS, ASKS_SLOW_MS, readAsks);
  every(BOARD_MS, BOARD_SLOW_MS, refreshBoard);
  every(OUTBOX_MS, OUTBOX_SLOW_MS, pollOutboxes);
  setInterval(tick, 1000);
  follow();
}
