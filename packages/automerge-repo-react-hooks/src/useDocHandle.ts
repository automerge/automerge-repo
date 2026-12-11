import type {
  AnyDocType,
  AnyDocumentId,
  AnyHandleKind,
  AutomergeDocType,
  DocHandle,
  KindOf,
  Of,
  Repo,
  SchemeOf,
} from "@automerge/automerge-repo/slim"
import { wrapPromise, type PromiseWrapper } from "./wrapPromise.js"
import { useRepo } from "./useRepo.js"
import {
  cacheKey,
  cacheLookup,
  cachedLookup,
  handleCache,
  settledHandle,
} from "./handleCache.js"
import { useEffect, useReducer, useRef, useState } from "react"
import { watchUnload, type UnloadWatch } from "./unloaded.js"

export interface UseDocHandleSuspendingParams {
  suspense: true
}
export interface UseDocHandleSynchronousParams {
  suspense: false
}

export type UseDocHandleParams =
  | UseDocHandleSuspendingParams
  | UseDocHandleSynchronousParams

/** The option of a hook opening a document of the doc type `D`, for
 * documents of shape `S`: as `repo.find`'s `{ docType }`. Without it, an
 * Automerge document. */
export type DocTypeOption<D, S> = { docType?: Of<D, S> }

/** @internal A handle of a document of any type. */
export type AnyHandle = DocHandle<any, {}, AnyHandleKind>

/** @internal What the hooks take, at runtime. */
export type AnyHookParams = {
  suspense?: boolean
  docType?: AnyDocType
}

/**
 * The handle for a document, from the Repo in {@link RepoContext}, as a
 * plain `DocHandle`. In app code, prefer the `useDocHandle` from
 * {@link createRepoHooks}: its handles have the features the Repo's backend
 * adds.
 *
 * Opens an Automerge document unless `docType` names another doc type, as
 * `repo.find` does.
 */
export function useDocHandle<
  T = unknown,
  D extends AnyDocType = AutomergeDocType,
  S = T,
>(
  id: AnyDocumentId<SchemeOf<D>>,
  params: UseDocHandleSuspendingParams & DocTypeOption<D, S>
): DocHandle<S, {}, KindOf<D>>
export function useDocHandle<
  T = unknown,
  D extends AnyDocType = AutomergeDocType,
  S = T,
>(
  id: AnyDocumentId<SchemeOf<D>> | undefined,
  params?: { suspense?: false } & DocTypeOption<D, S>
): DocHandle<S, {}, KindOf<D>> | undefined
export function useDocHandle(
  id: AnyDocumentId | undefined,
  params?: AnyHookParams
): AnyHandle | undefined {
  return useDocHandleIn(useRepo(), id, params)
}

