/**
 * How long a round trip between two Repos on one machine takes: a page's
 * Repo and a worker's, joined by a MessageChannel, with nothing else in the
 * way (no storage, no network).
 *
 * The exchange is the one a task framework makes for a task whose code does
 * nothing. The page makes a task document and lists it on a queue; the
 * worker sees the listing, finds the task, records that its run started and,
 * a moment later, that it ended, and takes it off the queue; the page waits
 * until it sees the end. Nothing here does real work, so the time is the
 * Repos' own. Every change is in memory and every message crosses one
 * MessageChannel, so a round trip should take a few milliseconds.
 *
 * It takes more than 100ms. A document's local changes are synced with its
 * peers at most once every 100ms (DocSynchronizer's `syncDebounceRate`). The
 * worker records the end a moment after the start, so the end waits out the
 * start's window. The batching is worth it over a network; on one machine it
 * is only latency. (With the window at 0, these take about 5-16ms.)
 */
import { MessageChannelNetworkAdapter } from "../../automerge-repo-network-messagechannel/src/index.js"
import { afterEach, describe, expect, it } from "vitest"
import type { DocHandle } from "../src/DocHandle.js"
import { Repo } from "../src/Repo.js"
import type { PeerId } from "../src/types.js"

type Queue = { listed: Record<string, string> }
type Task = { start?: number; end?: number }

/**
 * Well under the 100ms window, and far over what the work takes: a round
 * trip is a handful of in-memory changes and MessageChannel messages.
 */
const MOST_MS = 50

const median = (xs: number[]) =>
  [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]

const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
})

/** A page's Repo and a worker's, on one machine, and a queue they share. */
async function pageAndWorker() {
  const { port1, port2 } = new MessageChannel()
  const page = new Repo({
    network: [new MessageChannelNetworkAdapter(port1)],
    peerId: "page" as PeerId,
  })
  const worker = new Repo({
    network: [new MessageChannelNetworkAdapter(port2)],
    peerId: "worker" as PeerId,
  })
  cleanups.push(() => {
    port1.close()
    port2.close()
  })

  const queue = page.create<Queue>({ listed: {} })
  const workersQueue = await worker.find<Queue>(queue.url)

  // The worker: takes each task listed, runs code that does nothing, and
  // takes the task off the queue.
  const taken = new Set<string>()
  const take = async () => {
    for (const [key, taskUrl] of Object.entries(workersQueue.doc().listed)) {
      if (taken.has(key)) continue
      taken.add(key)
      const task = await worker.find<Task>(taskUrl as any)
      task.change(d => {
        d.start = Date.now()
      })
      // the code is called, and returns at once
      task.change(d => {
        d.end = Date.now()
      })
      workersQueue.change(d => {
        delete d.listed[key]
      })
    }
  }
  workersQueue.on("change", () => void take())

  return { page, queue }
}

/** Asks for a task that does nothing, and waits until its end is seen; the ms that took. */
async function doNothing(page: Repo, queue: DocHandle<Queue>) {
  const asked = performance.now()
  const task = page.create<Task>({})
  queue.change(d => {
    d.listed[task.documentId] = task.url
  })
  await new Promise<void>(resolve => {
    const ended = () => {
      if (task.doc().end !== undefined) {
        task.off("change", ended)
        resolve()
      }
    }
    task.on("change", ended)
  })
  return performance.now() - asked
}

describe("two Repos on one machine, joined by a MessageChannel", () => {
  it(`a task that does nothing, asked of an idle worker, ends within ${MOST_MS}ms`, async () => {
    const { page, queue } = await pageAndWorker()
    await doNothing(page, queue) // the first, which finds the queue's first listing
    const times: number[] = []
    for (let i = 0; i < 5; i++) {
      // idle long past any window, as between two clicks
      await new Promise(resolve => setTimeout(resolve, 300))
      times.push(await doNothing(page, queue))
    }
    expect(median(times)).toBeLessThan(MOST_MS)
  })

  it(`tasks that do nothing, asked one after another, each end within ${MOST_MS}ms`, async () => {
    const { page, queue } = await pageAndWorker()
    await doNothing(page, queue)
    const times: number[] = []
    for (let i = 0; i < 10; i++) {
      times.push(await doNothing(page, queue))
    }
    expect(median(times)).toBeLessThan(MOST_MS)
  })
})
