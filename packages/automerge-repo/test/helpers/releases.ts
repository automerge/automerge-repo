import { documentIdToBinary } from "../../src/DocumentId.js"
import {
  sedimentreeId,
  type SedimentreeBackend,
  type SedimentreeId,
} from "../../src/sedimentree/index.js"
import type { DocumentId } from "../../src/types.js"
import { waitForGC } from "./flushGC.js"

const treeOf = (id: DocumentId): SedimentreeId =>
  sedimentreeId(documentIdToBinary(id)!)

/**
 * Count the sessions `backend` opens and closes per document, so a test can
 * wait for the Repo to release a document once nothing holds it.
 */
export function trackSessions(backend: SedimentreeBackend) {
  const opened = new Map<SedimentreeId, number>()
  const closed = new Map<SedimentreeId, number>()
  const bump = (map: Map<SedimentreeId, number>, id: SedimentreeId) =>
    map.set(id, (map.get(id) ?? 0) + 1)
  const open = backend.open.bind(backend)
  backend.open = id => {
    const session = open(id)
    bump(opened, id)
    const close = session.close.bind(session)
    session.close = async () => {
      await close()
      bump(closed, id)
    }
    return session
  }
  return {
    opened: (id: DocumentId) => opened.get(treeOf(id)) ?? 0,
    closed: (id: DocumentId) => closed.get(treeOf(id)) ?? 0,
    /** Collect garbage until every session opened for `id` has closed. */
    released: (id: DocumentId, timeoutMs = 2000) =>
      waitForGC(() => {
        const tree = treeOf(id)
        const count = opened.get(tree) ?? 0
        return count > 0 && (closed.get(tree) ?? 0) >= count
      }, timeoutMs),
  }
}
