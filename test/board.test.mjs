import { test } from "node:test";
import assert from "node:assert/strict";
import { checksOf, declared, deriveBoard, leadingKeys } from "../board.mjs";
import { parseConfig } from "../board-source.mjs";

// Shaped like OpenRig 0.7.32 queue items and `gh pr list`; all text made up.
const NOW = Date.parse("2026-01-10T12:00:00Z");
const hoursAgo = (h) => new Date(NOW - h * 3600e3).toISOString();
const HEAD = "abc1234def5678900000000000000000000000aa";
const team = (rig = "red") => ({ rig, issues: "AB-\\d+", url: "https://issues.example/{key}", lead: "pm-lead", repos: ["acme/web", "acme/api"] });
let n = 0;
const item = (summary, o = {}) => ({ qitemId: `q${++n}`, summary, body: "", state: "done", sourceSession: "orch-lead@red", destinationSession: "pm-lead@red", blockedOn: null, tsCreated: hoursAgo(1), tsUpdated: hoursAgo(1), ...o });
const pr = (o = {}) => ({ repo: "acme/web", number: 7, url: "https://github.com/acme/web/pull/7", title: "AB-1: Add export", branch: "AB-1", head: HEAD, state: "open", draft: false, checks: "passing", conflict: false, updatedAt: hoursAgo(1), mergedAt: null, ...o });
const board = (o) => deriveBoard({ teams: [team()], queue: {}, branches: {}, prs: [], boss: "Sam", now: NOW, ...o });
const only = (o) => { const [t] = board(o); assert.equal(t.issues.length, 1); return t.issues[0]; };

test("a summary is about its first key and those chained to it, not later mentions", () => {
  assert.deepEqual(leadingKeys("AB-1: fix it; AB-2 merged", "AB-\\d+"), ["AB-1"]);
  assert.deepEqual(leadingKeys("AB-1 + AB-2: both", "AB-\\d+"), ["AB-1", "AB-2"]);
  assert.deepEqual(leadingKeys("AB-1/2/3: three", "AB-\\d+"), ["AB-1", "AB-2", "AB-3"]);
  assert.deepEqual(leadingKeys("READY, due today: AB-9 web 7", "AB-\\d+"), ["AB-9"]);
  assert.deepEqual(leadingKeys("nothing here", "AB-\\d+"), []);
  assert.deepEqual(leadingKeys("Sweep AB-1..9: nine PRs", "AB-\\d+"), []);
  assert.deepEqual(leadingKeys("Follow-ups closed on my side; three are left over (AB-8 check)", "AB-\\d+"), []);
});

test("READY counts only at the commit GitHub has now", () => {
  assert.equal(declared(pr(), [item("AB-1 READY: web#7 at abc1234")], "pm-lead"), "ready");
  assert.equal(declared(pr(), [item("AB-1: web 7 READY @abc1234def")], "pm-lead"), "ready");
  assert.equal(declared(pr(), [item("AB-1 READY: web#7 at 9999aaa")], "pm-lead"), "changed");
  assert.equal(declared(pr(), [item("AB-1 READY: web#70 at 9999aaa")], "pm-lead"), null);
  assert.equal(declared(pr(), [item("AB-1 READY: web#7")], "pm-lead"), null);
});

test("READY needs the lead, and 'not READY' isn't READY", () => {
  assert.equal(declared(pr(), [item("AB-1 READY: web#7 at abc1234", { sourceSession: "dev-web@red", destinationSession: "orch-lead@red" })], "pm-lead"), null);
  assert.equal(declared(pr(), [item("AB-1 not READY: web#7 at abc1234")], "pm-lead"), null);
});

test("a branch with no PR is being built", () => {
  const c = only({ branches: { red: [{ seat: "dev-web", repo: "acme/web", branch: "AB-1" }] }, queue: { red: [item("AB-1: add export")] } });
  assert.equal(c.stage, "building");
  assert.deepEqual(c.seats, ["dev-web"]);
  assert.equal(c.title, "add export");
  assert.equal(c.url, "https://issues.example/AB-1");
});

test("an open PR is in review until the lead reports it READY", () => {
  assert.equal(only({ queue: { red: [item("AB-1: go")] }, prs: [pr()] }).stage, "review");
  assert.equal(only({ queue: { red: [item("AB-1 READY: web#7 at abc1234")] }, prs: [pr()] }).stage, "ready");
});

test("ready needs every open PR of the issue", () => {
  const api = pr({ repo: "acme/api", number: 3, head: "fff0001" + "0".repeat(33) });
  const c = only({ queue: { red: [item("AB-1 READY: web#7 at abc1234")] }, prs: [pr(), api] });
  assert.equal(c.stage, "review");
  assert.deepEqual(c.ready, { of: 2, count: 1 });
});

test("failing CI, a conflict or a draft keeps a reported PR out of ready", () => {
  const queue = { red: [item("AB-1 READY: web#7 at abc1234")] };
  const failing = only({ queue, prs: [pr({ checks: "failing" })] });
  assert.equal(failing.stage, "review");
  assert.equal(failing.blockers[0].text, "CI failing in web#7");
  assert.equal(only({ queue, prs: [pr({ conflict: true })] }).blockers[0].text, "merge conflict in web#7");
  assert.equal(only({ queue, prs: [pr({ draft: true })] }).stage, "review");
  assert.equal(only({ queue, prs: [pr({ checks: "pending" })] }).stage, "review");
  assert.equal(only({ queue, prs: [pr({ conflict: null })] }).stage, "review"); // GitHub doesn't know yet
});

