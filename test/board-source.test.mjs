import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

// Stand-ins for gh and git, found first on the PATH. What they answer is in $FAKE.
const dir = mkdtempSync(join(tmpdir(), "rig-hq-test-")), bin = join(dir, "bin"), answers = join(dir, "answers.mjs");
mkdirSync(bin);
for (const cmd of ["gh", "git"]) {
  writeFileSync(join(bin, cmd), `#!${process.execPath}\nimport(process.env.FAKE).then((m) => { const [code, out] = m.${cmd}(process.argv.slice(2)); process.stdout.write(out); process.exitCode = code; });\n`);
  chmodSync(join(bin, cmd), 0o755);
}
process.env.PATH = bin + delimiter + process.env.PATH;
process.env.FAKE = answers;
const { boardReader, parseConfig } = await import("../board-source.mjs");

const HEAD = "abc1234" + "0".repeat(33), ago = (h) => new Date(Date.now() - h * 3600e3).toISOString();
const team = { rig: "red", issues: "AB-\\d+", url: null, lead: "pm-lead", repos: ["acme/web"], jira: false };
const pr = (o) => ({ number: 7, url: "u7", title: "AB-1: Add export", headRefName: "AB-1", headRefOid: HEAD, state: "OPEN", isDraft: false, updatedAt: ago(1), mergedAt: null, mergeable: "MERGEABLE", statusCheckRollup: [], ...o });
const item = (summary, o) => ({ qitemId: "qitem-1", summary, body: "", state: "done", sourceSession: "orch-lead@red", destinationSession: "pm-lead@red", tsCreated: ago(1), tsUpdated: ago(1), ...o });
let v = 0;
const fake = (gh, git = "() => [128, '']") => { process.env.FAKE = `${answers}?${++v}`; writeFileSync(answers, `export const gh = ${gh};\nexport const git = ${git};\n`); };
const reader = (queue, seats = []) => boardReader({ boss: "Sam", folders: () => ({ red: seats }), getJson: async (path) => {
  const id = /^\/api\/queue\/(qitem-.*)$/.exec(path)?.[1];
  return id ? queue.elsewhere?.[id] : queue.items;
} });

test("a PR with more checks than a list gives is read on its own", async () => {
  const ok = { name: "a", conclusion: "SUCCESS" }, listed = pr({ statusCheckRollup: Array.from({ length: 100 }, (_, i) => ({ ...ok, name: `c${i}` })) });
  fake(`(a) => a[1] === "checks" ? [0, '[{"bucket":"pass"},{"bucket":"fail"}]'] : [0, a.includes("open") ? ${JSON.stringify(JSON.stringify([listed]))} : "[]"]`);
  const b = await reader({ items: [item("AB-1 READY: web#7 at abc1234")] })([team]);
  assert.deepEqual([b.teams[0].issues[0].stage, b.teams[0].issues[0].prs[0].checks, b.stale], ["review", "failing", []]);
});

test("an issue that merged long ago isn't being built; GitHub is asked once", async () => {
  const node = { ...pr({ state: "MERGED", mergedAt: ago(24 * 90) }), repository: { nameWithOwner: "acme/web" } };
  fake(`(a) => a[0] === "api" ? [0, ${JSON.stringify(JSON.stringify({ data: { k0: { nodes: [node] } } }))}] : [0, "[]"]`);
  const read = reader({ items: [item("AB-1: is the export still used?")] });
  assert.deepEqual((await read([team])).teams[0].issues, []);
  fake(`(a) => a[0] === "api" ? [1, ""] : [0, "[]"]`);
  const again = await read([team]);
  assert.deepEqual([again.teams[0].issues, again.stale], [[], []]);
});

test("git not answering keeps a seat's branch and says so; a plain folder is just not a checkout", async () => {
  const git = `(a) => a[2] === "branch" ? [0, "AB-1\\n"] : a[2] === "remote" ? [0, "git@github.com:acme/web.git\\n"] : a[2] === "log" ? [0, "${ago(1)}\\n"] : [0, "1\\n"]`;
  fake(`(a) => [0, a[0] === "api" ? '{"data":{"k0":{"nodes":[]}}}' : "[]"]`, git);
  const read = reader({ items: [] }, [{ seat: "dev-web", cwd: dir }]);
  assert.deepEqual((await read([team])).teams[0].issues.map((c) => c.seats), [["dev-web"]]);
  fake(`(a) => [0, "[]"]`, `() => { process.kill(process.pid, "SIGKILL"); }`);
  const b = await read([team]);
  assert.deepEqual([b.teams[0].issues.length, b.stale.length, b.stale[0].startsWith("dev-web@red's checkout")], [1, 1, true]);
  fake(`(a) => [0, "[]"]`);
  assert.deepEqual((await read([team])).stale, []);
});

