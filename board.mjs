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
// nothing on GitHub stops a merge) and "done" (merged in the last DONE_DAYS, or
// longer ago with something still left for the boss).

const DAY = 86400e3;
export const DONE_DAYS = 7;
const RECENT_DAYS = 3; // queue traffic this fresh puts an issue with no branch or PR on the board
const QUIET_MS = DAY;
const OPEN_STATES = new Set(["pending", "in-progress", "blocked"]);

const time = (s) => Date.parse(s ?? "") || 0;
const seatOf = (session) => String(session ?? "").split("@")[0];
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\/-]/g, "\\$&");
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
  // Named groups: the pattern may have groups of its own.
  const next = new RegExp(`^\\s*(?:[+,&/]|and)\\s*(?:(?<key>${pattern})|(?<=/)(?<num>\\d+))\\b`);
  for (let n; (n = next.exec(rest)); rest = rest.slice(n[0].length)) keys.push(n.groups.key ?? prefix + n.groups.num);
  return [...new Set(keys)];
}

const keysIn = (text, pattern) => [...new Set(String(text ?? "").match(new RegExp(`\\b(?:${pattern})\\b`, "g")) ?? [])];

const itemText = (i) => `${i.summary ?? ""}\n${i.body ?? ""}`;
const involves = (i, lead) => seatOf(i.sourceSession) === lead || seatOf(i.destinationSession) === lead;

