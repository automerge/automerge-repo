import { EventEmitter } from "eventemitter3"
import {
  binaryToDocumentId,
  decodeHeads,
  documentIdToBinary,
  interpretAsDocumentId,
  isValidUrlScheme,
  parseDocumentUrl,
  parseUrlScheme,
  toBinaryDocumentId,
} from "./DocumentUrl.js"
import {
  mergeStates,
  requireView,
  type AnyDocType,
  type HandleKind,
  type InitOf,
  type KindOf,
  type Of,
  type SchemeOf,
  type UrlTarget,
} from "./DocType.js"
import { extendHandle } from "./DocHandle.js"
import { Handle, type AnyHandle } from "./Handle.js"
import {
  isHandleOf,
  type AnyHandleKind,
  type DocHandle,
} from "./types/DocHandle.js"
import { Document } from "./Document.js"
import {
  queryAtHeads,
  queryMapped,
  queryWithRoot,
  waitUntilReady,
  type DocumentQuery,
} from "./DocumentQuery.js"
import { toProgress, type DocumentProgress } from "./DocumentProgress.js"
import { makeLogger } from "./Logger.js"
import { automerge, type AutomergeKind } from "./automerge/docType.js"
import {
  cloneAutomerge,
  ensureAutomergeCommit,
  loadAutomerge,
  saveAutomerge,
  type AutomergeDoc,
} from "./automerge/helpers.js"
import { MemoryBackend } from "./sedimentree/memory/MemoryBackend.js"
import {
  BackendError,
  idBytes,
  sedimentreeId,
  type HandleExtensionSpec,
  type SedimentreeBackend,
  type SedimentreeId,
} from "./sedimentree/index.js"
import type {
  AnyDocumentId,
  BinaryDocumentId,
  DocumentId,
  RepoId,
} from "./types.js"

/**
 * Owns Automerge documents; its backend owns their storage and sync. `X` is
 * what the backend's extensions add to every handle; it is taken from the
 * backend's type, see `SedimentreeBackend` in
 * `@automerge/automerge-repo/sedimentree`.
 */
export class Repo<X extends HandleExtensionSpec = {}> extends EventEmitter<
  RepoEvents<X>