test("a blocker is followed from rig to rig", async () => {
  fake(`(a) => [0, a[0] === "api" ? '{"data":{"k0":{"nodes":[]}}}' : "[]"]`);
  const elsewhere = { "qitem-x": item("x", { qitemId: "qitem-x", state: "handed-off", successors: [{ qitemId: "qitem-y" }] }), "qitem-y": item("schema", { qitemId: "qitem-y", state: "in-progress", destinationSession: "dev-db@far" }) };
  const b = await reader({ items: [item("AB-1: web", { state: "blocked", blockedOn: "qitem-x" })], elsewhere })([team]);
  assert.deepEqual(b.teams[0].issues[0].blockers.map((x) => x.text), ["waiting on dev-db: schema"]);
});

test("a check that failed and passed again: gh knows whether it was the same one", async () => {
  const run = (conclusion, h) => ({ name: "title", workflowName: "Lint", conclusion, startedAt: ago(h) });
  const list = JSON.stringify([pr({ statusCheckRollup: [run("FAILURE", 2), run("SUCCESS", 1)] })]);
  const checks = async (buckets) => {
    fake(`(a) => a[1] === "checks" ? [0, ${JSON.stringify(JSON.stringify(buckets.map((bucket) => ({ bucket }))))}] : [0, a.includes("open") ? ${JSON.stringify(list)} : "[]"]`);
    return (await reader({ items: [item("AB-1: go")] })([team])).teams[0].issues[0].prs[0].checks;
  };
  assert.deepEqual([await checks(["pass"]), await checks(["pass", "fail"]), await checks(["pass", "pending"]), await checks(["skipping"])], ["passing", "failing", "pending", null]);
});

test("a repo's name matches whatever its capitals", async () => {
  fake(`(a) => [0, a[0] === "api" ? '{"data":{"k0":{"nodes":[]}}}' : "[]"]`, `(a) => a[2] === "branch" ? [0, "AB-1\\n"] : a[2] === "remote" ? [0, "git@github.com:Acme/Web.git\\n"] : a[2] === "log" ? [0, "${ago(1)}\\n"] : [0, "1\\n"]`);
  const b = await reader({ items: [] }, [{ seat: "dev-web", cwd: dir }])([team]);
  assert.deepEqual(b.teams[0].issues.map((c) => c.seats), [["dev-web"]]);
});

test("after the first read, only what changed is asked for", async () => {
  fake(`(a) => [0, a.includes("open") ? ${JSON.stringify(JSON.stringify([pr({})]))} : "[]"]`);
  const asked = [], ready = item("AB-1 READY: web#7 at abc1234"), back = item("AB-1 not READY: loses data", { qitemId: "qitem-2", tsCreated: ago(0), tsUpdated: ago(0) });
  const answers = [[ready], [back], new Error("too slow"), []];
  const read = boardReader({ boss: "Sam", folders: () => ({}), getJson: async (path) => { asked.push(path); const a = answers.shift(); if (a instanceof Error) throw a; return a; } });
  const stage = async () => { const b = await read([team]); return [b.teams[0].issues[0].stage, b.stale.length]; };
  assert.deepEqual([await stage(), await stage(), await stage(), await stage()], [["ready", 0], ["review", 0], ["review", 1], ["review", 0]]);
  assert.ok(!asked[0].includes("updatedSince"));
  const since = new Date(new URL(asked[1], "http://x").searchParams.get("updatedSince"));
  assert.ok(since < new Date(ready.tsUpdated) && since > new Date(ago(1.1)));
  assert.ok(new URL(asked[3], "http://x").searchParams.get("updatedSince") > since.toISOString());
});

