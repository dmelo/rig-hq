// How often to ask the daemon. It is shared with the rigs, so when its answers
// get slow every read here waits longer for its next turn, and goes back to its
// usual pace as they get quick again.

const SLOW_MS = 3000; // a small read normally takes well under a second
const STEP_MS = 5000; // requests sent together say the same thing once
const MOST = 8;

export function pacer(clock = Date.now) {
  let stretch = 1, stepped = -Infinity, slowAt = -Infinity;
  return {
    // How long a read took; Infinity when no answer came.
    saw(ms) {
      const now = clock(), slow = ms >= SLOW_MS;
      if (slow) slowAt = now;
      if (now - stepped < STEP_MS || (!slow && (stretch === 1 || now - slowAt < STEP_MS))) return;
      stepped = now;
      stretch = slow ? Math.min(MOST, stretch * 2) : stretch / 2;
    },
    // The wait before a read that normally runs every `base` ms, at most `max`.
    gap: (base, max) => Math.min(max, base * stretch),
  };
}
