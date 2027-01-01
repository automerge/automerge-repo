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
import { Handle } from "./Handle.js"
import {
  isHandleOf,
  type AnyHandleKind,
  type DocHandle,
} from "./types/DocHandle.js"
import { Document } from "./Document.js"
import { Attestation } from "./Attestation.js"
import { arraysAreEqual } from "./sedimentree/arraysAreEqual.js"
import {
  queryAtHeads,
  queryMapped,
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

const BACKEND = "backends own storage and sync"
const POLICY = "configure sync policy on the backend instead"
const DROPPED = "it has no replacement"
/** v2 Repo options, each with what replaces it. */
const V2_OPTIONS: Record<string, string> = {
  network: BACKEND,
  storage: BACKEND,
  sharePolicy: POLICY,
  shareConfig: POLICY,
  denylist: POLICY,
  peerId: "use id instead",
  isEphemeral: DROPPED,
  enableRemoteHeadsGossiping: DROPPED,
  saveDebounceRate: DROPPED,
  idFactory: DROPPED,
}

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
  #documents = new Map<DocumentId, Document>()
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
    ...rest
  }: RepoConfig<X> = {}) {
    super()
    for (const key of Object.keys(rest))
      if (Object.hasOwn(V2_OPTIONS, key))
        throw new TypeError(
          `RepoConfig.${key} was removed in v3: ${V2_OPTIONS[key]}. See "Changes from v2" in the @automerge/automerge-repo README.`
        )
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

  /** Every open document's root handle, whatever its type. */
  get handles(): Record<DocumentId, DocHandle<any, X, AnyHandleKind>> {
    return Object.fromEntries(
      [...this.#documents].map(([id, document]) => [id, document.handle])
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
    const attestation = Attestation.for(this.#backend, docType)
    const state = docType.create(initialValue, {
      repoId: this.#id,
      verifyingKey: attestation?.verifyingKey,
    })
    return this.#track(
      this.#createDocument(state, attestation, undefined, docType)
    )
  }

  /** Copy a document, with its history, under a new ID. Automerge only. */
  async clone<T>(handle: DocHandle<T>): Promise<DocHandle<T, X>> {
    this.#checkOpen()
    if (!isHandleOf(handle, automerge))
      throw new Error("Only Automerge documents can be cloned")
    const attestation = Attestation.for(this.#backend, automerge)
    const doc = cloneAutomerge(handle.fullDoc(), attestation?.verifyingKey)
    return this.#track(
      this.#createDocument(ensureAutomergeCommit(doc), attestation)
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
    if (existing && existing.docType.scheme !== docType.scheme)
      throw new Error(
        `Document ${documentId} is already open as ${existing.docType.scheme}, not ${docType.scheme}`
      )
    const document =
      existing ??
      this.#register(
        documentId,
        undefined,
        docType,
        Attestation.for(this.#backend, docType, this.#backendId(documentId))
      )
    let query = document.query as DocumentQuery<any, X, any>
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
    const id = args?.docId && interpretAsDocumentId(args.docId)
    const attestation = Attestation.for(
      this.#backend,
      automerge,
      id && this.#backendId(id)
    )
    const doc = loadAutomerge(binary, attestation?.verifyingKey)
    return this.#track(this.#importDocument(doc, attestation, id))
  }

  async #importDocument<T>(
    doc: AutomergeDoc,
    attestation: Attestation | undefined,
    id?: DocumentId
  ): Promise<DocHandle<T, X>> {
    if (!id)
      return this.#createDocument(ensureAutomergeCommit(doc), attestation)
    const existing = this.#documents.get(id)
    if (existing && existing.docType !== automerge)
      throw new Error(`Document ${id} is not an Automerge document`)
    if (existing?.query.state().status === "ready") {
      await existing.state.applyMutation(
        current => mergeStates(automerge, current, doc),
        { compact: true }
      )
      this.#checkOpen()
      return this.#handle(existing)
    }
    return this.#createDocument(ensureAutomergeCommit(doc), attestation, id)
  }

  async #createDocument<T>(
    state: unknown,
    attestation: Attestation | undefined,
    requested?: DocumentId,
    docType: AnyDocType = automerge
  ): Promise<DocHandle<T, X>> {
    if (!docType.heads(state).length)
      throw new Error(`A new ${docType.scheme} document needs a commit`)
    if (attestation) state = await attestation.initial(state)
    const allocated = await this.#backend.create(
      docType.prepareRecordsSince()(state),
      requested ? { documentId: this.#backendId(requested) } : undefined
    )
    const id = binaryToDocumentId(idBytes(allocated) as BinaryDocumentId)
    this.#checkOpen()
    // We signed the initial records before knowing the allocated ID.
    // Check that its signer matches the backend's default.
    const actual = requested
      ? attestation
      : Attestation.for(this.#backend, docType, allocated)
    if (
      !arraysAreEqual(
        actual?.verifyingKey ?? [],
        attestation?.verifyingKey ?? []
      )
    )
      throw new Error(
        "Backend changed the signing key during document creation"
      )
    const existing = this.#documents.get(id)
    if (existing) {
      // Loading can begin while backend creation is pending. Adopt that shared entry.
      if (existing.state.deleted || existing.state.closed)
        throw new Error("Document is no longer open")
      if (existing.docType.scheme !== docType.scheme)
        throw new Error(
          `Document ${id} is already open as ${existing.docType.scheme}, not ${docType.scheme}`
        )
      existing.adopt(state, requested !== undefined)
    }
    // An explicit import includes stored history before returning. Minted
    // IDs are ready immediately; the scan merges any history on ID reuse.
    const document =
      existing ??
      this.#register(id, requested ? undefined : state, docType, actual)
    if (!document.state.ready) await waitUntilReady(document.query)
    return this.#handle(document)
  }

  /** The root handle, typed with the backend's extensions. */
  #handle<T>(document: Document): DocHandle<T, X> {
    return document.handle as unknown as DocHandle<T, X>
  }

  #backendId(id: DocumentId): SedimentreeId {
    const bytes = documentIdToBinary(id)
    if (!bytes) throw new TypeError("Invalid document ID")
    return sedimentreeId(bytes)
  }

  #register(
    id: DocumentId,
    initial: unknown,
    docType: AnyDocType,
    attestation: Attestation | undefined
  ): Document {
    const document = new Document(
      this.#backendId(id),
      id,
      this.#backend,
      this.#id,
      initial,
      this.#classFor(docType),
      docType,
      attestation
    )
    const handle = this.#handle(document)
    this.#documents.set(id, document)
    let announced = false
    document.start()
    document.query.subscribe(state => {
      if (!announced && state.status === "ready") {
        announced = true
        this.emit("document", { handle })
      }
      if (state.status === "unavailable")
        this.emit("unavailable-document", { documentId: id })
      if (
        (state.status !== "deleted" && state.status !== "failed") ||
        this.#documents.get(id) !== document
      )
        return
      // A settled query is final; a later lookup starts a fresh document.
      this.#documents.delete(id)
      // Shutdown releases sessions itself.
      if (this.#closed) return
      void this.#track(document.release()).catch(error =>
        this.#log.error("failed to release a settled document", error)
      )
      if (state.status === "deleted")
        this.emit("delete-document", { documentId: id })
    })
    return document
  }

  /** A document as an `Automerge.save()` binary. Automerge only. */
  async export(id: AnyDocumentId): Promise<Uint8Array | undefined> {
    const handle = await this.find(id)
    if (!isHandleOf(handle, automerge))
      throw new Error("Only Automerge documents can be exported")
    const signing = this.#documents.get(handle.documentId)?.state.signing
    if (signing) await signing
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
    const document = this.#documents.get(documentId)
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
   * The backend's persistence barrier: drain accepted local history and reject
   * after it settles if a targeted document has failed to sign or store.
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
        ? documents.flatMap(id => this.#documents.get(id) ?? [])
        : [...this.#documents.values()]
      return this.#track(
        (async () => {
          // Signing can submit more stores. Capture only the batches already
          // accepted; do not wait for the stores themselves before flush.
          const signing = targets.flatMap(
            document => document.state.signing ?? []
          )
          if (signing.length) await Promise.allSettled(signing)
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

  /** Persist first, then release a cached document without deleting its history.
   * Still releases and evicts the document if flushing fails, then rejects.
   * @hidden To be removed. */
  async removeFromCache(input: DocumentId): Promise<void> {
    this.#checkOpen()
    const id = interpretAsDocumentId(input)
    const document = this.#documents.get(id)
    if (!document) return
    // Stop edits before draining; otherwise retained handles can outlive eviction.
    document.close()
    try {
      await this.flush([id])
    } finally {
      await this.#track(document.release())
      if (this.#documents.get(id) === document) this.#documents.delete(id)
      document.query.fail(new Error("Document removed from cache"))
    }
  }

  /** Best-effort teardown. Use flush() first when persistence failures must reject.
   * May reject when storing or closing fails, so await it and handle rejection. */
  shutdown(): Promise<void> {
    if (this.#shutdown) return this.#shutdown
    this.#closed = true
    const documents = [...this.#documents.values()]
    for (const document of documents) document.close()
    const operations = [...this.#operations]
    const backend = this.#backend
    // Install the promise before notifying subscribers that may reenter shutdown.
    this.#shutdown = Promise.resolve().then(async () => {
      for (const document of documents)
        document.query.fail(new Error("Repo is shut down"))
      const signing = documents.flatMap(
        document => document.state.signing ?? []
      )
      const results = await Promise.allSettled([...operations, ...signing])
      results.push(
        ...(await Promise.allSettled(
          documents.map(document => document.compactNow())
        ))
      )
      results.push(
        ...(await Promise.allSettled([(async () => backend.flush())()]))
      )
      results.push(
        ...(await Promise.allSettled([(async () => backend.close())()]))
      )
      // A failed backend close can leave sessions open.
      await Promise.allSettled(documents.map(document => document.release()))
      await Promise.allSettled(documents.map(document => document.settled()))
      for (const error of collectErrors(results))
        this.#log.error("error during Repo shutdown", error)
    })
    return this.#shutdown
  }

  /** Op and change counts of open Automerge documents; other types are skipped. */
  metrics(): {
    documents: Record<string, { numOps: number; numChanges: number }>
  } {
    return {
      // Automerge's: other doc types have no such metrics.
      documents: Object.fromEntries(
        [...this.#documents].flatMap(([id, { handle }]) =>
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
  "unavailable-document": (payload: DeleteDocumentPayload) => void
}
