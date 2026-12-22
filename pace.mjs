// How often to ask the daemon. It is shared with the rigs, so when its answers
// get slow every read here waits longer for its next turn, and goes back to its
// usual pace as they get quick again.

const SLOW_MS = 3000; // a small read normally takes well under a second
const UP_MS = 15000, DOWN_MS = 5000; // at least this long between steps: one round has many answers
const FORGET_MS = 120000; // nothing asked for this long: what it was like then says little
const MOST = 8;

export function pacer(clock = Date.now) {
  let stretch = 1, stepped = -Infinity, slowAt = -Infinity, heard = -Infinity;
  const forget = () => { if (clock() - heard > FORGET_MS) stretch = 1; };
  return {
    // How long a read took; Infinity when no answer came.
    saw(ms) {
      const now = clock(), slow = ms >= SLOW_MS;
      forget();
      heard = now;
      if (slow) slowAt = now;
      if (now - stepped < (slow ? UP_MS : DOWN_MS) || (!slow && (stretch === 1 || now - slowAt < DOWN_MS))) return;
      stepped = now;
      stretch = slow ? Math.min(MOST, stretch * 2) : stretch / 2;
    },
    // The wait before a read that normally runs every `base` ms, at most `max`.
    gap: (base, max) => { forget(); return Math.min(max, base * stretch); },
  };
}
