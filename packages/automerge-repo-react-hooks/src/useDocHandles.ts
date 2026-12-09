import type {
  AnyDocType,
  AutomergeDocType,
  AutomergeUrl,
  DocHandle,
  DocumentUrl,
  KindOf,
  Repo,
  SchemeOf,
} from "@automerge/automerge-repo/slim"
import { useState, useEffect } from "react"
import { useRepo } from "./useRepo.js"
import { PromiseWrapper, wrapPromise } from "./wrapPromise.js"
import {
  cacheKey,
  cacheLookup,
  cachedLookup,
  handleCache,
  settledHandle,
} from "./handleCache.js"
import { useSet } from "./helpers/useSet.js"
import type { AnyHandle, AnyHookParams, DocTypeOption } from "./useDocHandle.js"

export interface UseDocHandlesParams {
  suspense?: boolean
}

export type DocHandleMap<T> = Map<AutomergeUrl, DocHandle<T> | undefined>

/**
 * Handles for several documents, from the Repo in {@link RepoContext}, as
 * plain `DocHandle`s. In app code, prefer the `useDocHandles` from
 * {@link createRepoHooks}: its handles have the features the Repo's backend
 * adds.
 *
 * Opens Automerge documents unless `docType` names another doc type, as
 * `repo.find` does.
 */
export function useDocHandles<
  T = unknown,
  D extends AnyDocType = AutomergeDocType,
  S = T,
>(
  ids: DocumentUrl<SchemeOf<D>>[],
  params?: UseDocHandlesParams & DocTypeOption<D, S>
): Map<DocumentUrl<SchemeOf<D>>, DocHandle<S, {}, KindOf<D>> | undefined> {
  return useDocHandlesIn(useRepo(), ids, params) as Map<
    DocumentUrl<SchemeOf<D>>,
    DocHandle<S, {}, KindOf<D>> | undefined
  >
}

/** The handles of `ids` that `repo` already has ready. */
function readyHandles(
  repo: Repo,
  ids: Set<DocumentUrl>,
  docType: AnyDocType | undefined
): Map<DocumentUrl, AnyHandle | undefined> {
  const map = new Map<DocumentUrl, AnyHandle | undefined>()
  for (const id of ids.values()) {
    const handle = readyHandle(repo, id, docType)
    if (handle) map.set(id, handle)
  }
  return map
}

/** The handle of `id` if `repo` already has it ready. */
function readyHandle(
  repo: Repo,
  id: DocumentUrl,
  docType: AnyDocType | undefined
): AnyHandle | undefined {
  try {
    const state = repo.query(id, { docType } as { docType: AnyDocType }).state()
    return state.status === "ready" ? (state.handle as AnyHandle) : undefined
  } catch {
    return undefined
  }
}

/** @internal {@link useDocHandles} on a given Repo. */
export function useDocHandlesIn(
  repo: Repo,
  ids: DocumentUrl[],
  { suspense = false, docType }: AnyHookParams = {}
): Map<DocumentUrl, AnyHandle | undefined> {
  type HandleMap = Map<DocumentUrl, AnyHandle | undefined>
  const idSet = useSet(ids)
  // Initialize the map with any handles that are ready
  const [found, setFound] = useState(() => ({
    repo,
    docType,
    map: readyHandles(repo, idSet, docType),
  }))
  let handleMap = found.map
  if (found.repo !== repo || found.docType !== docType) {
    // The provided Repo (or doc type) changed: its handles replace the
    // other's.
    handleMap = readyHandles(repo, idSet, docType)
    setFound({ repo, docType, map: handleMap })
  }
  const setHandleMap = (map: HandleMap) => setFound({ repo, docType, map })

  const pendingPromises: PromiseWrapper<AnyHandle>[] = []
  const pendingIds: DocumentUrl[] = []
  const nextHandleMap: HandleMap = new Map()

  const cache = handleCache(repo)
  // Check if we need any new wrappers
  for (const id of idSet.values()) {
    const key = cacheKey(id, docType)
    let wrapper = cachedLookup(cache, key)
    // A cached lookup answers without asking the Repo again: nothing holds a
    // missing document, so each query would start a new load.
    const handle =
      handleMap.get(id) ??
      (wrapper
        ? (settledHandle(wrapper) as AnyHandle | undefined)
        : readyHandle(repo, id, docType))
    if (handle) {
      // Ready: no lookup needed; the map in state holds the handle.
      nextHandleMap.set(id, handle)
      continue
    }
    if (!wrapper) {
      try {
        const promise = repo.find(id, { docType } as { docType: AnyDocType })
        wrapper = wrapPromise(promise) as PromiseWrapper<DocHandle<unknown>>
        cacheLookup(cache, key, wrapper)
      } catch (e) {
        continue
      }
    }

    // Try to read each wrapper.
    // Update handleMap with any available handles,
    // and collect any pending promises
    try {
      nextHandleMap.set(id, wrapper.read() as AnyHandle)
    } catch (e) {
      if (e instanceof Promise) {
        pendingPromises.push(wrapper as unknown as PromiseWrapper<AnyHandle>)
        pendingIds.push(id)
      } else {
        nextHandleMap.set(id, undefined)
      }
    }
  }

  // Suspense is handled quasi-synchronously below by throwing if we still have
  // unresolved promises.
  useEffect(() => {
    // Stays true until this effect run is torn down; if idSet changes (or we
    // unmount) before these finds settle, the now-stale map must not overwrite
    // a newer one.
    let active = true
    if (pendingPromises.length > 0) {
      void Promise.allSettled(pendingPromises.map(p => p.promise)).then(
        handles => {
          if (!active) return
          // Keyed by the requested URL, which may differ from handle.url.
          handles.forEach((r, i) => {
            if (r.status === "fulfilled")
              nextHandleMap.set(pendingIds[i], r.value as AnyHandle)
          })
          setHandleMap(nextHandleMap)
        }
      )
    } else {
      setHandleMap(nextHandleMap)
    }
    return () => {
      active = false
    }
  }, [suspense, idSet, repo, docType])

  // If any promises are pending, suspend with Promise.all
  // Note that this behaviour is different from the synchronous
  // form where we get gradual load-in of child documents.
  // I couldn't find an obvious way of incremental loading with
  // a single hook for suspense.
  // (But maybe with suspense this hook is less useful?)
  if (suspense && pendingPromises.length > 0) {
    throw Promise.all(pendingPromises.map(p => p.promise))
  }

  return handleMap
}