// What the lead's reports say about a PR, the newest first:
//   "ready"    READY at the commit GitHub has now;
//   "changed"  READY, but only at other commits: pushed to since;
//   null       never reported with a commit, or taken back ("not READY").
export function declared(pr, items, lead) {
  const names = new RegExp(`\\b${escape(short(pr.repo))}\\s*#?\\s*${pr.number}\\b`);
  let changed = false;
  for (const i of items.filter((i) => involves(i, lead)).sort((a, b) => time(b.tsCreated) - time(a.tsCreated))) {
    const summary = i.summary ?? "", text = itemText(i);
    const hex = text.match(/\b[0-9a-f]{7,40}\b/g) ?? [];
    const here = hex.some((s) => pr.head.startsWith(s));
    if (/\bnot ready\b/i.test(summary)) {
      if (here || names.test(text) || !/#\d/.test(text)) break; // about this PR, or about the whole issue
    } else if (/\bREADY\b/.test(summary)) {
      if (here) return "ready";
      // A commit-like word needs a letter and a digit here, or any long number would do.
      if (names.test(text) && hex.some((s) => /\d/.test(s) && /[a-f]/.test(s))) changed = true;
    }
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
  const name = boss ? new RegExp(`^${escape(boss)}\\s*(?:\\([^)]*\\))?\\s*:\\s*`, "i") : /^$/;
  const rest = text.replace(name, "");
  return /\bleft:\s*(\S[\s\S]*)/i.exec(rest)?.[1] ?? rest;
}

// Whether a blockedOn text is addressed to the boss: it starts with the name
// ("Sam: …", "external:sam-decision") or says it waits on them. A name further
// on is only a mention. "You" is the page's placeholder, not a name.
function forBoss(boss) {
  const names = [boss && boss.toLowerCase() !== "you" ? escape(boss) : null, "human"].filter(Boolean).join("|");
  return new RegExp(`(?:^|\\b(?:waiting|blocked) (?:on|for)\\s+)(?:external:)?(?:${names})(?![\\p{L}\\p{N}])`, "iu");
}

function blockersOf(items, all, boss) {
  const you = forBoss(boss);
  const byId = new Map(all.map((i) => [i.qitemId, i]));
  const next = new Map(all.filter((i) => i.handedOffFrom).map((i) => [i.handedOffFrom, i]));
  // An item handed on isn't finished: whoever has it now is who we wait for.
  const follow = (i) => { for (let n = 0; i?.state === "handed-off" && next.has(i.qitemId) && n < 50; n++) i = next.get(i.qitemId); return i; };
  return items.filter((i) => i.state === "blocked").map((i) => {
    const on = String(i.blockedOn ?? "").trim();
    const target = follow(byId.get(on));
    if (target && !OPEN_STATES.has(target.state)) return null; // what it waited for has closed
    const text = target ? `waiting on ${seatOf(target.destinationSession)}: ${target.summary ?? ""}`
      : on.replace(/^external:/, "") || i.summary || "no reason given";
    const forYou = !target && you.test(on);
    return { you: forYou, text: (forYou ? whatIsLeft(text, boss) : text).trim().slice(0, 300), from: seatOf(i.destinationSession), since: i.tsUpdated ?? i.tsCreated ?? null, asked: i.tsCreated ?? null };
  }).filter(Boolean).sort((a, b) => time(b.since) - time(a.since));
}

const stripKey = (text, pattern) => String(text ?? "")
  .replace(new RegExp(`^[\\s\\[(]*(?:${pattern})(?:\\s*[+,&/]\\s*(?:${pattern}|\\d+))*[\\])]*[\\s:–—-]*`), "").trim();

// teams:    [{ rig, issues: "CS-\\d+", url: "https://…/{key}" | null, lead, repos: ["owner/name"] }]
// queue:    { rig: [queue item] }
// branches: { rig: [{ seat, repo, branch, head }] }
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

  // One PR can close several issues: they share a card, and everything known
  // about any of them is on it. The first one the PR names gives the card its key.
  const groups = (keys) => {
    const byPrs = new Map();
    for (const k of keys) {
      const id = (prsOf.get(k) ?? []).map((p) => p.url).sort().join(" ") || k;
      byPrs.set(id, [...(byPrs.get(id) ?? []), k]);
    }
    return [...byPrs.values()].map((ks) => {
      const p = prsOf.get(ks[0])?.[0], text = p ? `${p.title} ${p.branch}` : "";
      return ks.sort((a, b) => (text.indexOf(a) >>> 0) - (text.indexOf(b) >>> 0));
    });
  };

  const card = (t, keys) => {
    const [key, ...also] = keys;
    const known = keys.map((k) => mine.get(t.rig).get(k)).filter(Boolean);
    const e = { items: [...new Set(known.flatMap((x) => x.items))], branches: [...new Set(known.flatMap((x) => x.branches))] };
    const all = prsOf.get(key) ?? [];
    const open = all.filter((p) => p.state === "open");
    const merged = all.filter((p) => p.state === "merged");
    const closed = all.filter((p) => p.state === "closed");
    const items = [...e.items].sort((a, b) => time(b.tsUpdated ?? b.tsCreated) - time(a.tsUpdated ?? a.tsCreated));
    const lastItem = time(items[0]?.tsUpdated ?? items[0]?.tsCreated);
    const lastMerge = Math.max(0, ...merged.map((p) => time(p.mergedAt)));

    const statuses = keys.map((k) => tracker[k]).filter(Boolean);
    const jira = statuses.length ? { status: (statuses.find((s) => !s.done) ?? statuses[0]).status, done: statuses.length === keys.length && statuses.every((s) => s.done) } : null;

    const queueBlocks = blockersOf(items, queue[t.rig] ?? [], boss);
    // A wait written before the merge was usually for the merge itself.
    const waits = queueBlocks.filter((b) => b.you && (open.length || time(b.since) > lastMerge));

    // A branch whose PR merged, or was closed and not touched since, is only
    // where a seat was left. Any other one is work that has no PR yet.
    const working = e.branches.some((b) => {
      const own = all.filter((p) => p.repo === b.repo && p.branch === b.branch);
      return !own.some((p) => p.state === "merged") && !own.some((p) => p.state === "closed" && (!b.head || p.head === b.head));
    });
    const recent = closed.length ? items.some((i) => i.state === "pending" || i.state === "in-progress") : now - lastItem < RECENT_DAYS * DAY;

    let stage;
    if (open.length) stage = "review";
    else if (jira?.done && now - lastMerge > DONE_DAYS * DAY) return null; // finished, maybe somewhere this board doesn't look
    else if (working && !jira?.done) stage = "building";
    else if (merged.length) {
      if (now - lastMerge > DONE_DAYS * DAY && !waits.length) return null;
      stage = "done";
    } else if (recent) stage = "building";
    else return null;

    const shown = [...open, ...merged, ...(open.length || merged.length ? [] : closed)].map((p) => ({
      repo: short(p.repo), number: p.number, url: p.url, title: p.title, state: p.state, draft: p.draft,
      checks: p.checks, conflict: p.conflict, mergedAt: p.mergedAt,
      declared: p.state === "open" ? declared(p, e.items, t.lead) : null,
    }));
    const problems = open.flatMap(prProblems);
    const readyCount = shown.filter((p) => p.declared === "ready").length;
    if (stage === "review" && readyCount === open.length && !problems.length && !open.some((p) => p.draft || p.conflict == null || p.checks === "pending")) stage = "ready";

    // Once an issue is ready, a seat's own "waiting" row is history; once it
    // merged, only one written after that counts.
    const settled = stage === "ready" || stage === "done";
    const theirs = stage === "ready" ? [] : queueBlocks.filter((b) => !b.you && (stage !== "done" || time(b.asked) > lastMerge));
    const blockers = [...problems.map((text) => ({ text, from: "GitHub", since: null })), ...theirs];

    const lastAt = Math.max(lastItem, lastMerge, ...open.map((p) => time(p.updatedAt)));
    const latest = items[0];
    return {
      key, also, stage, url: t.url ? t.url.replace("{key}", key) : null, jira,
      title: tracker[key]?.title || stripKey(shown[0]?.title, t.issues) || stripKey(latest?.summary, t.issues) || null,
      prs: shown, ready: { of: open.length, count: readyCount },
      blockers, waits,
      quiet: !settled && now - lastAt > QUIET_MS,
      lastAt: lastAt ? new Date(lastAt).toISOString() : null,
      seats: [...new Set(e.branches.map((b) => b.seat))],
      branches: e.branches.map((b) => ({ seat: b.seat, repo: short(b.repo), branch: b.branch })),
      latest: latest ? { summary: latest.summary, from: seatOf(latest.sourceSession), to: seatOf(latest.destinationSession), at: latest.tsUpdated ?? latest.tsCreated } : null,
    };
  };

  const byRecency = (a, b) => time(b.lastAt) - time(a.lastAt);
  const cards = (t, keys) => groups(keys).map((ks) => card(t, ks)).filter(Boolean);
  const out = teams.map((t) => ({
    rig: t.rig,
    issues: cards(t, [...owner].filter(([, o]) => o.rig === t.rig).map(([k]) => k)).sort(byRecency),
  }));

  // Open PRs with a key no team has mentioned: shown, so they aren't lost.
  const loose = [...prsOf].filter(([k, list]) => !owner.has(k) && list.some((p) => p.state === "open")).map(([k]) => k);
  const teamFor = (k) => teams.find((t) => prsOf.get(k).some((p) => t.repos.includes(p.repo)) && new RegExp(`^(?:${t.issues})$`).test(k));
  const unowned = teams.flatMap((t) => cards(t, loose.filter((k) => teamFor(k) === t))).sort(byRecency);
  if (unowned.length) out.push({ rig: null, issues: unowned });
  return out;
}

// GitHub's list of checks -> one word. Only the latest run of each check counts
// (a cancelled one stays in the list after its replacement passes). A check that
// was skipped or is neutral doesn't count.
export function checksOf(rollup) {
  const latest = new Map();
  const began = (c) => { const at = time(c.startedAt); return at > 0 ? at : Infinity; }; // not started yet: the newest
  for (const c of rollup ?? []) {
    const name = c.name ?? c.context, id = name ? `${c.workflowName ?? ""}/${name}` : c, seen = latest.get(id);
    if (!seen || began(c) >= began(seen)) latest.set(id, c);
  }
  const states = [...latest.values()].map((c) => c.conclusion || c.state || c.status);
  if (!states.length) return null;
  if (states.some((s) => ["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"].includes(s))) return "failing";
  if (states.some((s) => ["PENDING", "EXPECTED", "QUEUED", "IN_PROGRESS", "WAITING", "REQUESTED"].includes(s))) return "pending";
  return "passing";
}
