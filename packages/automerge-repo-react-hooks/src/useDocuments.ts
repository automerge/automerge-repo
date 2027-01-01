import type {
  AnyDocType,
  AutomergeDocType,
  AutomergeKind,
  AutomergeUrl,
  DocHandle,
  DocumentUrl,
  HandleKind,
  KindOf,
  Repo,
  SchemeOf,
} from "@automerge/automerge-repo/slim"
import { ChangeFn, ChangeOptions, Doc } from "@automerge/automerge/slim"
import { useCallback, useEffect, useState } from "react"
import { useDocHandlesIn } from "./useDocHandles.js"
import type { AnyHandle, AnyHookParams, DocTypeOption } from "./useDocHandle.js"
import { useRepo } from "./useRepo.js"

export type DocMap<T> = Map<AutomergeUrl, Doc<T>>
export type ChangeDocFn<T> = (
  id: AutomergeUrl,
  changeFn: ChangeFn<T>,
  options?: ChangeOptions<T>
) => Promise<void>

export interface UseDocumentsOptions {
  suspense?: boolean
}

/**
 * What `useDocuments` returns for documents of shape `S` whose doc type's
 * handles are `K`: Automerge's as a {@link DocMap} and {@link ChangeDocFn},
 * others' as their handles' `doc()` and `change`.
 */
export type UseDocumentsReturnOf<S, K extends HandleKind> = [K] extends [
  AutomergeKind,
]
  ? [DocMap<S>, ChangeDocFn<S>]
  : [
      Map<
        DocumentUrl<K["scheme"]>,
        Exclude<ReturnType<DocHandle<S, {}, K>["doc"]>, undefined>
      >,
      (
        id: DocumentUrl<K["scheme"]>,
        ...args: Parameters<DocHandle<S, {}, K>["change"]>
      ) => Promise<void>,
    ]

/**
 * Several documents and a function to change them, from the Repo in
 * {@link RepoContext}. In app code, prefer the `useDocuments` from
 * {@link createRepoHooks}, so all hooks come from one place.
 *
 * Opens Automerge documents unless `docType` names another doc type, as
 * `repo.find` does.
 */
export function useDocuments<
  T = unknown,
  D extends AnyDocType = AutomergeDocType,
  S = T,
>(
  ids: DocumentUrl<SchemeOf<D>>[],
  options?: UseDocumentsOptions & DocTypeOption<D, S>
): UseDocumentsReturnOf<S, KindOf<D>> {
  return useDocumentsIn(useRepo(), ids, options) as UseDocumentsReturnOf<
    S,
    KindOf<D>
  >
}

/** The documents of the handles in `handleMap` that are loaded. */
function readDocs(
  handleMap: Map<DocumentUrl, AnyHandle | undefined>
): Map<DocumentUrl, unknown> {
  const docs = new Map<DocumentUrl, unknown>()
  handleMap.forEach((handle, id) => {
    if (handle) docs.set(id, handle.doc())
  })
  return docs
}

/** @internal {@link useDocuments} on a given Repo. */
export function useDocumentsIn(
  repo: Repo,
  ids: DocumentUrl[],
  { suspense = true, docType }: AnyHookParams = {}
): [
  Map<DocumentUrl, unknown>,
  (id: DocumentUrl, ...args: any[]) => Promise<void>,
] {
  const handleMap = useDocHandlesIn(repo, ids, { suspense, docType })
  // With the handles they came from: another map's documents are not this one's.
  const [read, setRead] = useState(() => ({
    handleMap,
    docs: readDocs(handleMap),
  }))

  let docMap = read.docs
  if (read.handleMap !== handleMap) {
    docMap = readDocs(handleMap)
    setRead({ handleMap, docs: docMap })
  }

  useEffect(() => {
    const listeners = new Map<DocumentUrl, () => void>()

    handleMap.forEach((handle, id) => {
      if (handle) {
        const onChange = () => {
          setRead(prev => {
            const doc = handle.doc()
            if (prev.handleMap !== handleMap || prev.docs.get(id) === doc) {
              return prev
            }
            return { handleMap, docs: new Map(prev.docs).set(id, doc) }
          })
        }
        // The document may have changed since it was rendered
        onChange()

        handle.on("change", onChange)
        listeners.set(id, onChange)
      }
    })

    return () => {
      handleMap.forEach((handle, id) => {
        const listener = listeners.get(id)
        if (handle && listener) {
          handle.removeListener("change", listener)
        }
      })
    }
  }, [handleMap])

  const changeDoc = useCallback(
    async (id: DocumentUrl, ...args: any[]) => {
      const handle = handleMap.get(id)
      if (handle) {
        return handle.change(...(args as [any]))
      }
    },
    [handleMap]
  )

  return [docMap, changeDoc]
}
