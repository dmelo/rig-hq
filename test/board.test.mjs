import { test } from "node:test";
import assert from "node:assert/strict";
import { checksOf, declared, deriveBoard, missingItems, leadingKeys } from "../board.mjs";
import { parseConfig } from "../board-source.mjs";

// Shaped like OpenRig 0.7.32 queue items and `gh pr list`; all text made up.
const NOW = Date.parse("2026-01-10T12:00:00Z");
const hoursAgo = (h) => new Date(NOW - h * 3600e3).toISOString();
const HEAD = "abc1234def5678900000000000000000000000aa";
const team = (rig = "red") => ({ rig, issues: "AB-\\d+", url: "https://issues.example/{key}", lead: "pm-lead", repos: ["acme/web", "acme/api"] });
let n = 0;
const item = (summary, o = {}) => ({ qitemId: `qitem-${++n}`, summary, body: "", state: "done", sourceSession: "orch-lead@red", destinationSession: "pm-lead@red", blockedOn: null, tsCreated: hoursAgo(1), tsUpdated: hoursAgo(1), ...o });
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
    item("AB-1: child", { state: "blocked", blockedOn: "external:ci-run-1", tsCreated: hoursAgo(9), tsUpdated: hoursAgo(9) })] };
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

// ---- cases found in review

test("the lead's latest word on a PR wins", () => {
  const ready = item("AB-1 READY: web#7 at abc1234", { tsCreated: hoursAgo(5) });
  const back = item("AB-1 not READY: found a bug in web#7", { tsCreated: hoursAgo(1) });
  assert.equal(declared(pr(), [ready, back], "pm-lead"), null);
  assert.equal(declared(pr(), [back, ready, item("AB-1 READY again: web#7 at abc1234", { tsCreated: hoursAgo(0.5) })], "pm-lead"), "ready");
});

test("a short commit of only digits still counts", () => {
  assert.equal(declared(pr({ head: "1234567" + "a".repeat(33) }), [item("AB-1 READY: web#7 at 1234567")], "pm-lead"), "ready");
});

test("issues sharing a PR keep each other's blockers and READY reports", () => {
  const prs = [pr({ title: "AB-1, AB-2: Add export" })];
  const c = only({ prs, queue: { red: [item("AB-1: go"), item("AB-2: colour", { state: "blocked", blockedOn: "Sam: pick a colour", tsUpdated: hoursAgo(3) })] } });
  assert.deepEqual([c.key, c.also, c.waits.map((w) => w.text)], ["AB-1", ["AB-2"], ["pick a colour"]]);
  assert.equal(only({ prs, queue: { red: [item("AB-1: go"), item("AB-2 READY: web#7 at abc1234", { tsUpdated: hoursAgo(3) })] } }).stage, "ready");
});

test("a cancelled run that was replaced doesn't count", () => {
  const run = (conclusion, startedAt, name = "ci") => ({ name, workflowName: "CI", conclusion, startedAt });
  assert.equal(checksOf([run("CANCELLED", "2026-01-01T10:00:00Z"), run("SUCCESS", "2026-01-01T10:05:00Z")]), "passing");
  assert.equal(checksOf([run("SUCCESS", "2026-01-01T10:00:00Z"), run("FAILURE", "2026-01-01T10:05:00Z")]), "failing");
  assert.equal(checksOf([run("FAILURE", "2026-01-01T10:00:00Z"), run("SUCCESS", "2026-01-01T10:05:00Z", "lint")]), "failing");
  assert.equal(checksOf([run("SUCCESS", "2026-01-01T10:00:00Z"), { name: "ci", workflowName: "CI", conclusion: "", status: "QUEUED", startedAt: "0001-01-01T00:00:00Z" }]), "pending");
});

test("work left in another branch keeps an issue building after one PR merges", () => {
  const merged = (h) => [pr({ state: "merged", mergedAt: hoursAgo(h) })];
  const branches = { red: [{ seat: "dev-api", repo: "acme/api", branch: "AB-1-part2" }] };
  assert.equal(only({ branches, prs: merged(5) }).stage, "building");
  assert.equal(only({ branches, prs: merged(24 * 8), queue: { red: [item("AB-1: part 2")] } }).stage, "building");
});

test("a blocker raised after the merge still shows", () => {
  const queue = { red: [item("AB-1: release", { state: "blocked", blockedOn: "external:store-review", tsCreated: hoursAgo(2) }),
    item("AB-1: old", { state: "blocked", blockedOn: "external:ci", tsCreated: hoursAgo(9), tsUpdated: hoursAgo(9) })] };
  const c = only({ queue, prs: [pr({ state: "merged", mergedAt: hoursAgo(5) })] });
  assert.deepEqual([c.stage, c.blockers.map((b) => b.text)], ["done", ["store-review"]]);
});

test("what is left for the boss outlives the week, until Jira says done", () => {
  const o = { queue: { red: [item("AB-1: web 7", { state: "blocked", blockedOn: "Sam: rotate the key" })] }, prs: [pr({ state: "merged", mergedAt: hoursAgo(24 * 8) })] };
  assert.equal(only(o).waits[0].text, "rotate the key");
  assert.equal(board({ ...o, tracker: { "AB-1": { status: "Done", done: true, title: "x" } } })[0].issues.length, 0);
});

test("a blocker follows its item when that is handed on", () => {
  const a = item("AB-1: schema", { state: "handed-off", destinationSession: "dev-api@red" });
  const b = (state) => item("AB-1: schema", { state, handedOffFrom: a.qitemId, destinationSession: "dev-db@red" });
  const web = item("AB-1: web", { state: "blocked", blockedOn: a.qitemId });
  assert.equal(only({ prs: [pr()], queue: { red: [web, a, b("in-progress")] } }).blockers[0]?.text, "waiting on dev-db: AB-1: schema");
  assert.deepEqual(only({ prs: [pr()], queue: { red: [web, a, b("done")] } }).blockers, []);
});

test("only a wait addressed to the boss is the boss's", () => {
  const waits = (blockedOn, boss) => only({ boss, prs: [pr()], queue: { red: [item("AB-1: web", { state: "blocked", blockedOn })] } }).waits.length;
  assert.equal(waits("dev-ml: will ping you with the schema", "You"), 0);
  assert.equal(waits("vendor reply; Sam already asked", "Sam"), 0);
  assert.equal(waits("Samuel: schema", "Sam"), 0);
  for (const on of ["Sam: pick", "Sam (AB-1): pick", "Sam to pick", "Sam's call", "external:sam-decision", "external:human", "reported; waiting on Sam: merge"]) assert.equal(waits(on, "Sam"), 1, on);
  assert.equal(waits("José: pick", "José"), 1);
});

test("a pattern with groups works", () => {
  assert.deepEqual(leadingKeys("AB-1/2: both", "(AB|CD)-\\d+"), ["AB-1", "AB-2"]);
});

test("a PR with no team links to the tracker its key belongs to", () => {
  const blue = { ...team("blue"), issues: "CD-\\d+", url: "https://blue.example/{key}" };
  const b = deriveBoard({ teams: [team(), blue], queue: {}, branches: {}, boss: "Sam", now: NOW, prs: [pr({ title: "CD-5: y", branch: "CD-5" })] });
  assert.deepEqual([b.at(-1).issues[0].url, b.at(-1).issues[0].title], ["https://blue.example/CD-5", "y"]);
});

test("a PR closed without merging isn't work, unless the branch moved on", () => {
  const prs = [pr({ state: "closed" })];
  const on = (head) => ({ prs, branches: { red: [{ seat: "dev-web", repo: "acme/web", branch: "AB-1", head }] } });
  assert.equal(board(on(HEAD))[0].issues.length, 0);
  assert.equal(only(on("9".repeat(40))).stage, "building");
  assert.equal(board({ prs, queue: { red: [item("AB-1: dropped")] } })[0].issues.length, 0);
  assert.equal(only({ prs, queue: { red: [item("AB-1: redo", { state: "in-progress" })] } }).stage, "building");
});

test("a boss's name can have a hyphen", () => {
  assert.equal(only({ boss: "Jean-Luc", prs: [pr()], queue: { red: [item("AB-1: x", { state: "blocked", blockedOn: "Jean-Luc: pick" })] } }).waits[0].text, "pick");
});

