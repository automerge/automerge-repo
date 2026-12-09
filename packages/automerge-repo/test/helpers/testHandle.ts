import { next as A } from "@automerge/automerge/slim"
import type { DocHandle } from "../../src/types/DocHandle.js"
import { DocumentState } from "../../src/DocumentState.js"
import {
  queryWithRoot,
  type DocumentQuery,
  type RootQuery,
} from "../../src/DocumentQuery.js"
import type { DocumentId } from "../../src/types.js"

const states = new WeakMap<DocHandle<any>, DocumentState>()

/** Stands in for the owning Document: edits are accepted and stored nowhere. */
export const noopOwner = {
  commit: async () => {},
}

/** A document's public query, plus the status machine's transitions for
 * tests driving readiness themselves. */
export type TestQuery<T> = DocumentQuery<T> &
  Pick<
    RootQuery,
    "ready" | "unavailable" | "searching" | "deleted" | "fail"
  > & { readonly pending: boolean; readonly terminal: boolean }

/**
 * A DocumentState with its root handle and query, without a backend. Ready unless
 * `ready: false`, for tests driving the query themselves.
 */
export function createTestDocument<T>(
  documentId: DocumentId,
  doc: A.Doc<T> = A.init<T>(),
  { ready = true }: { ready?: boolean } = {}
): { state: DocumentState; handle: DocHandle<T>; query: TestQuery<T> } {
  const state = new DocumentState(documentId, noopOwner, doc)
  const handle = state.createRoot() as unknown as DocHandle<T>
  const status = state.query
  const query: TestQuery<T> = {
    ...queryWithRoot(status, handle),
    ready: () => status.ready(),
    unavailable: () => status.unavailable(),
    searching: () => status.searching(),
    deleted: () => status.deleted(),
    fail: error => status.fail(error),
    get pending() {
      return status.pending
    },
    get terminal() {
      return status.terminal
    },
  }
  if (ready) query.ready()
  states.set(handle, state)
  return { state, handle, query }
}

/** Construct a fresh, ready DocHandle suitable for use in tests. */
export function createTestHandle<T>(documentId: DocumentId): DocHandle<T> {
  return createTestDocument<T>(documentId).handle
}

/** Construct a loading query, its root handle and its document state. */
export function createTestQuery<T>(documentId: DocumentId): {
  query: TestQuery<T>
  handle: DocHandle<T>
  state: DocumentState
} {
  return createTestDocument<T>(documentId, undefined, { ready: false })
}

/** Deliver inbound data to a handle created by {@link createTestDocument}. */
export function applyInbound<T>(
  handle: DocHandle<T>,
  fn: (doc: A.Doc<T>) => A.Doc<T>
): Promise<void> {
  const state = states.get(handle)
  if (!state) throw new Error("Not a test handle")
  return state.applyMutation(fn, { incoming: true })
}
