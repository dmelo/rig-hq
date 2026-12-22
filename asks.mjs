// Asks for you: the open queue items OpenRig counts as needing a person
// (GET /api/queue/list?attention=1, which the daemon documents as the source
// for its UI's "Action required" and "Approval" views). A seat at a prompt is a different thing, shown under "Waiting for
// you"; an ask is a question a seat filed for a person and is waiting on.

const BODY_MAX = 4000;

// One daemon queue item -> what the panel shows. Missing fields stay null.
export function toAsk(item) {
  const body = String(item.body ?? "").trim();
  return {
    id: item.qitemId,
    from: item.sourceSession ?? null,
    to: item.destinationSession ?? null,
    summary: String(item.summary ?? "").trim() || firstLine(body) || "(no summary)",
    body: body.length > BODY_MAX ? `${body.slice(0, BODY_MAX)}…` : body,
    intent: item.humanIntent ?? null, // decision | update | null
    priority: item.priority ?? null,
    state: item.state ?? null,
    since: item.waiting?.actionableSince ?? item.tsCreated ?? null,
    blockedOn: item.blockedOn ?? null,
  };
}

// The list route answers with a bare array (0.7.32); accept {items} too.
export function asksFrom(payload) {
  const items = Array.isArray(payload) ? payload : Array.isArray(payload?.items) ? payload.items : [];
  return items.filter((i) => i?.qitemId).map(toAsk)
    .sort((a, b) => String(a.since ?? "").localeCompare(String(b.since ?? "")));
}

function firstLine(text) {
  return text.split("\n").find((l) => l.trim())?.trim().slice(0, 160) ?? "";
}
