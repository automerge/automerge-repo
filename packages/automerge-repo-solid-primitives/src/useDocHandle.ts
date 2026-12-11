import type {
  AnyDocType,
  AutomergeDocType,
  DocHandle,
  DocumentUrl,
  KindOf,
  Repo,
  SchemeOf,
} from "@automerge/automerge-repo/slim"
import {
  createEffect,
  createResource,
  createSignal,
  onCleanup,
  untrack,
  useContext,
  type Resource,
} from "solid-js"
import { RepoContext } from "./context.js"
import type {
  AnyHandle,
  AnyOptions,
  DocTypeOption,
  MaybeAccessor,
  UseDocHandleOptions,
} from "./types.js"

/**
 * get a
 * [DocHandle](https://automerge.org/automerge-repo/classes/_automerge_automerge_repo.DocHandle.html)
 * from an
 * [AutomergeUrl](https://automerge.org/automerge-repo/types/_automerge_automerge_repo.AutomergeUrl.html)
 * as a
 * [Resource](https://docs.solidjs.com/reference/basic-reactivity/create-resource).
 * Waits for the handle to be ready. The handle is a plain `DocHandle`; in app
 * code, prefer the `useDocHandle` from {@link createRepoPrimitives}, whose
 * handles have the features the Repo's backend adds.
 *
 * Opens an Automerge document unless `docType` names another doc type, as
 * `repo.find` does.
 */
export default function useDocHandle<
  T = unknown,
  D extends AnyDocType = AutomergeDocType,
  S = T,
>(
  url: MaybeAccessor<DocumentUrl<SchemeOf<D>> | undefined>,
  options?: UseDocHandleOptions & DocTypeOption<D, S>
): Resource<DocHandle<S, {}, KindOf<D>> | undefined> {
  return useDocHandleIn(repoFor(options), url, options) as Resource<
    DocHandle<S, {}, KindOf<D>> | undefined
  >
}

/** @internal `options.repo`, else the one in {@link RepoContext}. */
export function repoFor(options?: UseDocHandleOptions): Repo {
  const contextRepo = useContext(RepoContext)
  if (!options?.repo && !contextRepo) {
    throw new Error("use outside <RepoContext> requires options.repo")
  }
  return (options?.repo || contextRepo)!
}

/** @internal {@link useDocHandle} on a given Repo. */
export function useDocHandleIn(
  repo: Repo,
  url: MaybeAccessor<DocumentUrl | undefined>,
  options?: Pick<AnyOptions, "~skipInitialValue" | "docType">
): Resource<AnyHandle | undefined> {
  // Typed as Automerge's: `repo.query` and `repo.find` default to it.
  const docTypeOptions = { docType: options?.docType } as {
    docType: AnyDocType
  }

  function getExistingHandle() {
    if (options?.["~skipInitialValue"]) return undefined
    const unwrappedURL = typeof url == "function" ? url() : url
    if (!unwrappedURL) return undefined
    // Preserve synchronous initial values; find() resolves asynchronously.
    const state = repo.query(unwrappedURL, docTypeOptions).state()
    return state.status === "ready" ? (state.handle as AnyHandle) : undefined
  }

  // After `repo.unload()`: no handle until something else loads the document
  // again (e.g. `repo.find()` to recover it), then the new one. Never loads it
  // itself, which would undo the unload.
  const [unloaded, setUnloaded] = createSignal<AnyHandle["documentId"]>()

  const [handle, { mutate, refetch }] = createResource(
    url,
    async (requested): Promise<AnyHandle | undefined> => {
      const query = repo.query(requested, docTypeOptions)
      try {
        return (await repo.find(requested, docTypeOptions)) as AnyHandle
      } catch (error) {
        if (query.state().status !== "unloaded") throw error
        // Unloaded while loading: as after any unload, unless the URL has
        // changed since.
        if (
          untrack(() => (typeof url == "function" ? url() : url)) === requested
        )
          setUnloaded(query.documentId)
        return undefined
      }
    },
    { initialValue: getExistingHandle() }
  )

  createEffect(() => {
    const unwrappedURL = typeof url == "function" ? url() : url
    if (!unwrappedURL) {
      mutate()
    }
  })

  createEffect(() => {
    const current = handle()
    if (!current) return
    const onUnload = () => {
      setUnloaded(current.documentId)
      mutate()
    }
    // Unloaded already: a lookup that settled after the unload.
    if (current.isUnloaded()) return onUnload()
    current.on("unload", onUnload)
    onCleanup(() => current.off("unload", onUnload))
  })
  createEffect(() => {
    const documentId = unloaded()
    if (!documentId) return
    const loadedAgain = () => {
      setUnloaded()
      void refetch()
    }
    const onDocument = ({ handle }: { handle: { documentId: string } }) => {
      if (handle.documentId === documentId) loadedAgain()
    }
    repo.on("document", onDocument)
    onCleanup(() => repo.off("document", onDocument))
    if (repo.handles[documentId]?.isReady()) loadedAgain()
  })
  // A new URL is a new lookup.
  createEffect(() => {
    void (typeof url == "function" ? url() : url)
    setUnloaded()
  })

  return handle
}