> {
  #log = makeLogger("automerge-repo:repo")
  /**
   * Loaded documents, each with its root handle held weakly. A document stays
   * loaded while anything outside the Repo can reach one of its handles or
   * queries, or holds a listener or subscription on it; once its root handle
   * is collected, {@link Repo.#collected} releases it.
   */
  #documents = new Map<DocumentId, Entry>()
  /** Public queries, one per root handle. */
  #queries = new WeakMap<AnyHandle, DocumentQuery<any, any, any>>()
  /** Runs once a document's root handle has been collected. */
  #finalizer = new FinalizationRegistry<Entry>(entry => this.#collected(entry))
  /** Released documents whose session failed to close; retried on flush. */
  #releasing = new Set<Document>()
  #backend: SedimentreeBackend
  #operations = new Set<Promise<unknown>>()
  #closed = false
  #shutdown?: Promise<void>
  #id: RepoId
  /** The handle class for each doc type: its members and the backend's extensions. */
  #classes = new Map<AnyDocType, typeof Handle>()

  constructor({
    backend,
    id = crypto.randomUUID() as RepoId,
  }: RepoConfig<X> = {}) {
    super()
    if (typeof id !== "string" || !id)
      throw new TypeError("id must be a nonempty string")
    this.#backend = backend ?? new MemoryBackend()
    this.#id = id
    // Built now so an extension clash with Automerge's API throws here.
    this.#classFor(automerge)
  }

  #classFor(docType: AnyDocType): typeof Handle {
    let Class = this.#classes.get(docType)
    if (!Class) {
      if (!isValidUrlScheme(docType.scheme))
        throw new Error(`Invalid URL scheme: ${JSON.stringify(docType.scheme)}`)
      if (docType.formatUrl && !docType.openUrl)
        throw new Error(
          `Doc type ${docType.scheme} defines formatUrl without openUrl`
        )
      Class = extendHandle(
        this.#backend.handleExtensions ?? [],
        (docType.handle ?? Handle) as typeof Handle
      )
      this.#classes.set(docType, Class)
    }
    return Class
  }

  /** This Repo instance's identity; see {@link RepoConfig.id}. */
  get id(): RepoId {
    return this.#id
  }

  /** The root handle of every document in use, whatever its type. */
  get handles(): Record<DocumentId, DocHandle<any, X, AnyHandleKind>> {
    return Object.fromEntries(
      [...this.#documents].flatMap(([id, entry]) => {
        const root = entry.root.deref()
        return root ? [[id, root]] : []
      })
    ) as unknown as Record<DocumentId, DocHandle<any, X, AnyHandleKind>>
  }

  /** A document of the doc type `type`. */
  // `_T` lets `repo.create<T>` instantiate every overload; the last one,
  // Automerge's, is what `ReturnType` reads.
  create<_T = unknown, D extends AnyDocType = AnyDocType, S = unknown>(
    initialValue: InitOf<D, S>,
    options: { docType: Of<D, S> }
  ): Promise<DocHandle<S, X, KindOf<D>>>
  /** Resolve after initial history is locally recoverable, without waiting for peers. */
  create<T>(initialValue?: T): Promise<DocHandle<T, X>>
  async create(
    initialValue?: unknown,
    { docType = automerge }: { docType?: AnyDocType } = {}
  ): Promise<DocHandle<any, X, any>> {
    this.#checkOpen()
    const state = docType.create(initialValue, { repoId: this.#id })
    return this.#track(this.#createDocument(state, undefined, docType))
  }

  /** Copy a document, with its history, under a new ID. Automerge only. */
  async clone<T>(handle: DocHandle<T>): Promise<DocHandle<T, X>> {
    this.#checkOpen()
    if (!isHandleOf(handle, automerge))
      throw new Error("Only Automerge documents can be cloned")
    return this.#track(
      this.#createDocument(
        ensureAutomergeCommit(cloneAutomerge(handle.fullDoc()))
      )
    )
  }

  /**
   * @deprecated Use {@link Repo.query} to observe loading, or
   * {@link Repo.find} to await it.
   */
  findWithProgress<
    _T = unknown,
    D extends AnyDocType = AnyDocType,
    S = unknown,
  >(
    id: AnyDocumentId<SchemeOf<D>>,
    options: AbortOptions & { docType: Of<D, S> }
  ): DocumentProgress<S, X, KindOf<D>>
  findWithProgress<T>(
    id: AnyDocumentId<"automerge">,
    options?: AbortOptions
  ): DocumentProgress<T, X>
  findWithProgress(
    id: AnyDocumentId,
    options: AbortOptions & { docType?: AnyDocType } = {}
  ): DocumentProgress<any, X, any> {
    return toProgress(this.query(id, options as { docType: AnyDocType }))
  }

  /** A document of the doc type `type`; its URL must use `type`'s scheme. */
  find<_T = unknown, D extends AnyDocType = AnyDocType, S = unknown>(
    id: AnyDocumentId<SchemeOf<D>>,
    options: RepoFindOptions & { docType: Of<D, S> }
  ): Promise<DocHandle<S, X, KindOf<D>>>
  /** Cancellation stops this wait, not the shared document's loading. */
  find<T>(
    id: AnyDocumentId<"automerge">,
    options?: RepoFindOptions
  ): Promise<DocHandle<T, X>>
  async find(
    id: AnyDocumentId,
    options: RepoFindOptions & { docType?: AnyDocType } = {}
  ): Promise<DocHandle<any, X, any>> {
    options.signal?.throwIfAborted()
    return waitUntilReady(
      this.query(id, options as { docType: AnyDocType }),
      options.signal
    )
  }

  /**
   * Observe the readiness of a document, starting to load it if needed.
   * Accepts everything {@link Repo.find} does; doc-type-specific URL suffixes
   * (such as Automerge's `/path` and `#heads`) are interpreted by the doc type.
   */
  /** A document of the doc type `type`; its URL must use `type`'s scheme. */
  query<_T = unknown, D extends AnyDocType = AnyDocType, S = unknown>(
    id: AnyDocumentId<SchemeOf<D>>,
    options: { docType: Of<D, S> }
  ): DocumentQuery<S, X, KindOf<D>>
  query<T>(id: AnyDocumentId<"automerge">): DocumentQuery<T, X>
  query(
    id: AnyDocumentId,
    { docType = automerge }: { docType?: AnyDocType } = {}
  ): DocumentQuery<any, X, any> {
    this.#checkOpen()
    let documentId: DocumentId
    let target: UrlTarget | undefined
    const scheme = parseUrlScheme(id)
    if (scheme !== undefined) {
      if (scheme !== docType.scheme)
        throw new Error(
          docType === automerge
            ? `Cannot open ${id}: it is of doc type ${scheme}; pass that type`
            : `Cannot open ${id} as ${docType.scheme}: it is of doc type ${scheme}`
        )
      if (docType.openUrl) {
        target = docType.openUrl(id as string)
        const binary = toBinaryDocumentId(target.documentId)
        if (!binary)
          throw new Error(
            `Invalid documentId returned by openUrl for ${docType.scheme}: ${id}`
          )
        documentId = binaryToDocumentId(binary)
        if (target.heads) {
          requireView(docType)
          try {
            decodeHeads(target.heads)
          } catch {
            throw new Error(
              `Invalid heads returned by openUrl for ${docType.scheme}: ${id}`
            )
          }
        }
      } else {
        documentId = parseDocumentUrl(id as string, docType).documentId
      }
    } else {
      documentId = interpretAsDocumentId(id)
    }
    const existing = this.#documents.get(documentId)
    if (existing && existing.document.docType.scheme !== docType.scheme)
      throw new Error(
        `Document ${documentId} is already open as ${existing.document.docType.scheme}, not ${docType.scheme}`
      )
    const entry = existing ?? this.#register(documentId, undefined, docType)
    const { document } = entry
    let query = this.#query(entry)
    if (target?.heads) {
      query = queryAtHeads(query, target.heads, fn =>
        document.state.onHeadsChanged(fn)
      )
    }
    if (target?.open) {
      const targetWithOpen = target
      query = queryMapped(query, handle => {
        const opened = targetWithOpen.open!(handle)
        if (!(opened instanceof Handle))
          throw new Error(
            `openUrl for ${docType.scheme} must return a DocHandle`
          )
        if (opened.documentId !== handle.documentId)
          throw new Error(
            `openUrl for ${docType.scheme} returned a handle for a different document`
          )
        if (handle.isReadOnly() && !opened.isReadOnly())
          throw new Error(
            `openUrl for ${docType.scheme} must preserve the view's heads`
          )
        return opened as any
      })
    }
    return query
  }

  /** Import an `Automerge.save()` binary. Preserves history, including when
   * the supplied ID is only stored on disk. Automerge only. */
  async import<T>(
    binary: Uint8Array,
    args?: { docId?: DocumentId }
  ): Promise<DocHandle<T, X>> {
    this.#checkOpen()
    const doc = loadAutomerge(binary)
    const id = args?.docId && interpretAsDocumentId(args.docId)
    return this.#track(this.#importDocument(doc, id))
  }

  async #importDocument<T>(
    doc: AutomergeDoc,
    id?: DocumentId
  ): Promise<DocHandle<T, X>> {
    if (!id) return this.#createDocument(ensureAutomergeCommit(doc))
    const existing = this.#documents.get(id)
    if (existing && existing.document.docType !== automerge)
      throw new Error(`Document ${id} is not an Automerge document`)
    if (existing?.document.query.state().status === "ready") {
      // Held across the merge, so the document stays loaded.
      const handle = this.#handle<T>(existing)
      await existing.document.state.applyMutation(
        current => mergeStates(automerge, current, cloneAutomerge(doc)),
        { compact: true }
      )
      this.#checkOpen()
      return handle
    }
    try {
      return await this.#createDocument(ensureAutomergeCommit(doc), id)
    } catch (error) {
      // A creation conflict means stored history exists, not that import should replace it.
      if (!(error instanceof BackendError && error.code === "conflict"))
        throw error
      const handle = await this.find<T>(id)
      await this.#documents
        .get(id)!
        .document.state.applyMutation(
          current => mergeStates(automerge, current, cloneAutomerge(doc)),
          { compact: true }
        )
      this.#checkOpen()
      return handle
    }
  }

  async #createDocument<T>(
    state: unknown,
    requested?: DocumentId,
    docType: AnyDocType = automerge
  ): Promise<DocHandle<T, X>> {
    if (!docType.heads(state).length)
      throw new Error(`A new ${docType.scheme} document needs a commit`)
    const allocated = await this.#backend.create(
      docType.recordsSince(state, []),
      requested ? { documentId: this.#backendId(requested) } : undefined
    )
    const id = binaryToDocumentId(idBytes(allocated) as BinaryDocumentId)
    this.#checkOpen()
    const existing = this.#documents.get(id)
    if (existing) {
      // Loading can begin while backend creation is pending. Adopt that shared entry.
      const { document } = existing
      if (document.state.deleted || document.state.closed)
        throw new Error("Document is no longer open")
      if (document.docType.scheme !== docType.scheme)
        throw new Error(
          `Document ${id} is already open as ${document.docType.scheme}, not ${docType.scheme}`
        )
      const handle = this.#handle<T>(existing)
      document.adopt(state)
      return handle
    }
    return this.#handle(this.#register(id, state, docType))
  }

  /**
   * The root handle, typed with the backend's extensions. If the previous one
   * was collected but the document is still loaded (its release is pending,
   * or it is held for a failed save), a new root wraps the same document, so
   * there is never more than one loaded copy.
   */
  #handle<T>(entry: Entry): DocHandle<T, X> {
    let root = entry.root.deref()
    if (!root) {
      root = entry.document.state.createRoot()
      entry.root = new WeakRef(root)
      this.#finalizer.register(root, entry)
    }
    return root as unknown as DocHandle<T, X>
  }

  /** The public query for the entry's current root handle. */
  #query(entry: Entry): DocumentQuery<any, X, any> {
    const root = this.#handle(entry)
    let query = this.#queries.get(root)
    if (!query) {
      query = queryWithRoot(entry.document.query, root)
      this.#queries.set(root, query)
    }
    return query
  }

  /**
   * A document's root handle was collected. Release the document, unless it
   * was found again since, a store is still in flight (wait for it), or a
   * save failed: then the document holds the only copy of unsaved edits, so
   * it stays loaded for the life of the Repo and `flush` keeps reporting it.
   */
  #collected(entry: Entry): void {
    const { document } = entry
    const id = document.state.documentId
    if (this.#closed || this.#documents.get(id) !== entry) return
    if (entry.root.deref()) return
    if (document.state.writeFailure) return
    if (document.storing) {
      void document.storesSettled().then(() => this.#collected(entry))
      return
    }
    this.#documents.delete(id)
    document.close()
    void this.#release(document).catch(() => {})
  }

  /** Close a document's session; on failure, keep it to retry on flush. */
  #release(document: Document): Promise<void> {
    this.#releasing.delete(document)
    const releasing = this.#track(document.release())
    releasing.catch(error => {
      this.#releasing.add(document)
      this.#log.error("failed to release a document", error)
    })
    return releasing
  }

  #backendId(id: DocumentId): SedimentreeId {
    const bytes = documentIdToBinary(id)
    if (!bytes) throw new TypeError("Invalid document ID")
    return sedimentreeId(bytes)
  }

  #register(
    id: DocumentId,
    initial?: unknown,
    docType: AnyDocType = automerge
  ): Entry {
    const document = new Document(
      this.#backendId(id),
      id,
      this.#backend,
      this.#id,
      initial,
      this.#classFor(docType),
      docType
    )
    const root = document.state.createRoot()
    const entry: Entry = { document, root: new WeakRef(root) }
    this.#finalizer.register(root, entry)
    this.#documents.set(id, entry)
    let announced = false
    document.start()
    // Reaches the root only weakly: the Repo's own subscription must not keep
    // the document loaded. Whoever started the load holds it until ready.
    document.query.subscribe(state => {
      if (!announced && state.status === "ready") {
        announced = true
        const handle = entry.root.deref()
        if (handle)
          this.emit("document", {
            handle: handle as unknown as DocHandle<any, X, AnyHandleKind>,
          })
      }
      if (state.status === "unavailable")
        this.emit("unavailable-document", { documentId: id })
      if (
        (state.status !== "deleted" && state.status !== "failed") ||
        this.#documents.get(id) !== entry
      )
        return
      // A settled query is final; a later lookup starts a fresh document.
      this.#documents.delete(id)
      // Shutdown releases sessions itself.
      if (this.#closed) return
      void this.#release(document).catch(() => {})
      if (state.status === "deleted")
        this.emit("delete-document", { documentId: id })
    })
    // A new WeakRef keeps its target alive until this job ends, so the
    // caller can still take the root from the entry.
    return entry
  }

  /** A document as an `Automerge.save()` binary. Automerge only. */
  async export(id: AnyDocumentId): Promise<Uint8Array | undefined> {
    const handle = await this.find(id)
    if (!isHandleOf(handle, automerge))
      throw new Error("Only Automerge documents can be exported")
    return saveAutomerge(handle.fullDoc())
  }

  /** Concurrent calls are not deduplicated; each resolves once history is
   * removed and emits `delete-document`. Pass `{ docType }` for URLs with a
   * custom format. */
  delete<D extends AnyDocType>(
    id: AnyDocumentId<SchemeOf<D>>,
    options: { docType: D }
  ): Promise<void>
  delete(id: AnyDocumentId): Promise<void>
  delete(
    id: AnyDocumentId,
    { docType }: { docType?: AnyDocType } = {}
  ): Promise<void> {
    this.#checkOpen()
    const documentId = interpretAsDocumentId(id, docType)
    const document = this.#documents.get(documentId)?.document
    // A settled document's subscriber ignores it once it leaves the map, so it
    // neither releases the session nor emits; this call does both.
    this.#documents.delete(documentId)
    // The backend fences the ID synchronously, so reentrant delete listeners
    // cannot reacquire it; it drains earlier stores before removal. Then stop
    // our own producer and release the session.
    let removal: Promise<void>
    try {
      removal = this.#backend.deleteLocal(this.#backendId(documentId))
    } catch (error) {
      removal = Promise.reject(error)
    }
    const release = (async () => {
      document?.markDeleted()
      await document?.release()
    })()
    return this.#track(
      (async () => {
        const errors = collectErrors(
          await Promise.allSettled([release, removal])
        )
        if (errors.length)
          throw new AggregateError(errors, "Document deletion failed")
        this.emit("delete-document", { documentId })
      })()
    )
  }

  /**
   * Unload a document now, dropping its state even while handles to it are
   * held: they emit `unload`, reading or changing the document through them
   * throws, and its query becomes `unloaded`.
   * Waits for stores in flight, then closes the backend session and emits
   * `unload-document`. If closing fails, the event is still emitted and the
   * returned promise rejects; the next `flush()` closes it again. Unsaved
   * edits of a failed save are dropped. A later
   * `find()` loads the document again, with new handles. Does nothing, with
   * a warning, if the document isn't loaded.
   */
  unload<D extends AnyDocType>(
    id: AnyDocumentId<SchemeOf<D>>,
    options: { docType: D }
  ): Promise<void>
  unload(id: AnyDocumentId): Promise<void>
  unload(
    id: AnyDocumentId,
    { docType }: { docType?: AnyDocType } = {}
  ): Promise<void> {
    try {
      this.#checkOpen()
      const documentId = interpretAsDocumentId(id, docType)
      const entry = this.#documents.get(documentId)
      if (!entry) {
        this.#log.warn(`unload: document ${documentId} is not loaded`)
        return Promise.resolve()
      }
      this.#documents.delete(documentId)
      const { document } = entry
      document.unload()
      return this.#track(
        (async () => {
          await document.storesSettled()
          try {
            await this.#release(document)
          } finally {
            // Unloaded either way: a failed close is retried on flush.
            this.emit("unload-document", { documentId })
          }
        })()
      )
    } catch (error) {
      return Promise.reject(error)
    }
  }

  /**
   * The backend's persistence barrier: drain accepted local history and reject
   * after it settles whenever a targeted document has ever failed to store.
   * Due compactions run first, so their fragments are inside the barrier.
   * The backend reports failures of the stores it drained; each document keeps
   * its own first failure. Failed writes are not retried. Does not wait for
   * network delivery.
   */
  flush(ids?: DocumentId[]): Promise<void> {
    try {
      this.#checkOpen()
      const documents = ids?.map(id => interpretAsDocumentId(id))
      const backend = this.#backend
      const targets = documents
        ? documents.flatMap(id => this.#documents.get(id)?.document ?? [])
        : [...this.#documents.values()].map(entry => entry.document)
      for (const document of [...this.#releasing])
        void this.#release(document).catch(() => {})
      return this.#track(
        (async () => {
          // Compactions submit their stores synchronously, so the barrier
          // captured next covers them; a queued rerun is awaited directly.
          const compactions = targets.map(document => document.compactNow())
          const barrier = backend.flush(
            documents?.map(id => this.#backendId(id))
          )
          const results = await Promise.allSettled([...compactions, barrier])
          const errors = new Set(
            collectErrors(results).flatMap(error =>
              error instanceof AggregateError ? error.errors : [error]
            )
          )
          for (const document of targets) {
            const failure = document.state.writeFailure
            if (failure && !document.state.deleted) errors.add(failure.error)
          }
          if (errors.size)
            throw new AggregateError([...errors], "Repo flush failed")
        })()
      )
    } catch (error) {
      return Promise.reject(error)
    }
  }

  /** Best-effort teardown. Use flush() first when persistence failures must reject. */
  shutdown(): Promise<void> {
    if (this.#shutdown) return this.#shutdown
    this.#closed = true
    const documents = [...this.#documents.values()].map(entry => entry.document)
    for (const document of documents) document.close()
    const operations = [...this.#operations]
    const backend = this.#backend
    // Install the promise before notifying subscribers that may reenter shutdown.
    this.#shutdown = Promise.resolve().then(async () => {
      for (const document of documents)
        document.query.fail(new Error("Repo is shut down"))
      const results = await Promise.allSettled(operations)
      results.push(
        ...(await Promise.allSettled(
          documents.map(document => document.compactNow())
        ))
      )
      results.push(...(await Promise.allSettled([backend.flush()])))
      results.push(...(await Promise.allSettled([backend.close()])))
      await Promise.allSettled(documents.map(document => document.settled()))
      for (const error of collectErrors(results))
        this.#log.error("error during Repo shutdown", error)
    })
    return this.#shutdown
  }

  /** Op and change counts of Automerge documents in use; other types are skipped. */
  metrics(): {
    documents: Record<string, { numOps: number; numChanges: number }>
  } {
    return {
      // Automerge's: other doc types have no such metrics.
      documents: Object.fromEntries(
        Object.entries(this.handles).flatMap(([id, handle]) =>
          isHandleOf(handle, automerge) ? [[id, handle.metrics()]] : []
        )
      ),
    }
  }

  #track<T>(operation: Promise<T>): Promise<T> {
    this.#operations.add(operation)
    void operation.then(
      () => this.#operations.delete(operation),
      () => this.#operations.delete(operation)
    )
    return operation
  }

  #checkOpen(): void {
    if (this.#closed) throw new Error("Repo is shut down")
  }
}

/** A loaded document and its current root handle, held weakly. */
type Entry = { document: Document; root: WeakRef<AnyHandle> }

function collectErrors(results: PromiseSettledResult<unknown>[]): unknown[] {
  return results.flatMap(result =>
    result.status === "rejected" ? [result.reason] : []
  )
}

/**
 * The handle a Repo of type `R` gives for documents of type `T`: with the
 * extensions of `R`'s backend. Lets an app name its handles from its Repo:
 * `type AppHandle<T> = HandleOf<typeof repo, T>`.
 */
export type HandleOf<R extends Repo, T, K extends HandleKind = AutomergeKind> =
  R extends Repo<infer X> ? DocHandle<T, X, K> : DocHandle<T, {}, K>

export interface RepoConfig<X extends HandleExtensionSpec = {}> {
  /**
   * Owns storage and synchronization; closed by {@link Repo.shutdown}.
   * Defaults to a {@link MemoryBackend}: no persistence and no peers.
   */
  backend?: SedimentreeBackend<X>
  /**
   * Identifies this Repo instance; a random UUID by default. Must be unique
   * among concurrently live Repos: backend features (e.g. ephemeral
   * messaging) use it to tell Repos behind one peer apart. Not verified by
   * receivers.
   */
  id?: RepoId
}

/** Include in an options object to pass an AbortSignal to a function. */
export interface AbortOptions {
  signal?: AbortSignal
}

export type RepoFindOptions = AbortOptions
export type DeleteDocumentPayload = { documentId: DocumentId }
export type DocumentPayload<X extends HandleExtensionSpec = {}> = {
  /** The root handle of a document of any type. */
  handle: DocHandle<any, X, AnyHandleKind>
}
export interface RepoEvents<X extends HandleExtensionSpec = {}> {
  document: (payload: DocumentPayload<X>) => void
  "delete-document": (payload: DeleteDocumentPayload) => void
  "unload-document": (payload: DeleteDocumentPayload) => void
  "unavailable-document": (payload: DeleteDocumentPayload) => void
}
