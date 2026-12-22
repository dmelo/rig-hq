// Reads what the work board is made of (the rules are in board.mjs): the config,
// the rigs' queues, the seats' checked-out branches and GitHub's pull requests.
// All of it read-only. Pull requests come from the `gh` CLI, with its login.

import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { checksOf, deriveBoard } from "./board.mjs";

export const CONFIG_PATH = process.env.RIG_HQ_BOARD
  || join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "rig-hq", "board.json");
const QUEUE_LIMIT = 500, OPEN_LIMIT = 100, PAST_LIMIT = 200;

const run = (cmd, args, timeout = 30000) => new Promise((resolve, reject) =>
  execFile(cmd, args, { maxBuffer: 32 * 1024 * 1024, timeout }, (err, out, stderr) =>
    (err ? reject(new Error(String(stderr || err.message).trim().split("\n")[0])) : resolve(out))));

// null when there is no config file: the board is off.
export async function readConfig(path = CONFIG_PATH) {
  let text;
  try { text = await readFile(path, "utf8"); } catch (e) { if (e.code === "ENOENT") return null; throw e; }
  return parseConfig(JSON.parse(text));
}

export function parseConfig(raw) {
  const teams = Object.entries(raw?.teams ?? {}).map(([rig, t]) => {
    if (typeof t?.issues !== "string" || !t.issues) throw new Error(`board config: ${rig} needs "issues", a pattern for its issue keys`);
    new RegExp(t.issues); // throws on a bad pattern
    const repos = t.repos ?? [];
    if (!Array.isArray(repos) || repos.some((r) => !/^[\w.-]+\/[\w.-]+$/.test(r))) throw new Error(`board config: ${rig}'s "repos" must be a list of "owner/name"`);
    if (t.url != null && !/^https?:\/\//.test(t.url)) throw new Error(`board config: ${rig}'s "url" must start with http:// or https://`);
    return { rig, issues: t.issues, url: t.url ?? null, lead: t.lead ?? "pm-lead", repos };
  });
  if (!teams.length) throw new Error("board config: no teams");
  return teams;
}

// Checks and mergeability are costly for GitHub to answer, and only matter
// while a PR is open.
const PAST_FIELDS = "number,url,title,headRefName,headRefOid,state,isDraft,updatedAt,mergedAt";
const OPEN_FIELDS = `${PAST_FIELDS},mergeable,statusCheckRollup`;
const toPr = (repo) => (p) => ({
  repo, number: p.number, url: p.url, title: p.title, branch: p.headRefName, head: p.headRefOid,
  state: p.state.toLowerCase(), draft: p.isDraft, checks: checksOf(p.statusCheckRollup),
  conflict: { CONFLICTING: true, MERGEABLE: false }[p.mergeable] ?? null, updatedAt: p.updatedAt, mergedAt: p.mergedAt,
});
const ghPrs = async (repo, args) => JSON.parse(await run("gh", ["pr", "list", "-R", repo, ...args])).map(toPr(repo));
const listPrs = async (repo) => {
  const [open, past] = await Promise.all([
    ghPrs(repo, ["--state", "open", "--json", OPEN_FIELDS, "--limit", String(OPEN_LIMIT)]),
    ghPrs(repo, ["--state", "all", "--json", PAST_FIELDS, "--limit", String(PAST_LIMIT)]),
  ]);
  return [...open, ...past.filter((p) => p.state !== "open")];
};

// A checkout's branch and its GitHub repo; null for a folder that isn't one.
async function checkout(cwd) {
  try {
    const [branch, url] = await Promise.all([
      run("git", ["-C", cwd, "branch", "--show-current"], 5000),
      run("git", ["-C", cwd, "remote", "get-url", "origin"], 5000),
    ]);
    const repo = /[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?\s*$/.exec(url)?.[1];
    return branch.trim() && repo ? { branch: branch.trim(), repo } : null;
  } catch { return null; }
}

// getJson reads the daemon; folders gives { rig: [{ seat, cwd }] }. A source
// that fails keeps its previous answer, and its name goes in `stale`.
export function boardReader({ getJson, folders, boss }) {
  const kept = new Map();
  const mergeable = new Map(); // "url head" -> whether it conflicts, as last known
  const settledBranch = new Map(); // "repo branch" -> PRs of a branch too old for the PR list

  return async function readBoard(teams) {
    const stale = [];
    const keep = async (name, read) => {
      try { kept.set(name, await read()); } catch (e) { stale.push(`${name}: ${String(e.message ?? e)}`); }
      return kept.get(name) ?? [];
    };
    const queue = {}, branches = {};
    const where = folders();
    const repos = [...new Set(teams.flatMap((t) => t.repos))];
    const [lists] = await Promise.all([
      Promise.all(repos.map((r) => keep(r, () => listPrs(r)))),
      ...teams.map(async (t) => {
        queue[t.rig] = await keep(`${t.rig}'s queue`, () => getJson(`/api/queue/list?rig=${encodeURIComponent(t.rig)}&limit=${QUEUE_LIMIT}`));
        const seen = await Promise.all((where[t.rig] ?? []).map(async ({ seat, cwd }) => ({ seat, ...(await checkout(cwd)) })));
        branches[t.rig] = seen.filter((b) => b.branch && t.repos.includes(b.repo));
      }),
    ]);
    // GitHub works out conflicts when asked and answers UNKNOWN meanwhile (after
    // every merge to main, too). Until it knows, the last answer for the same
    // commit stands; `unsure` asks for another read soon.
    const prs = lists.flat().map((p) => {
      if (p.state !== "open") return p;
      const id = `${p.url} ${p.head}`;
      if (p.conflict != null) mergeable.set(id, p.conflict);
      return { ...p, conflict: p.conflict ?? mergeable.get(id) ?? null, unsure: p.conflict == null };
    });

    // A parked branch can be older than the newest PAST_LIMIT pull requests. Ask
    // for its own, or an issue merged long ago would look like one being built.
    const missing = teams.flatMap((t) => branches[t.rig].filter((b) => new RegExp(t.issues).test(b.branch)))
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

    return {
      teams: deriveBoard({ teams, queue, branches, prs: [...prs, ...[...extra.values()].flat()], boss }),
      updatedAt: new Date().toISOString(), stale, error: null,
      unsure: prs.some((p) => p.unsure),
    };
  };
}
