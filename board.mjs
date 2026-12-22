// The work board: for each team (rig), the issues in flight, how far along each
// one is, and what is in its way. Nobody maintains it. It is worked out from
// three things that exist anyway:
//
//   - the rig's queue items, whose summaries start with the issue's key;
//   - the branch each seat has checked out;
//   - the repos' pull requests on GitHub.
//
// If the team's issues are in Jira, its status is read too: it can take an issue
// off the board (done, nothing open) but never says how far along the work is.
//
// This file is the rules only (no I/O), so they can be tested; board-source.mjs
// does the reading.
//
// Stages: "building" (no open PR yet), "review" (a PR is open), "ready" (every
// open PR was reported READY by the lead at the commit GitHub has now, and
// nothing on GitHub stops a merge) and "done" (merged in the last DONE_DAYS).

const DAY = 86400e3;
export const DONE_DAYS = 7;
const RECENT_DAYS = 3; // queue traffic this fresh puts an issue with no branch or PR on the board
const QUIET_MS = DAY;
const OPEN_STATES = new Set(["pending", "in-progress", "blocked"]);

const time = (s) => Date.parse(s ?? "") || 0;
const seatOf = (session) => String(session ?? "").split("@")[0];
const short = (repo) => repo.split("/").pop();

// The issues a summary is about: a key near its start, and any chained straight
// onto it ("CS-1 + CS-2: …", "CS-1/2/3: …"). A key further on is only context.
const LEAD_IN = 40;
export function leadingKeys(summary, pattern) {
  const text = String(summary ?? "");
  const m = new RegExp(`\\b(?:${pattern})\\b`).exec(text);
  if (!m || m.index > LEAD_IN) return [];
  if (/^\s*\.\.+\s*\S*\d/.test(text.slice(m.index + m[0].length))) return []; // "CS-1..9": about the lot, not the first
  const keys = [m[0]];
  const prefix = m[0].replace(/\d+$/, "");
  let rest = text.slice(m.index + m[0].length);
  const next = new RegExp(`^\\s*(?:[+,&/]|and)\\s*(?:(${pattern})|(?<=/)(\\d+))\\b`);
  for (let n; (n = next.exec(rest)); rest = rest.slice(n[0].length)) keys.push(n[1] ?? prefix + n[2]);
  return [...new Set(keys)];
}

const keysIn = (text, pattern) => [...new Set(String(text ?? "").match(new RegExp(`\\b(?:${pattern})\\b`, "g")) ?? [])];

const itemText = (i) => `${i.summary ?? ""}\n${i.body ?? ""}`;
const involves = (i, lead) => seatOf(i.sourceSession) === lead || seatOf(i.destinationSession) === lead;

// What the lead's READY reports say about a PR:
//   "ready"    one names the commit GitHub has now;
//   "changed"  one names this PR, but only at other commits: pushed to since;
//   null       none names it with a commit.
export function declared(pr, items, lead) {
  let changed = false;
  for (const i of items) {
    if (!involves(i, lead) || !/\bREADY\b/.test(i.summary ?? "") || /\bnot ready\b/i.test(i.summary)) continue;
    const text = itemText(i);
    const shas = text.match(/\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/g) ?? [];
    if (shas.some((s) => pr.head.startsWith(s))) return "ready";
    if (shas.length && new RegExp(`\\b${short(pr.repo)}\\s*#?\\s*${pr.number}\\b`).test(text)) changed = true;
  }
  return changed ? "changed" : null;
}

// Why an open PR can't be merged as it stands, from GitHub alone.
function prProblems(pr) {
  const out = [];
  if (pr.checks === "failing") out.push(`CI failing in ${short(pr.repo)}#${pr.number}`);
  if (pr.conflict) out.push(`merge conflict in ${short(pr.repo)}#${pr.number}`);
  return out;
}

// "Sam (AB-1): merged, live. Left: rotate the key" -> "rotate the key". The card
// already says it is for the boss, and that it merged.
function whatIsLeft(text, boss) {
  const name = boss ? new RegExp(`^${boss.replace(/\W/g, "\\$&")}\\s*(?:\\([^)]*\\))?\\s*:\\s*`, "i") : /^$/;
  const rest = text.replace(name, "");
  return /\bleft:\s*(\S[\s\S]*)/i.exec(rest)?.[1] ?? rest;
}

