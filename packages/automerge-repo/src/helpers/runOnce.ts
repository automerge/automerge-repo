/**
 * An unsubscribe function that calls `stop` once, then drops it. A closure
 * keeps everything its enclosing scopes capture, so an unsubscribe function
 * the caller keeps must not be made in the scope of the subscription: made
 * here, it holds only `stop`, and nothing once called.
 */
export function runOnce(stop: () => void): () => void {
  let pending: (() => void) | undefined = stop
  return () => {
    const run = pending
    pending = undefined
    run?.()
  }
}
