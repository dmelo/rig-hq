// The floor plan: one rectangular building. Rooms sit in rows above and below
// hallways; every row is as wide as the building and every room as tall as its
// row, so there are no gaps between them. A hallway down the left side joins
// the others. No drawing here and no page state, so it can be tested.
"use strict";

const WALL = 11, SIDE = 2, CORR = 18, SPINE = 18; // wall depth, wall thickness, hallway widths
const DW = 28, DW_MAX = 44, AISLE = 12, PAIR_H = 44, PAIR_GAP = 16; // desk grid
const BOSS_W = 184, BOSS_H = 124;
const TABLE_DX = 42, TABLE_DX_MAX = 60, TABLE_DY = 36;
const EDGE = 4; // grounds around the building

const sum = (rooms) => rooms.reduce((n, r) => n + r.w, 0);
const tallest = (rooms) => Math.max(0, ...rooms.map((r) => r.h));

// The smallest size each kind of room can have; the plan only makes them bigger.
const bossRoom = () => ({ kind: "boss", w: BOSS_W, h: BOSS_H });

const rigHeight = (pairs) => WALL + 4 + pairs * PAIR_H + (pairs - 1) * PAIR_GAP + 10 + SIDE;
function rigRoom(rig) {
  const n = Math.max(1, rig.seats.length);
  const cols = Math.min(4, Math.max(1, Math.ceil(n / 2)));
  const pairs = Math.ceil(n / (cols * 2));
  return { kind: "rig", rig, cols, pairs, w: SIDE * 2 + AISLE + cols * DW + 12, h: rigHeight(pairs) };
}

const COFFEE_PAD = SIDE * 2 + AISLE + 8;
function coffeeRoom(seatCount) {
  const tables = Math.max(2, Math.ceil(seatCount / 4));
  return fitTables({ kind: "coffee", tables, w: COFFEE_PAD + 4 * TABLE_DX });
}
// As many tables per row as the width takes, so a wider coffee room is a shorter one.
function fitTables(r) {
  const tcols = Math.max(1, Math.min(r.tables, Math.floor((r.w - COFFEE_PAD) / TABLE_DX)));
  const trows = Math.ceil(r.tables / tcols);
  return Object.assign(r, { tcols, trows, h: WALL + 20 + trows * TABLE_DY + 8 + SIDE });
}

// Rooms into rows, in order: above a hallway, then below it, then the next hallway.
function pack(rooms, avail) {
  const bands = [];
  let band = null, left = 0;
  for (const r of rooms) {
    if (band && (!band.top.length || (!band.bottom.length && left + sum(band.top) + r.w <= avail))) band.top.push(r);
    else if (band && (!band.bottom.length || SPINE + sum(band.bottom) + r.w <= avail)) band.bottom.push(r);
    else { left = band ? SPINE : 0; bands.push((band = { top: [r], bottom: [], left })); }
  }
  return bands;
}

// One row, stretched from x0 to x1; each room gets extra width in proportion.
function placeRow(rooms, x0, x1, y, h, doorSide, band) {
  const natural = sum(rooms), extra = x1 - x0 - natural;
  let x = x0, before = 0;
  for (const r of rooms) {
    before += r.w;
    const right = x0 + before + Math.round((extra * before) / natural);
    Object.assign(r, { x, y, w: right - x, h, doorSide, band });
    x = right;
  }
}

