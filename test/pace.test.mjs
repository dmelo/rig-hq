import { test } from "node:test";
import assert from "node:assert/strict";
import { pacer } from "../pace.mjs";

// A pacer on a clock of its own; `gap` is that of a 5 s read that may wait 30 s.
const paced = () => { let t = 0; const p = pacer(() => t); return { later: (s) => { t += s * 1000; }, slow: () => p.saw(20000), fast: () => p.saw(100), gap: () => p.gap(5000, 30000) / 1000, p }; };

test("a daemon that answers quickly is asked at the usual pace", () => {
  const c = paced();
  for (let i = 0; i < 5; i++) { c.fast(); c.later(5); }
  assert.equal(c.gap(), 5);
});

test("the gap doubles while answers are slow, up to the read's own limit", () => {
  const c = paced(), gaps = [];
  for (let i = 0; i < 5; i++) { c.slow(); gaps.push(c.gap()); c.later(15); }
  assert.deepEqual(gaps, [10, 20, 30, 30, 30]);
  assert.equal(c.p.gap(60000, 240000), 240000);
});

test("requests sent together count once", () => {
  const c = paced();
  for (let i = 0; i < 16; i++) c.slow();
  assert.equal(c.gap(), 10);
});

test("one round of reads that wait for each other is a step or two, not all of them", () => {
  const c = paced();
  for (let i = 0; i < 4; i++) { c.later(6); c.slow(); }
  assert.equal(c.gap(), 20);
});

test("after a while of asking nothing it starts over", () => {
  const c = paced();
  for (let i = 0; i < 4; i++) { c.slow(); c.later(15); }
  c.later(60);
  assert.equal(c.gap(), 30);
  c.later(60);
  assert.equal(c.gap(), 5);
});

test("no answer at all is slow", () => {
  const c = paced();
  c.p.saw(Infinity);
  assert.equal(c.gap(), 10);
});

test("it goes back step by step, and a quick answer among slow ones doesn't count", () => {
  const c = paced(), gaps = [];
  for (let i = 0; i < 4; i++) { c.slow(); c.later(15); }
  c.slow(); c.fast();
  assert.equal(c.gap(), 30);
  for (let i = 0; i < 4; i++) { c.later(10); c.fast(); gaps.push(c.gap()); }
  assert.deepEqual(gaps, [20, 10, 5, 5]);
});
