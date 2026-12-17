import type { SedimentreeId } from "@automerge/automerge-repo/sedimentree"

/** How one document syncs with one peer. */
export interface SyncRule {
  /** The peer may read and write the document and exchange its ephemeral
   * messages with us. When false, nothing about the document moves either way. */
  readonly access: boolean
  /** Override this peer's upstream status for this document. If omitted, peers
   * we dialed are upstream. Still needs `access`; authorized subscriber pushes
   * and responses do not depend on this setting. */
  readonly announce?: boolean
}

/** A changing rule: `value` is read on every check; `subscribe` reports changes. */
export interface SyncRuleSignal {
  readonly value: SyncRule
  subscribe(callback: (rule: SyncRule) => void): () => void
}

/** A rule source for a document and peer. Native keeps and observes the signal
 * while the document is open; checks for unopened documents may ask again. */
export type SyncPolicy = (
  documentId: SedimentreeId,
  peerId: string
) => SyncRuleSignal | Promise<SyncRuleSignal>

export const syncAll: SyncRule = Object.freeze({ access: true, announce: true })

const noop = () => {}

/** Resolve a static {@link SyncRule}, shared {@link SyncRuleSignal}, or dynamic
 * {@link SyncPolicy} to a policy function without allocating per call. */
export function normalizeSyncPolicy(
  policy: SyncPolicy | SyncRule | SyncRuleSignal
): SyncPolicy {
  if (typeof policy === "function") return policy
  if ("subscribe" in policy) return () => policy
  const rule: SyncRule = Object.freeze({ ...policy })
  const signal: SyncRuleSignal = Object.freeze({
    value: rule,
    subscribe: () => noop,
  })
  return () => signal
}

/** A settable {@link SyncRuleSignal}. */
export function syncRule(
  initial: SyncRule
): SyncRuleSignal & { set(rule: SyncRule): void } {
  let current = initial
  const listeners = new Set<(rule: SyncRule) => void>()
  return {
    get value() {
      return current
    },
    set(rule) {
      if (rule.access === current.access && rule.announce === current.announce)
        return
      current = rule
      for (const listener of [...listeners]) listener(rule)
    },
    subscribe(callback) {
      listeners.add(callback)
      return () => listeners.delete(callback)
    },
  }
}
