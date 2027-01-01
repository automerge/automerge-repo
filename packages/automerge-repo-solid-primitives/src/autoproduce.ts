import type { DocHandleChangePayload } from "@automerge/automerge-repo/slim"
import {
  applyPatch,
  Counter,
  isCounter,
  type Patch,
  type Prop,
} from "@automerge/automerge/slim"
import { detach } from "./detach.js"

/**
 * convert automerge patches to solid producer operations
 * @param payload the
 * [DocHandleChangePayload](https://automerge.org/automerge-repo/interfaces/_automerge_automerge_repo.DocHandleChangePayload.html)
 * from the handle.on("change
 * @returns a callback for an immer-like function. e.g.
 * [produce](https://docs.solidjs.com/reference/store-utilities/produce) for
 * [Solid
 * Stores](https://docs.solidjs.com/reference/store-utilities/create-store)
 */
export default function autoproduce<T>(
  payload: DocHandleChangePayload<T>
): (doc: T) => void {
  return (doc: T) => {
    for (const patch of payload.patches) applyToPlain(doc, patch)
  }
}

/** `applyPatch` for a plain copy of a document. On one, Automerge's rejects
 * deleting a map key and incrementing a `Counter`. It also puts the patch's own
 * maps and lists in the copy, though other listeners and later diffs get them
 * too. */
function applyToPlain(doc: unknown, patch: Patch) {
  const parent = parentOf(doc, patch.path)
  const prop = patch.path[patch.path.length - 1]
  const target = parent?.[prop]

  if (patch.action === "put") {
    applyPatch(doc, { ...patch, value: detach(patch.value) })
  } else if (patch.action === "insert") {
    applyPatch(doc, { ...patch, values: patch.values.map(detach) })
  } else if (patch.action === "del" && parent && !Array.isArray(parent)) {
    delete parent[prop]
  } else if (patch.action === "inc" && parent && isCounter(target)) {
    // A new Counter, as the store only notices an assignment
    parent[prop] = new Counter(target.value + patch.value)
  } else {
    applyPatch(doc, patch)
  }
}

/** The map or list holding the last step of `path`, or undefined if that is in
 * a text, or in a block marker, which plain text has as a character. */
function parentOf(
  doc: unknown,
  path: Prop[]
): Record<Prop, unknown> | undefined {
  let parent = doc
  for (const prop of path.slice(0, -1)) {
    if (parent === null || typeof parent !== "object") return undefined
    parent = (parent as Record<Prop, unknown>)[prop]
  }
  if (parent === null || typeof parent !== "object") return undefined
  return parent as Record<Prop, unknown>
}
