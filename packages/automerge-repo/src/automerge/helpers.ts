import { next as A } from "@automerge/automerge/slim"
import { uint8ArrayToHexString } from "../sedimentree/hex.js"

/** @internal An Automerge document state, kept opaque to `Repo`. */
export type AutomergeDoc = A.Doc<any>

/** Repo only assigns a local author when the backend requires attestation. */
export const initOptions = (key?: Uint8Array) =>
  key ? { attested: true, author: uint8ArrayToHexString(key) } : {}

/** @internal A clone inherits its attestation mode, but not necessarily its author. */
export function cloneAutomerge(
  doc: AutomergeDoc,
  key?: Uint8Array
): AutomergeDoc {
  if (Boolean(A.getAuthor(doc)) !== Boolean(key))
    throw new Error("Cannot clone between signed and unsigned documents")
  return key
    ? A.clone(doc, { author: uint8ArrayToHexString(key) })
    : A.clone(doc)
}

/** @internal Decode an Automerge document binary (for `Repo.import`). */
export const loadAutomerge = (
  binary: Uint8Array,
  key?: Uint8Array
): AutomergeDoc => A.load(binary, initOptions(key))

/** @internal Encode an Automerge document as a binary (for `Repo.export`). */
export function saveAutomerge(doc: AutomergeDoc): Uint8Array {
  if (A.hasUnpublishedChanges(doc))
    throw new Error("Cannot export a document with unpublished changes")
  return A.save(doc)
}

/** @internal Ensure an Automerge document has at least one commit before creating
 * a new document on the backend. */
export const ensureAutomergeCommit = (doc: AutomergeDoc): AutomergeDoc =>
  A.getHeads(doc).length ? doc : A.emptyChange(doc)

const patchSources = new WeakMap<A.Doc<any>, A.PatchSource>()

/** @internal Record the Automerge operation that produced `doc`, for `patchInfo.source`. */
export function withPatchSource<D extends A.Doc<any>>(
  doc: D,
  source: A.PatchSource
): D {
  patchSources.set(doc, source)
  return doc
}

/** @internal The Automerge operation that produced `doc`, defaulting to `"change"`. */
export function patchSourceOf(doc: A.Doc<any>): A.PatchSource {
  return patchSources.get(doc) ?? "change"
}
