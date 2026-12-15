import type { StorageAdapter } from "./StorageAdapter.js"

const VERSION = "subduction/version"
const V0_IDS = "subduction/ids/"
const V0_TREES = "subduction/trees/"
const NONCE_SIZE = 16

export const nonce = () => crypto.getRandomValues(new Uint8Array(NONCE_SIZE))
const hex = (bytes: Uint8Array) =>
  Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("")

export function treePath(root: string, tree: string, incarnation: Uint8Array) {
  if (incarnation.length !== NONCE_SIZE)
    throw new Error("Invalid Subduction tree incarnation")
  return `${root}trees/${tree}/${hex(incarnation)}`
}

// Byte 0 selects the schema. The remaining bytes select the winner's copy,
// so even a paused migrator cannot overwrite keys in the published store.
function rootFor(header: Uint8Array) {
  if (header[0] !== 1)
    throw new Error(`Unsupported Subduction storage version: ${header[0]}`)
  if (header.length !== 1 + NONCE_SIZE)
    throw new Error("Invalid Subduction storage version header")
  return `subduction/v1/${hex(header.subarray(1))}/`
}

/** All v0 writers must have stopped before the first v1 open. */
export async function openLayout(storage: StorageAdapter): Promise<string> {
  const [current] = await storage.loadMany([VERSION])
  if (current !== undefined) return rootFor(current)

  const header = new Uint8Array([1, ...nonce()])
  const root = rootFor(header)
  let copied: boolean
  try {
    copied = await copyV0(storage, root)
  } catch (error) {
    // A competing opener may have published and removed v0 during our copy.
    await storage.removeRange(root).catch(() => {})
    const [winner] = await storage.loadMany([VERSION])
    if (winner) return rootFor(winner)
    throw error
  }

  // A rejected CAS may have committed. Never discard the copy in that case.
  if (await storage.compareAndSwap(VERSION, null, header)) {
    if (copied) {
      // Cleanup is best effort: even a crash here leaves v1 authoritative.
      await storage.removeRange(V0_TREES).catch(() => {})
      await storage.removeRange(V0_IDS).catch(() => {})
    }
    return root
  }

  if (copied) await storage.removeRange(root).catch(() => {})
  const [winner] = await storage.loadMany([VERSION])
  if (!winner)
    throw new Error("Missing Subduction storage version after migration")
  return rootFor(winner)
}

async function copyV0(storage: StorageAdapter, root: string) {
  // V0 registered a single record *after* saving it. Include trees whose
  // records survived a crash between the two writes, as well as empty IDs.
  const ids = new Map<string, Uint8Array>()
  for (const key of await storage.list(V0_IDS))
    ids.set(key.slice(V0_IDS.length), nonce())

  const keys = await storage.list(V0_TREES)
  // Bound the number of blobs held at once. Only the final CAS makes any
  // of these writes visible, so chunks need not respect record boundaries.
  for (let i = 0; i < keys.length; i += 64) {
    const chunk = keys.slice(i, i + 64)
    const values = await storage.loadMany(chunk)
    await storage.saveBatch(
      chunk.map((key, j) => {
        const value = values[j]
        if (value === undefined) throw new Error(`Missing legacy key: ${key}`)
        const end = key.indexOf("/", V0_TREES.length)
        if (end <= V0_TREES.length)
          throw new Error(`Malformed legacy key: ${key}`)
        const tree = key.slice(V0_TREES.length, end)
        const incarnation = ids.get(tree) ?? nonce()
        ids.set(tree, incarnation)
        return [treePath(root, tree, incarnation) + key.slice(end), value]
      })
    )
  }
  const registrations = Array.from(
    ids,
    ([tree, incarnation]): [string, Uint8Array] => [
      `${root}ids/${tree}`,
      incarnation,
    ]
  )
  for (let i = 0; i < registrations.length; i += 64)
    await storage.saveBatch(registrations.slice(i, i + 64))
  return ids.size > 0
}
