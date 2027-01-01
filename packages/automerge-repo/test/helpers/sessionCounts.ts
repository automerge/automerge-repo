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
 * Count the sessions `backend` opens, closes, and tries to close per
 * document, so a test can tell whether the Repo has released a document
 * without holding anything that would keep it loaded.
 */
export function trackSessions(backend: SedimentreeBackend) {
  const opened = new Map<SedimentreeId, number>()
  const closed = new Map<SedimentreeId, number>()
  const closing = new Map<SedimentreeId, number>()
  const bump = (map: Map<SedimentreeId, number>, id: SedimentreeId) =>
    map.set(id, (map.get(id) ?? 0) + 1)
  const count = (map: Map<SedimentreeId, number>, id: DocumentId) =>
    map.get(treeOf(id)) ?? 0
  const open = backend.open.bind(backend)
  backend.open = id => {
    const session = open(id)
    bump(opened, id)
    const close = session.close.bind(session)
    session.close = async () => {
      bump(closing, id)
      await close()
      bump(closed, id)
    }
    return session
  }
  const sessions = {
    opened: (id: DocumentId) => count(opened, id),
    closed: (id: DocumentId) => count(closed, id),
    /** Calls to `close()`, including ones that rejected. */
    closing: (id: DocumentId) => count(closing, id),
    /** Sessions for `id` opened and not successfully closed. */
    open: (id: DocumentId) => count(opened, id) - count(closed, id),
    /** Collect garbage until every session opened for `id` has closed. */
    released: (id: DocumentId, timeoutMs?: number) =>
      waitForGC(
        () => sessions.opened(id) > 0 && sessions.open(id) === 0,
        timeoutMs
      ),
  }
  return sessions
}