test("an open item keeps its issue on the board, however old, PR closed or not", () => {
  const old = item("AB-1: x", { state: "blocked", blockedOn: "Sam: pick", tsCreated: hoursAgo(99), tsUpdated: hoursAgo(99) });
  assert.equal(only({ queue: { red: [old] } }).waits.length, 1);
  assert.equal(only({ queue: { red: [old] }, prs: [pr({ state: "closed" })] }).waits.length, 1);
});

test("other ways to take a READY back", () => {
  for (const s of ["no longer READY: web#7 at abc1234 loses data", "web#7 at abc1234 isn't READY yet", "READY WITHDRAWN on web 7 (two bugs)", "web#7 at abc1234 is not yet READY"])
    assert.equal(declared(pr(), [item(`AB-1 ${s}`), item("AB-1 READY: web#7 at abc1234", { tsCreated: hoursAgo(5) })], "pm-lead"), null, s);
});

test("a blocker raised after the READY report holds the card back", () => {
  const ready = item("AB-1 READY: web#7 at abc1234", { tsCreated: hoursAgo(5) });
  const hold = (h) => item("AB-1: hold", { state: "blocked", blockedOn: "dev-api: fix the migration", tsCreated: hoursAgo(h), tsUpdated: hoursAgo(h), sourceSession: "dev-web@red", destinationSession: "dev-web@red" });
  const late = only({ prs: [pr()], queue: { red: [ready, hold(1)] } });
  assert.deepEqual([late.stage, late.blockers.length], ["review", 1]);
  assert.equal(only({ prs: [pr()], queue: { red: [ready, hold(9)] } }).stage, "ready");
});

test("a pass doesn't hide a failure of the same name from another event", () => {
  const run = (conclusion, startedAt) => ({ name: "test", workflowName: "CI", conclusion, startedAt });
  assert.equal(checksOf([run("FAILURE", "2026-01-01T10:00:00Z"), run("SUCCESS", "2026-01-01T10:00:02Z")]), "failing");
  assert.equal(checksOf([run("SUCCESS", "2026-01-01T10:00:00Z"), run("CANCELLED", "2026-01-01T10:00:02Z")]), "failing");
});

test("an issue that moved to another team goes with it, history included", () => {
  const old = { tsCreated: hoursAgo(24 * 20), tsUpdated: hoursAgo(24 * 20) };
  const blueItem = (s, o) => item(s, { sourceSession: "orch-lead@blue", destinationSession: "pm-lead@blue", ...o });
  const queue = { red: [item("AB-1: a", old), item("AB-1: b", old), item("AB-1: c", old)],
    blue: [blueItem("AB-1 READY: web#7 at abc1234"), blueItem("AB-1: q", { state: "blocked", blockedOn: "Sam: pick" })] };
  const [red, blue] = deriveBoard({ teams: [team("red"), team("blue")], boss: "Sam", now: NOW, prs: [pr()], queue, branches: { red: [{ seat: "dev-web", repo: "acme/web", branch: "AB-1" }] } });
  assert.equal(red.issues.length, 0);
  assert.deepEqual([blue.issues[0].stage, blue.issues[0].waits.length, blue.issues[0].seats], ["ready", 1, ["dev-web@red"]]);
});

test("new commits on a branch that already merged are work; an old checkout isn't", () => {
  const prs = [pr({ state: "merged", mergedAt: hoursAgo(24 * 2) })];
  const on = (o) => only({ prs, branches: { red: [{ seat: "dev-web", repo: "acme/web", branch: "AB-1", head: "9".repeat(40), ...o }] } }).stage;
  assert.equal(on({ unmerged: true, committedAt: hoursAgo(1) }), "building");
  assert.equal(on({ unmerged: true, committedAt: hoursAgo(24 * 3) }), "done"); // left behind before the merge
  assert.equal(on({ unmerged: false, committedAt: hoursAgo(1) }), "done"); // moved to main
});

test("a key only mentioned in a PR's title doesn't claim it", () => {
  const b = board({ queue: { red: [item("AB-1: go"), item("AB-9: go")] }, prs: [pr({ state: "merged", mergedAt: hoursAgo(20) }), pr({ number: 8, url: "u8", title: "AB-9: follow-up to AB-1", branch: "AB-9" })] });
  assert.deepEqual(b[0].issues.map((c) => [c.key, c.stage]).sort(), [["AB-1", "done"], ["AB-9", "review"]]);
  assert.equal(only({ queue: { red: [item("AB-1: go")] }, prs: [pr({ title: "Export orders as CSV, with the header row translated [AB-1]", branch: "export" })] }).stage, "review");
});

test("a blocker follows an item closed as handed to another", () => {
  const b = item("AB-1: schema", { state: "in-progress", destinationSession: "dev-db@red" });
  const a = item("AB-1: schema", { state: "done", closureReason: "handed_off_to", closureTarget: b.qitemId });
  assert.equal(only({ prs: [pr()], queue: { red: [a, b, item("AB-1: web", { state: "blocked", blockedOn: a.qitemId })] } }).blockers[0]?.text, "waiting on dev-db: AB-1: schema");
});

test("an unknown queue item is looked up, not shown as a raw id", () => {
  const web = item("AB-1: web", { state: "blocked", blockedOn: "qitem-elsewhere-1" });
  const c = (others) => only({ prs: [pr()], queue: { red: [web] }, others });
  assert.equal(c([]).blockers[0].text, "waiting on another queue item");
  assert.deepEqual(c([item("x", { qitemId: "qitem-elsewhere-1", state: "done" })]).blockers, []);
});

test("keys next to a symbol or an underscore are found", () => {
  assert.deepEqual(leadingKeys("#12: fix", "#\\d+"), ["#12"]);
  assert.deepEqual(leadingKeys("AB-12: fix", "AB-1"), []);
  assert.deepEqual(only({ branches: { red: [{ seat: "dev-web", repo: "acme/web", branch: "AB-1_export" }] } }).seats, ["dev-web"]);
});

test("a PR on a team's card isn't also listed as having no team", () => {
  const b = board({ queue: { red: [item("AB-1: go")] }, prs: [pr({ title: "AB-1, AB-2: Add export" })] });
  assert.deepEqual([b.length, b[0].issues.map((c) => [c.key, c.also])], [1, [["AB-1", ["AB-2"]]]]);
});

// ---- READY is a report, not a word: where it stands and what it names

const API = "fff0001" + "b".repeat(33);
const api = pr({ repo: "acme/api", number: 3, url: "u3", branch: "AB-1", head: API });
const says = (summary, body = "", p = pr(), older = []) => declared(p, [item(summary, { body }), ...older], "pm-lead", [pr(), api]);
const before = item("AB-1 READY: web#7 at abc1234", { tsCreated: hoursAgo(9) });

test("the forms a READY report takes", () => {
  for (const s of ["AB-1 READY: web 7 at abc1234, review-rev ready; one small decision", "AB-1: web 7 READY @abc1234 (Product JSON-LD). 3 checks answered",
    "READY, URGENT, due today: AB-1 web 7 @abc1234, both reviewers", "READY: AB-1 (security) web 7 @abc1234, both reviewers", "AB-1 p1: web 7 READY to merge @abc1234",
    "AB-1 READY again: web#7 at abc1234", "AB-1 READY at abc1234", "AB-1 no longer blocked, READY: web#7 at abc1234", "AB-1: web#7 doesn't conflict, READY at abc1234",
    "AB-1: web#7 at abc1234 is READY", "AB-1 follow-up READY: web 7 @abc1234", "AB-1: web#5 and #7 READY @abc1234", "AB-1: web#7 and #5 READY @abc1234", "READY: AB-1 api 3 @fff0001 first, then web 7 @abc1234; stays off until the setting changes"])
    assert.equal(says(s), "ready", s);
  assert.equal(says("AB-1: api 3 + web 7 READY. Deploy api first", "web at abc1234, api at fff0001"), "ready");
  assert.equal(says("AB-1 READY TO TEST: api 3 + web 5/7/9; merge order inside", "web#7 abc1234"), "ready");
});

test("READY in passing isn't a report", () => {
  for (const s of ["AB-1: withdrawing READY for web#7 at abc1234, it loses data", "AB-1: web#7 at abc1234 is almost READY, one test missing", "AB-1 READY for review: web#7 at abc1234",
    "AB-1: codex READY on web 7 @abc1234; rev still reviewing", "AB-1: retract READY, web#7 at abc1234", "AB-1: can be READY when web#7 at abc1234 passes"])
    assert.equal(says(s), null, s);
});

