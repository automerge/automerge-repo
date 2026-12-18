import type * as N from "@automerge/subduction"
import type { SubductionBackend, SubductionEvent } from "../src/index.js"

type Built = { node: N.Subduction; options: N.SubductionOptions }

/** Native nodes built by backends, by signer peer ID; the latest wins. Filled
 * by the `@automerge/subduction/slim` mock in `setup.ts`. */
export const nodes = new Map<string, Built>()

export const hex = (bytes: Uint8Array) =>
  Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("")

function built(backend: SubductionBackend): Built {
  const entry = nodes.get(backend.peerId)
  if (!entry) throw new Error(`No native node for ${backend.peerId}`)
  return entry
}

/** The native node most recently built for `backend`'s signer. */
export const nodeOf = (backend: SubductionBackend) => built(backend).node

/** The options `backend` built its native node with. */
export const optionsOf = (backend: SubductionBackend) => built(backend).options

/** Drain lookup and auxiliary progress for a test expecting an empty lookup. */
export async function waitForIdle(iterator: AsyncIterator<SubductionEvent>) {
  for (;;) {
    const next = await iterator.next()
    if (next.done) throw new Error("Stream ended before lookup became idle")
    const event = next.value
    switch (event.type) {
      case "lookup-progress":
        if (event.state === "idle") return event
        break
      case "peer-states":
      case "remote-heads":
      case "extension":
        break
      default:
        throw new Error(`Expected an idle empty lookup, got ${event.type}`)
    }
  }
}
