import "@automerge/subduction"
import { expect, it } from "vitest"
import { commitId } from "@automerge/automerge-repo/sedimentree"
import { waitForGC } from "../../automerge-repo/test/helpers/flushGC.js"
import { MemoryStorageAdapter, SubductionBackend } from "../src/index.js"

class IncarnationProbe extends MemoryStorageAdapter {
  readonly incarnations: WeakRef<Uint8Array>[] = []
  override async compareAndSwap(
    key: string,
    expected: Uint8Array | null,
    replacement: Uint8Array | null
  ) {
    if (replacement && key.includes("/ids/"))
      this.incarnations.push(new WeakRef(replacement))
    return super.compareAndSwap(key, expected, replacement)
  }
}

it("releases per-tree storage state once every session is closed", async () => {
  const storage = new IncarnationProbe()
  const backend = new SubductionBackend({ storage })
  try {
    for (let n = 1; n <= 3; n++) {
      const id = await backend.create([
        {
          kind: "commit",
          id: commitId("f" + n.toString(16).padStart(63, "0")),
          parents: [],
          blob: new Uint8Array([n]),
        },
      ])
      await backend.open(id).close()
    }
    expect(storage.incarnations).toHaveLength(3)
    const released = () => storage.incarnations.every(ref => !ref.deref())
    expect(await waitForGC(released)).toBe(true)
  } finally {
    await backend.close()
  }
})