// Places the rooms. With `cafe`, the coffee room goes under the rooms at the
// left of the last row, its door on the left hallway, and the rest of that row
// reaches down beside it.
function build(rooms, avail, cafe) {
  const bands = pack(rooms, avail), last = bands.at(-1);
  if (cafe && !last.bottom.length) return null; // nothing to go under
  const w = Math.max(cafe ? SPINE + cafe.w : 0, ...bands.flatMap((b, i) => [b.left + sum(b.top), (b === last && !cafe ? 0 : SPINE) + sum(b.bottom)]));
  let y = EDGE;
  bands.forEach((b, i) => {
    const h = tallest(b.top);
    placeRow(b.top, b.left, w, y, h, "bottom", i);
    b.corrY = y + h; b.cy = b.corrY + CORR / 2; b.right = w;
    y = b.corrY + CORR;
    if (!b.bottom.length) return;
    if (b !== last || !cafe) { // the left hallway ends at the last one, so the last row starts at the edge
      const low = tallest(b.bottom);
      placeRow(b.bottom, b === last ? 0 : SPINE, w, y, low, "top", i);
      y += low;
      return;
    }
    let n = 1;
    while (n < b.bottom.length && sum(b.bottom.slice(0, n)) < cafe.w) n++;
    const over = b.bottom.slice(0, n), beside = b.bottom.slice(n);
    const overH = tallest(over), besideH = tallest(beside);
    placeRow(b.bottom, SPINE, w, y, overH, "top", i);
    const end = over.at(-1);
    fitTables(Object.assign(cafe, { w: end.x + end.w - SPINE }));
    const low = Math.max(overH + cafe.h, besideH);
    for (const r of beside) r.h = low;
    Object.assign(cafe, { x: SPINE, y: y + overH, h: low - overH, doorSide: "left", band: -1 });
    y += low;
  });
  return { bands, w, h: y, spineEnd: cafe ? y : last.corrY + CORR };
}

// rooms: the boss's first, the coffee room last. Sets each one's x, y, w, h,
// doorSide and band, choosing whichever place for the coffee room is shorter.
function floorPlan(rooms, avail) {
  const attempt = (tuck) => {
    const copies = rooms.map((r) => ({ ...r }));
    const plan = tuck ? build(copies.slice(0, -1), avail, copies.at(-1)) : build(copies, avail, null);
    return plan && { ...plan, copies };
  };
  const plain = attempt(false), tucked = attempt(true);
  const best = tucked && tucked.h < plain.h ? tucked : plain;
  rooms.forEach((r, i) => Object.assign(r, best.copies[i]));
  const cafe = rooms.at(-1); // a wider room can seat more tables per row
  if (best === plain) { const h = cafe.h; fitTables(cafe); cafe.h = h; }
  return { bands: best.bands, w: best.w, h: best.h, spineEnd: best.spineEnd };
}

// Where a seat's desk is in its room. Desks spread out with the room, up to a point.
function seatGeom(r, i) {
  const per = r.cols * 2, p = Math.floor(i / per), j = i % per;
  const row = j < r.cols ? 0 : 1, k = j % r.cols;
  const room = r.w - SIDE * 2 - AISLE - 12, dw = Math.min(DW_MAX, room / r.cols);
  const spare = Math.max(0, r.h - rigHeight(r.pairs)) / (r.pairs + 1);
  const pairY = Math.round(r.iy + 4 + spare * (p + 1) + p * (PAIR_H + PAIR_GAP));
  const cx = Math.round(r.ix + AISLE + (room - dw * r.cols) / 2 + k * dw + dw / 2);
  return row === 0
    ? { row, cx, deskY: pairY + 16, x: cx, y: pairY + 18, dir: "down", aisleY: pairY + 2 }
    : { row, cx, deskY: pairY + 23, x: cx - 2, y: pairY + 42, dir: "up", aisleY: pairY + PAIR_H + 3 };
}

// The top left corner of each table in the coffee room.
function tablesIn(r) {
  const room = r.w - COFFEE_PAD, dx = Math.min(TABLE_DX_MAX, room / r.tcols);
  const left = r.ix + AISLE + (room - dx * r.tcols) / 2 + (dx - TABLE_DX) / 2 + 18;
  return Array.from({ length: r.tables }, (_, t) => ({ x: Math.round(left + (t % r.tcols) * dx), y: r.iy + 26 + Math.floor(t / r.tcols) * TABLE_DY }));
}
