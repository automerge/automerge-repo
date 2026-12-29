import * as N from "@automerge/subduction/slim"
import {
  BackendError,
  backendId,
  checkpointId,
  commitId,
  copyRecord,
  mintBackendId,
  provides,
  type MintDocumentId,
  type BackendOperation,
  type SedimentreeRecord,
  type FragmentRecord,
  type LooseCommitRecord,
  type RecordBatch,
  type EventFor,
  type ExtensionsOf,
  type SessionFor,
  type SedimentreeBackend,
  type SedimentreeId,
} from "@automerge/automerge-repo/sedimentree"
import type { PeerId } from "@automerge/automerge-repo/slim"
import { ManagedStorage } from "./storage.js"
import { MemoryStorageAdapter } from "./storage/MemoryStorageAdapter.js"
import type { StorageAdapter } from "./storage/StorageAdapter.js"
import { AdapterRegistration } from "./network/AdapterRegistration.js"
import type { NetworkAdapter } from "./network/NetworkAdapter.js"
import { Watch } from "./watch.js"
import type { SessionState } from "./session.js"
import { ephemeral, maxEphemeralBytes } from "./ephemeral.js"
import {
  normalizeSyncPolicy,
  type SyncPolicy,
  type SyncRule,
  type SyncRuleSignal,
} from "./sync-policy.js"

export {
  syncAll,
  syncRule,
  type SyncPolicy,
  type SyncRule,
  type SyncRuleSignal,
} from "./sync-policy.js"
export {
  ephemeral,
  type EphemeralEnvelope,
  type EphemeralEvents,
  type EphemeralInbound,
  type EphemeralMembers,
  type EphemeralMessagePayload,
  type EphemeralSession,
  type EphemeralSpec,
} from "./ephemeral.js"
export { MemoryStorageAdapter } from "./storage/MemoryStorageAdapter.js"
export type { StorageAdapter } from "./storage/StorageAdapter.js"
export type {
  NetworkAdapter,
  NetworkAdapterHost,
  SubductionDial,
} from "./network/NetworkAdapter.js"
/** Keep alive through backend.close(). Requires a valid Ed25519 verifying
 * key and matching signatures; native does not validate providers safely.
 */
export type NativeSigner = N.Signer
/** Framed byte transport; the backend authenticates it with its signer. */
export type Transport = N.Transport
export type TransportAudience = N.TransportAudience

export interface SubductionBackendOptions {
  /** Defaults to a new in-memory identity, which does not survive restart. */
  signer?: NativeSigner
  /** Storage adapter; defaults to a new {@link MemoryStorageAdapter}. */
  storage?: StorageAdapter
  /** Initial adapters, registered as if by addNetworkAdapter. */
  network?: readonly NetworkAdapter[]
  /** Native default request deadline (Subduction's own default when unset;
   * validated by Subduction). Not a deadline on local storage, handshake,
   * or loadAndWatch attempts; bound Repo lookups with an AbortSignal. */
  syncTimeoutMilliseconds?: number
  /**
   * How many trees the native engine keeps in memory; unset or 0 means
   * Subduction's default of 1024 (validated by Subduction). The least
   * recently used tree beyond the bound is dropped and rebuilt from storage
   * on its next use. The bound is enforced per shard, so it is approximate.
   */
  maxResidentTrees?: number
  /**
   * Mints the 32-byte ID for `create()` without a supplied ID; defaults to
   * {@link mintDocumentId}. On a keyhive-enabled server, a minted ID must be
   * the verifying key of a keyhive document that server knows (e.g. from
   * keyhive's `generate_doc`, given the initial heads).
   */
  mintDocumentId?: MintDocumentId
  /**
   * Which documents sync with which peers. Accepts a static {@link SyncRule}
   * (e.g. {@link syncAll}), a shared {@link SyncRuleSignal}, or a per-document
   * {@link SyncPolicy} function.
   *
   * When omitted, all peers have `access: true` and `announce` follows
   * connection direction: peers we dialed are upstream (we initiate sync rounds
   * and announce commits to them), while passively accepted peers only receive
   * data once they ask or subscribe. In a relay hub where every peer is dialed
   * (such as a `SharedWorker` using `MessageChannelNetworkAdapter` and
   * `WebSocketNetworkAdapter`), the default policy already relays between them;
   * pass `syncAll` to announce proactively to passively accepted peers as well.
   */
  syncPolicy?: SyncPolicy | SyncRule | SyncRuleSignal
  /** A keyhive for Subduction's keyhive sync protocol. Subduction's calls on
   * it are not serialized against the caller's own. The caller must keep
   * the two from overlapping. The protocol doesn't store anything. Persist
   * keyhive state from the keyhive's event listener. Frame outcomes are
   * passed to {@link SubductionBackend.onKeyhiveOutcome}. */
  keyhive?: N.KeyhiveAccess
}

