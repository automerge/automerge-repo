import type { DocumentId, Repo } from "@automerge/automerge-repo/slim"

/**
 * After `repo.unload()`, a hook holding the document's handle gives nothing
 * until something else loads the document again, e.g. `repo.find()` to
 * recover it. The hooks never load it themselves: that would undo the unload.
 */

/** The handle's value, or `undefined` once its document is unloaded (its
 * state is gone): a hook can read a handle unloaded since it rendered. */
export function docOf(
  handle: { doc(): unknown; isUnloaded(): boolean } | undefined
): unknown {
  return handle && !handle.isUnloaded() ? handle.doc() : undefined
}

type WatchedHandle = {
  readonly documentId: DocumentId
  isUnloaded(): boolean
  on(event: "unload", fn: () => void): unknown
  off(event: "unload", fn: () => void): unknown
}

type RootHandle = { readonly documentId: DocumentId; isUnloaded(): boolean }

/** A held handle's unload, then its document's loads since. */
export type UnloadWatch = {
  readonly handle: WatchedHandle
  /** Unloaded, and the document is loaded again now (not just loaded since,
   * then unloaded again). */
  readonly loadedAgain: boolean
  /** Resolves once the document is next loaded: what a suspending hook
   * throws while it is unloaded. */
  readonly promise: Promise<void>
  stop(): void
}

/** Watch `handle`, calling `notify` when it is unloaded and each time its
 * document is loaded again, until stopped. Never starts a load. */
export function watchUnload(
  repo: Repo,
  handle: WatchedHandle,
  notify: () => void
): UnloadWatch {
  const { documentId } = handle
  // The document's handle since it was last loaded again.
  let replacement: RootHandle | undefined
  let next: PromiseWithResolvers<void> | undefined
  const onLoaded = (root: RootHandle) => {
    replacement = root
    next?.resolve()
    next = undefined
    notify()
  }
  const onDocument = ({ handle }: { handle: RootHandle }) => {
    if (handle.documentId === documentId) onLoaded(handle)
  }
  const onUnload = () => {
    handle.off("unload", onUnload)
    repo.on("document", onDocument)
    // Loaded again before this watch began.
    const root = repo.handles[documentId]
    if (root?.isReady()) onLoaded(root)
    else notify()
  }
  if (handle.isUnloaded()) onUnload()
  else handle.on("unload", onUnload)
  return {
    handle,
    get loadedAgain() {
      return !!replacement && !replacement.isUnloaded()
    },
    get promise() {
      return (next ??= Promise.withResolvers<void>()).promise
    },
    stop() {
      handle.off("unload", onUnload)
      repo.off("document", onDocument)
    },
  }
}
