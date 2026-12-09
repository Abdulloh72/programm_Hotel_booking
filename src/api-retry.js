// src/api-retry.js
// P11 Step 6: retrying without making the problem worse.
//
// Two rules, and a third that matters more than both:
//   backoff   wait longer after each failure - 100 ms, 200, 400 ... up to a 3200 ms ceiling
//   jitter    wait a RANDOM time between 0 and that ceiling, so clients that failed together
//             do not come back together (retry storm)
//   deadline  stop when the next wait would pass the moment the caller stops waiting

export const BASE_MS = 100;
export const CEILING_MS = 3200;

// Full jitter: anywhere from 0 to the ceiling, both included.
const anyWaitUpTo = ceiling => Math.floor(Math.random() * (ceiling + 1));
const pauseFor = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
const monotonicNow = () => performance.now();

// Runs operation until it answers without throwing, or until the deadline.
// The last failure is rethrown once the deadline budget is exhausted.
export async function withBackoff(
  operation,
  deadlineMs,
  { wait = anyWaitUpTo, sleep = pauseFor, now = monotonicNow } = {}
) {
  const start = now();
  let ceiling = BASE_MS;

  while (true) {
    try {
      return await operation();
    } catch (error) {
      const pause = wait(ceiling);
      // Ask BEFORE waiting: a wait that ends past the deadline is wasted work.
      if (now() - start + pause > deadlineMs) {
        throw error;
      }
      await sleep(pause);
      ceiling = Math.min(ceiling * 2, CEILING_MS);
    }
  }
}
