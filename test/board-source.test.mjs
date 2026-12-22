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
const { boardReader } = await import("../board-source.mjs");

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