/** @internal {@link useDocHandle} on a given Repo. */
export function useDocHandleIn(
  repo: Repo,
  id: AnyDocumentId | undefined,
  { suspense = false, docType }: AnyHookParams = {}
): AnyHandle | undefined {
  const controllerRef = useRef<AbortController | undefined>(undefined)
  const heldRef = useRef<
    { repo: Repo; key: string; handle: AnyHandle } | undefined
  >(undefined)
  // Watches the handle this component holds for `repo.unload()`.
  const watchRef = useRef<UnloadWatch | undefined>(undefined)
  // With the Repo and lookup key it came from: a handle found on another Repo
  // or for another ID/docType is not this lookup's.
  const [found, setFound] = useState<
    { repo: Repo; key: string; handle: AnyHandle } | undefined
  >()
  const [, rerender] = useReducer((n: number) => n + 1, 0)
  const key = id ? cacheKey(id, docType) : undefined
  // A handle found for another lookup would keep its document loaded.
  if (found && (found.repo !== repo || found.key !== key)) setFound(undefined)

  // The handle this component already holds for this lookup, if any: holding
  // it keeps the document loaded, so it is still the document's handle
  // (unless deleted, which the caller sees on it).
  const held = heldRef.current
  let currentHandle: AnyHandle | undefined =
    found && found.repo === repo && found.key === key
      ? found.handle
      : held && held.repo === repo && held.key === key
        ? held.handle
        : undefined
  // Unloaded with `repo.unload()`: this component gets no handle until
  // something else loads the document again, then looks it up as usual.
  // Holding the old handle until then keeps it from loading it itself.
  const watch =
    currentHandle && watchRef.current?.handle === currentHandle
      ? watchRef.current
      : undefined
  if (currentHandle?.isUnloaded() && watch?.loadedAgain) {
    if (found?.handle === currentHandle) setFound(undefined)
    currentHandle = undefined
  }
  const unloaded = currentHandle?.isUnloaded() ?? false

  // Typed as Automerge's: `repo.query` and `repo.find` default to it.
  const options = { docType } as { docType: AnyDocType }
  const cache = handleCache(repo)
  let wrapper = key ? cachedLookup(cache, key) : undefined
  // A lookup that has found the document answers at once, with or without
  // suspense.
  if (!currentHandle && wrapper)
    currentHandle = settledHandle(wrapper) as AnyHandle | undefined
  // A cached lookup answers without asking the Repo again: nothing holds a
  // missing document, so each query would start a new load.
  if (id && !currentHandle && !wrapper) {
    // Preserve synchronous initial values; find() resolves asynchronously.
    const state = repo.query(id as AnyDocumentId<string>, options).state()
    if (state.status === "ready") {
      currentHandle = state.handle as AnyHandle
    }
  }

  // A ready document needs no lookup; the component holds its handle.
  if (!wrapper && id && key && !currentHandle) {
    controllerRef.current?.abort()
    controllerRef.current = new AbortController()

    const promise = repo.find(id as AnyDocumentId<string>, {
      ...options,
      signal: controllerRef.current.signal,
    })
    wrapper = wrapPromise(promise) as PromiseWrapper<DocHandle<unknown>>
    cacheLookup(cache, key, wrapper)
  }

  /* From here we split into two paths: suspense and not.
   * In the suspense path, we return the wrapper directly.
   * In the non-suspense path, we wait for the promise to resolve
   * and then set the handle via setState. Suspense relies on
   * re-running this function until it succeeds, whereas the synchronous
   * form uses a setState to track the value. */
  useEffect(() => {
    if (currentHandle || suspense || !wrapper || !key) {
      return
    }
    // Stays true until this effect run is torn down (unmount or id change); a
    // result that arrives after that must not setState for a stale id.
    let active = true
    wrapper.promise
      .then(handle => {
        if (active) setFound({ repo, key, handle: handle as AnyHandle })
      })
      .catch(() => {
        // The failed lookup stays cached until it expires, then a later
        // render tries again.
        if (active) setFound(undefined)
      })
    return () => {
      active = false
    }
  }, [currentHandle, suspense, wrapper, key, repo])

  // Rerender when the held handle is unloaded, and when its document is
  // loaded again.
  useEffect(() => {
    const watch = currentHandle && watchUnload(repo, currentHandle, rerender)
    watchRef.current = watch
    // Also with no handle: a later suspended render, which commits no
    // effects, may start a watch, and this is what stops it.
    return () => {
      watch?.stop()
      watchRef.current?.stop()
      watchRef.current = undefined
    }
  }, [currentHandle, repo])

  if (unloaded) {
    heldRef.current = key ? { repo, key, handle: currentHandle! } : undefined
    if (!suspense) return undefined
    // Suspended, as while loading, until the document is loaded again. A
    // handle this component never committed with has no watch yet; the
    // committed effect above stops this one.
    watchRef.current = watch ?? watchUnload(repo, currentHandle!, () => {})
    throw watchRef.current.promise
  }

  const result =
    currentHandle || !suspense || !wrapper
      ? currentHandle
      : (wrapper.read() as AnyHandle)
  // The Repo keeps a document loaded only while its handle is held: hold it
  // for as long as this component is mounted, until the next render.
  heldRef.current = result && key ? { repo, key, handle: result } : undefined
  return result
}
