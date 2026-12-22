// Demo mode: invented rigs whose seats wander between working, idle and
// needing the boss, and hand each other work. For screenshots, for trying the
// office without an OpenRig daemon, and for working on the page itself.

const RIGS = {
  "acme-web": ["pm.lead", "orch.lead", "dev.api", "dev.web", "dev.db", "review.rev", "review.codex"],
  "data-pipeline": ["orch.lead", "dev.etl", "dev.ml", "review.rev"],
  "mobile": ["pm.lead", "orch.lead", "dev.ios", "dev.android", "review.rev", "review.codex"],
};

const ASKS = [
  "Implement the export endpoint; brief in work/briefs/export.md",
  "Review PR #42: pagination on /orders",
  "Fix the flaky login test on CI",
  "Add retry with backoff to the webhook sender",
  "Migrate the settings page to the new form library",
  "Spike: can we stream the report instead of buffering it?",
];
const BACKS = [
  "PR #42 ready: CI green, both findings fixed",
  "Fix first: the cursor skips rows when two share a timestamp",
  "Done: retries capped at 5, jitter added, tests cover the cap",
  "Blocked: need a decision on the CSV column order",
  "Ready: screenshots of every changed page in the review",
];

// The work board, one invented issue for each thing a card can say.
function demoBoard() {
  const ago = (h) => new Date(Date.now() - h * 3600e3).toISOString();
  const pr = (repo, number, o = {}) => ({ repo, number, url: `https://github.com/example/${repo}/pull/${number}`, title: "", state: "open", draft: false, checks: "passing", conflict: false, mergedAt: null, declared: null, ...o });
  const card = (key, stage, title, h, o = {}) => ({ key, also: [], stage, url: null, title, prs: [], ready: { of: 0, count: 0 }, blockers: [], waits: [], quiet: false, lastAt: ago(h), seats: [], branches: [], latest: null, ...o });
  const merged = (repo, n, h) => pr(repo, n, { state: "merged", mergedAt: ago(h) });
  return { updatedAt: new Date().toISOString(), stale: [], error: null, teams: [
    { rig: "acme-web", issues: [
      card("WEB-142", "ready", "Pagination on /orders", 1, { prs: [pr("web", 42, { declared: "ready" }), pr("api", 88, { declared: "ready" })], ready: { of: 2, count: 2 }, latest: { from: "orch-lead", to: "pm-lead", at: ago(1), summary: "WEB-142 READY: web#42 at 1a2b3c4, api#88 at 5d6e7f8" } }),
      card("WEB-150", "review", "CSV export", 2, { prs: [pr("api", 91, { checks: "failing" }), pr("web", 45, { declared: "ready" })], ready: { of: 2, count: 1 }, blockers: [{ text: "CI failing in api#91", from: "GitHub", since: null }], waits: [{ you: true, text: "decide the CSV column order", from: "pm-lead", since: ago(3) }] }),
      card("WEB-153", "building", "Move the settings page to the new form library", 1, { seats: ["dev-web"], branches: [{ seat: "dev-web", repo: "web", branch: "WEB-153" }] }),
      card("WEB-138", "done", "Retry with backoff in the webhook sender", 30, { prs: [merged("api", 85, 30)], waits: [{ you: true, text: "check the retry rate in production", from: "pm-lead", since: ago(20) }] }),
      card("WEB-131", "done", "Fix the flaky login test", 60, { prs: [merged("web", 39, 60)] }),
    ] },
    { rig: "data-pipeline", issues: [
      card("DATA-77", "building", "Stream the report instead of buffering it", 1, { seats: ["dev-etl"], blockers: [{ text: "waiting on dev-ml: feature schema", from: "dev-etl", since: ago(5) }] }),
      card("DATA-70", "review", "Backfill June", 52, { prs: [pr("pipeline", 12, { declared: "changed" })], ready: { of: 1, count: 0 }, quiet: true }),
    ] },
    { rig: "mobile", issues: [card("MOB-9", "review", "Biometric lock", 4, { prs: [pr("app", 31)], ready: { of: 1, count: 0 } })] },
  ] };
}

const pick = (a) => a[Math.floor(Math.random() * a.length)];

export function startDemo({ state, history, broadcast, HISTORY }) {
  const seats = [];
  state.rigs = Object.entries(RIGS).map(([name, ids], ri) => ({
    id: `demo-${ri}`,
    name,
    status: "running",
    seats: ids.map((logicalId) => {
      const [pod, member] = logicalId.split(".");
      const seat = {
        session: `${pod}-${member}@${name}`,
        seat: `${pod}-${member}`,
        logicalId,
        pod,
        runtime: member === "codex" ? "codex" : "claude-code",
        lifecycle: "running",
        state: Math.random() < 0.35 ? "running" : "idle",
        reason: null,
        pending: 0,
        inProgress: 0,
        lastActivityAt: new Date().toISOString(),
        attach: `tmux attach -t ${pod}-${member}@${name}`,
      };
      seats.push(seat);
      return seat;
    }),
  }));
  Object.assign(state, { daemonOk: true, error: null, updatedAt: new Date().toISOString() });

  // Seats change state now and then; a few need the boss.
  setInterval(() => {
    const s = pick(seats);
    const r = Math.random();
    s.state = r < 0.45 ? "running" : r < 0.9 ? "idle" : "needs_input";
    s.reason = s.state === "needs_input" ? pick(["permission_prompt", "selection_prompt"]) : null;
    s.lastActivityAt = new Date().toISOString();
    state.updatedAt = s.lastActivityAt;
    broadcast({ kind: "state", state });
  }, 2500);

  // Work flows down from orch-lead and comes back up.
  const talk = () => {
    const rig = pick(state.rigs);
    const orch = rig.seats.find((x) => x.pod === "orch");
    const other = pick(rig.seats.filter((x) => x !== orch));
    const down = Math.random() < 0.55;
    const ev = {
      kind: "talk",
      verb: Math.random() < 0.3 ? "says" : down ? "asks" : "hands back",
      from: down ? orch.session : other.session,
      to: down ? other.session : orch.session,
      summary: down ? pick(ASKS) : pick(BACKS),
      at: Date.now(),
    };
    if (Math.random() < 0.1) Object.assign(ev, { verb: "answers a prompt for", override: true, summary: "decline the rm -rf approval prompt so the seat is unblocked" });
    history.push(ev);
    if (history.length > HISTORY) history.shift();
    broadcast(ev);
    // The recipient picks the work up; now and then a seat finishes something.
    if (ev.verb === "asks") setTimeout(() => broadcast({ kind: "claimed", session: ev.to, at: Date.now() }), 1500);
    if (Math.random() < 0.4) broadcast({ kind: "done", session: pick(seats).session, at: Date.now() });
    setTimeout(talk, 4000 + Math.random() * 6000);
  };
  setTimeout(talk, 3000);
  return demoBoard();
}
