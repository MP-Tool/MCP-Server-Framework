/**
 * Runs an action at most once, for callbacks that several events can trigger.
 *
 * @module utils/once
 */

/** Wraps an action so that only the first call runs it. */
export function once(action: () => void): () => void {
  let done = false;
  return () => {
    if (done) return;
    done = true;
    action();
  };
}
