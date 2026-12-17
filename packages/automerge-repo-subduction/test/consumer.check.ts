// Compile-time checks of the package as an app consumes it: through its
// built declarations, under the strictest optional-property setting.
import { Repo } from "@automerge/automerge-repo/slim"
import {
  defineExtension,
  provides,
  type EventFor,
} from "@automerge/automerge-repo/sedimentree"
import {
  MemoryStorageAdapter,
  SubductionBackend,
  ephemeral,
  syncAll,
  syncRule,
  type EphemeralInbound,
  type SubductionEvent,
  type SubductionExtensions,
  type SubductionSession,
} from "@automerge/automerge-repo-subduction"
import { SubductionBackend as Base64SubductionBackend } from "@automerge/automerge-repo-subduction/base64"
import {
  MemoryStorageAdapter as SlimMemoryStorageAdapter,
  SubductionBackend as SlimSubductionBackend,
  Subduction,
  initializeWasm,
  initializeBase64Wasm,
} from "@automerge/automerge-repo-subduction/slim"

declare const backend: SubductionBackend
async function use() {
  const repo: Repo<SubductionExtensions> = new Repo({ backend })
  ;(await repo.create({})).broadcast("x")
}
declare const session: SubductionSession
void session.publishEphemeral

// The extension's kind builds a typed event.
declare const payload: EphemeralInbound
const sent: SubductionEvent = {
  type: "extension",
  sequence: 0,
  kind: "ephemeral",
  payload,
}

// A subclass may add extensions.
class More extends SubductionBackend {
  override readonly handleExtensions = provides(
    ephemeral,
    defineExtension<{ members: { label(): string } }>({
      members: { label: () => this.peerId },
    })
  )
}
async function more(b: More) {
  const handle = await new Repo({ backend: b }).create({})
  handle.broadcast("x")
  handle.label().toUpperCase()
}
const moreEvent: EventFor<More> = sent

async function slimUse(bytes: Uint8Array, base64: string) {
  await initializeWasm(bytes)
  await initializeBase64Wasm(base64)
  const signer = Subduction.createMemorySigner()
  const storage = new SlimMemoryStorageAdapter()
  const defaultBackend = new SubductionBackend()
  const explicitBackend = new SubductionBackend({
    storage: new MemoryStorageAdapter(),
    syncPolicy: syncAll,
  })
  const signalBackend = new SubductionBackend({
    syncPolicy: syncRule(syncAll),
  })
  void [
    Base64SubductionBackend,
    SlimSubductionBackend,
    signer,
    storage,
    defaultBackend,
    explicitBackend,
    signalBackend,
  ]
}

void [use, more, moreEvent, slimUse]