test("READY covers the PRs it names, not every commit in the text", () => {
  assert.equal(says("AB-1: api#3 READY at fff0001", "web#7 at abc1234 is not ready, tests are missing"), null);
  assert.equal(says("AB-1: api#3 READY at fff0001, web#7 at abc1234 needs a second review"), null);
  assert.equal(says("AB-1 READY: api#3 at fff0001; web#7 at abc1234 needs a second review"), null);
  assert.equal(says("AB-1: web#7 READY at abc1234; api#3 not ready"), "ready");
  assert.equal(says("AB-1: web#7 READY at abc1234; api#3 not ready", "", api, [item("AB-1 READY: api#3 at fff0001", { tsCreated: hoursAgo(9) })]), null);
});

test("taking a READY back", () => {
  for (const [s, body] of [["AB-1 not READY: loses data", "Finding #1: the header row is dropped"], ["AB-1: withdrawing READY for web#7"], ["AB-1: READY withdrawn", "see api#3"], ["AB-1: web#7 is almost ready"], ["AB-1: api#3 at fff0001 READY", "web#7 is not ready"]])
    assert.equal(says(s, body, pr(), [before]), null, s);
  assert.equal(says("AB-1: api#3 not ready", "", pr(), [before]), "ready");
  assert.equal(says("AB-1: merged the ready docs", "", pr(), [before]), "ready");
});

test("another team's setting doesn't make this team's seats leads", () => {
  const queue = { red: [item("AB-1 READY: web#7 at abc1234", { sourceSession: "orch-lead@red", destinationSession: "review-rev@red" })] };
  const b = deriveBoard({ teams: [team("red"), { ...team("blue"), lead: "orch-lead" }], boss: "Sam", now: NOW, prs: [pr()], branches: {}, queue });
  assert.equal(b[0].issues[0].stage, "review");
});

test("what counts is when an item became blocked, not when it was made", () => {
  const ready = item("AB-1 READY: web#7 at abc1234", { tsCreated: hoursAgo(5) });
  const late = (blockedOn) => only({ prs: [pr()], queue: { red: [ready, item("AB-1: web", { state: "blocked", blockedOn, tsCreated: hoursAgo(9), tsUpdated: hoursAgo(0.5) })] } });
  assert.deepEqual([late("dev-api: migration is broken").stage, late("dev-api: migration is broken").blockers.length], ["review", 1]);
  assert.equal(late("Sam: which header?").waits[0].sinceReady, true);
});

test("with several PRs, a blocker counts from the oldest READY report", () => {
  const queue = { red: [item("AB-1 READY: web#7 at abc1234", { tsCreated: hoursAgo(5) }), item("AB-1: hold web", { state: "blocked", blockedOn: "dev-api: migration", tsCreated: hoursAgo(3), tsUpdated: hoursAgo(3) }), item("AB-1 READY: api#3 at fff0001", { tsCreated: hoursAgo(1) })] };
  assert.deepEqual([only({ prs: [pr(), api], queue }).stage, only({ prs: [pr(), api], queue }).blockers.length], ["review", 1]);
});

test("a blocker stays while the item it waits for goes on out of sight", () => {
  const web = item("AB-1: web", { state: "blocked", blockedOn: "qitem-x" });
  const c = (...others) => only({ prs: [pr()], queue: { red: [web] }, others }).blockers.length;
  const x = item("x", { qitemId: "qitem-x", state: "handed-off", successors: [{ qitemId: "qitem-y" }] });
  assert.equal(c(x), 1);
  assert.equal(c(x, item("y", { qitemId: "qitem-y", state: "in-progress" })), 1);
  assert.equal(c(x, item("y", { qitemId: "qitem-y", state: "done" })), 0);
  assert.equal(c(item("x", { qitemId: "qitem-x", closureReason: "superseded", closureTarget: "qitem-z" }), item("z", { qitemId: "qitem-z", state: "pending" })), 1);
  assert.deepEqual(missingItems({ red: [web] }, [x]), ["qitem-y"]);
});

test("an item sent to the boss is theirs to answer", () => {
  const ask = item("AB-1: which column order?", { state: "pending", destinationSession: "human-sam@kernel" });
  const c = only({ prs: [pr()], queue: { red: [ask, item("AB-1: web", { state: "blocked", blockedOn: ask.qitemId })] } });
  assert.deepEqual([c.waits.map((w) => w.text), c.blockers.length], [["which column order?"], 0]);
});

test("a fresh commit is activity", () => {
  const on = (committedAt) => only({ branches: { red: [{ seat: "dev-web", repo: "acme/web", branch: "AB-1", committedAt }] } });
  assert.deepEqual([on(hoursAgo(0.1)).quiet, on(hoursAgo(0.1)).lastAt], [false, hoursAgo(0.1)]);
  assert.equal(on(hoursAgo(99)).quiet, true);
  assert.equal(on(undefined).quiet, false);
});

test("one PR's READY doesn't carry over to another in the same report", () => {
  for (const s of ["AB-1 READY: api 3 at fff0001. Not ready: web 7 at abc1234", "AB-1 READY: api 3 at fff0001; NOT READY: web 7 at abc1234", "AB-1 READY: api 3 at fff0001; do not merge web 7 at abc1234",
    "AB-1 READY: api 3 at fff0001; web 7 at abc1234 still in review", "AB-1 READY: api 3 at fff0001, web 7 at abc1234 is blocked on design", "AB-1 READY: api 3 at fff0001; web 7 at abc1234 failed QA", "AB-1 READY: api 3 at fff0001, web 7 at abc1234 in QA"])
    assert.deepEqual([says(s), says(s, "", api)], [null, "ready"], s);
  assert.deepEqual([says("AB-1 READY: api 3 at fff0001, web 7 at abc1234"), says("AB-1 READY: api 3 at fff0001, web 7 at abc1234", "", api)], ["ready", "ready"]);
});

test("a READY with a condition isn't one yet", () => {
  for (const s of ["AB-1: web 7 READY @abc1234 once the migration lands", "AB-1: web 7 READY, but don't merge: @abc1234 loses data", "AB-1: web 7 READY @abc1234; don't merge yet", "AB-1 READY: web 7 @abc1234, if QA passes"])
    assert.equal(says(s), null, s);
});

test("waiting for work that failed or was dropped is still a blocker", () => {
  for (const state of ["failed", "denied", "canceled"]) {
    const dep = item("AB-1: schema", { state, destinationSession: "dev-api@red" });
    const c = only({ prs: [pr()], queue: { red: [dep, item("AB-1 READY: web#7 at abc1234", { tsCreated: hoursAgo(5) }), item("AB-1: web", { state: "blocked", blockedOn: dep.qitemId })] } });
    assert.deepEqual([c.stage, c.blockers[0]?.text], ["review", `dev-api's part was ${state}: AB-1: schema`.replace("was failed", "failed")]);
  }
});

test("a seat waiting for the merge doesn't hold the merge back", () => {
  const stage = (blockedOn) => only({ prs: [pr()], queue: { red: [item("AB-1 READY: web 7 at abc1234", { tsCreated: hoursAgo(5) }), item("AB-1: release", { state: "blocked", blockedOn })] } }).stage;
  for (const on of ["external:merge of web#7", "merge of web 7", "external:merge", "waiting for the merge"]) assert.equal(stage(on), "ready", on);
  for (const on of ["external:merge of web#9", "dev-api: fix the merge of web#7", "merge conflict in web#7"]) assert.equal(stage(on), "review", on);
});

test("a short key in a list belongs to the project before it", () => {
  assert.deepEqual(leadingKeys("AB-1, CD-2/3: x", "(?:AB|CD)-\\d+"), ["AB-1", "CD-2", "CD-3"]);
});

test("a branch can write the key in lower case", () => {
  const branches = { red: [{ seat: "dev-web", repo: "acme/web", branch: "feat/ab-1-export" }] };
  const c = only({ branches, prs: [pr({ title: "Add export", branch: "feat/ab-1-export" })] });
  assert.deepEqual([c.key, c.seats, c.prs.length], ["AB-1", ["dev-web"], 1]);
  // A pattern for any project can't tell a key from a word like this.
  const any = { ...team(), issues: "[A-Z]+-\\d+" };
  assert.deepEqual(deriveBoard({ teams: [any], queue: {}, prs: [], boss: "Sam", now: NOW, branches: { red: [{ seat: "dev-web", repo: "acme/web", branch: "fix-2-columns" }] } })[0].issues, []);
});

