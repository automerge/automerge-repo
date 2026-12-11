import type {
  AnyDocType,
  AutomergeDocType,
  ChangeFn,
  Doc,
  DocHandle,
  DocumentId,
  DocumentUrl,
  HandleOf,
  InitOf,
  KindOf,
  Of,
  Repo,
  SchemeOf,
} from "@automerge/automerge-repo/slim"

import { getContext, setContext } from "svelte"
import { writable, type Writable } from "svelte/store"

// Store the repo in context for easy access
const REPO_CONTEXT_KEY = Symbol("automerge-repo")

/**
 * Set the Automerge Repo in the Svelte context
 * @param repo The Automerge Repo instance
 */
export function setContextRepo(repo: Repo): void {
  setContext(REPO_CONTEXT_KEY, repo)
}

/**
 * Get the Automerge Repo from the Svelte context, typed as `R` (a plain
 * `Repo` by default; not checked)
 * @returns The Automerge Repo instance
 */
export function getContextRepo<R extends Repo = Repo>(): R {
  const repo = getContext<R>(REPO_CONTEXT_KEY)
  if (!repo) {
    throw new Error(
      "No Automerge Repo found in context. Did you call setContextRepo?"
    )
  }
  return repo
}

/** Whether `H` is a handle of a doc type other than Automerge. */
type IsOtherDocType<H> = H extends { readonly "~scheme": infer S }
  ? [S] extends ["automerge"]
    ? false
    : true
  : false

/** The value of a store whose handle is `H`: `Doc<T>` for Automerge, or
 * what the handle's `doc()` returns. */
export type StoreValue<T, H> =
  IsOtherDocType<H> extends true
    ? H extends { doc(): infer V }
      ? Exclude<V, undefined>
      : Doc<T>
    : Doc<T>

/** What a store whose handle is `H` changes its document with: a
 * `ChangeFn<T>` for Automerge, or what the handle's `change` takes. */
export type StoreChangeArgs<T, H> =
  IsOtherDocType<H> extends true
    ? H extends { change(...args: infer A): unknown }
      ? A
      : [changeFn: ChangeFn<T>]
    : [changeFn: ChangeFn<T>]

/**
 * The Automerge document store interface. `H` is its handle's type: a plain
 * `DocHandle<T>` unless the store comes from a Repo whose backend adds
 * features to handles, or is of another doc type.
 */
export interface AutomergeDocumentStore<
  T,
  H = DocHandle<T>,
> extends Writable<StoreValue<T, H> | null> {
  /**
   * Make changes to the document, as its handle's `change` does: a change
   * function for Automerge, or what the doc type's `change` takes.
   */
  change(...args: StoreChangeArgs<T, H>): Promise<void>

  /**
   * The URL of the document, typed with its doc type's scheme
   */
  readonly url: H extends { readonly url: infer U } ? U : DocumentUrl

  /**
   * The ID of the document
   */
  readonly documentId: DocumentId

  /**
   * The underlying Automerge document handle
   */
  readonly handle: H
}

/** The store for a document of the doc type `D`, of shape `S`, in a Repo of
 * type `R`. */
export type DocTypeStore<R extends Repo, D, S> = AutomergeDocumentStore<
  S,
  HandleOf<R, S, KindOf<D>>
>

/** The option of a store opening a document of the doc type `D`, for
 * documents of shape `S`: as `repo.find`'s `{ docType }`. Without it, an
 * Automerge document. */
export type DocTypeOption<D, S> = { docType?: Of<D, S> }

/** What {@link createAutomergeStore} returns for a Repo of type `R`. Opens
 * Automerge documents unless `docType` names another doc type, as
 * `repo.find` does. */
export interface AutomergeStores<R extends Repo> {
  /** Find a document by URL and create a reactive wrapper */
  find<T = unknown, D extends AnyDocType = AutomergeDocType, S = T>(
    documentUrl: DocumentUrl<SchemeOf<D>>,
    options?: DocTypeOption<D, S>
  ): Promise<DocTypeStore<R, D, S> | null>
  /** Create a new document and wrap it with reactive state. Its initial
   * content is inferred for Automerge, so a doc type is a second signature. */
  create<_T = unknown, D extends AnyDocType = AnyDocType, S = unknown>(
    initialContent: InitOf<D, S>,
    options: { docType: Of<D, S> }
  ): Promise<DocTypeStore<R, D, S>>
  create<T>(
    initialContent?: T
  ): Promise<AutomergeDocumentStore<T, HandleOf<R, T>>>
  /** Delete a document */
  delete<D extends AnyDocType>(
    documentUrl: DocumentUrl<SchemeOf<D>>,
    options: { docType: D }
  ): Promise<void>
  delete(documentUrl: DocumentUrl): Promise<void>
  getRepo(): R
}

