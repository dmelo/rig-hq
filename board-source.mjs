// Reads what the work board is made of (the rules are in board.mjs): the config,
// the rigs' queues, the seats' checked-out branches and GitHub's pull requests.
// All of it read-only. Pull requests come from the `gh` CLI and issue statuses
// from Jira's `acli`, each with its own login.

import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { checksOf, deriveBoard, LONG_LIVED, missingItems, prPattern, unclearChecks } from "./board.mjs";

export const CONFIG_PATH = process.env.RIG_HQ_BOARD
  || join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "rig-hq", "board.json");
const FIRST_READ_MS = 90000; // a busy daemon takes a while over a whole queue
const SEARCH_AGAIN_MS = 3600e3;
const QUEUE_LIMIT = 1000, OPEN_LIMIT = 300, PAST_LIMIT = 200; // the daemon lists a rig's open items first, whatever their age

// A service's PATH often lacks ~/.local/bin, where acli tends to be.
const env = { ...process.env, PATH: [process.env.PATH, join(homedir(), ".local", "bin")].filter(Boolean).join(delimiter) };
const run = (cmd, args, timeout = 30000) => new Promise((resolve, reject) =>
  execFile(cmd, args, { maxBuffer: 32 * 1024 * 1024, timeout, env }, (err, out, stderr) =>
    (err ? reject(Object.assign(new Error(err.killed ? `${cmd} took over ${timeout / 1000} s` : String(stderr || err.message).trim().split("\n")[0]), { exit: err.code })) : resolve(out))));

// null when there is no config file: the board is off.
export async function readConfig(path = CONFIG_PATH) {
  let text;
  try { text = await readFile(path, "utf8"); } catch (e) { if (e.code === "ENOENT") return null; throw e; }
  return parseConfig(JSON.parse(text));
}