test("merged issues stay for a week, whatever branch was left behind", () => {
  const branches = { red: [{ seat: "dev-web", repo: "acme/web", branch: "AB-1" }] };
  const merged = (h) => [pr({ state: "merged", mergedAt: hoursAgo(h) })];
  assert.equal(only({ branches, prs: merged(24) }).stage, "done");
  assert.equal(board({ branches, prs: merged(24 * 8) })[0].issues.length, 0);
});

test("blockers say what they wait on, and closed ones drop off", () => {
  const dep = item("AB-1: schema change", { state: "in-progress", destinationSession: "dev-api@red" });
  const gone = item("AB-1: old step", { state: "done" });
  const c = only({ prs: [pr()], queue: { red: [dep, gone,
    item("AB-1: web part", { state: "blocked", blockedOn: dep.qitemId }),
    item("AB-1: other part", { state: "blocked", blockedOn: gone.qitemId })] } });
  assert.deepEqual(c.blockers.map((b) => b.text), ["waiting on dev-api: AB-1: schema change"]);
  assert.deepEqual(c.waits, []);
});

test("what waits on the boss is kept apart, and outlives the merge", () => {
  const queue = { red: [item("AB-1: web 7", { state: "blocked", blockedOn: "Sam: merged. Left: rotate the key" }),
    item("AB-1: child", { state: "blocked", blockedOn: "external:ci-run-1" })] };
  const c = only({ queue, prs: [pr({ state: "merged", mergedAt: hoursAgo(5) })] });
  assert.equal(c.waits[0].text, "rotate the key");
  assert.deepEqual(c.blockers, []);
});

test("a wait older than the merge was for the merge", () => {
  const queue = { red: [item("AB-1: web 7", { state: "blocked", blockedOn: "Sam: merge web 7", tsUpdated: hoursAgo(9) })] };
  assert.deepEqual(only({ queue, prs: [pr({ state: "merged", mergedAt: hoursAgo(5) })] }).waits, []);
});

test("issues closed by the same PR share a card", () => {
  const c = only({ queue: { red: [item("AB-1/2: both")] }, prs: [pr({ title: "AB-1, AB-2: Add export" })] });
  assert.deepEqual([c.key, c.also, c.title], ["AB-1", ["AB-2"], "Add export"]);
});

test("done in Jira: off the board, unless a PR is still open or just merged", () => {
  const queue = { red: [item("AB-1: note")] };
  const tracker = { "AB-1": { status: "Closed", done: true, title: "Export orders" } };
  assert.equal(only({ queue }).stage, "building");
  assert.equal(board({ queue, tracker })[0].issues.length, 0);
  const open = only({ queue, tracker, prs: [pr()] });
  assert.deepEqual([open.stage, open.jira, open.title], ["review", { status: "Closed", done: true }, "Export orders"]);
  assert.equal(only({ queue, tracker, prs: [pr({ state: "merged", mergedAt: hoursAgo(2) })] }).stage, "done");
});

test("an issue nobody touched for a day is quiet; a ready one isn't", () => {
  const old = { tsCreated: hoursAgo(50), tsUpdated: hoursAgo(50) };
  const stale = [pr({ updatedAt: hoursAgo(50) })];
  assert.equal(only({ queue: { red: [item("AB-1: go", old)] }, prs: stale }).quiet, true);
  assert.equal(only({ queue: { red: [item("AB-1 READY: web#7 at abc1234", old)] }, prs: stale }).quiet, false);
  assert.equal(only({ queue: { red: [item("AB-1: go")] }, prs: stale }).quiet, false);
});

test("teams sharing repos: the one talking about the issue most has it", () => {
  const [red, blue] = deriveBoard({ teams: [team("red"), team("blue")], boss: "Sam", now: NOW, prs: [pr()],
    queue: { red: [item("AB-1: a"), item("AB-1: b")], blue: [item("AB-1: fyi")] }, branches: {} });
  assert.equal(red.issues.length, 1);
  assert.equal(blue.issues.length, 0);
});

test("an open PR no team mentions gets its own row", () => {
  const b = board({ prs: [pr()] });
  assert.equal(b[1].rig, null);
  assert.equal(b[1].issues[0].key, "AB-1");
});

test("sums up checks", () => {
  assert.equal(checksOf([]), null);
  assert.equal(checksOf([{ conclusion: "SUCCESS" }, { conclusion: "SKIPPED" }]), "passing");
  assert.equal(checksOf([{ conclusion: "SUCCESS" }, { conclusion: "", status: "IN_PROGRESS" }]), "pending");
  assert.equal(checksOf([{ conclusion: "FAILURE" }, { status: "QUEUED" }]), "failing");
});

test("config: fills defaults and refuses what it can't use", () => {
  assert.deepEqual(parseConfig({ teams: { red: { issues: "AB-\\d+", repos: ["acme/web"] } } }),
    [{ rig: "red", issues: "AB-\\d+", url: null, lead: "pm-lead", repos: ["acme/web"], jira: false }]);
  assert.throws(() => parseConfig({}), /no teams/);
  assert.throws(() => parseConfig({ teams: { red: {} } }), /needs "issues"/);
  assert.throws(() => parseConfig({ teams: { red: { issues: "A", repos: ["--web"] } } }), /owner\/name/);
  assert.throws(() => parseConfig({ teams: { red: { issues: "A", url: "javascript:1" } } }), /http/);
});
