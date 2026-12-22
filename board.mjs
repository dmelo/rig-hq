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
// A team without an issue tracker (`prs` below) has a card per pull request
// instead: the open ones it is working on, and those merged lately. An item is
// then about the PRs its summary starts with ("web#7: …"), a draft is "building",
// and so is a seat's branch that has no PR yet.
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
const OWNER_DAYS = 7;
const RECENT_DAYS = 3; // queue traffic this fresh puts an issue with no branch or PR on the board
const QUIET_MS = DAY;
const OPEN_STATES = new Set(["pending", "in-progress", "blocked"]);

const time = (s) => Date.parse(s ?? "") || 0;
const seatOf = (session) => String(session ?? "").split("@")[0];
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
const short = (repo) => repo.split("/").pop();

// The issues a summary is about: a key near its start, and any chained straight
// onto it ("CS-1 + CS-2: …", "CS-1/2/3: …"). A key further on is only context.
const LEAD_IN = 40;
// A key on its own: not part of a longer word or number ("AB-1" in "AB-12").
const whole = (pattern) => `(?<![A-Za-z0-9])(?:${pattern})(?![A-Za-z0-9])`;
export function leadingKeys(summary, pattern) {
  const text = String(summary ?? "");
  const m = new RegExp(whole(pattern)).exec(text);
  if (!m || m.index > LEAD_IN) return [];
  if (/^\s*\.\.+\s*\S*\d/.test(text.slice(m.index + m[0].length))) return []; // "CS-1..9": about the lot, not the first
  const keys = [m[0]];
  let prefix = m[0].replace(/\d+$/, "");
  let rest = text.slice(m.index + m[0].length);
  // Named groups: the pattern may have groups of its own.
  const next = new RegExp(`^\\s*(?:[+,&/]|and)\\s*(?:(?<key>${pattern})|(?<=/)(?<num>\\d+))(?![A-Za-z0-9])`);
  for (let n; (n = next.exec(rest)); rest = rest.slice(n[0].length)) {
    if (n.groups.key) prefix = n.groups.key.replace(/\d+$/, "");
    keys.push(n.groups.key ?? prefix + n.groups.num);
  }
  return [...new Set(keys)];
}

// A PR's key is its repo and number, "my-web#7"; people also write "web#7".
const prKey = (pr) => `${short(pr.repo)}#${pr.number}`;
const lastPart = (repo) => short(repo).split("-").at(-1);
const namesOf = (repos) => new Map([
  ...repos.filter((r) => repos.every((o) => o === r || lastPart(o).toLowerCase() !== lastPart(r).toLowerCase())).map((r) => [lastPart(r).toLowerCase(), r]),
  ...repos.map((r) => [short(r).toLowerCase(), r]),
]);
// "web#7", "web 7", "web PR 7", "…/web/pull/7": the repo's name, then this.
const NUMBERED = "(?:\\s*#\\s*|\\s+(?:PRs?:?\\s*#?\\s*)?|/pull/)";
const nameIn = (names) => `(?<![\\w-])(?:${[...names.keys()].map(escape).join("|")})`;
export const prPattern = (repos) => `${nameIn(namesOf(repos))}${NUMBERED}\\d+`;
// With one repo, "#7" and "PR 7" can only be its own.
const prRef = (names) => `(?:(?<![\\w-])(?<name>${[...names.keys()].map(escape).join("|")})${NUMBERED}${new Set(names.values()).size === 1 ? "|(?<![\\w/-])(?:PRs?:?\\s*#?\\s*|#)" : ""})(?<num>\\d+)(?![\\w:]\\d|\\w)`;

