import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

// layout.js is a plain page script: run it, then take its functions.
const { bossRoom, rigRoom, coffeeRoom, floorPlan, seatGeom, tablesIn } = vm.runInNewContext(
  `${readFileSync(new URL("../public/layout.js", import.meta.url), "utf8")};({ bossRoom, rigRoom, coffeeRoom, floorPlan, seatGeom, tablesIn })`);

const offices = [[], [1], [9], [3, 3], [7, 4, 6], [9, 9, 8, 3, 10], [9, 9, 8, 3, 10, 12, 1, 20, 5]];
const widths = [260, 330, 400, 460, 481, 520, 600, 700, 900, 1200];
const plan = (seats, avail) => {
  const rooms = [bossRoom(), ...seats.map((n) => rigRoom({ seats: Array(n).fill({}) })), coffeeRoom(seats.reduce((a, b) => a + b, 0))];
  const least = rooms.map((r) => ({ w: r.w, h: r.h }));
  const p = floorPlan(rooms, avail);
  for (const r of rooms) Object.assign(r, { ix: r.x + 2, iy: r.y + 11 });
  return { ...p, rooms, least };
};
const each = (check) => { for (const s of offices) for (const w of widths) check(plan(s, w), `seats ${s} width ${w}`); };

test("the building is a full rectangle: rooms and hallways cover it once, with no gaps", () => {
  each(({ rooms, bands, w, h, spineEnd }, at) => {
    const parts = [...rooms, ...bands.map((b) => ({ x: 0, y: b.corrY, w, h: 18 }))];
    // the left hallway, between the horizontal ones
    let y = bands[0].corrY + 18;
    for (const b of bands.slice(1)) { parts.push({ x: 0, y, w: 18, h: b.corrY - y }); y = b.corrY + 18; }
    if (spineEnd > y) parts.push({ x: 0, y, w: 18, h: spineEnd - y });
    for (const a of parts) assert.ok(a.x >= 0 && a.y >= 4 && a.x + a.w <= w && a.y + a.h <= h, `outside: ${at}`);
    for (const a of parts) for (const b of parts) if (a !== b)
      assert.ok(!(a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h), `overlap: ${at}`);
    assert.equal(parts.reduce((n, p) => n + p.w * p.h, 0), w * (h - 4), `gap: ${at}`);
  });
});

test("no room is narrower than it needs, and rig rooms and the office keep their height", () => {
  each(({ rooms, least }, at) => rooms.forEach((r, i) => {
    assert.ok(r.w >= least[i].w, at);
    if (r.kind !== "coffee") assert.ok(r.h >= least[i].h, at);
  }));
});

test("desks and tables stay inside their room and apart", () => {
  each(({ rooms }, at) => { for (const r of rooms) {
    const spots = r.kind === "rig" ? r.rig.seats.map((_, i) => seatGeom(r, i)).map((g) => ({ x: g.cx, y: g.y, half: 12, below: 5 }))
      : r.kind === "coffee" ? tablesIn(r).map((t) => ({ x: t.x, y: t.y, half: 15, below: 13 })) : [];
    for (const s of spots) assert.ok(s.x - s.half >= r.x + 2 && s.x + s.half <= r.x + r.w - 2 && s.y > r.y + 11 && s.y + s.below <= r.y + r.h - 2, `${r.kind}: ${at}`);
    for (const a of spots) for (const b of spots) if (a !== b) assert.ok(Math.abs(a.x - b.x) >= a.half * 2 || Math.abs(a.y - b.y) >= 20, `${r.kind}: ${at}`);
  } });
});

test("a building of several rooms fits the width it was given", () => {
  for (const w of widths) assert.ok(plan([9, 9, 8, 3, 10], w).w <= w);
});
