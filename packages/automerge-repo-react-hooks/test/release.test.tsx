import {
  MemoryBackend,
  Repo,
  type AutomergeUrl,
} from "@automerge/automerge-repo"
import { act, cleanup, render, screen, waitFor } from "@testing-library/react"
import React, { Suspense, type PropsWithChildren } from "react"
import { afterEach, describe, expect, it } from "vitest"
import "@testing-library/jest-dom"

import { useDocument } from "../src/useDocument"
import { RepoContext } from "../src/useRepo"

type Doc = { foo: string }

const gc = globalThis.gc as (() => void) | undefined
const itGC = gc ? it : it.skip
const nextTask = () => new Promise<void>(resolve => setImmediate(resolve))

/** Collect garbage until `done` holds, or `timeoutMs` passes. */
async function collectUntil(done: () => boolean, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (done()) return true
    await nextTask()
    gc!()
    await nextTask()
  }
  return false
}

/** A Repo whose backend counts open sessions. */
function trackedRepo() {
  const backend = new MemoryBackend()
  let open = 0
  const openSession = backend.open.bind(backend)
  backend.open = id => {
    const session = openSession(id)
    open++
    const close = session.close.bind(session)
    session.close = async () => {
      await close()
      open--
    }
    return session
  }
  const repo = new Repo({ backend })
  repos.push(repo)
  return { repo, open: () => open }
}

const repos: Repo[] = []
afterEach(async () => {
  cleanup()
  await Promise.all(repos.splice(0).map(repo => repo.shutdown()))
})

async function created(repo: Repo): Promise<AutomergeUrl> {
  const handle = await repo.create<Doc>({ foo: "bar" })
  return handle.url
}

describe("document release", () => {
  for (const suspense of [false, true])
    itGC(
      `keeps a document loaded while mounted, then releases it (suspense: ${suspense})`,
      async () => {
        const { repo, open } = trackedRepo()
        const url = await created(repo)
        expect(await collectUntil(() => open() === 0)).toBe(true)

        const Component = () => {
          const [doc] = useDocument<Doc>(url, { suspense } as {
            suspense: false
          })
          return <div data-testid="value">{doc?.foo ?? "loading"}</div>
        }
        const wrapper = ({ children }: PropsWithChildren) => (
          <RepoContext.Provider value={repo}>{children}</RepoContext.Provider>
        )
        const { unmount } = render(
          <Suspense fallback={<div data-testid="value">loading</div>}>
            <Component />
          </Suspense>,
          { wrapper }
        )
        await waitFor(() =>
          expect(screen.getByTestId("value")).toHaveTextContent("bar")
        )
        for (let i = 0; i < 3; i++) {
          await nextTask()
          gc!()
        }
        await nextTask()
        expect(open()).toBe(1)

        // Edits made elsewhere still reach the mounted component.
        await act(async () => {
          const handle = await repo.find<Doc>(url)
          await handle.change(d => {
            d.foo = "baz"
          })
        })
        expect(screen.getByTestId("value")).toHaveTextContent("baz")

        unmount()
        expect(await collectUntil(() => open() === 0)).toBe(true)
      }
    )
})