function blockersOf(items, byId, boss) {
  const you = new RegExp(`\\b(?:${[boss, "human"].filter(Boolean).map((b) => b.replace(/\W/g, "\\$&")).join("|")})\\b`, "i");
  return items.filter((i) => i.state === "blocked").map((i) => {
    const on = String(i.blockedOn ?? "").trim();
    const target = byId.get(on);
    if (target && !OPEN_STATES.has(target.state)) return null; // what it waited for has closed
    const text = target ? `waiting on ${seatOf(target.destinationSession)}: ${target.summary ?? ""}`
      : on.replace(/^external:/, "") || i.summary || "no reason given";
    const forYou = !target && you.test(on);
    return { you: forYou, text: (forYou ? whatIsLeft(text, boss) : text).trim().slice(0, 300), from: seatOf(i.destinationSession), since: i.tsUpdated ?? i.tsCreated ?? null };
  }).filter(Boolean).sort((a, b) => time(b.since) - time(a.since));
}

const stripKey = (text, pattern) => String(text ?? "")
  .replace(new RegExp(`^[\\s\\[(]*(?:${pattern})(?:\\s*[+,&/]\\s*(?:${pattern}|\\d+))*[\\])]*[\\s:–—-]*`), "").trim();

// teams:    [{ rig, issues: "CS-\\d+", url: "https://…/{key}" | null, lead, repos: ["owner/name"] }]
// queue:    { rig: [queue item] }
// branches: { rig: [{ seat, repo, branch }] }
// prs:      [{ repo, number, url, title, branch, head, state: "open"|"merged"|"closed",
//              draft, checks: "passing"|"failing"|"pending"|null, updatedAt, mergedAt,
//              conflict: true|false|null (GitHub hasn't worked it out yet) }]
// tracker:  { key: { status, done, title } }, for the issues Jira answered about
export function deriveBoard({ teams, queue, branches, prs, boss, tracker = {}, now = Date.now() }) {
  // 1. What each team says about each issue.
  const mine = new Map(teams.map((t) => {
    const issues = new Map();
    const at = (key) => issues.get(key) ?? issues.set(key, { items: [], branches: [] }).get(key);
    for (const i of queue[t.rig] ?? []) for (const k of leadingKeys(i.summary, t.issues)) at(k).items.push(i);
    for (const b of branches[t.rig] ?? []) for (const k of keysIn(b.branch, t.issues)) at(k).branches.push(b);
    return [t.rig, issues];
  }));

  // 2. Teams can share repos, so a PR doesn't say whose it is. An issue belongs
  // to the team with the most queue items about it; a branch breaks a tie.
  const owner = new Map();
  for (const t of teams) for (const [key, e] of mine.get(t.rig)) {
    const score = e.items.length + (e.branches.length ? 0.5 : 0);
    if (score > (owner.get(key)?.score ?? 0)) owner.set(key, { rig: t.rig, score });
  }

  const prsOf = new Map(); // key -> PRs
  for (const t of teams) for (const pr of prs) {
    if (!t.repos.includes(pr.repo)) continue;
    for (const k of keysIn(`${pr.branch} ${pr.title}`, t.issues)) {
      const list = prsOf.get(k) ?? prsOf.set(k, []).get(k);
      if (!list.includes(pr)) list.push(pr);
    }
  }

  const card = (t, key) => {
    const e = mine.get(t.rig).get(key) ?? { items: [], branches: [] };
    const all = prsOf.get(key) ?? [];
    const open = all.filter((p) => p.state === "open");
    const merged = all.filter((p) => p.state === "merged");
    const items = [...e.items].sort((a, b) => time(b.tsUpdated ?? b.tsCreated) - time(a.tsUpdated ?? a.tsCreated));
    const lastItem = time(items[0]?.tsUpdated ?? items[0]?.tsCreated);
    const lastMerge = Math.max(0, ...merged.map((p) => time(p.mergedAt)));

    let stage;
    if (open.length) stage = "review";
    else if (merged.length) {
      if (now - lastMerge > DONE_DAYS * DAY) return null; // finished a while ago; a leftover branch or a mention isn't work
      stage = "done";
    } else if (e.branches.length || now - lastItem < RECENT_DAYS * DAY) stage = "building";
    else return null;

    const jira = tracker[key] ?? null;
    if (stage === "building" && jira?.done) return null; // finished somewhere this board doesn't look

    const shown = [...open, ...merged].map((p) => ({
      repo: short(p.repo), number: p.number, url: p.url, title: p.title, state: p.state, draft: p.draft,
      checks: p.checks, conflict: p.conflict, mergedAt: p.mergedAt,
      declared: p.state === "open" ? declared(p, e.items, t.lead) : null,
    }));
    const openShown = shown.filter((p) => p.state === "open");
    const problems = open.flatMap(prProblems);
    const readyCount = openShown.filter((p) => p.declared === "ready").length;
    if (stage === "review" && readyCount === open.length && !problems.length && !open.some((p) => p.draft || p.conflict == null || p.checks === "pending")) stage = "ready";

    const byId = new Map((queue[t.rig] ?? []).map((i) => [i.qitemId, i]));
    const queueBlocks = blockersOf(items, byId, boss);
    // Once an issue is ready or merged, a seat's own "waiting" row is history.
    // What is left for the boss still counts.
    const settled = stage === "ready" || stage === "done";
    // A wait written before the merge was usually for the merge itself.
    const waits = queueBlocks.filter((b) => b.you && (stage !== "done" || time(b.since) > lastMerge));
    const blockers = [...problems.map((text) => ({ text, from: "GitHub", since: null })), ...(settled ? [] : queueBlocks.filter((b) => !b.you))];

    const lastAt = Math.max(lastItem, lastMerge, ...open.map((p) => time(p.updatedAt)));
    const latest = items[0];
    return {
      key, stage, url: t.url ? t.url.replace("{key}", key) : null,
      jira: jira && { status: jira.status, done: jira.done },
      title: jira?.title || stripKey(shown[0]?.title, t.issues) || stripKey(latest?.summary, t.issues) || null,
      prs: shown, ready: { of: open.length, count: readyCount },
      blockers, waits,
      quiet: !settled && now - lastAt > QUIET_MS,
      lastAt: lastAt ? new Date(lastAt).toISOString() : null,
      seats: [...new Set(e.branches.map((b) => b.seat))],
      branches: e.branches.map((b) => ({ seat: b.seat, repo: short(b.repo), branch: b.branch })),
      latest: latest ? { summary: latest.summary, from: seatOf(latest.sourceSession), to: seatOf(latest.destinationSession), at: latest.tsUpdated ?? latest.tsCreated } : null,
    };
  };

  // One PR can close several issues: one card, under the first key.
  const together = (cards) => {
    const byPrs = new Map();
    for (const c of cards) {
      const id = c.prs.length ? c.prs.map((p) => p.url).sort().join(" ") : c.key;
      const first = byPrs.get(id);
      if (first) first.also.push(c.key); else byPrs.set(id, { ...c, also: [] });
    }
    return [...byPrs.values()];
  };

  const byRecency = (a, b) => time(b.lastAt) - time(a.lastAt);
  const out = teams.map((t) => ({
    rig: t.rig,
    issues: together([...owner].filter(([, o]) => o.rig === t.rig).map(([k]) => card(t, k)).filter(Boolean).sort(byRecency)),
  }));

  // Open PRs with a key no team has mentioned: shown, so they aren't lost.
  const unowned = together([...prsOf].filter(([k, list]) => !owner.has(k) && list.some((p) => p.state === "open"))
    .map(([k, list]) => card(teams.find((t) => t.repos.includes(list[0].repo)), k)).filter(Boolean).sort(byRecency));
  if (unowned.length) out.push({ rig: null, issues: unowned });
  return out;
}

// GitHub's list of checks -> one word. A check that was skipped or is neutral doesn't count.
export function checksOf(rollup) {
  const states = (rollup ?? []).map((c) => c.conclusion || c.state || c.status);
  if (!states.length) return null;
  if (states.some((s) => ["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"].includes(s))) return "failing";
  if (states.some((s) => ["PENDING", "EXPECTED", "QUEUED", "IN_PROGRESS", "WAITING", "REQUESTED"].includes(s))) return "pending";
  return "passing";
}