/**
 * Called after each keyhive frame from `peer`. `ingested` is whether its sync
 * ops increased keyhive's op count. A contact card is not counted.
 * `confirmed` is whether the peer showed it ingested events this side sent
 * it. A frame that fails is not reported though it still might have ingested
 * events.
 */
export type KeyhiveOutcomeListener = (
  peer: N.PeerId,
  ingested: boolean,
  confirmed: boolean
) => void

function error(
  operation: BackendOperation,
  cause: unknown,
  terminal = false
): BackendError {
  if (cause instanceof Error && cause.name === "SubductionClosedError")
    return new BackendError(operation, "closed", cause.message, false, {
      cause,
    })
  if (cause instanceof Error && cause.name === "DocumentDeletedError")
    return new BackendError(operation, "deleted", cause.message, false, {
      cause,
    })
  if (cause instanceof Error && cause.name === "EarlierWriteError")
    return new BackendError(operation, "io", cause.message, false, { cause })
  if (cause instanceof BackendError)
    return new BackendError(
      operation,
      cause.code,
      cause.message,
      !terminal && cause.retryable,
      { cause }
    )
  return new BackendError(operation, "io", String(cause), !terminal, { cause })
}
/** Record for an item on a native stored stream. */
function storedRecord(
  item: Extract<N.WatchEvent, { type: "commit" | "fragment" }>
): SedimentreeRecord {
  if (item.type === "commit")
    return {
      kind: "commit",
      id: commitId(item.metadata.head),
      parents: item.metadata.parents.map(commitId),
      blob: item.blob,
    }
  return {
    kind: "fragment",
    head: commitId(item.metadata.head),
    boundary: item.metadata.boundary.map(commitId),
    checkpoints: item.metadata.checkpoints.map(checkpointId),
    blob: item.blob,
  }
}
function commitInput(record: LooseCommitRecord): N.CommitInput {
  return { head: record.id, parents: record.parents, blob: record.blob }
}
function fragmentInput(record: FragmentRecord): N.FragmentInput {
  return {
    head: record.head,
    boundary: record.boundary,
    checkpoints: record.checkpoints,
    blob: record.blob,
  }
}
/** Settle every promise; resolve to the reasons of those that rejected. */
async function failures(promises: readonly unknown[]): Promise<unknown[]> {
  return (await Promise.allSettled(promises)).flatMap(r =>
    r.status === "rejected" ? [r.reason] : []
  )
}

/** What the Subduction backend's extensions add to the handles of a Repo on
 * it; name such a Repo as `Repo<SubductionExtensions>`. */
export type SubductionExtensions = ExtensionsOf<SubductionBackend>
/** A session of the Subduction backend: what its extensions need. */
export type SubductionSession = SessionFor<SubductionBackend>
/** An event the Subduction backend sends on its sessions. */
export type SubductionEvent = EventFor<SubductionBackend>

const WASM_NOT_INITIALIZED =
  "Subduction WASM is not initialized; import from '@automerge/automerge-repo-subduction' (or '@automerge/automerge-repo-subduction/base64') or call initializeWasm() before constructing SubductionBackend"

/** Subduction sedimentree backend with WASM persistence and authenticated peer sync.
 * Initialize Subduction WASM before construction. The backend owns the storage
 * adapter instance passed to it (`close()` closes it). Multiple backends with
 * separate adapter instances may safely share an underlying database
 * (concurrent creates merge and deletions are fenced by tree incarnation via
 * compare-and-swap), though separate backends still need a network connection
 * to observe each other's live edits.
 */
