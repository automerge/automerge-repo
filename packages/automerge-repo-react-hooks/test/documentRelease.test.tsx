import {
  MemoryBackend,
  Repo,
  generateAutomergeUrl,
  type AutomergeUrl,
  type DocHandle,
} from "@automerge/automerge-repo"
import {
  act,
  cleanup,
  render,
  renderHook,
  screen,
} from "@testing-library/react"
import React, { Suspense, type PropsWithChildren } from "react"
import { ErrorBoundary } from "react-error-boundary"
import { afterEach, describe, expect, it, vi } from "vitest"
import "@testing-library/jest-dom"

import { useDocHandle } from "../src/useDocHandle"
import { useDocument } from "../src/useDocument"
import { RepoContext } from "../src/useRepo"
import {
  gcAvailable,
  waitForGC,
} from "../../automerge-repo/test/helpers/flushGC"

type Doc = { foo: string }

const describeGC = gcAvailable ? describe : describe.skip
const nextTask = () => new Promise<void>(resolve => setImmediate(resolve))

/** Yield real tasks (inside `act`) until `done` holds, or `timeoutMs` passes. */
async function until(done: () => boolean, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (done()) return true
    await act(nextTask)
  }
  return false
}

const repos: Repo[] = []
afterEach(async () => {
  cleanup()
  await Promise.allSettled(repos.splice(0).map(repo => repo.shutdown()))
})

/** A Repo whose backend counts open sessions. */
function trackedRepo(backend = new MemoryBackend()) {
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
  const wrapper = ({ children }: PropsWithChildren) => (
    <RepoContext.Provider value={repo}>{children}</RepoContext.Provider>
  )
  return { repo, wrapper, open: () => open }
}

/** A document stored by another Repo, so `repo` loads it asynchronously. */
async function storedElsewhere(backend: MemoryBackend) {
  const writer = new Repo({ backend })
  repos.push(writer)
  return (await writer.create<Doc>({ foo: "bar" })).url
}

const released = (open: () => number) => waitForGC(() => open() === 0, 2000)

describeGC("hook document release", () => {
  for (const suspense of [false, true])
    it.fails(`releases a document once the component that loaded it unmounts (suspense: ${suspense})`, async () => {
      const backend = new MemoryBackend()
      const url = await storedElsewhere(backend)
      const { wrapper, open } = trackedRepo(backend)

      const Component = () => {
        const [doc] = useDocument<Doc>(url, { suspense } as {
          suspense: false
        })
        return <div data-testid="value">{doc?.foo ?? "loading"}</div>
      }
      const { unmount } = render(
        <Suspense fallback={<div data-testid="value">loading</div>}>
          <Component />
        </Suspense>,
        { wrapper }
      )
      expect(
        await until(() => screen.getByTestId("value").textContent === "bar")
      ).toBe(true)
      expect(open()).toBe(1)

      unmount()
      expect(await released(open)).toBe(true)
    })

  it.fails("releases a document a component read during render once it unmounts", async () => {
    const { repo, wrapper, open } = trackedRepo()
    const url = await (async () =>
      (await repo.create<Doc>({ foo: "bar" })).url)()

    let rendered = false
    const { unmount } = renderHook(
      () => {
        const handle = useDocHandle<Doc>(url)
        rendered ||= handle?.doc()?.foo === "bar"
      },
      { wrapper }
    )
    expect(rendered).toBe(true)

    unmount()
    expect(await released(open)).toBe(true)
  })

  it.fails("releases a document once the hook's id is cleared", async () => {
    const backend = new MemoryBackend()
    const url = await storedElsewhere(backend)
    const { wrapper, open } = trackedRepo(backend)

    let loaded = false
    const { rerender } = renderHook(
      ({ id }: { id?: AutomergeUrl }) => {
        const handle = useDocHandle(id)
        loaded ||= handle !== undefined
      },
      { wrapper, initialProps: { id: url } as { id?: AutomergeUrl } }
    )
    expect(await until(() => loaded)).toBe(true)

    rerender({ id: undefined })
    // React keeps the previous render's state until the next one commits.
    rerender({ id: undefined })
    expect(await released(open)).toBe(true)
  })

  it.fails("releases a missing document's lookup once the component unmounts", async () => {
    const { repo, wrapper, open } = trackedRepo()
    const url = generateAutomergeUrl()
    const unavailable = new Promise<void>(resolve =>
      repo.once("unavailable-document", () => resolve())
    )

    const { unmount } = renderHook(() => void useDocHandle(url), {
      wrapper,
    })
    await act(() => unavailable)
    // Lets the hook observe the rejected lookup.
    await act(nextTask)

    unmount()
    expect(await released(open)).toBe(true)
  })

  it.fails("does not hand a component mounting later a handle whose document was deleted", async () => {
    const backend = new MemoryBackend()
    const url = await storedElsewhere(backend)
    const { repo, wrapper } = trackedRepo(backend)
    const first = renderHook(() => useDocHandle(url), { wrapper })
    expect(await until(() => first.result.current !== undefined)).toBe(true)
    await act(() => repo.delete(url))

    // Suspense reads a cached lookup during render. A new lookup reports
    // the document as gone, through the error boundary.
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
    const rendered: DocHandle<unknown>[] = []
    const errors: unknown[] = []
    const suspended = ({ children }: PropsWithChildren) =>
      wrapper({
        children: (
          <ErrorBoundary fallback={null} onError={error => errors.push(error)}>
            <Suspense fallback={null}>{children}</Suspense>
          </ErrorBoundary>
        ),
      })
    renderHook(() => rendered.push(useDocHandle(url, { suspense: true })), {
      wrapper: suspended,
    })
    expect(await until(() => errors.length > 0)).toBe(true)
    expect(rendered.some(handle => handle.isDeleted())).toBe(false)
    consoleError.mockRestore()
  })
})