test("an issue taken up again after its merge is being built", () => {
  const at = (h, o) => board({ prs: [pr({ state: "merged", mergedAt: hoursAgo(h) })], queue: { red: [item("AB-1: regression, redo", { state: "in-progress", destinationSession: "dev-web@red", ...o })] } })[0].issues[0]?.stage;
  assert.deepEqual([at(240), at(48)], ["building", "building"]);
  assert.equal(at(0.5), "done"); // from before the merge: its last steps
  assert.equal(at(240, { state: "blocked", blockedOn: "dev-api: schema" }), "building");
});

test("a caveat in brackets, a question or a request isn't a READY", () => {
  for (const s of ["AB-1 READY: web#7 at abc1234 (do not merge: loses data)", "AB-1 READY: web#7 at abc1234 (not ready until QA passes)", "AB-1: web 7 READY @abc1234 (after api 3 merges)", "AB-1: web 7 READY @abc1234 (merge after 5, then retarget to main)",
    "AB-1: is web#7 READY at abc1234?", "AB-1: confirm web#7 READY at abc1234", "AB-1: rejected web#7 READY at abc1234", "AB-1: web 7 READY @abc1234 after the migration lands", "AB-1: web 7 READY @abc1234 assuming QA passes", "AB-1 READY? web#7 at abc1234"])
    assert.equal(says(s), null, s);
  for (const s of ["AB-1 READY: web#7 at abc1234, withdrawal limits enforced", "AB-1 READY: web#7 at abc1234, revoked tokens return 401", "AB-1: web 7 READY @abc1234 (never signs anyone out)"])
    assert.equal(says(s), "ready", s);
  assert.equal(says("AB-1: withdrawal limits QA passed", "", pr(), [before]), "ready");
});

test("only this issue's own merge is no blocker, and only before it", () => {
  const c = (blockedOn, prs = [pr()]) => only({ prs, queue: { red: [item("AB-1 READY: web 7 at abc1234", { tsCreated: hoursAgo(5) }), item("AB-1: release", { state: "blocked", blockedOn })] } });
  for (const on of ["external:web#7-merge", "web#7 merge", "external:merge of AB-1", "merge of web#7; then deploy"]) assert.equal(c(on).stage, "ready", on);
  for (const on of ["external:merge of AB-5", "release of the payments service", "external:web#9-merge"]) assert.deepEqual([c(on).stage, c(on).blockers.length], ["review", 1], on);
  assert.equal(c("external:merge", []).blockers.length, 1);
  assert.equal(c("external:deploy approval from ops", [pr({ state: "merged", mergedAt: hoursAgo(3) })]).blockers.length, 1);
});

test("a note to the lead or a question for the boss doesn't reopen a merged issue", () => {
  const c = (o) => only({ prs: [pr({ state: "merged", mergedAt: hoursAgo(5) })], queue: { red: [item("AB-1: rotate the key", { state: "pending", ...o })] } });
  assert.equal(c({}).stage, "done"); // to pm-lead
  const asked = c({ destinationSession: "human-sam@kernel" });
  assert.deepEqual([asked.stage, asked.waits.map((w) => w.text)], ["done", ["rotate the key"]]);
  assert.equal(c({ destinationSession: "dev-web@red" }).stage, "building");
});

test("checks that gave no result aren't a pass", () => {
  assert.equal(checksOf([{ conclusion: "STALE" }]), "pending");
  assert.equal(checksOf([{ conclusion: "SKIPPED" }, { conclusion: "NEUTRAL" }]), null);
  assert.equal(checksOf([{ conclusion: "SUCCESS" }, { conclusion: "SKIPPED" }]), "passing");
});

test("READY with a hyphen, a condition before it or a hold after it isn't one", () => {
  for (const s of ["AB-1 NOT-READY: web 7 at abc1234", "AB-1 REVIEW-READY: web 7 at abc1234", "AB-1: once api 3 merges, web 7 READY at abc1234", "AB-1: if QA passes, READY: web 7 at abc1234", "AB-1: pending design sign-off, web 7 READY @abc1234",
    "AB-1 READY: web 7 at abc1234. Hold the merge", "AB-1 READY: web 7 at abc1234. Merge only after api 3", "AB-1 READY: web 7 at abc1234; needs QA first", "AB-1 READY: web 7 at abc1234\nBlocked on legal"])
    assert.equal(says(s, "", pr(), s.includes("Hold") ? [before] : []), null, s);
  assert.equal(says("AB-1 - READY: web 7 at abc1234. Decision before merge: wording"), "ready");
});

test("a READY report that was denied or canceled is no report", () => {
  const c = (o) => only({ prs: [pr()], queue: { red: [item("AB-1 READY: web 7 at abc1234", o)] } }).stage;
  assert.deepEqual([c({ state: "denied" }), c({ state: "canceled" }), c({ closureReason: "canceled" }), c({ state: "pending" })], ["review", "review", "review", "ready"]);
});

test("the commit in the summary is the one that counts", () => {
  assert.equal(says("AB-1 READY: web 7 at 9999aaa", "pushed since: abc1234 not reviewed by anyone"), "changed");
  assert.equal(says("AB-1: api 3 @fff0001 + web 7 READY", "web at abc1234"), "ready");
});

test("a boss's name that starts a seat's name isn't the boss", () => {
  const c = (boss, blockedOn) => only({ boss, prs: [pr()], queue: { red: [item("AB-1: x", { state: "blocked", blockedOn })] } });
  assert.deepEqual([c("Dev", "dev-api: the migration is broken").blockers.length, c("Dev", "Dev: pick").waits.length, c("Sam", "human-readable names: dev-api").blockers.length], [1, 1, 1]);
  assert.equal(only({ boss: "PM", queue: { red: [item("AB-1: x", { state: "pending" })] } }).waits.length, 0);
});

test("an item without a summary goes by its text's first line", () => {
  const c = only({ prs: [pr()], queue: { red: [item("", { state: "blocked", blockedOn: "Sam: pick a header", body: "\n# AB-1: two questions\nmore" })] } });
  assert.deepEqual([c.waits.length, c.latest.summary], [1, "AB-1: two questions"]);
});

test("a short project pattern isn't read into branch names, and #12 links to issue 12", () => {
  const t = { ...team(), issues: "[A-Z]{2,3}-\\d+" };
  assert.deepEqual(deriveBoard({ teams: [t], queue: {}, prs: [], boss: "Sam", now: NOW, branches: { red: [{ seat: "dev-web", repo: "acme/web", branch: "fix-2-columns" }] } })[0].issues, []);
  const gh = { ...team(), issues: "#\\d+", url: "https://git.example/issues/{key}" };
  assert.equal(deriveBoard({ teams: [gh], queue: { red: [item("#12: fix")] }, prs: [], branches: {}, boss: "Sam", now: NOW })[0].issues[0].url, "https://git.example/issues/12");
});

// A team with no issue tracker: its cards are its pull requests.
const [prTeam] = parseConfig({ teams: { red: { repos: ["acme/my-web", "acme/my-api"] } } });
const webPr = (o = {}) => pr({ repo: "acme/my-web", title: "Add export", branch: "feat/export", base: "main", ...o });
const apiPr = (o = {}) => webPr({ repo: "acme/my-api", number: 3, url: "https://github.com/acme/my-api/pull/3", title: "Export endpoint", branch: "feat/export-api", head: "fff0001" + "0".repeat(33), ...o });
const prBoard = (o) => board({ teams: [prTeam], ...o })[0];
const stages = (o) => Object.fromEntries(prBoard(o).issues.map((c) => [c.key, c.stage]));

test("without issue keys, a team's pull requests are its cards", () => {
  const { issues: [c] } = prBoard({ queue: { red: [item("web#7: add an export")] }, prs: [webPr()] });
  assert.deepEqual([c.key, c.title, c.url, c.stage], ["my-web#7", "Add export", webPr().url, "review"]);
});