/** A handle of any doc type, as the stores use it. */
type AnyHandle = {
  readonly url: DocumentUrl
  readonly documentId: DocumentId
  doc(): unknown
  change(...args: any[]): Promise<void>
  isUnloaded(): boolean
  on(event: "change", fn: (payload: { doc: unknown }) => void): unknown
  off(event: "change", fn: (payload: { doc: unknown }) => void): unknown
  on(event: "unload", fn: () => void): unknown
  off(event: "unload", fn: () => void): unknown
}

/**
 * Creates an Automerge-repo store using standard Svelte stores. Its stores'
 * handles are typed with the features `repo`'s backend adds to them.
 * @param repo A configured Automerge Repo instance
 * @returns API for interacting with Automerge-repo
 */
export function createAutomergeStore<R extends Repo>(
  repo: R
): AutomergeStores<R> {
  if (!repo) {
    throw new Error("A Repo instance is required")
  }
  // Typed as Automerge's: `repo.find` and `repo.create` default to it.
  const anyRepo = repo as unknown as {
    find(
      url: DocumentUrl,
      options?: { docType?: AnyDocType }
    ): Promise<AnyHandle>
    create(
      init?: unknown,
      options?: { docType?: AnyDocType }
    ): Promise<AnyHandle>
  }

  const find = async (
    documentUrl: DocumentUrl,
    options?: { docType?: AnyDocType }
  ) => {
    const handle = await anyRepo.find(documentUrl, options)
    if (!handle) return null
    return createDocumentStore(handle)
  }

  const create = async (
    initialContent?: unknown,
    options?: { docType?: AnyDocType }
  ) => {
    const handle = await anyRepo.create(initialContent, options)
    return createDocumentStore(handle)
  }

  const deleteDocument = async (
    documentUrl: DocumentUrl,
    options?: { docType?: AnyDocType }
  ) => {
    return options?.docType
      ? repo.delete(documentUrl, { docType: options.docType })
      : repo.delete(documentUrl)
  }

  /**
   * Create a reactive document store for a handle
   */
  function createDocumentStore(handle: AnyHandle) {
    // `null` once the document is unloaded with `repo.unload()`: the store
    // keeps its handle, so `find()` the document again for a new store.
    const current = () => (handle.isUnloaded() ? null : (handle.doc() ?? null))
    // Attach the handle listeners only while the store has subscribers. The
    // value is read on subscribe and dropped after the last unsubscribe, so
    // an unsubscribed store keeps no snapshot of the document in memory.
    const { subscribe, set } = writable<unknown>(null, set => {
      set(current())
      const onChange = ({ doc }: { doc: unknown }) => {
        set(doc ?? null)
      }
      const onUnload = () => set(null)
      handle.on("change", onChange)
      handle.on("unload", onUnload)
      return () => {
        handle.off("change", onChange)
        handle.off("unload", onUnload)
        set(null)
      }
    })

    // Create the store implementation
    const store = {
      subscribe,
      set,
      update: (updater: (value: unknown) => unknown) => {
        set(updater(current()))
      },

      // Method to make changes to the document
      change(...args: unknown[]) {
        return handle.change(...args)
      },

      // Metadata accessors
      get url() {
        return handle.url
      },

      get documentId() {
        return handle.documentId
      },

      // Access to the underlying handle
      get handle() {
        return handle
      },
    }

    return store
  }

  // Return the store API
  return {
    find,
    create,
    delete: deleteDocument,
    getRepo: () => repo,
  } as AutomergeStores<R>
}

/**
 * Create a document store from a document ID or URL
 * Uses the repo from context if no repo is provided. For handles typed with
 * the features the Repo's backend adds, use {@link createAutomergeStore}.
 * Opens an Automerge document unless `docType` names another doc type, as
 * `repo.find` does.
 * @param docIdOrUrl The document ID or URL
 * @param repoOrOptions Optional Automerge Repo instance, or the doc type
 * and optional Repo
 * @returns A promise resolving to the document store
 */
export function document<
  T = unknown,
  D extends AnyDocType = AutomergeDocType,
  S = T,
>(
  docIdOrUrl: DocumentId | DocumentUrl<SchemeOf<D>>,
  repoOrOptions?: Repo | (DocTypeOption<D, S> & { repo?: Repo })
): Promise<DocTypeStore<Repo, D, S> | null> {
  const options: (DocTypeOption<D, S> & { repo?: Repo }) | undefined =
    repoOrOptions && typeof (repoOrOptions as Repo).find === "function"
      ? { repo: repoOrOptions as Repo }
      : (repoOrOptions as DocTypeOption<D, S> & { repo?: Repo })
  const store = createAutomergeStore(options?.repo || getContextRepo())
  return store.find(docIdOrUrl as DocumentUrl<SchemeOf<D>>, {
    docType: options?.docType,
  })
}