// The PRs a summary is about: like leadingKeys, but in a list the repo is named
// once ("web#7, #8"), each may have its commit or a remark in brackets, and those that come "after" are
// what the work waits for, not what it is about.
const WAITS_FOR = /\b(?:after|since|once|(?:stacked|based|depends|depending|builds|waits?|waiting|on top) (?:on|of|for)|on top of)\s+$/i;
const listed = /^\s*(?:$|[,.;:)]|(?:and|then|not|are|need|held|ready|merge|merged)\b)/i; // after a bare number that goes on a list, not "3 checks"
function leadingPrs(summary, repos) {
  const names = namesOf(repos), ref = prRef(names);
  const text = String(summary ?? "")
    .replace(/(?<=\d)\s*(?:\([^()]*\)|(?:\s(?:at\s+)?|@\s*)(?=[a-f]*\d)[0-9a-f]{7,40}\b)/g, "");
  const first = new RegExp(ref, "gi");
  const next = new RegExp(`^\\s*(?:(?:[+,&/]|and\\b|then\\b)\\s*)+(?:${ref}|(?:#|(?<=/))(?<also>\\d+)(?!\\w)|(?<bare>\\d+)(?!\\w))`, "i");
  for (let m; (m = first.exec(text)) && m.index <= LEAD_IN;) {
    let name = m.groups.name ?? [...names.keys()][0], at = m.index + m[0].length;
    const key = (num) => `${short(names.get(name.toLowerCase()))}#${num}`, keys = [key(m.groups.num)];
    if (/^\s*\.\.+\s*#?\d/.test(text.slice(at))) return []; // "web#7..9": about the lot
    const plural = /PRs/i.test(m[0]);
    for (let n; (n = next.exec(text.slice(at))); at += n[0].length) {
      if (n.groups.bare && !plural && !listed.test(text.slice(at + n[0].length))) break;
      name = n.groups.name ?? name;
      keys.push(key(n.groups.num ?? n.groups.also ?? n.groups.bare));
    }
    // "web PRs: #7 stays, #8 can close": the rest of the list, up to another repo's.
    if (plural) for (const o of text.slice(at).split(new RegExp(nameIn(names) + NUMBERED + "\\d", "i"))[0].matchAll(/(?<=(?:^|,|\band|&|\+|\d)\s{0,3})#(\d+)(?!\w)/g)) if (!WAITS_FOR.test(text.slice(0, at + o.index))) keys.push(key(o[1]));
    if (!WAITS_FOR.test(text.slice(0, m.index))) return [...new Set(keys)];
    first.lastIndex = at;
  }
  return [];
}

// Every PR a text names; a bare "#8" is of the repo named before it, or of `repo`.
function namedPrs(text, repos, repo = null) {
  const names = namesOf(repos), out = new Set();
  text = String(text ?? "");
  for (const m of text.matchAll(new RegExp(`${prRef(names)}|#(?<also>\\d+)(?!\\w)`, "gi"))) {
    if (m.groups.name) repo = names.get(m.groups.name.toLowerCase());
    if (!repo) continue;
    out.add(`${short(repo)}#${m.groups.num ?? m.groups.also}`);
    let at = m.index + m[0].length;
    for (let n; (n = /^\s*(?:(?:[+,&/]|and\b|then\b)\s*)+(\d+)(?!\w)/i.exec(text.slice(at))); at += n[0].length) {
      if (!/PRs/i.test(m[0]) && !listed.test(text.slice(at + n[0].length))) break;
      out.add(`${short(repo)}#${n[1]}`);
    }
  }
  return [...out];
}

const keysIn = (text, pattern) => [...new Set(String(text ?? "").match(new RegExp(whole(pattern), "g")) ?? [])];

// A branch often has its key in lower case. That can only be told from a word
// ("fix-2-columns") when the pattern names its projects.
function branchKeys(branch, pattern) {
  const key = new RegExp(`^(?:${pattern})$`);
  if (["ZQ-1", "ZQX-1", "ZQXJ-1", "ZQXJV-1"].some((k) => key.test(k))) return keysIn(branch, pattern);
  const found = String(branch ?? "").match(new RegExp(whole(pattern), "gi")) ?? [];
  return [...new Set(found.map((k) => [k, k.toUpperCase(), k.toLowerCase()].find((x) => key.test(x))).filter(Boolean))];
}

const itemText = (i) => `${i.summary ?? ""}\n${i.body ?? ""}`;
const involves = (i, leads) => [i.sourceSession, i.destinationSession].some((s) => leads.includes(s) || leads.includes(seatOf(s)));

// What the lead's reports say about a PR, the newest first:
//   "ready"    READY at the commit GitHub has now;
//   "changed"  READY, but only at other commits: pushed to since;
//   null       never reported with a commit, or taken back.
// READY is free text, so it only counts in a report's form ("AB-1 READY: web 7 at
// abc1234", "web 7 READY @abc1234") and for the PRs that report names. Anything
// else leaves the PR in review: missing a READY costs a look, inventing one costs
// a bad merge. `lead` is a seat, or a full session; `siblings` the issue's PRs.
export const declared = (pr, items, lead, siblings = []) => report(pr, items, [lead], siblings).state;

// "web 7", "web#7", and in a list of one repo's PRs ("web 5/7/9"). The last part
// of the repo's name will do.
const refTo = (pr) => {
  const full = short(pr.repo);
  return `(?<![\\w-])(?:${escape(full)}|${escape(full.split("-").at(-1))})(?:\\s*#?\\s*|\\s+PR\\s*#?\\s*|/pull/)(?:\\d+\\s*(?:(?:at\\s+|@\\s*)?[0-9a-f]{7,40}\\s*)?(?:[/+,&]|and\\b)\\s*#?)*${pr.number}(?!\\w)`;
};
const COMMIT = /\b[0-9a-f]{7,40}\b/g;
const FOLLOWS = /^\s*(?:$|[:,.;@!–—-]|(?:at|again|to merge|to test|urgent)\b)/i; // what may come after a report's READY
const LINKS = /(?:\s|@|\b(?:at|is|are|now|(?:BOTH|[Bb]oth)(?: reviewers)?)\b|\b[0-9a-f]{7,40}\b)+$/; // between a PR and its READY
const DOUBT = /\b(?:not|never|no longer|needs?|missing|pending|wait\w*|until|once|when|if|after|assuming|provided|unless|but|except|still|block\w*|fail\w*|hold)\b|n['’]t\b|\?/i;
const TAKES_BACK = "withdraw(?:s|n|ing)?|withdrew|retract(?:s|ed|ing)?|revok(?:e|es|ed|ing)";
const NOT_READY = new RegExp(`\\b(?:not|never|no longer|almost|nearly|${TAKES_BACK}|hold)\\b|n['’]t\\b`, "i");
// The same, only where it can't be about anything else.
const SURELY_NOT = new RegExp("(?:\\b(?:not|never|almost|nearly|no longer)|n['’]t)[\\s-]+(?:yet\\s+|quite\\s+)?ready\\b|(?:\\b(?:not|never)|n['’]t)\\s+merge\\b"
  + `|\\b(?:${TAKES_BACK})\\s+(?:the\\s+|its\\s+)?ready\\b|\\bready\\s+(?:is\\s+|was\\s+)?(?:${TAKES_BACK})\\b`, "i");
const CONDITION = /(?:^\(|[,;]|\bmerges?)\s*(?:only\s+)?(?:after|assuming|provided|once|when|if|until|unless|pending|waiting|blocked|but)\b/i;
const IF_FIRST = /\b(?:once|when|if|until|unless|after|pending|assuming|provided)\b/i;
// A sentence of its own that tells the reader to wait with it.
const HOLD = /^\s*(?:please\s+)?(?:hold|wait|blocked|needs?)\b/i;
const MERGE_IF = /(?:^|:)\W*(?:please\s+)?(?:only (?:merge|after)|(?:merges?|ships?|releases?|goes|lands?|deploys?)\b\W*(?:order\b\W*)?(?:only|after|once|when|if))\b/i;
const HOLD_IT = /^[\s#*>-]*(?:please\s+)?(?:(?:do not|don['’]t) merge\b(?!\s+(?:main|master)\b)|hold\b|wait (?:for|on|until)\b)/i;
const WAIT_FOR = /:\s*wait (?:for|on|until)\b/i;
// "merge api 3 first": group 1 is what goes first.
const GOES_FIRST = /(?:^|[,:]|\bthen)\s*(?:merge|release|ship|land|deploy)\s+(.{1,60}?)\s+first\b/i;
// Remarks in brackets are left out, unless they take the READY back.
const clauses = (text) => text.replace(/\([^()]*\)/g, (r) => (SURELY_NOT.test(r) || CONDITION.test(r) ? " but not ready " : " ")).split(/[;\n]|\.(?=\s|$)/);

// Whether a summary has a report for this PR. Each PR needs a mention of its own,
// in the same clause as READY, with nothing after it that qualifies it.
function covers(summary, pr, siblings) {
  const me = new RegExp(refTo(pr)), any = new RegExp([pr, ...siblings].map(refTo).join("|"));
  const plain = (rest) => { const other = rest.search(any); return !DOUBT.test(other < 0 ? rest : rest.slice(0, other)); };
  return clauses(summary).some((text) => [...text.matchAll(/\bREADY\b/g)].some((m) => {
    const after = text.slice(m.index + 5), before = text.slice(0, m.index).replace(LINKS, "");
    if (!FOLLOWS.test(after) && after.search(any) !== 1) return false;
    // PRs first: "api 3 + web 7 READY" is about those only.
    const list = new RegExp(`(?:(?:${any.source})|[\\s+,&>/@]|#\\d+|\\b(?:and|at|then)\\b|\\b[0-9a-f]{7,40}\\b)*$`).exec(before)[0];
    const refs = list.search(any), lead = refs < 0 ? before : before.slice(0, before.length - list.length + refs);
    if (!/(?:^|[\d:,;.]|(?:^|\s)[–—-]|\bfollow-ups?)\s*$/.test(lead) || IF_FIRST.test(lead)) return false; // "withdrawing READY", "is web 7 READY"
    if (refs >= 0) return me.test(list) && plain(after);
    const first = after.match(COMMIT)?.[0];
    if (first && !any.test(after.slice(0, after.indexOf(first))) && pr.head.startsWith(first)) return plain(after); // "READY at abc1234"
    const at = me.exec(after);
    if (!at) return false;
    const rest = after.slice(at.index + at[0].length);
    // "web 7 at abc1234, …" is a list's entry; "web 7 at abc1234 in QA" is a remark.
    return /^\s*(?:(?:at\s+|@\s*)?[0-9a-f]{7,40}\b)?\s*(?:$|[^\s\w]|(?:first|then|and|last)\b)/.test(rest) && plain(rest);
  }));
}

// The reviewers' "no".
const FIX_FIRST = /\bfix[- ]first\b|\b(?:needs|requests|requested) changes\b|\bchanges requested\b|\bon hold\b|\b(?:hold|held|holding)\b(?=\s*(?:$|[:,.;]|(?:for|until|it|off|the merge)\b|[\w-]*#\d))/i;
const OVER = "(?:closed|fixed|resolved|addressed|cleared|done|answered)";
const FIXED = new RegExp(`\\bfix first(?:\\s+(?:points?|findings?|items?|notes?))?(?:\\s+(?:is|are|was|were|all|both|now))*\\s+${OVER}\\b|\\b${OVER}\\s+(?:(?:the|its|all|both|codex['’]s)\\s+)*fix first\\b`, "i");

// `mine`: the item is about this PR; otherwise it only names it, and counts for
// what it says of it by name.
function takenBack(i, pr, siblings, sure, mine, isPr) {
  const me = new RegExp(refTo(pr)), others = siblings.filter((p) => p !== pr).map((p) => new RegExp(refTo(p)));
  const about = (c) => me.test(c) || new RegExp(`(?:(?<!\\w)#|\\bPR\\s*#?\\s*)${pr.number}(?!\\w)`).test(c) || (c.match(COMMIT) ?? []).some((h) => pr.head.startsWith(h));
  // Whether it is about another PR: not one it only waits for ("not READY until
  // #3 lands"), nor any other number ("finding #3").
  const upTo = (c) => c.replace(/\b(?:until|till|after|before|once|when|unless)\b(?!\s+\d+[:h]).*/is, "");
  const elsewhere = (c) => {
    const said = upTo(c);
    return others.some((o) => o.test(said)) || siblings.some((p) => p !== pr && new RegExp(`(?<!\\w)#${p.number}(?!\\w)`).test(said));
  };
  const no = (c) => (sure ? SURELY_NOT.test(c) : /\bready\b/i.test(c) && NOT_READY.test(c));
  // In the summary, one with no PR named is about the whole issue. "Merge only
  // after api 3" isn't about api 3, but about what this item reports.
  const reported = sure && covers(i.summary ?? "", pr, siblings);
  const fix = (c) => sure && FIX_FIRST.test(c) && !FIXED.test(c);
  // The PRs of one card go together, in whatever order.
  const card = isPr ? [pr] : siblings;
  const first = (c) => { const x = GOES_FIRST.exec(c)?.[1]; return /#\d|\w \d/.test(x ?? "") && !about(x) && !card.some((p) => new RegExp(refTo(p)).test(x)); };
  const waits = (c) => MERGE_IF.test(c) && !/\bafter (?:the|its|this) merge\b/i.test(c);
  // A body names PRs that no summary does.
  const other = (c) => elsewhere(c) || (upTo(c).match(/[\w-]*#\d+/g) ?? []).some((x) => !about(x));
  if (!mine) return clauses(i.summary ?? "").some((c) => (no(c) || fix(c)) && about(upTo(c)));
  return clauses(i.summary ?? "").some((c) => (sure && (waits(c) || WAIT_FOR.test(c) || (reported && first(c))))
      || ((no(c) || fix(c) || (reported && HOLD.test(c))) && (about(c) || !elsewhere(c))))
    // A report's text may tell of an earlier "Fix first".
    || clauses(String(i.body ?? "")).some((c) => (no(c) || (fix(c) && !reported)) && about(c))
    // The text on a card of several PRs gives their order.
    || (sure && isPr && clauses(String(i.body ?? "").replace(/\*\*/g, "")).some((c) => (waits(c) || HOLD_IT.test(c)) && !other(c)))
    || (!reported && clauses(String(i.body ?? "")).some((c) => fix(c) && /^[\s#*]*(?:verdict\W*)?fix first\b/i.test(c) && !elsewhere(c)));
}

// Not rules, only which sentences are worth showing on a ready card.
const CAUTION = /\b(?:after|until|till|once|unless|only|wait(?:s|ing)?|hold|held|holding|blocked|depends|stacked|first|not|optional|no CI)\b|n['’]t\b|\bneeds?\b(?!\s+no\b)|\bwith\s+\S*(?:#|\/pull\/)\d/i;
const TIED = /\b(?:ships?|goes|go|merges?|lands?|releases?|deploys?)\s+(?:(?:out|together|only)\s+)*with\b|\b(?:depends?|stacked|based)\s+on\b/i;

// `named`: other items that name the PR; they can only take a READY back.
function report(pr, items, leads, siblings, named = [], isPr = false) {
  let changed = false;
  const own = new Set(items);
  for (const i of [...own, ...named.filter((i) => !own.has(i))].filter((i) => involves(i, leads)).sort((a, b) => time(b.tsCreated) - time(a.tsCreated))) {
    if (i.state === "canceled" || i.state === "failed" || i.closureReason === "canceled") continue;
    if (takenBack(i, pr, siblings, true, own.has(i), isPr)) break;
    if (!own.has(i)) continue;
    if (covers(i.summary ?? "", pr, siblings)) {
      if (i.state === "denied" || i.closureReason === "denied") break;
      // The summary's commit, where it gives one that isn't another PR's.
      const own = (i.summary.match(COMMIT) ?? []).filter((h) => !siblings.some((p) => p !== pr && p.head?.startsWith(h)));
      const hex = own.length ? own : itemText(i).match(COMMIT) ?? [];
      if (hex.some((h) => pr.head.startsWith(h))) return { state: "ready", at: time(i.tsCreated) };
      // A commit-like word needs a letter and a digit here, or any long number would do.
      if (hex.some((h) => /\d/.test(h) && /[a-f]/.test(h))) changed = true;
    } else if (takenBack(i, pr, siblings, false, true)) break;
  }
  return { state: changed ? "changed" : null, at: 0 };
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
  // "external:sam-decision" is theirs; "dev-api: …" isn't a boss called Dev.
  return new RegExp(`(?:^|\\b(?:waiting|blocked) (?:on|for)\\s+)(?:external:(?:${names})(?![\\p{L}\\p{N}])|(?:${names})(?![\\p{L}\\p{N}]|-\\p{L}))`, "iu");
}

const isPerson = (session, boss) => /^human(?:$|-)/i.test(seatOf(session)) || seatOf(session).toLowerCase() === boss?.toLowerCase();

const QITEM = /^qitem-[\w-]+$/;
// Where an item went on when it was handed to someone or replaced: the next
// item's id, or null when it ended there.
const nextId = (i) => i.successors?.[0]?.qitemId ?? (QITEM.test(i.closureTarget ?? "") ? i.closureTarget : null);
const index = (items) => {
  const byId = new Map(items.map((i) => [i.qitemId, i]));
  const from = new Map(items.filter((i) => i.handedOffFrom).map((i) => [i.handedOffFrom, i.qitemId]));
  // The item that now stands for `id`: { item }, or { missing: id } when it isn't here.
  return (id) => {
    for (let n = 0; n < 50; n++) {
      const item = byId.get(id);
      if (!item) return { missing: id };
      const moved = item.state === "handed-off" || ["handed_off_to", "superseded"].includes(item.closureReason);
      const next = moved ? from.get(id) ?? nextId(item) : null;
      if (!next || next === id) return { item };
      id = next;
    }
    return { missing: id };
  };
};
// The queue items that others wait for but that aren't among those read so far.
export function missingItems(queue, others = []) {
  const all = Object.values(queue).flat(), find = index([...all, ...others]);
  return [...new Set(all.filter((i) => i.state === "blocked" && QITEM.test(i.blockedOn ?? "")).map((i) => find(i.blockedOn).missing).filter(Boolean))];
}

// `since` is when the item last really changed (a nudge isn't a change): for a
// blocked one, when it became so.
function blockersOf(items, all, boss, pattern) {
  const you = forBoss(boss);
  const find = index(all);
  const isBoss = (session) => isPerson(session, boss);
  const forThem = (i) => (i.state === "pending" || i.state === "in-progress") && isBoss(i.destinationSession);
  const seen = new Set();
  return items.filter((i) => i.state === "blocked" || forThem(i)).map((i) => {
    if (forThem(i)) return { you: true, on: null, text: (stripKey(i.summary, pattern) || i.summary || "").slice(0, 300), from: seatOf(i.sourceSession), since: i.tsCreated ?? null };
    const on = String(i.blockedOn ?? "").trim();
    const target = find(on).item;
    if (target?.state === "done") return null; // what it waited for has closed
    // Failed, denied, canceled: it ended, but what this waits for won't come.
    const lost = target && !OPEN_STATES.has(target.state) && target.state !== "handed-off";
    const who = target && seatOf(target.destinationSession);
    const asked = target && !lost && isBoss(target.destinationSession);
    // "external:sam-decision" says who, not what: that is in the item itself.
    const only = !target && /^external:[\w-]+$/.test(on) && you.test(on) && (stripKey(i.summary, pattern) || i.summary);
    const text = only ? only : asked ? stripKey(target.summary, pattern) || target.summary || "" : lost ? `${who}'s part ${target.state === "failed" ? "" : "was "}${target.state}: ${target.summary ?? ""}` : target ? `waiting on ${who}: ${target.summary ?? ""}`
      : QITEM.test(on) ? "waiting on another queue item" : on.replace(/^external:/, "") || i.summary || "no reason given";
    const forYou = asked || (!target && you.test(on));
    return { you: forYou, on: target ? null : on, text: (forYou ? whatIsLeft(text, boss) : text).trim().slice(0, 300), from: seatOf(i.destinationSession), since: i.waiting?.lastMeaningfulChange?.at ?? i.tsUpdated ?? i.tsCreated ?? null };
  }).filter(Boolean).sort((a, b) => time(b.since) - time(a.since))
    .filter((b) => !b.you || (!seen.has(b.text) && seen.add(b.text))); // an ask, and the item that waits for its answer
}

const stripKey = (text, pattern) => String(text ?? "")
  .replace(new RegExp(`^[\\s\\[(]*(?:${pattern})(?:\\s*[+,&/]\\s*(?:${pattern}|\\d+))*[\\])]*[\\s:–—-]*`), "").trim();

// An item filed without a summary goes by its text's first line.
const titled = (i) => (String(i.summary ?? "").trim() ? { ...i, summary: String(i.summary).replace(/\s{2,}/g, " ") }
  : { ...i, summary: (String(i.body ?? "").split("\n").find((l) => l.trim()) ?? "").replace(/^\s*#+\s+/, "").trim().slice(0, 300) });

// A branch whose PR merged, or was closed and not touched since, is only where a
// seat was left. Any other one is work that has no PR yet.
function isWork(b, prs) {
  const own = prs.filter((p) => p.repo === b.repo && p.branch === b.branch);
  const mergedAt = Math.max(0, ...own.filter((p) => p.state === "merged").map((p) => time(p.mergedAt)));
  if (mergedAt) return b.unmerged === true && time(b.committedAt) > mergedAt; // it went on after the merge
  return !own.some((p) => p.state === "closed" && (!b.head || p.head === b.head));
}

// Branches that pull requests go into, and that are nobody's piece of work.
export const LONG_LIVED = /^(?:main|master|trunk|develop|development|dev|integration|test|testing|qa|uat|stage|staging|beta|canary|preview|demo|sandbox|acceptance|rc|hotfix|pre-?prod|production|prod|live|next|v?\d[\w.]*|(?:release|staging)s?(?:[-_/].*)?)$/i;

// The PR whose branch this one goes into: the open one, or else the newest.
// A branch that merged more than once is a shared one too.
const under = (pr, prs) => (!pr.base || LONG_LIVED.test(pr.base) || prs.filter((o) => o.state === "merged" && o.repo === pr.repo && o.branch === pr.base && !o.fork).length > 1 ? undefined
  : prs.filter((o) => o !== pr && o.repo === pr.repo && o.branch === pr.base && !o.fork)
    .sort((a, b) => (b.state === "open") - (a.state === "open") || time(b.updatedAt) - time(a.updatedAt))[0]);

// teams:    [{ rig, issues: "CS-\\d+", url: "https://…/{key}" | null, lead, repos: ["owner/name"], prs }]
//           prs: true when its cards are pull requests; issues is then prPattern(repos)
// queue:    { rig: [queue item] }
// others:   queue items from elsewhere that these wait on (see missingItems)
// branches: { rig: [{ seat, repo, branch, head, committedAt, unmerged }] }; unmerged: head isn't on the main branch
// prs:      [{ repo, number, url, title, branch, base, head, state: "open"|"merged"|"closed",
//              draft, checks: "passing"|"failing"|"pending"|null, updatedAt, mergedAt,
//              conflict: true|false|null (GitHub hasn't worked it out yet),
//              fork: true when the branch is in someone's fork }]
// tracker:  { key: { status, done, title } }, for the issues Jira answered about
export function deriveBoard({ teams, queue, branches, prs, boss, tracker = {}, others = [], now = Date.now() }) {
  queue = Object.fromEntries(Object.entries(queue).map(([rig, items]) => [rig, items.map(titled)]));
  // The PRs that are cards themselves.
  const ownCard = new Map(teams.filter((t) => t.prs).flatMap((t) => prs.filter((p) => t.repos.includes(p.repo)).map((p) => [prKey(p), p])));
  const naming = new Map(); // key -> every item whose summary names the PR
  for (const t of teams.filter((t) => t.prs)) for (const i of queue[t.rig] ?? []) for (const k of namedPrs(i.summary, t.repos)) if (ownCard.has(k)) naming.set(k, [...(naming.get(k) ?? []), i]);
  // What the lead's messages say of a PR, a sentence at a time, for the ready
  // cards: key -> [{ at, item, text, weight }]. Weight: 3 what a report goes out
  // with, 2 a caveat with the boss in it, 1 any other caveat or word of the boss, 0 the rest.
  const spokenOf = new Map(), bossName = boss ? new RegExp(`(?<!\\w)${escape(boss)}(?!\\w)`, "i") : /(?!)/;
  for (const t of teams.filter((t) => t.prs)) for (const i of queue[t.rig] ?? []) {
    if (!involves(i, [`${t.lead}@${t.rig}`]) || i.state === "canceled" || i.state === "failed" || i.closureReason === "canceled") continue;
    const about = new Set(leadingPrs(i.summary, t.repos)), at = time(i.tsCreated), said = new Map();
    const homes = new Set([...about].map((k) => k.split("#")[0])), home = homes.size === 1 ? [...homes][0] : null; // whose a bare "#8" is
    const say = (k, text, weight) => { if (ownCard.has(k) && !(said.get(k)?.get(text) >= weight)) said.set(k, (said.get(k) ?? new Map()).set(text, weight)); };
    // The text's first heading says no more than the summary.
    const text = String(i.body ?? "").replace(/^\s*#+\s.*/, "").replace(/\*\*/g, "").split(/\n+|(?<=[.!?])\s+/);
    for (const s of [String(i.summary ?? ""), ...text].map((s) => s.trim().replace(/\s+/g, " "))) {
      const forThem = bossName.test(s), weight = CAUTION.test(s) ? (forThem ? 2 : 1) : forThem ? 1 : 0;
      for (const k of namedPrs(s, t.repos, home)) say(k, s, weight);
      const tied = s.search(TIED);
      if (tied < 0) continue;
      const which = namedPrs(s.slice(0, tied), t.repos, home); // none: "both", "it"
      for (const k of about) if ((!which.length || which.includes(k)) && namedPrs(s.slice(tied), t.repos, (which.at(-1) ?? k).split("#")[0]).some((o) => o !== k)) say(k, s, 3);
    }
    for (const [k, all] of said) spokenOf.set(k, [...(spokenOf.get(k) ?? []), ...[...all].map(([text, weight]) => ({ at, item: i, text, weight }))]);
  }
  // A branch with no PR: two teams' "fix/login" are two cards.
  const branchKey = (t, b) => `${t.rig} ${b.branch}`, branchCards = new Map(); // key -> branch

  // 1. What each team says about each issue.
  const mine = new Map(teams.map((t) => {
    const issues = new Map();
    const at = (key) => issues.get(key) ?? issues.set(key, { items: [], branches: [] }).get(key);
    if (t.prs) {
      for (const i of queue[t.rig] ?? []) for (const k of leadingPrs(i.summary, t.repos)) if (ownCard.has(k)) at(k).items.push(i);
      for (const b of branches[t.rig] ?? []) {
        if (LONG_LIVED.test(b.branch)) continue;
        const its = prs.filter((p) => p.repo === b.repo && p.branch === b.branch && !p.fork), open = its.filter((p) => p.state === "open");
        if (!open.length && b.unmerged !== false && isWork(b, its)) {
          branchCards.set(branchKey(t, b), b.branch);
          at(branchKey(t, b)).branches.push(b);
        } else for (const p of open.length ? open : its.filter((p) => p.state === "merged")) at(prKey(p)).branches.push(b);
      }
      return [t.rig, issues];
    }
    for (const i of queue[t.rig] ?? []) for (const k of leadingKeys(i.summary, t.issues)) at(k).items.push(i);
    for (const b of branches[t.rig] ?? []) for (const k of branchKeys(b.branch, t.issues)) at(k).branches.push(b);
    return [t.rig, issues];
  }));

  const prsOf = new Map([...ownCard].map(([k, p]) => [k, [p]])); // key -> PRs
  for (const t of teams) for (const pr of prs) {
    if (t.prs || !t.repos.includes(pr.repo)) continue;
    // Like a summary, a title is about the keys it starts with; a later one is
    // context, unless there is nothing else to go by.
    const keys = [...new Set([...branchKeys(pr.branch, t.issues), ...leadingKeys(pr.title, t.issues)])];
    for (const k of keys.length ? keys : keysIn(pr.title, t.issues)) {
      const list = prsOf.get(k) ?? prsOf.set(k, []).get(k);
      if (!list.includes(pr)) list.push(pr);
    }
  }

  // 2. Teams can share repos, so a PR doesn't say whose it is. An issue belongs
  // to the team with the most queue items about it lately, then ever; a branch
  // breaks a tie.
  const owner = new Map();
  const beats = (a, b) => { const i = a.findIndex((x, n) => x !== b[n]); return i >= 0 && a[i] > b[i]; };
  for (const t of teams) for (const [key, e] of mine.get(t.rig)) {
    const lately = e.items.filter((i) => now - time(i.tsUpdated ?? i.tsCreated) < OWNER_DAYS * DAY).length;
    const score = [lately, e.items.length, e.branches.length ? 1 : 0];
    if (!owner.has(key) || beats(score, owner.get(key).score)) owner.set(key, { rig: t.rig, score });
  }
  // An issue nobody mentions, on a PR some team is working on, is that team's too.
  for (const [k, list] of prsOf) if (!owner.has(k) && !ownCard.has(k)) {
    const with_ = [...owner].find(([o]) => !ownCard.has(o) && prsOf.get(o)?.some((p) => p.state === "open" && list.includes(p)));
    if (with_) owner.set(k, { rig: with_[1].rig, score: [0, 0, 0] });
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

  const everything = [...Object.values(queue).flat(), ...others], leads = teams.map((x) => `${x.lead}@${x.rig}`);
  const card = (t, keys) => {
    const [key, ...also] = keys;
    // Whoever has the issue now, what other teams said and left checked out counts.
    const known = teams.flatMap((o) => keys.map((k) => mine.get(o.rig).get(k)).filter(Boolean).map((x) =>
      (o === t ? x : { items: x.items, branches: x.branches.map((b) => ({ ...b, seat: `${b.seat}@${o.rig}` })) })));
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

    // A seat that parked its item until the merge of this very work ("external:merge
    // of web#7") is no reason not to merge it.
    const own = [...open.map(refTo), ...keys.map((k) => `${escape(k)}(?!\\w)`)].join("|"), step = "(?:merge|release|deploy)";
    const ownMerge = new RegExp(`^(?:external:)?\\s*(?:waiting (?:on|for) )?(?:the )?(?:${step}(?: (?:of |for )?(?:${own}))?|(?:${own})[\\s-]*${step})\\s*(?:$|[;,.(])`, "i");
    const queueBlocks = blockersOf(items, everything, boss, t.issues).filter((b) => !(open.length && b.on && ownMerge.test(b.on)));
    // A wait written before the merge was usually for the merge itself.
    const waits = queueBlocks.filter((b) => b.you && (open.length || time(b.since) > lastMerge));

    // A PR that is its own card: once merged or closed it isn't taken up again, and
    // an open one is only of interest while the team is on it.
    const isPr = ownCard.has(key);
    if (isPr && (closed.length || (open.length && !e.branches.length && now - lastItem > OWNER_DAYS * DAY && !items.some((i) => OPEN_STATES.has(i.state))))) return null;

    const working = !isPr && e.branches.some((b) => isWork(b, all));
    const recent = items.some((i) => OPEN_STATES.has(i.state)) || (!closed.length && now - lastItem < RECENT_DAYS * DAY);

    // Taken up again: work given out, or stuck, since the last merge (not its last steps).
    const old = now - lastMerge > DONE_DAYS * DAY;
    const again = !isPr && merged.length > 0 && (items.some((i) => (i.state === "pending" || i.state === "in-progress") && time(i.tsCreated) > lastMerge
        && !leads.includes(i.destinationSession) && !isPerson(i.destinationSession, boss))
      || (old && queueBlocks.some((b) => !b.you && time(b.since) > lastMerge)));

    let stage;
    if (open.length) stage = isPr && open[0].draft ? "building" : "review";
    else if (jira?.done && old) return null; // finished, maybe somewhere this board doesn't look
    else if ((working || again) && !jira?.done) stage = "building";
    else if (merged.length) {
      if (old && !waits.length) return null;
      stage = "done";
    } else if (recent) stage = "building";
    else return null;

    // The other PRs its reports may be about.
    const named = isPr ? naming.get(key) ?? [] : [];
    const siblings = isPr ? [...new Set([...all, ...[...e.items, ...named].flatMap((i) => namedPrs(i.summary, t.repos)).map((k) => ownCard.get(k)).filter(Boolean)])] : all;
    const reports = new Map(open.map((p) => [p, report(p, e.items, leads, siblings, named, isPr)]));
    const readyAt = open.length ? Math.min(...[...reports.values()].map((r) => r.at)) : 0;
    const shown = [...open, ...merged, ...(open.length || merged.length ? [] : closed)].map((p) => ({
      repo: short(p.repo), number: p.number, url: p.url, title: p.title, state: p.state, draft: p.draft,
      checks: p.checks, conflict: p.conflict, mergedAt: p.mergedAt,
      declared: reports.get(p)?.state ?? null,
    }));
    const below = [...new Set(open.map((p) => under(p, prs)))].filter((o) => o && !(o.state === "open" && all.includes(o)));
    const problems = [...open.flatMap(prProblems), ...below.map((o) => (o.state === "open" ? `stacked on ${prKey(o)}, which isn't merged`
      : `still goes into ${prKey(o)}'s branch, and that PR is ${o.state}`))];
    const readyCount = shown.filter((p) => p.declared === "ready").length;
    if (stage === "review" && readyCount === open.length && !problems.length && !open.some((p) => p.draft || p.conflict == null || p.checks === "pending")
      && !queueBlocks.some((b) => !b.you && time(b.since) > readyAt)) stage = "ready"; // a blocker raised since holds it back

    // Once an issue is ready, a seat's own "waiting" row is history; once it
    // merged, only one written after that counts.
    const settled = stage === "ready" || stage === "done";
    const theirs = stage === "ready" ? [] : queueBlocks.filter((b) => !b.you && (stage !== "done" || time(b.since) > lastMerge));
    const blockers = [...problems.map((text) => ({ text, from: "GitHub", since: null })), ...theirs];

    const lastAt = Math.max(lastItem, lastMerge, ...e.branches.map((b) => time(b.committedAt)), ...open.map((p) => time(p.updatedAt)));
    const latest = items[0], word = items.filter((i) => involves(i, leads)).sort((a, b) => time(b.tsCreated) - time(a.tsCreated))[0];
    // Beside its last word: the weightiest caveat since the report and the newest one,
    // or what was said last. A report doesn't settle what waits for the boss, so one
    // of those from the week before it counts too.
    const spoken = stage !== "ready" ? [] : (spokenOf.get(key) ?? []).filter((x) => x.item !== word || x.text !== String(word.summary ?? "").trim().replace(/\s+/g, " ")).toSorted((a, b) => b.at - a.at || b.weight - a.weight);
    const since = spoken.filter((x) => x.weight && x.at >= readyAt);
    const picked = [since.toSorted((a, b) => b.weight - a.weight)[0], since.find((x) => x.weight < 3)];
    const then = [...picked, spoken.find((x) => x.at > time(word?.tsCreated) && !picked.includes(x)),
      spoken.find((x) => x.weight === 2 && x.at < readyAt && x.at > readyAt - 7 * DAY)].filter(Boolean);
    return {
      id: key, key: branchCards.get(key) ?? key, also, stage, url: t.prs ? all[0]?.url ?? null : t.url ? t.url.replace("{key}", () => encodeURIComponent(key.replace(/^#/, ""))) : null, jira,
      title: tracker[key]?.title || stripKey(shown[0]?.title, t.issues) || stripKey(latest?.summary, t.issues) || null,
      prs: shown, ready: { of: open.length, count: readyCount },
      blockers, waits: waits.map((b) => ({ ...b, sinceReady: stage === "ready" && time(b.since) > readyAt })),
      // The rules can't know every way to say "wait": a ready card shows the lead's last words.
      said: stage === "ready" ? stripKey(word?.summary, t.issues) || null : null,
      then: [...new Set(then.map((x) => x.text.slice(0, 300)))].join(" … ") || null,
      quiet: !settled && lastAt > 0 && now - lastAt > QUIET_MS,
      lastAt: lastAt ? new Date(lastAt).toISOString() : null,
      seats: [...new Set(e.branches.map((b) => b.seat))],
      branches: e.branches.map((b) => ({ seat: b.seat, repo: short(b.repo), branch: b.branch })),
      latest: latest ? { summary: latest.summary, from: seatOf(latest.sourceSession), to: seatOf(latest.destinationSession), at: latest.tsUpdated ?? latest.tsCreated } : null,
    };
  };

  const byRecency = (a, b) => time(b.lastAt) - time(a.lastAt);
  const cards = (t, keys) => groups(keys).map((ks) => card(t, ks)).filter(Boolean);
  const own = teams.map((t) => cards(t, [...owner].filter(([, o]) => o.rig === t.rig).map(([k]) => k)).sort(byRecency));
  // Open PRs nobody is on (old ones, dependency bots) are only counted.
  const shownUrls = new Set(own.flat().flatMap((c) => c.prs.map((p) => p.url)));
  const out = teams.map((t, n) => (!t.prs ? { rig: t.rig, issues: own[n] }
    : { rig: t.rig, prs: true, issues: own[n], notShown: prs.filter((p) => p.state === "open" && t.repos.includes(p.repo) && !shownUrls.has(p.url)).length }));

  // Open PRs with a key no team has mentioned: shown, so they aren't lost.
  const loose = [...prsOf].filter(([k, list]) => !owner.has(k) && !ownCard.has(k) && list.some((p) => p.state === "open")).map(([k]) => k);
  const teamFor = (k) => teams.find((t) => !t.prs && prsOf.get(k).some((p) => t.repos.includes(p.repo)) && new RegExp(`^(?:${t.issues})$`).test(k));
  const unowned = teams.flatMap((t) => cards(t, loose.filter((k) => teamFor(k) === t))).sort(byRecency);
  if (unowned.length) out.push({ rig: null, issues: unowned });
  return out;
}

// Two runs of one name, one of them failed: the list doesn't say whether they are
// the same check run again or two different ones.
export const unclearChecks = (rollup) => checksOf(rollup) === "failing"
  && new Set(rollup.map((c) => `${c.workflowName ?? ""}/${c.name ?? c.context ?? ""}`)).size < rollup.length;

// GitHub's list of checks -> one word. A cancelled run stays in the list after
// another replaces it, so it only counts if none of that name started later. Any
// other result counts: runs of the same name can come from different events (push
// and pull_request), and one passing doesn't undo the other failing. A check that
// was skipped or is neutral doesn't count.
export function checksOf(rollup) {
  const all = rollup ?? [], id = (c) => `${c.workflowName ?? ""}/${c.name ?? c.context ?? ""}`;
  const began = (c) => { const at = time(c.startedAt); return at > 0 ? at : Infinity; }; // not started yet: the newest
  const replaced = (c) => c.conclusion === "CANCELLED" && all.some((o) => o !== c && id(o) === id(c) && began(o) > began(c));
  const states = all.filter((c) => !replaced(c)).map((c) => c.conclusion || c.state || c.status);
  if (!states.length) return null;
  if (states.some((s) => ["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"].includes(s))) return "failing";
  const ran = states.filter((s) => !["SKIPPED", "NEUTRAL"].includes(s));
  return !ran.length ? null : ran.every((s) => s === "SUCCESS") ? "passing" : "pending"; // STALE too: it never gave a result
}
