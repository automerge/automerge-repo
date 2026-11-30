import {
  anyDocumentIdToAutomergeUrl,
  AnyDocumentId,
  DocHandle,
  interpretAsDocumentId,
  Repo,
} from "@automerge/automerge-repo/slim"
import { WeakValueMap } from "@automerge/automerge-repo/helpers/WeakValueMap.js"
import { PromiseWrapper, wrapPromise } from "./wrapPromise.js"
import { useRepo } from "./useRepo.js"
import { useEffect, useRef, useState } from "react"

/**
 * Promise wrappers per document id: strong while the find() is in flight
 * (concurrent renders share one request), weak once settled. A settled
 * wrapper stays available for cache hits while something still references
 * it (such as React's pending suspense promise), and releases its DocHandle
 * for repo eviction once nothing does - a permanent strong cache here would
 * pin every document a hook ever resolved.
 */
class WrapperCache {
  #inFlight = new Map<string, PromiseWrapper<DocHandle<unknown>>>()
  #settled = new WeakValueMap<string, PromiseWrapper<DocHandle<unknown>>>()
  // The handle each resolved wrapper holds, so a lookup can skip a document
  // deleted since.
  #handles = new WeakMap<
    PromiseWrapper<DocHandle<unknown>>,
    DocHandle<unknown>
  >()

  // WeakValueMap keys must be primitives. Every AnyDocumentId form is a
  // branded string except BinaryDocumentId, which is encoded to its
  // canonical DocumentId string. String forms key as themselves: a
  // heads-pinned url must not share an entry with its live document id.
  #key(id: AnyDocumentId): string {
    return typeof id === "string" ? id : interpretAsDocumentId(id)
  }

  get(id: AnyDocumentId): PromiseWrapper<DocHandle<unknown>> | undefined {
    const key = this.#key(id)
    const wrapper = this.#inFlight.get(key) ?? this.#settled.get(key)
    if (wrapper && this.#handles.get(wrapper)?.isDeleted()) {
      this.#settled.delete(key)
      return undefined
    }
    return wrapper
  }

  has(id: AnyDocumentId): boolean {
    return this.get(id) !== undefined
  }

  set(id: AnyDocumentId, wrapper: PromiseWrapper<DocHandle<unknown>>): void {
    const key = this.#key(id)
    this.#settled.delete(key)
    this.#inFlight.set(key, wrapper)
    const settle = (handle?: DocHandle<unknown>) => {
      if (handle) this.#handles.set(wrapper, handle)
      if (this.#inFlight.get(key) === wrapper) {
        this.#inFlight.delete(key)
        this.#settled.set(key, wrapper)
      }
    }
    void wrapper.promise.then(settle, () => settle())
  }

  delete(id: AnyDocumentId): void {
    const key = this.#key(id)
    this.#inFlight.delete(key)
    this.#settled.delete(key)
  }
}

const caches = new WeakMap<Repo, WrapperCache>()

/** The wrapper cache for `repo`, shared with useDocHandles. */
export function wrapperCache(repo: Repo): WrapperCache {
  let cache = caches.get(repo)
  if (!cache) {
    cache = new WrapperCache()
    caches.set(repo, cache)
  }
  return cache
}

export interface UseDocHandleSuspendingParams {
  suspense: true
}
export interface UseDocHandleSynchronousParams {
  suspense: false
}

type UseDocHandleParams =
  | UseDocHandleSuspendingParams
  | UseDocHandleSynchronousParams

export function useDocHandle<T>(
  id: AnyDocumentId,
  params: UseDocHandleSuspendingParams
): DocHandle<T>
export function useDocHandle<T>(
  id: AnyDocumentId | undefined,
  params?: UseDocHandleSynchronousParams
): DocHandle<T> | undefined
export function useDocHandle<T>(
  id: AnyDocumentId | undefined,
  { suspense }: UseDocHandleParams = { suspense: false }
): DocHandle<T> | undefined {
  const repo = useRepo()
  const cache = wrapperCache(repo)
  const controllerRef = useRef<AbortController | undefined>(undefined)
  const [handle, setHandle] = useState<DocHandle<T> | undefined>()
  // Suspense keeps no state, so the handle a mounted component last rendered
  // is kept here, with its repo, for when the repo has none ready: after its
  // document is deleted, the cache no longer serves it.
  const renderedRef = useRef<
    { repo: typeof repo; handle: DocHandle<T> } | undefined
  >(undefined)

  let currentHandle: DocHandle<T> | undefined =
    // make sure the handle matches the id
    id && handle && handle.url === anyDocumentIdToAutomergeUrl(id)
      ? handle
      : undefined

  if (id && !currentHandle) {
    // if we haven't saved a handle yet, check if one is immediately available
    const progress = repo.findWithProgress<T>(id)
    const state = progress.peek()
    if (state.state === "ready") {
      currentHandle = state.handle
    }
  }

  const rendered = renderedRef.current
  if (
    suspense &&
    id &&
    !currentHandle &&
    rendered?.repo === repo &&
    rendered.handle.url === anyDocumentIdToAutomergeUrl(id)
  ) {
    currentHandle = rendered.handle
  }

  // A component that already has its handle doesn't look it up again.
  let wrapper =
    id && !currentHandle
      ? (cache.get(id) as PromiseWrapper<DocHandle<T>> | undefined)
      : undefined
  if (!wrapper && id && !currentHandle) {
    controllerRef.current?.abort()
    controllerRef.current = new AbortController()

    const promise = repo.find<T>(id, { signal: controllerRef.current.signal })
    wrapper = wrapPromise(promise)
    cache.set(id, wrapper as PromiseWrapper<DocHandle<unknown>>)
  }

  /* From here we split into two paths: suspense and not.
   * In the suspense path, we return the wrapper directly.
   * In the non-suspense path, we wait for the promise to resolve
   * and then set the handle via setState. Suspense relies on
   * re-running this function until it succeeds, whereas the synchronous
   * form uses a setState to track the value. */
  useEffect(() => {
    if (currentHandle || suspense || !wrapper) {
      return
    }
    // Stays true until this effect run is torn down (unmount or id change); a
    // result that arrives after that must not setState for a stale id.
    let active = true
    wrapper.promise
      .then(handle => {
        if (active) setHandle(handle as DocHandle<T>)
      })
      .catch(() => {
        // Drop the failed wrapper so a later render retries instead of reusing
        // the rejection.
        if (id && cache.get(id) === wrapper) {
          cache.delete(id)
        }
        if (active) setHandle(undefined)
      })
    return () => {
      active = false
    }
  }, [currentHandle, suspense, wrapper, id, cache])

  const result =
    currentHandle || !suspense || !wrapper
      ? currentHandle
      : (wrapper.read() as DocHandle<T>)

  useEffect(() => {
    if (suspense) renderedRef.current = result && { repo, handle: result }
  }, [suspense, repo, result])

  return result
}