test("a PR is named by its repo or the last part of it, and in lists", () => {
  const named = (s) => prBoard({ queue: { red: [item(s)] }, prs: [webPr(), webPr({ number: 8, url: "w8", branch: "b8" }), apiPr()] }).issues.map((c) => c.key).sort();
  assert.deepEqual(named("Review my-web#7 (small)"), ["my-web#7"]);
  assert.deepEqual(named("Both READY: my-web#7, #8 and api#3"), ["my-api#3", "my-web#7", "my-web#8"]);
  assert.deepEqual(named("web#7/8 merged"), ["my-web#7", "my-web#8"]);
  assert.deepEqual(named("web#7 (abc1234) + #8 (fff0001) up"), ["my-web#7", "my-web#8"]);
  assert.deepEqual(named("web#7, 3 checks left"), ["my-web#7"]);
  assert.deepEqual(named("web#7 at abc1234 handles the 409 from api#3"), ["my-web#7"]);
  assert.deepEqual(named("List skipped rows (after api#3)"), []);
  assert.deepEqual(named("After api#3: web#7 goes"), ["my-web#7"]);
  assert.deepEqual(named("other-web#7: not ours"), []);
  assert.deepEqual(named("web#70: no such PR"), []);
});

test("both reviewers READY, with the commit in brackets, is a report", () => {
  const stage = (...s) => stages({ queue: { red: s.map((x, i) => item(x, { tsCreated: hoursAgo(9 - i) })) }, prs: [webPr(), webPr({ number: 8, url: "w8", branch: "b8", head: "eee0001" + "0".repeat(33) })] })["my-web#7"];
  assert.equal(stage("web#7 BOTH READY (abc1234); merge before #8"), "ready");
  assert.equal(stage("my-web#7 both reviewers READY at abc1234"), "ready");
  assert.equal(stage("Both READY: web#7 (abc1234), web#8 (eee0001)"), "ready");
  assert.equal(stage("web#7 BOTH READY (9999aaa)"), "review");
  assert.equal(stage("web#7 review-rev READY at abc1234"), "review");
  assert.equal(stage("web#7 BOTH READY (abc1234), after the API release"), "review");
  assert.equal(stage("web#7 not both READY (abc1234)"), "review");
  assert.equal(stage("web#7 BOTH READY (abc1234)", "web#7 at abc1234: Fix first, it loses data"), "review");
  assert.equal(stage("web#7 BOTH READY (abc1234)", "web#8: codex says Fix first"), "ready");
  assert.equal(stage("web#7 BOTH READY (abc1234); #8 has a codex Fix first"), "ready");
  assert.equal(stage("web#7 both READY at abc1234; merges after api#3/#4 release"), "review");
});

test("only the PRs a team works on are cards; the other open ones are counted", () => {
  const seat = { seat: "dev-web", repo: "acme/my-web", branch: "b9", head: HEAD, committedAt: hoursAgo(300), unmerged: true };
  const t = prBoard({ branches: { red: [seat] },
    queue: { red: [item("web#7: go", { tsCreated: hoursAgo(500), tsUpdated: hoursAgo(500) }), item("web#8: go", { state: "blocked", blockedOn: "the design", tsCreated: hoursAgo(500), tsUpdated: hoursAgo(500) })] },
    prs: [webPr(), webPr({ number: 8, url: "w8", branch: "b8" }), webPr({ number: 9, url: "w9", branch: "b9" }), webPr({ number: 10, url: "w10", branch: "deps/x" }), webPr({ number: 11, url: "w11", branch: "deps/y", state: "closed" })] });
  assert.deepEqual([t.issues.map((c) => c.key).sort(), t.notShown], [["my-web#8", "my-web#9"], 2]);
});

test("a draft, or a branch with no PR, is being built", () => {
  const seat = (o) => ({ seat: "dev-web", repo: "acme/my-web", branch: "fix/login", head: HEAD, committedAt: hoursAgo(1), unmerged: true, ...o });
  assert.deepEqual(stages({ queue: { red: [item("web#7: go")] }, prs: [webPr({ draft: true })] }), { "my-web#7": "building" });
  assert.deepEqual(stages({ branches: { red: [seat(), seat({ seat: "dev-api", repo: "acme/my-api" })] } }), { "fix/login": "building" });
  assert.deepEqual(stages({ branches: { red: [seat({ branch: "main" }), seat({ unmerged: false })] } }), {});
  const gone = webPr({ branch: "fix/login", state: "merged", mergedAt: hoursAgo(0.5) });
  assert.deepEqual(stages({ branches: { red: [seat()] }, prs: [gone] }), { "my-web#7": "done" });
  assert.deepEqual(stages({ branches: { red: [seat()] }, prs: [{ ...gone, mergedAt: hoursAgo(24 * 9) }].map((p) => ({ ...p, head: HEAD })) , }), { "fix/login": "building" });
  assert.deepEqual(stages({ branches: { red: [seat({ committedAt: hoursAgo(24 * 10) })] }, prs: [{ ...gone, mergedAt: hoursAgo(24 * 9) }] }), {});
  assert.deepEqual(stages({ branches: { red: [seat({ branch: "develop" })] } }), {});
});

test("a merged PR stays merged, whatever is said about it later; a closed one is gone", () => {
  const later = [item("web#7: check it live", { state: "pending", destinationSession: "dev-web@red", tsCreated: hoursAgo(0.1) })];
  const at = (h) => stages({ queue: { red: later }, prs: [webPr({ state: "merged", mergedAt: hoursAgo(h) })] });
  assert.deepEqual([at(2), at(24 * 9)], [{ "my-web#7": "done" }, {}]);
  assert.deepEqual(stages({ queue: { red: later }, prs: [webPr({ state: "closed" })] }), {});
});

test("a PR stacked on another open one waits for it", () => {
  const ready = [item("web#8 READY at eee0001"), item("web#7: go")], top = webPr({ number: 8, url: "w8", branch: "b8", base: "feat/export", head: "eee0001" + "0".repeat(33) });
  const c = (below) => prBoard({ queue: { red: ready }, prs: [top, below] }).issues.find((x) => x.key === "my-web#8");
  assert.deepEqual([c(webPr()).stage, c(webPr()).blockers.map((b) => b.text)], ["review", ["stacked on my-web#7, which isn't merged"]]);
  // Both PRs of one issue: they merge together.
  const one = only({ queue: { red: [item("AB-1 READY: web 7 at abc1234, web 8 at eee0001")] }, prs: [pr({ base: "main" }), pr({ number: 8, url: "w8", base: "AB-1", branch: "AB-1-b", head: "eee0001" + "0".repeat(33) })] });
  assert.deepEqual([one.stage, one.blockers], ["ready", []]);
});

test("a wait that only names the boss is told by its item", () => {
  const c = only({ queue: { red: [item("AB-1: three billing checks before the release", { state: "blocked", blockedOn: "external:sam-decision" })] }, prs: [pr()] });
  assert.deepEqual(c.waits.map((w) => w.text), ["three billing checks before the release"]);
});

test("a team with issues and one without can share a repo", () => {
  const out = board({ teams: [team(), { ...prTeam, rig: "blue", repos: ["acme/web"], issues: parseConfig({ teams: { x: { repos: ["acme/web"] } } })[0].issues }], prs: [pr()],
    queue: { red: [item("AB-1: go")], blue: [item("web#7: look", { destinationSession: "pm-lead@blue" })] } });
  assert.deepEqual(out.map((t) => [t.rig, t.issues.map((c) => [c.key, ...c.also])]), [["red", [["AB-1"]]], ["blue", [["web#7"]]]]);
});

test("a team needs issue keys or repos, and repo names that tell its PRs apart", () => {
  assert.throws(() => parseConfig({ teams: { red: {} } }), /red needs "issues".* or "repos"/);
  assert.throws(() => parseConfig({ teams: { red: { issues: 5, repos: ["a/web"] } } }), /red/);
  assert.throws(() => parseConfig({ teams: { red: { repos: ["a/web"] }, blue: { repos: ["b/web"] } } }), /both.*web/);
});

// READY at first, then `later`: what the lead's newest word leaves.
const after = (first, later, { prs, body = "", key = "my-web#7", teams = [prTeam] }) => board({ teams, prs, queue: { red: [item(first, { tsCreated: hoursAgo(3), tsUpdated: hoursAgo(3) }), item(later, { body })] } })[0].issues.find((c) => c.key === key)?.stage;