export class SubductionBackend implements SedimentreeBackend {
  /** Every handle of a Repo on this backend has ephemeral messaging. */
  readonly handleExtensions = provides(ephemeral)
  readonly #engine: N.Subduction
  #closed = false
  #closing?: Promise<void>
  #sequence = 0
  readonly #signer: NativeSigner
  readonly #storage: StorageAdapter
  readonly #mintDocumentId?: MintDocumentId
  readonly #network = new Map<NetworkAdapter, AdapterRegistration>()
  readonly #syncPolicy?: SyncPolicy
  #keyhiveOutcome?: KeyhiveOutcomeListener

  constructor(options: SubductionBackendOptions = {}) {
    if (!N.isInitialized()) throw new Error(WASM_NOT_INITIALIZED)
    const storage = options.storage ?? new MemoryStorageAdapter()
    this.#signer = options.signer ?? N.createMemorySigner()
    this.#storage = storage
    this.#mintDocumentId = options.mintDocumentId
    const syncPolicy = options.syncPolicy
      ? normalizeSyncPolicy(options.syncPolicy)
      : undefined
    this.#syncPolicy = syncPolicy
    this.#engine = new N.Subduction({
      signer: this.#signer,
      storage: new ManagedStorage(storage),
      syncPolicy: syncPolicy
        ? (id, peer) => syncPolicy(id as SedimentreeId, peer)
        : undefined,
      defaultTimeoutMilliseconds: options.syncTimeoutMilliseconds,
      maxResidentTrees: options.maxResidentTrees,
      keyhive: options.keyhive,
      onKeyhiveOutcome: (peer, ingested, confirmed) =>
        this.#keyhiveOutcome?.(peer, ingested, confirmed),
    })
    try {
      for (const adapter of options.network ?? [])
        this.addNetworkAdapter(adapter)
    } catch (error) {
      // Construction cannot return a half-started backend.
      void this.close().catch(cause =>
        console.error("Backend cleanup failed", cause)
      )
      throw error
    }
  }
  /** Start an adapter synchronously. Adding the same active instance is a
   * no-op; wait for removal before starting a new registration. */
  addNetworkAdapter(adapter: NetworkAdapter): void {
    this.#check("synchronize")
    const existing = this.#network.get(adapter)
    if (existing) {
      if (!existing.active)
        throw new Error("Network adapter removal in progress")
      return
    }
    const registration = new AdapterRegistration(
      {
        dial: (opener, options) => this.#engine.dial(opener, options),
        accept: async (wire, audience) => {
          try {
            return await this.#engine.acceptTransport(wire, audience)
          } catch (cause) {
            throw error("synchronize", cause)
          }
        },
      },
      () => {
        if (this.#network.get(adapter) === registration) {
          void this.removeNetworkAdapter(adapter).catch(cause =>
            console.error("Network adapter auto-removal failed", cause)
          )
        }
      }
    )
    this.#network.set(adapter, registration)
    try {
      registration.start(adapter)
    } catch (error) {
      void this.removeNetworkAdapter(adapter).catch(cause =>
        console.error("Adapter startup cleanup failed", cause)
      )
      throw error
    }
  }

  /** Revoke an adapter's host immediately, then wait for its dials, accepted
   * wires and stop hook. Removing an unregistered adapter is a no-op. */
  async removeNetworkAdapter(adapter: NetworkAdapter): Promise<void> {
    const registration = this.#network.get(adapter)
    if (!registration) return
    try {
      await registration.close()
    } finally {
      if (this.#network.get(adapter) === registration)
        this.#network.delete(adapter)
    }
  }

  /** Hex-encoded verifying key of this backend's signer. */
  get peerId(): PeerId {
    return Array.from(this.#signer.verifyingKey(), b =>
      b.toString(16).padStart(2, "0")
    ).join("") as PeerId
  }

  /** This backend's Subduction instance */
  get subduction(): N.Subduction {
    return this.#engine
  }

  /** Replace or remove the listener for the outcomes of keyhive frames. */
  onKeyhiveOutcome(listener: KeyhiveOutcomeListener | undefined): void {
    this.#keyhiveOutcome = listener
  }

  #failure(
    operation: BackendOperation,
    cause: unknown,
    terminal = false
  ): Extract<SubductionEvent, { type: "failure" }> {
    return {
      type: "failure",
      sequence: ++this.#sequence,
      error: error(operation, cause, terminal),
    }
  }

  /**
   * Retry sync after a change the engine does not observe, such as new Keyhive
   * access. Unlike automatic announcements, an explicit retry can go in either
   * direction, unless the policy denies access or explicitly opts out.
   */
  async syncDocument(input: SedimentreeId): Promise<void> {
    const id = backendId("synchronize", input)
    this.#check("synchronize")
    const policy = this.#syncPolicy
    const options = { subscribe: true }
    try {
      if (!policy) {
        await this.#engine.syncWithAllPeers(id, options)
        return
      }
      const peers = await this.#engine.getConnectedPeerIds()
      const allowed = await Promise.all(
        peers.map(async peer => {
          try {
            const { access, announce } = (await policy(id, peer)).value
            return access && announce !== false
          } catch {
            return false
          }
        })
      )
      this.#check("synchronize")
      await Promise.all(
        peers
          .filter((_, i) => allowed[i])
          .map(peer => this.#engine.syncWithPeer(peer, id, options))
      )
    } catch (cause) {
      throw error("synchronize", cause)
    }
  }

  #check(operation: BackendOperation): void {
    if (this.#closed)
      throw new BackendError(operation, "closed", "Backend is closed")
  }
  #release(session: SessionState): void {
    session.released = true
    session.stream?.close()
  }
  /** One native stream per session keeps syncing across connections. */
  async #observe(session: SessionState): Promise<void> {
    const { id, watch } = session
    if (session.released) return
    const updates = this.#engine.loadAndWatch(id, {
      lookup: true,
      events: true,
    })
    session.stream = updates
    let initialized = false
    try {
      // Subduction's peer IDs are plain strings: the `as PeerId` casts below
      // only add Repo's type brand. Subduction authenticated each one.
      for await (const update of updates) {
        if (session.released) break
        switch (update.type) {
          case "commit":
          case "fragment": {
            const event = {
              type: "records",
              sequence: ++this.#sequence,
              phase: initialized ? "live" : "initial",
              records: [storedRecord(update)],
            } as const
            if (initialized) watch.push(event)
            else watch.pushInitial(event)
            break
          }
          case "remoteHeads":
            watch.push({
              type: "remote-heads",
              sequence: ++this.#sequence,
              remote: update.peerId as PeerId,
              heads: Object.freeze(update.heads.map(commitId)),
            })
            break
          case "ephemeral":
            // Decoded by the extension; the backend only carries bytes.
            watch.push({
              type: "extension",
              kind: "ephemeral",
              sequence: ++this.#sequence,
              payload: {
                sender: update.peerId as PeerId,
                bytes: update.payload,
              },
            })
            break
          case "storageChecked":
            // The first scan ends the initial cut. Recovery scans deliver
            // live records and must not initialize the session again.
            if (!initialized) {
              initialized = true
              watch.initialize([{ type: "local-load-complete" }])
            }
            break
          case "peerStates":
            watch.push({
              type: "peer-states",
              sequence: ++this.#sequence,
              peers: update.peers.map(({ peerId, status }) => ({
                peer: peerId as PeerId,
                state: status.state,
              })),
            })
            break
          case "lookupSearching":
            watch.push({ type: "lookup-progress", state: "searching" })
            break
          case "lookupSettled":
            watch.push({ type: "lookup-progress", state: "idle" })
            break
        }
      }
    } catch (cause) {
      if (session.released) return
      if (cause instanceof Error && cause.name === "DocumentDeletedError") {
        watch.finish({ type: "deleted", sequence: ++this.#sequence })
        return
      }
      if (!this.#closed) throw cause
    } finally {
      updates.close()
    }
    watch.finish()
  }
  open(input: SedimentreeId): SubductionSession {
    this.#check("open")
    const id = backendId("open", input)
    const session: SessionState = {
      id,
      watch: new Watch<SubductionEvent>(() => this.#release(session)),
      released: false,
    }
    const { watch } = session
    void this.#observe(session).catch(cause =>
      watch.finish(this.#failure("open", cause, true))
    )
    const sessionCheck = (op: BackendOperation) => {
      this.#check(op)
      if (session.released)
        throw new BackendError(op, "closed", "Session is closed")
    }
    return {
      events: watch,
      publishEphemeral: async bytes => {
        sessionCheck("extension")
        if (!(bytes instanceof Uint8Array))
          throw new BackendError(
            "extension",
            "invalid-record",
            "Ephemeral messages must be bytes"
          )
        if (bytes.byteLength > maxEphemeralBytes)
          throw new BackendError(
            "extension",
            "invalid-record",
            `Encoded ephemeral exceeds ${maxEphemeralBytes} bytes`
          )
        try {
          await this.#engine.publishEphemeral(id, bytes)
        } catch (cause) {
          throw error("extension", cause)
        }
      },
      close: async () => {
        await watch.return()
      },
    }
  }
  async create(
    initialRecords: RecordBatch,
    options: { documentId?: SedimentreeId } = {}
  ): Promise<SedimentreeId> {
    this.#check("create")
    if (!initialRecords.length)
      throw new BackendError(
        "create",
        "invalid-record",
        "Initial history is empty"
      )
    // Native snapshots input at the call boundary, but ID minting can await
    // before we reach it.
    let records: SedimentreeRecord[]
    try {
      records = initialRecords.map(copyRecord)
    } catch (cause) {
      throw new BackendError("create", "invalid-record", String(cause), false, {
        cause,
      })
    }
    const { documentId } = options
    const id =
      documentId !== undefined
        ? backendId("create", documentId)
        : await mintBackendId(records, this.#mintDocumentId)
    await this.#storeRecords(id, records, true)
    return id
  }
  store(input: SedimentreeId, batch: RecordBatch): Promise<void> {
    return this.#storeRecords(input, batch)
  }
  async #storeRecords(
    input: SedimentreeId,
    records: RecordBatch,
    creating = false
  ): Promise<void> {
    try {
      const id = backendId(creating ? "create" : "store", input)
      this.#check("store")
      const operation = creating ? "create" : "store"
      const engine = this.#engine
      try {
        // Native validates and copies inputs synchronously, including for
        // one-record batches.
        const commits: N.CommitInput[] = []
        const fragments: N.FragmentInput[] = []
        for (const record of records)
          if (record.kind === "commit") commits.push(commitInput(record))
          else fragments.push(fragmentInput(record))
        // Forwarding is scheduled only after persistence succeeds.
        await engine.add(id, { commits, fragments }, { sync: "forward" })
      } catch (cause) {
        // Native rejects invalid input (including wire count limits)
        // with a TypeError before signing or writing anything.
        if (!(cause instanceof TypeError)) throw cause
        throw new BackendError(
          operation,
          "invalid-record",
          cause.message,
          false,
          { cause }
        )
      }
    } catch (cause) {
      throw error(creating ? "create" : "store", cause)
    }
  }
  /** Wait for admitted local and inbound persistence, never peer replies. */
  async flush(ids?: readonly SedimentreeId[]): Promise<void> {
    this.#check("flush")
    const outcomes = await this.#engine.flush(
      ids?.map(id => backendId("flush", id))
    )
    if (outcomes.length)
      throw new AggregateError(
        outcomes.map(
          ({ id, message }) =>
            new BackendError("flush", "io", `${id}: ${message}`)
        ),
        "Accepted persistence attempts failed"
      )
  }
  async deleteLocal(input: SedimentreeId): Promise<void> {
    this.#check("delete")
    try {
      await this.#engine.removeSedimentree(backendId("delete", input))
    } catch (cause) {
      throw error("delete", cause)
    }
  }
  close(): Promise<void> {
    if (this.#closing) return this.#closing
    this.#closed = true
    const completion = Promise.withResolvers<void>()
    this.#closing = completion.promise
    // Native closes admission and observation now; admitted persistence is
    // owned by its supervisor while transports are being torn down.
    const removals = Array.from(this.#network.keys(), adapter =>
      this.removeNetworkAdapter(adapter)
    )
    const closing = (async () => this.#engine.close())()
    void (async () => {
      const errors = await failures([closing, ...removals])
      // Close storage last, and even if an earlier step failed.
      errors.push(...(await failures([(async () => this.#engine.free())()])))
      errors.push(
        ...(await failures([(async () => this.#storage.close?.())()]))
      )
      if (errors.length)
        throw new AggregateError(errors, "Backend close failed")
    })().then(completion.resolve, completion.reject)
    return this.#closing
  }
}
