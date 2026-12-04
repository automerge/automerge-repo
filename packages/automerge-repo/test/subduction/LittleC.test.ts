/**
 * When a save cuts into a fragment, the commit at the fragment's head
 * ("little C") must be stored as a loose commit as well as the whole
 * fragment ("big C") under the same hash. A peer holding the commits
 * before the cut needs little C to prune them.
 *
 * Also checks that compaction keeps covered loose commits for the
 * retention window instead of deleting them as soon as a fragment
 * absorbs them.
 */

import * as Automerge from "@automerge/automerge/slim"
import { beforeAll, describe, expect, it } from "vitest"

import { Repo } from "../../src/Repo.js"
import { DummyStorageAdapter } from "../../src/helpers/DummyStorageAdapter.js"
import { initSubduction } from "../../src/initSubduction.js"
import { toSedimentreeId } from "../../src/subduction/helpers.js"

beforeAll(async () => {
  await initSubduction()
})

async function storedIds(
  storage: DummyStorageAdapter,
  kind: "commits" | "fragments",
  sid: string
): Promise<Set<string>> {
  const chunks = await storage.loadRange(["subduction", kind, sid])
  return new Set(
    chunks.filter(c => c.key.length === 4 && c.data).map(c => c.key[3])
  )
}

describe("little C", () => {
  it("stores the fragment head as a loose commit when a save cuts into the fragment", async () => {
    const storage = new DummyStorageAdapter()
    const repo = new Repo({ storage, network: [] })
    try {
      const handle = repo.create<{ n: number }>({ n: 0 })
      const sid = toSedimentreeId(handle.documentId).toString()

      // Save after every change, so each save's `lastSavedHeads` is the
      // previous change and the change that closes a fragment is always
      // past the cut.
      let frag: Automerge.FragmentMeta | undefined
      for (let i = 0; i < 2000 && !frag; i++) {
        handle.change(d => {
          d.n = i
        })
        await repo.flush()
        frag = Automerge.getFragments(handle.doc(), {
          levels: { start: 1 },
          bytes: false,
        })[0]
      }
      expect(frag, "no level-1 fragment formed").toBeDefined()
      await repo.flush()

      const commits = await storedIds(storage, "commits", sid)
      const fragments = await storedIds(storage, "fragments", sid)

      // Big C and little C under the same hash.
      expect(fragments.has(frag!.head)).toBe(true)
      expect(commits.has(frag!.head)).toBe(true)

      // The default retention keeps the covered loose commits.
      for (const m of frag!.members) expect(commits.has(m)).toBe(true)
    } finally {
      await repo.shutdown()
    }
  }, 120_000)
})