test("a number in a 'not READY' isn't another PR unless it is one", () => {
  const issue = (later, teams = [team()], key = "AB-1") => after(`${key} READY: web 7 at abc1234`, later, { key, teams, prs: [pr({ title: `${key}: x`, branch: "x" })] });
  assert.equal(issue("AB-1: PR #7 is not READY, it loses data"), "review");
  assert.equal(issue("AB-1 not READY: finding #3 is still open"), "review");
  assert.equal(issue("AB-1: do not merge #7 yet"), "review");
  assert.equal(issue("#12 not READY, it loses data", [{ ...team(), issues: "#\\d+" }], "#12"), "review");
  const other = webPr({ number: 3, url: "w3", branch: "b3" }), prs = [webPr(), other, webPr({ number: 8, url: "w8", branch: "b8", head: "eee0001" + "0".repeat(33) })];
  assert.equal(after("web#7 BOTH READY (abc1234)", "web#7: codex found a crash; not READY until #3 lands", { prs }), "review");
  const both = (key) => after("Both READY: web#7 (abc1234), web#8 (eee0001)", "web#7, #8: #7 READY at abc1234; #8 not READY, loses data", { prs, key });
  assert.deepEqual([both("my-web#7"), both("my-web#8")], ["ready", "review"]);
});

test("however the PR is written, the lead's 'Fix first' reaches it", () => {
  const then = (later, body) => after("web#7 BOTH READY (abc1234)", later, { prs: [webPr()], body });
  for (const s of ["Fix first - my-web 7", "web 7 fix first — delete the wait window", "my-web #7: not READY", "Fix first on web#7: it loses data", "web PR 7: Fix first"]) assert.equal(then(s), "review", s);
  assert.equal(then("web#7 codex verdict", "web#7 at abc1234: Fix first, it loses data"), "review");
  assert.equal(then("web#7 BOTH READY (abc1234)", "Codex said Fix first on web#7 at 1111aaa; that is in."), "ready");
  assert.equal(then("web#7 BOTH READY (abc1234); both Fix first points closed"), "ready");
  assert.equal(then("web#7 BOTH READY (abc1234); codex still says Fix first"), "review");
});

test("an item is about the PR it decides on, not the one it waits for", () => {
  const named = (s) => prBoard({ queue: { red: [item(s)] }, prs: [webPr(), webPr({ number: 8, url: "w8", branch: "b8" }), apiPr()] }).issues.map((c) => c.key).sort();
  assert.deepEqual(named("Decision on web#7, not api#3: keep v1?"), ["my-web#7"]);
  assert.deepEqual(named("Blocked on web#7: needs the token"), ["my-web#7"]);
  assert.deepEqual(named("Stacked on web#7: api#3"), ["my-api#3"]);
  assert.deepEqual(named("After web#7 and api#3: web#8 goes"), ["my-web#8"]);
  assert.deepEqual(named("web#7 at abc1234, web#8 at eee0001: both up"), ["my-web#7", "my-web#8"]);
  assert.deepEqual(named("Sweep web#7..9: rebase"), []);
  assert.deepEqual(named("web 7: waiting for a decision"), ["my-web#7"]);
});

test("a PR on the branch of one that closed, or merged, has to move first", () => {
  const top = webPr({ number: 8, url: "w8", branch: "b8", base: "feat/export", head: "eee0001" + "0".repeat(33) });
  const c = (below, o) => prBoard({ queue: { red: [item("web#8 READY at eee0001")] }, prs: [{ ...top, ...o }, below] }).issues.find((x) => x.key === "my-web#8");
  assert.deepEqual([c(webPr({ state: "closed" })).stage, c(webPr({ state: "closed" })).blockers.map((b) => b.text)], ["review", ["still goes into my-web#7's branch, and that PR is closed"]]);
  assert.equal(c(webPr({ state: "merged", mergedAt: hoursAgo(1) })).stage, "review");
  assert.equal(c(webPr({ state: "merged", mergedAt: hoursAgo(1) }), { base: "main" }).stage, "ready");
});

test("a release PR, or one from a fork's main, doesn't hold the others back", () => {
  const stage = (base, o) => only({ queue: { red: [item("AB-1 READY: web 7 at abc1234")] }, prs: [pr({ base }), pr({ number: 50, url: "w50", title: "Release", branch: base, base: "main", ...o })] }).stage;
  assert.deepEqual([stage("develop"), stage("main", { fork: true }), stage("trunk-like", { fork: true }), stage("feat/x")], ["ready", "ready", "ready", "review"]);
});

test("teams don't share a branch's card", () => {
  const seat = (o) => ({ repo: "acme/my-web", branch: "fix/login", head: HEAD, committedAt: hoursAgo(1), unmerged: true, ...o });
  const blue = parseConfig({ teams: { blue: { repos: ["acme/other"] } } })[0];
  const out = board({ teams: [prTeam, blue, team("green")], prs: [pr()], branches: { red: [seat({ seat: "dev-web" }), seat({ seat: "dev-2", branch: "AB-1" })], blue: [seat({ seat: "dev", repo: "acme/other" })] } });
  assert.deepEqual(out.map((t) => [t.rig, t.issues.map((c) => [c.key, c.seats]).sort()]), [["red", [["AB-1", ["dev-2"]], ["fix/login", ["dev-web"]]]], ["blue", [["fix/login", ["dev"]]]], ["green", []], [null, [["AB-1", []]]]]);
});

test("every open PR of a seat's branch is a card, and another team's aren't 'not worked on'", () => {
  const seat = { seat: "dev-web", repo: "acme/my-web", branch: "feat/export", head: HEAD, committedAt: hoursAgo(1), unmerged: true };
  assert.deepEqual(Object.keys(stages({ branches: { red: [seat] }, prs: [webPr(), webPr({ number: 8, url: "w8", base: "v1" })] })).sort(), ["my-web#7", "my-web#8"]);
  const out = board({ teams: [prTeam, { ...team("green"), repos: ["acme/my-web"] }], queue: { green: [item("AB-1: go")] }, prs: [webPr({ title: "AB-1: x" })] });
  assert.equal(out[0].notShown, 0);
});

test("the lead's word on a PR counts wherever the summary names it", () => {
  const prs = [webPr(), webPr({ number: 8, url: "w8", branch: "b8", head: "eee0001" + "0".repeat(33) }), apiPr()];
  const eight = (later, body) => after("web#8 BOTH READY (eee0001)", later, { prs, body, key: "my-web#8" });
  for (const s of ["web#7 BOTH READY (abc1234); #8 has a codex Fix first", "web#7 both READY; web#8 is also Fix first (hold it)", "web#7 BOTH READY (abc1234); web#8 not READY, it loses data"]) assert.equal(eight(s), "review", s);
  for (const s of ["web#7 BOTH READY (abc1234); merge before #8", "web#7 not READY until #8 lands", "web#7: Fix first; nothing on #8"]) assert.equal(eight(s), "ready", s);
  // It is still only filed under the PR it starts with.
  assert.equal(prBoard({ queue: { red: [item("web#8: go"), item("web#7: wait; #8 is fine", { state: "blocked", blockedOn: "the token" })] }, prs }).issues.find((c) => c.key === "my-web#8").blockers.length, 0);
});

test("a list may give each PR's commit bare, or a remark in brackets", () => {
  const prs = [webPr(), webPr({ number: 8, url: "w8", branch: "b8", head: "eee0001" + "0".repeat(33) }), apiPr()];
  assert.equal(after("api#3 READY at fff0001", "web#7 abc1234 + api#3 fff0001 not READY", { prs, key: "my-api#3" }), "review");
  assert.deepEqual(stages({ queue: { red: [item("web#7 abc1234 and #8 eee0001 BOTH READY")] }, prs: prs.slice(0, 2) }), { "my-web#7": "ready", "my-web#8": "ready" });
  assert.deepEqual(Object.keys(stages({ queue: { red: [item("Queue: web 7 + api 3 (landing page), then web 8")] }, prs })).length, 3);
});

test("'Fix first' is over only when the finding itself is", () => {
  const then = (later, body) => after("web#7 BOTH READY (abc1234)", later, { prs: [webPr()], body });
  for (const s of ["a closed account still signs in", "on the closed-account path", "2 of 3 fixed", "double tap is not answered"]) assert.equal(then(`web#7: codex Fix first, ${s}`), "review", s);
  assert.equal(then("web#7: codex's Fix first is being fixed"), "review");
  for (const s of ["Fix-first from codex", "needs changes, loses data", "codex requests changes", "on hold", "hold the merge"]) assert.equal(then(`web#7: ${s}`), "review", s);
  for (const s of ["both Fix first points closed", "codex's Fix first is fixed", "closed the Fix first"]) assert.equal(then(`web#7 BOTH READY (abc1234); ${s}`), "ready", s);
  for (const b of ["my-web PR 7 is not READY, loses data", "PR 7: Fix first", "https://github.com/acme/my-web/pull/7: Fix first", "Fix first.\n1. loses data", "# Verdict: Fix first"]) assert.equal(then("web#7: codex verdict", b), "review", b);
});