test("until a team's queue has been read once, its board isn't guessed", async () => {
  fake(`(a) => [0, a.includes("open") ? ${JSON.stringify(JSON.stringify([pr({})]))} : "[]"]`);
  const b = await boardReader({ boss: "Sam", folders: () => ({}), getJson: async () => { throw new Error("too slow"); } })([team]);
  assert.deepEqual([b.teams, b.unsure, b.updatedAt], [[], true, null]);
});

test("one PR's checks failing to load doesn't lose the repo", async () => {
  const run = (conclusion, h) => ({ name: "title", workflowName: "Lint", conclusion, startedAt: ago(h) });
  const list = JSON.stringify([pr({ statusCheckRollup: [run("FAILURE", 2), run("SUCCESS", 1)] }), pr({ number: 8, url: "u8", title: "AB-2: other", headRefName: "AB-2" })]);
  fake(`(a) => a[1] === "checks" ? [1, ""] : [0, a.includes("open") ? ${JSON.stringify(list)} : "[]"]`);
  const b = await reader({ items: [item("AB-1 + AB-2: go")] })([team]);
  assert.deepEqual([b.teams[0].issues.map((c) => c.prs.map((p) => [p.number, p.checks])).sort(), b.stale], [[[[7, "failing"]], [[8, null]]], []]);
});

test("bare numbers can't be two trackers' keys at once", () => {
  const cfg = (b) => ({ teams: { red: { issues: "#\\d+", repos: ["acme/web"] }, blue: { issues: "#\\d+", repos: b } } });
  assert.throws(() => parseConfig(cfg(["acme/api"])), /red and blue/);
  assert.equal(parseConfig(cfg(["acme/web"])).length, 2);
});

test("adding a team, or losing gh, doesn't blank or fake the board", async () => {
  const blue = { ...team, rig: "blue", issues: "CD-\\d+" };
  fake(`(a) => [0, a.includes("open") ? ${JSON.stringify(JSON.stringify([pr({})]))} : "[]"]`);
  const read = boardReader({ boss: "Sam", folders: () => ({}), getJson: async (path) => { if (path.includes("blue")) throw new Error("too slow"); return [item("AB-1 READY: web#7 at abc1234")]; } });
  await read([team]);
  const b = await read([team, blue]);
  assert.deepEqual([b.teams[0].issues[0].stage, b.stale.length, b.unsure], ["ready", 1, true]);
  fake(`() => [1, ""]`);
  const c = await reader({ items: [item("AB-1 READY: web#7 at abc1234")] })([team]);
  assert.deepEqual([c.teams, c.updatedAt, c.stale.length > 0], [[], null, true]);
});

test("the config's spelling is put right", () => {
  const [a, b] = parseConfig({ teams: { red: { issues: "^AB-\\d+$", lead: "pm-lead@red", repos: ["acme/web"] }, blue: { issues: "AB-\\d+", repos: ["Acme/Web"] } } });
  assert.deepEqual([a.issues, a.lead, b.repos], ["AB-\\d+", "pm-lead", ["acme/web"]]);
});

test("a branch of a team without issue keys is matched to its PR, however old", async () => {
  const [t] = parseConfig({ teams: { red: { repos: ["acme/web"] } } }), old = pr({ headRefName: "feat/x", state: "MERGED", mergedAt: ago(1), baseRefName: "main" });
  const git = `(a) => a[2] === "branch" ? [0, "feat/x\\n"] : a[2] === "remote" ? [0, "git@github.com:acme/web.git\\n"] : a[2] === "log" ? [0, "${ago(5)}\\n"] : [0, "1\\n"]`;
  fake(`(a) => a[0] === "api" ? [1, "asked"] : [0, a.includes("--head") ? ${JSON.stringify(JSON.stringify([old]))} : "[]"]`, git);
  const b = await reader({ items: [] }, [{ seat: "dev-web", cwd: dir }])([t]);
  assert.deepEqual([b.teams[0].issues.map((x) => [x.key, x.stage]), b.stale], [[["web#7", "done"]], []]);
  fake(`(a) => a[0] === "api" ? [1, "asked"] : [0, "[]"]`, git);
  const c = await reader({ items: [] }, [{ seat: "dev-web", cwd: dir }])([t]);
  assert.deepEqual([c.teams[0].issues.map((x) => [x.key, x.stage]), c.stale], [[["feat/x", "building"]], []]);
});
