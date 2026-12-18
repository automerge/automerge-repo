import { next as A } from "@automerge/automerge/slim"
import type { Signing } from "../DocType.js"
import { type AutomergeDoc, withPatchSource } from "./helpers.js"

export const signing: Signing<AutomergeDoc> = {
  requests: doc => A.signingRequests(doc),
  hasUnpublishedChanges: doc => A.hasUnpublishedChanges(doc),
  insert(doc, signatures) {
    const { doc: next, outcome } = A.insertSignatures(doc, signatures)
    if (outcome.status === "rejected")
      return { state: doc, error: new Error(outcome.reason) }

    // Even a partially successful batch supersedes the old Automerge doc.
    const state = withPatchSource(next, "insertSignatures")
    if (outcome.status === "publicationFailed")
      return { state, error: new Error(outcome.error) }
    for (const { result } of outcome.insertions) {
      if (!result.ok) return { state, error: new Error(result.error) }
      if (result.insert === "droppedOverflow")
        return { state, error: new Error("Automerge signature overflow") }
    }
    return { state }
  },
}