test("a condition anywhere in a report's brackets holds it", () => {
  const stage = (s) => stages({ queue: { red: [item(s)] }, prs: [webPr()] })["my-web#7"];
  for (const s of ["web#7 BOTH READY (abc1234, after api#3)", "web#7 BOTH READY (abc1234; merge after api#3)", "web#7 READY at abc1234 (merge after api#3)"]) assert.equal(stage(s), "review", s);
  for (const s of ["web#7 BOTH READY (abc1234, CI green)", "web#7 READY at abc1234 (merge before #8)"]) assert.equal(stage(s), "ready", s);
});

test("a PR into a shared branch isn't held by that branch's old release PR", () => {
  for (const base of ["qa", "stage", "release-2.0"]) assert.equal(only({ queue: { red: [item("AB-1 READY: web 7 at abc1234")] }, prs: [pr({ base }), pr({ number: 5, url: "w5", title: "Promote", branch: base, base: "main", state: "merged", mergedAt: hoursAgo(50) })] }).stage, "ready", base);
});

test("a report's condition holds it, in its text too, and so does a later hold", () => {
  const prs = [webPr(), webPr({ number: 8, url: "w8", branch: "b8" }), apiPr()];
  const report = (s, body) => stages({ queue: { red: [item(s, { body })] }, prs })["my-web#7"];
  for (const b of ["Merges only after api#3 is released.", "**Merge:** only after api#3 is released.", "Release order: after a release of the API.", "Do not merge yet.", "Hold #7."]) assert.equal(report("web#7 both READY at abc1234", b), "review", b);
  for (const b of ["Don't merge web#8 either.", "Merge it before api#3.", "Tested after a clean install."]) assert.equal(report("web#7 both READY at abc1234", b), "ready", b);
  for (const s of ["ships after api#3", "release after api#3", "goes after api#3", "merge api#3 first", "held for the design"]) assert.equal(report(`web#7 both READY at abc1234; ${s}`), "review", s);
  for (const s of ["merge web#7 first", "merge it first", "after the merge, check the logs"]) assert.equal(report(`web#7 both READY at abc1234; ${s}`), "ready", s);
  const then = (later) => after("web#7 BOTH READY (abc1234)", later, { prs });
  for (const s of ["web#7: hold", "Hold web#7: it loses data", "web#7: hold until the release", "Follow-ups queued; web#7 held for dev-web", "holding web#7 and api#3", "web#7: merge only after api#3", "web#7: wait for api#3", "web#7: changes requested"]) assert.equal(then(s), "review", s);
  for (const s of ["web#7: approved, merging", "web#7: waiting for Sam's merge", "holding api#3 and web#8", "web#7: headers hold their place now"]) assert.equal(then(s), "ready", s);
});

test("the order of one issue's own PRs is no reason to wait", () => {
  const one = (s) => only({ queue: { red: [item(s)] }, prs: [pr(), pr({ repo: "acme/api", number: 3, url: "a3", branch: "AB-1-api", head: "fff0001" + "0".repeat(33) })] }).stage;
  assert.equal(one("AB-1 READY: web 7 at abc1234, api 3 at fff0001; merge api 3 first"), "ready");
  assert.equal(one("AB-1 READY: web 7 at abc1234, api 3 at fff0001; merge api 9 first"), "review");
});

test("a ready card says what the lead said last", () => {
  const c = prBoard({ queue: { red: [item("web#7 BOTH READY (abc1234), Sam to pick the wording"), item("web#7: a dev's note", { sourceSession: "dev-web@red", destinationSession: "orch-lead@red", tsUpdated: hoursAgo(0.1) })] }, prs: [webPr()] }).issues[0];
  assert.deepEqual([c.stage, c.said], ["ready", "BOTH READY (abc1234), Sam to pick the wording"]);
});

test("a branch that merged more than once is a shared one", () => {
  const stage = (base, ...merged) => only({ queue: { red: [item("AB-1 READY: web 7 at abc1234")] }, prs: [pr({ base }), ...merged.map((n) => pr({ number: n, url: "w" + n, title: "Promote", branch: base, base: "main", state: "merged", mergedAt: hoursAgo(n) }))] }).stage;
  assert.deepEqual([stage("release", 5), stage("v2", 5), stage("preprod", 5), stage("epic/checkout", 5, 6), stage("epic/checkout", 5)], ["ready", "ready", "ready", "ready", "review"]);
});

test("a team with one repo can leave its name out", () => {
  const t = parseConfig({ teams: { red: { repos: ["acme/my-web"] } } });
  const at = (s) => board({ teams: t, queue: { red: [item(s)] }, prs: [webPr(), webPr({ number: 8, url: "w8", branch: "b8" })] })[0].issues.map((c) => [c.key, c.stage]);
  assert.deepEqual(at("#7 READY at abc1234"), [["my-web#7", "ready"]]);
  assert.deepEqual(at("PR 7 READY at abc1234"), [["my-web#7", "ready"]]);
  assert.deepEqual(at("PRs #7, #8 are up").sort(), [["my-web#7", "review"], ["my-web#8", "review"]]);
  assert.deepEqual(stages({ queue: { red: [item("#7 READY at abc1234")] }, prs: [webPr()] }), {}); // two repos: whose 7?
});

test("a ready card also shows what the lead said of the PR in a later message about others", () => {
  const ready = item("web#7 BOTH READY (abc1234)", { tsCreated: hoursAgo(3), tsUpdated: hoursAgo(3) });
  const then = (...later) => prBoard({ queue: { red: [ready, ...later] }, prs: [webPr(), apiPr({ state: "merged", mergedAt: hoursAgo(1) })] }).issues.find((c) => c.key === "my-web#7");
  assert.equal(then().then, null);
  assert.equal(then(item("Merged api#3; web#7 needs CI")).then, "Merged api#3; web#7 needs CI");
  const c = then(item("Merged api#3", { body: "# Merged\n\nAll fine. The client PRs (my-web#5/#7) merge after Sam publishes that release. Then rest." }));
  assert.deepEqual([c.stage, c.said, c.then], ["ready", "BOTH READY (abc1234)", "The client PRs (my-web#5/#7) merge after Sam publishes that release."]);
  assert.equal(then(item("Merged api#3; web#7 is odd", { sourceSession: "dev-web@red", destinationSession: "orch-lead@red" })).then, null);
  assert.equal(then(item("api#3 went out", { body: "web#7 is next", tsCreated: hoursAgo(5) })).then, null);
});

test("bare numbers go on a list of PRs, but aren't any count", () => {
  const named = (s) => prBoard({ queue: { red: [item(s)] }, prs: [webPr(), webPr({ number: 8, url: "w8", branch: "b8" }), webPr({ number: 9, url: "w9", branch: "b9" }), apiPr()] }).issues.map((c) => c.key).sort();
  assert.deepEqual(named("Queue: api 3 (landing page), then web 7, 8, 9. All green"), ["my-api#3", "my-web#7", "my-web#8", "my-web#9"]);
  assert.deepEqual(named("Are the old my-web PRs 7, 8 still live?"), ["my-web#7", "my-web#8"]);
  assert.deepEqual(named("Old web PRs: #7 and #8 can close"), ["my-web#7", "my-web#8"]);
  assert.deepEqual(named("web#7, 8 checks left"), ["my-web#7"]);
});

test("a condition the lead gave stays on a ready card", () => {
  const ready = (body) => item("web#7 BOTH READY (abc1234)", { body, tsCreated: hoursAgo(9), tsUpdated: hoursAgo(9) });
  const then = (body, ...later) => prBoard({ queue: { red: [ready(body), ...later.map(([s, b], n) => item(s, { body: b, tsCreated: hoursAgo(8 - n), tsUpdated: hoursAgo(8 - n) }))] }, prs: [webPr(), webPr({ number: 6, url: "w6", branch: "b6" }), apiPr()] }).issues.find((c) => c.key === "my-web#7");
  // in the report's own text
  assert.deepEqual([then("Green. It ships with my-api#3, which is Fix first. Hold #3.").stage, then("Green. It ships with my-api#3, which is Fix first. Hold #3.").then], ["ready", "It ships with my-api#3, which is Fix first."]);
  assert.equal(then("Green. my-web#7 goes together with my-api#3.").then, "my-web#7 goes together with my-api#3.");
  assert.equal(then("Green. my-web#6 ships with my-api#3.").then, null);
  // a neutral word later doesn't replace it, and is shown too
  const c = then("", ["Merged api#3", "my-web#7 merges after Sam publishes that release."], ["Merged api#3 too", "my-web#7 is fine as it is."]);
  assert.equal(c.then, "my-web#7 merges after Sam publishes that release. … my-web#7 is fine as it is.");
  assert.equal(then("", ["Merged api#3", "my-web#7 merges after that."], ["web#7: thanks, noted", ""]).then, "my-web#7 merges after that.");
  // a list of bare numbers
  assert.equal(then("", ["api#3 merged", "web PRs 6, 7 merge after the release."]).then, "web PRs 6, 7 merge after the release.");
  assert.equal(then("", ["Order for the web side of this release, as agreed: web 6, 7 not READY", ""]).stage, "review");
});

