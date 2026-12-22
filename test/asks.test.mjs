import { test } from "node:test";
import assert from "node:assert/strict";
import { asksFrom, toAsk } from "../asks.mjs";

// Shaped like an OpenRig 0.7.32 attention item; text made up.
const item = {
  qitemId: "qitem-1",
  sourceSession: "dev-web@demo",
  destinationSession: "boss@external",
  state: "pending",
  priority: "routine",
  summary: "Run the browser check myself or hand it on?",
  body: "Tests are green.\n\nChoice: \"Run it myself\" or \"Hand it on\".",
  humanIntent: "decision",
  blockedOn: null,
  tsCreated: "2026-01-02T10:00:00.000Z",
  waiting: { actionableSince: "2026-01-02T10:00:01.000Z" },
};

test("maps the fields the panel shows", () => {
  assert.deepEqual(toAsk(item), {
    id: "qitem-1", from: "dev-web@demo", to: "boss@external",
    summary: "Run the browser check myself or hand it on?",
    body: "Tests are green.\n\nChoice: \"Run it myself\" or \"Hand it on\".",
    intent: "decision", priority: "routine", state: "pending",
    since: "2026-01-02T10:00:01.000Z", blockedOn: null,
  });
});

test("falls back to the body's first line, then a placeholder, for the summary", () => {
  assert.equal(toAsk({ qitemId: "a", body: "\n  first line\nsecond" }).summary, "first line");
  assert.equal(toAsk({ qitemId: "a" }).summary, "(no summary)");
});

test("uses tsCreated when the item has no waiting block", () => {
  assert.equal(toAsk({ qitemId: "a", tsCreated: "2026-01-01T00:00:00Z" }).since, "2026-01-01T00:00:00Z");
});

test("cuts a very long body", () => {
  const a = toAsk({ qitemId: "a", body: "x".repeat(5000) });
  assert.equal(a.body.length, 4001);
  assert.ok(a.body.endsWith("…"));
});

test("reads a bare array or {items}, drops rows without an id, oldest first", () => {
  const newer = { ...item, qitemId: "new", waiting: { actionableSince: "2026-01-03T00:00:00Z" } };
  assert.deepEqual(asksFrom([newer, item, { summary: "no id" }]).map((a) => a.id), ["qitem-1", "new"]);
  assert.deepEqual(asksFrom({ items: [item] }).map((a) => a.id), ["qitem-1"]);
  assert.deepEqual(asksFrom(null), []);
});