export function parseConfig(raw) {
  const teams = Object.entries(raw?.teams ?? {}).map(([rig, t]) => {
    const prs = t != null && t.issues == null; // no issue tracker: its cards are its pull requests
    if (!prs && (typeof t?.issues !== "string" || !t.issues)) throw new Error(`board config: ${rig}'s "issues" must be a pattern for its issue keys`);
    if (!prs) new RegExp(t.issues); // throws on a bad pattern
    const repos = t.repos ?? [];
    if (!Array.isArray(repos) || repos.some((r) => !/^[\w.-]+\/[\w.-]+$/.test(r))) throw new Error(`board config: ${rig}'s "repos" must be a list of "owner/name"`);
    if (t.url != null && !/^https?:\/\//.test(t.url)) throw new Error(`board config: ${rig}'s "url" must start with http:// or https://`);
    if (prs && !repos.length) throw new Error(`board config: ${rig} needs "issues", a pattern for its issue keys, or "repos", whose pull requests are then its cards`);
    const issues = prs ? null : t.issues.replace(/^\^/, "").replace(/(?<!\\)\$$/, ""); // keys are looked for inside longer texts
    return { rig, issues, url: t.url ?? null, lead: String(t.lead ?? "pm-lead").split("@")[0], repos, jira: !prs && t.jira === true, ...(prs && { prs }) };
  });
  // One spelling per repo: GitHub takes any capitals.
  const spelled = new Map();
  for (const t of teams) t.repos = [...new Set(t.repos.map((r) => { const k = r.toLowerCase(); if (!spelled.has(k)) spelled.set(k, r); return spelled.get(k); }))];
  const repoOf = new Map(); // a PR's card is called "web#7"
  for (const t of teams.filter((t) => t.prs)) {
    for (const r of t.repos) {
      const name = r.split("/")[1].toLowerCase(), other = repoOf.get(name) ?? r;
      if (other !== r) throw new Error(`board config: ${other} and ${r} are both called ${name}, so their pull requests can't be told apart`);
      repoOf.set(name, r);
    }
    t.issues = prPattern(t.repos);
  }
  if (!teams.length) throw new Error("board config: no teams");
  // "#12" says nothing about whose 12 it is.
  const bare = teams.filter((t) => new RegExp(`^(?:${t.issues})$`).test("#1") || new RegExp(`^(?:${t.issues})$`).test("1"));
  const other = bare.find((t) => [...t.repos].sort().join() !== [...bare[0].repos].sort().join());
  if (other) throw new Error(`board config: ${bare[0].rig} and ${other.rig} both use bare numbers as issue keys, for different repos`);
  return teams;
}

// Checks and mergeability are costly for GitHub to answer, and only matter
// while a PR is open.
const PAST_FIELDS = "number,url,title,headRefName,headRefOid,state,isDraft,updatedAt,mergedAt,baseRefName,isCrossRepository";
const OPEN_FIELDS = `${PAST_FIELDS},mergeable,statusCheckRollup`;
const named = (repo, repos) => repos.find((r) => r.toLowerCase() === repo?.toLowerCase());
const toPr = (repo) => (p) => ({
  repo, number: p.number, url: p.url, title: p.title, branch: p.headRefName, base: p.baseRefName, head: p.headRefOid,
  state: p.state.toLowerCase(), draft: p.isDraft, checks: p.checks !== undefined ? p.checks : checksOf(p.statusCheckRollup),
  conflict: { CONFLICTING: true, MERGEABLE: false }[p.mergeable] ?? null, updatedAt: p.updatedAt, mergedAt: p.mergedAt,
  fork: p.isCrossRepository === true,
});
// A list gives at most 100 checks per PR, and doesn't say which event started
// each. Where that matters, `gh pr checks` has them all, the newest run of each.
const LISTED_CHECKS = 100;
async function allChecks(repo, number) {
  const all = JSON.parse(await run("gh", ["pr", "checks", String(number), "-R", repo, "--json", "bucket"])).map((c) => c.bucket);
  return all.some((b) => b === "fail" || b === "cancel") ? "failing" : all.includes("pending") ? "pending" : all.includes("pass") ? "passing" : null;
}
const ghPrs = async (repo, args) => {
  const list = JSON.parse(await run("gh", ["pr", "list", "-R", repo, ...args]));
  await Promise.all(list.filter((p) => p.state === "OPEN" && (p.statusCheckRollup?.length >= LISTED_CHECKS || unclearChecks(p.statusCheckRollup ?? [])))
    .map(async (p) => {
      try { p.checks = await allChecks(repo, p.number); } catch {
        // Go by the list; if that is cut short, a pass isn't known to be one.
        const listed = checksOf(p.statusCheckRollup);
        p.checks = p.statusCheckRollup.length >= LISTED_CHECKS && listed === "passing" ? "pending" : listed;
      }
    }));
  return list.map(toPr(repo));
};

// Merged PRs whose title names one of these keys, however old: { key: [PR] }.
const FOUND = "number url title headRefName headRefOid state isDraft updatedAt mergedAt baseRefName isCrossRepository repository{nameWithOwner}";
async function mergedFor(keys, repos) {
  const where = repos.map((r) => `repo:${r}`).join(" ");
  const parts = keys.map((k, i) => `k${i}:search(type:ISSUE,first:10,query:${JSON.stringify(`${where} is:pr is:merged in:title "${k}"`)}){nodes{... on PullRequest{${FOUND}}}}`);
  const { data } = JSON.parse(await run("gh", ["api", "graphql", "-f", `query={${parts.join(" ")}}`]));
  return keys.map((k, i) => [k, data[`k${i}`].nodes.map((p) => toPr(named(p.repository.nameWithOwner, repos))(p))]);
}
const listPrs = async (repo) => {
  const [open, past] = await Promise.all([
    ghPrs(repo, ["--state", "open", "--json", OPEN_FIELDS, "--limit", String(OPEN_LIMIT)]),
    // By last update, not gh's default of newest first: a PR open for months
    // must still be found the day it merges.
    ghPrs(repo, ["--state", "all", "--search", "sort:updated-desc", "--json", PAST_FIELDS, "--limit", String(PAST_LIMIT)]),
  ]);
  const over = past.filter((p) => p.state !== "open"), urls = new Set(over.map((p) => p.url));
  return [...open.filter((p) => !urls.has(p.url)), ...over]; // one can merge between the two reads
};

// Jira's status for each key. A key Jira doesn't know is just left out.
async function jiraStatuses(keys) {
  const known = keys.filter((k) => /^[A-Z][A-Z0-9_]*-\d+$/.test(k)); // goes into a query
  if (!known.length) return {};
  const out = await run("acli", ["jira", "workitem", "search", "--jql", `key in (${known.join(",")})`,
    "--fields", "key,summary,status", "--limit", String(known.length), "--json"], 60000);
  return Object.fromEntries(JSON.parse(out).map(({ key, fields: f }) =>
    [key, { status: f.status.name, done: f.status.statusCategory?.key === "done", title: f.summary }]));
}

// A checkout's branch and its GitHub repo; null for a folder that isn't one. Git
// not answering in time is an error, not an answer.
async function checkout(cwd) {
  try {
    const [branch, head, url] = await Promise.all([
      run("git", ["-C", cwd, "branch", "--show-current"], 5000),
      run("git", ["-C", cwd, "rev-parse", "HEAD"], 5000),
      run("git", ["-C", cwd, "remote", "get-url", "origin"], 5000),
    ]);
    const repo = /[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?\s*$/.exec(url)?.[1];
    if (!branch.trim() || !repo) return null;
    const [committedAt, unmerged] = await Promise.all([
      run("git", ["-C", cwd, "log", "-1", "--format=%cI"], 5000).then((s) => s.trim()),
      // Commits that are on no main branch; null when there is none to compare with.
      run("git", ["-C", cwd, "rev-list", "--count", "HEAD", "--not", "origin/HEAD"], 5000).then((n) => Number(n) > 0, (e) => { if (typeof e.exit === "number") return null; throw e; }),
    ]);
    return { branch: branch.trim(), head: head.trim(), repo, committedAt, unmerged };
  } catch (e) { if (typeof e.exit === "number") return null; throw e; }
}

// getJson reads the daemon; folders gives { rig: [{ seat, cwd }] }. A source
// that fails keeps its previous answer, and its name goes in `stale`.
export function boardReader({ getJson, folders, boss }) {
  const kept = new Map();
  const mergeable = new Map(); // "url head" -> whether it conflicts, as last known
  const searched = new Map(); // key -> { at, prs }: merged PRs too old for the PR list
  const settledBranch = new Map(); // "repo branch" -> PRs of a branch too old for the PR list

  // A rig's queue in full the first time, a big read for the daemon; then only the
  // items that changed since the newest one here.
  const queues = new Map(); // rig -> Map(id -> item)
  async function readQueue(rig) {
    const path = `/api/queue/list?rig=${encodeURIComponent(rig)}&limit=${QUEUE_LIMIT}`;
    const had = queues.get(rig);
    const newest = had && Math.max(0, ...[...had.values()].map((i) => Date.parse(i.tsUpdated ?? i.tsCreated) || 0));
    const changed = newest ? await getJson(`${path}&updatedSince=${encodeURIComponent(new Date(newest - 60000).toISOString())}`) : null;
    // As many as fit: there may be more, so start over.
    const all = changed && changed.length < QUEUE_LIMIT ? had : new Map();
    for (const i of all === had && had ? changed : await getJson(path, FIRST_READ_MS)) all.set(i.qitemId, i);
    queues.set(rig, all);
    return [...all.values()];
  }

  let last = null; // the newest board
  return async function readBoard(teams) {
    const stale = [], failed = new Set();
    const keep = async (name, read) => {
      try { kept.set(name, await read()); } catch (e) { failed.add(name); stale.push(`${name}: ${String(e.message ?? e)}`); }
      return kept.get(name) ?? [];
    };
    const queue = {}, branches = {};
    const where = folders();
    const repos = [...new Set(teams.flatMap((t) => t.repos))];
    const [lists] = await Promise.all([
      Promise.all(repos.map((r) => keep(r, () => listPrs(r)))),
      ...teams.map(async (t) => {
        queue[t.rig] = await keep(`${t.rig}'s queue`, () => readQueue(t.rig));
        const seen = await Promise.all((where[t.rig] ?? []).map(async ({ seat, cwd }) => ({ seat, ...(await keep(`${seat}@${t.rig}'s checkout`, () => checkout(cwd))) })));
        // GitHub takes a repo's name in any case; the config's spelling is the one used here.
        branches[t.rig] = seen.map((b) => ({ ...b, repo: named(b.repo, t.repos) })).filter((b) => b.branch && b.repo);
      }),
    ]);
    // Without a team's queue, its READY reports and blockers are unknown, not
    // absent; without any repo, so are the PRs. The last board stands meanwhile.
    if (teams.some((t) => !kept.has(`${t.rig}'s queue`)) || (repos.length && !repos.some((r) => kept.has(r)))) return { teams: [], updatedAt: null, ...last, stale, error: null, unsure: true };
    // GitHub works out conflicts when asked and answers UNKNOWN meanwhile (after
    // every merge to main, too). Until it knows, the last answer for the same
    // commit stands; `unsure` asks for another read soon.
    const prs = lists.flat().map((p) => {
      if (p.state !== "open") return p;
      const id = `${p.url} ${p.head}`;
      if (p.conflict != null) mergeable.set(id, p.conflict);
      return { ...p, conflict: p.conflict ?? mergeable.get(id) ?? null, unsure: p.conflict == null && !failed.has(p.repo) }; // asking again won't help a source that is down
    });

    // A parked branch can be older than the newest PAST_LIMIT pull requests. Ask
    // for its own, or an issue merged long ago would look like one being built.
    const missing = teams.flatMap((t) => branches[t.rig].filter((b) => (t.prs ? !LONG_LIVED.test(b.branch) : new RegExp(t.issues, "i").test(b.branch))))
      .filter((b) => !prs.some((p) => p.repo === b.repo && p.branch === b.branch));
    const extra = new Map();
    await Promise.all(missing.map(async ({ repo, branch }) => {
      const id = `${repo} ${branch}`;
      if (extra.has(id)) return;
      extra.set(id, settledBranch.get(id) ?? []);
      if (settledBranch.has(id)) return;
      const found = await keep(id, () => ghPrs(repo, ["--head", branch, "--state", "all", "--json", OPEN_FIELDS, "--limit", "5"]));
      if (found.length && found.every((p) => p.state !== "open")) settledBranch.set(id, found);
      extra.set(id, found);
    }));

    const others = [], asked = new Set();
    for (let hop = 0; hop < 5; hop++) { // each one can lead to another
      const ids = missingItems(queue, others).filter((id) => !asked.has(id)).slice(0, 20);
      if (!ids.length) break;
      ids.forEach((id) => asked.add(id));
      others.push(...(await Promise.all(ids.map((id) => getJson(`/api/queue/${encodeURIComponent(id)}`).catch(() => null)))).filter((i) => i?.qitemId));
    }
    const known = { teams, queue, others, branches, prs: [...prs, ...[...extra.values()].flat()], boss };
    let result = deriveBoard(known);

    // An issue with no PR may have merged longer ago than the lists go: ask once,
    // and again after a while.
    const bare = result.flatMap((t) => (t.rig && !t.prs ? t.issues.filter((c) => !c.prs.length).flatMap((c) => [c.key, ...c.also]) : [])).filter((k) => /^[\w-]+$/.test(k));
    const ask = bare.filter((k) => !(Date.now() - searched.get(k)?.at < SEARCH_AGAIN_MS)).slice(0, 20);
    if (ask.length && repos.length) await keep("GitHub search", async () => {
      for (const [k, list] of await mergedFor(ask, repos)) searched.set(k, { at: Date.now(), prs: list });
    });
    const old = bare.flatMap((k) => searched.get(k)?.prs ?? []).filter((p) => !known.prs.some((q) => q.url === p.url));
    if (old.length) {
      known.prs.push(...new Map(old.map((p) => [p.url, p])).values());
      result = deriveBoard(known);
    }
    // Ask Jira only about the issues that would be on the board.
    const inJira = teams.filter((t) => t.jira).map((t) => new RegExp(`^(?:${t.issues})$`));
    const keys = [...new Set(result.flatMap((t) => t.issues.flatMap((c) => [c.key, ...c.also])))].filter((k) => inJira.some((p) => p.test(k)));
    if (keys.length) {
      const tracker = await keep("Jira", () => jiraStatuses(keys));
      result = deriveBoard({ ...known, tracker });
    }

    last = { teams: result, updatedAt: new Date().toISOString() };
    return { ...last, stale, error: null, unsure: prs.some((p) => p.unsure) };
  };
}