test("a remark inside a list of pull requests doesn't end it", () => {
  const keys = prBoard({ queue: { red: [item("Old web PRs: #7 and #8 superseded (suggest closing), #9 (push) held for Sam", { state: "blocked", blockedOn: "external:sam" })] }, prs: [7, 8, 9].map((n) => webPr({ number: n, url: "w" + n, branch: "b" + n })) }).issues.filter((c) => c.waits.length).map((c) => c.key).sort();
  assert.deepEqual(keys, ["my-web#7", "my-web#8", "my-web#9"]);
});

test("a ready card shows its report's own caveats, however the other pull request is written", () => {
  const then = (body, o = {}) => prBoard({ queue: { red: [item("web#7 BOTH READY (abc1234)", { body, ...o })] }, prs: [webPr(), webPr({ number: 6, url: "w6", branch: "b6" }), apiPr()] }).issues.find((c) => c.key === "my-web#7").then;
  for (const s of ["web#7 ships with #6, which has open points.", "It ships with #6, which has open points.", "| my-web#7 | abc1234 | the wording still needs Sam |", "web#7: its last commit is optional, Sam's keep or drop.", "Stacked on #6, no CI until it moves to main."]) assert.equal(then("All green.\n" + s), s);
  for (const s of ["web#7 is at abc1234, CI green.", "my-web#6 needs a rebase.", "web#7 needs no change."]) assert.equal(then("All green.\n" + s), null, s);
  // Its heading says no more than the summary; what it goes out with comes first.
  assert.equal(then("# web#7 READY; api#3 is not\n\nweb#7 is optional this week. Both ship with my-api#3, which is Fix first. web#7 needs Sam. Hold #3."), "Both ship with my-api#3, which is Fix first. … web#7 needs Sam.");
  assert.match(then("Both of these, " + "with a long remark, ".repeat(20) + "wait: web#7 needs Sam."), /^Both of these/);
  const gone = prBoard({ queue: { red: [item("web#7 BOTH READY (abc1234)", { tsCreated: hoursAgo(3) }), item("api#3: x", { body: "web#7 merges after api#3", state: "canceled" })] }, prs: [webPr(), apiPr()] });
  assert.equal(gone.issues.find((c) => c.key === "my-web#7").then, null);
});

test("lists of pull requests in a team with one repo", () => {
  const t = parseConfig({ teams: { red: { repos: ["acme/my-web"] } } });
  const waits = (s) => board({ teams: t, queue: { red: [item(s, { state: "blocked", blockedOn: "external:sam" })] }, prs: [7, 8, 9].map((n) => webPr({ number: n, url: "w" + n, branch: "b" + n })) })[0].issues.filter((c) => c.waits.length).map((c) => c.key).sort();
  for (const s of ["Old web PRs: #7 and #8 superseded (suggest closing), #9 (push) held for Sam", "Old PRs: 7, 8, 9 held for Sam", "PRs 7, 8, 9 are for Sam"]) assert.deepEqual(waits(s), ["my-web#7", "my-web#8", "my-web#9"], s);
});

test("which of the lead's sentences a ready card shows", () => {
  const at = (n, s, body = "") => item(s, { body, tsCreated: hoursAgo(n), tsUpdated: hoursAgo(n) });
  const card = (...items) => prBoard({ queue: { red: items }, prs: [webPr(), webPr({ number: 6, url: "w6", branch: "b6" }), apiPr()] }).issues.find((c) => c.key === "my-web#7");
  const READY = "web#7 BOTH READY (abc1234)";
  // a bare number is the repo's the message is about
  assert.equal(card(at(4, READY, "CI green.\n#7 still needs Sam's wording.")).then, "#7 still needs Sam's wording.");
  assert.equal(card(at(4, READY), at(2, "web#7 accepted, thanks", "#7 doesn't ship until Sam has checked it.")).then, "#7 doesn't ship until Sam has checked it.");
  // what waits for the boss outlives the report, other conditions don't
  assert.equal(card(at(5, "Merged api#3", "web#7 doesn't ship until Sam has checked it."), at(4, READY)).then, "web#7 doesn't ship until Sam has checked it.");
  assert.equal(card(at(5, "Merged api#3", "web#7 needs a rebase."), at(4, READY)).then, null);
  // the report's title, once something newer is the last word
  assert.deepEqual([card(at(4, READY + ", stacked on #6"), at(2, "web#7: verdict posted")).said, card(at(4, READY + ", stacked on #6"), at(2, "web#7: verdict posted")).then], ["verdict posted", READY + ", stacked on #6"]);
  // headings but the first
  assert.equal(card(at(4, READY), at(2, "Merged api#3; the rest", "# State\n\n## web#7: READY, merge after api#3\n\nLabels only.")).then, "## web#7: READY, merge after api#3");
  // a passing remark doesn't push out the condition
  assert.equal(card(at(4, READY), at(3, "Merged api#3", "web#7 merges after Sam publishes that."), at(2, "Merged more", "Not touched today: web#7.")).then, "web#7 merges after Sam publishes that. … Not touched today: web#7.");
  const waits = prBoard({ queue: { red: [item("web PRs #7, #8 rebased on #6, need Sam; #9 is merged", { state: "blocked", blockedOn: "external:sam" })] }, prs: [6, 7, 8, 9].map((n) => webPr({ number: n, url: "w" + n, branch: "b" + n })) }).issues.filter((c) => c.waits.length).map((c) => c.key).sort();
  assert.deepEqual(waits, ["my-web#7", "my-web#8"]);
});

test("a message without a title or a text doesn't break the board", () => {
  const items = [item("web#7 BOTH READY (abc1234)", { body: null, tsCreated: hoursAgo(4) }), item(null, { body: "web#7 needs Sam.", tsCreated: hoursAgo(2) }), item(undefined, { body: undefined }), item("", { body: "" })];
  assert.equal(prBoard({ queue: { red: items }, prs: [webPr()] }).issues[0].stage, "ready");
  const own = { ...item(null, { body: "web#7 needs Sam." }) };
  assert.doesNotThrow(() => prBoard({ queue: { red: [own, item("web#7 BOTH READY (abc1234)")] }, prs: [webPr()], branches: { red: [{ seat: "dev-web", repo: "acme/my-web", branch: "b7", committedAt: hoursAgo(1) }] } }));
});

test("the lead's last message is quoted beside a caveat from the same message", () => {
  const c = prBoard({ queue: { red: [item("web#7 BOTH READY (abc1234), stacked on #6", { tsCreated: hoursAgo(5) }),
    item("api#3 merged: update web#7 with main, reviews again, back to me", { body: "web#6 keeps its base; I move it after Sam merges web#7.", tsCreated: hoursAgo(2) })] }, prs: [webPr(), apiPr()] }).issues.find((c) => c.key === "my-web#7");
  assert.match(c.then, /update web#7 with main/);
  assert.match(c.then, /after Sam merges web#7/);
});

test("a list of pull requests with only spaces between them, and a long run of spaces", () => {
  const waits = (s) => prBoard({ queue: { red: [item(s, { state: "blocked", blockedOn: "external:sam" })] }, prs: [7, 8, 9].map((n) => webPr({ number: n, url: "w" + n, branch: "b" + n })) }).issues.filter((c) => c.waits.length).length;
  assert.equal(waits("web PRs: #7 #8 #9 held for Sam"), 3);
  const began = Date.now();
  waits("web PRs: #7" + " ".repeat(16000) + "x");
  assert.ok(Date.now() - began < 400, `${Date.now() - began} ms`);
});
