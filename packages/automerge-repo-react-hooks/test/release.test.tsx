import {
  MemoryBackend,
  Repo,
  generateAutomergeUrl,
  type AutomergeUrl,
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

import type { DocHandle } from "@automerge/automerge-repo"
import { SETTLED_LOOKUP_MS, cacheLookup, handleCache } from "../src/handleCache"
import { wrapPromise } from "../src/wrapPromise"
import { useDocHandle } from "../src/useDocHandle"
import { useDocHandles } from "../src/useDocHandles"
import { useDocument } from "../src/useDocument"
import { RepoContext } from "../src/useRepo"
import {
  flushGC,
  gcAvailable,
  waitForGC,
} from "../../automerge-repo/test/helpers/flushGC"

type Doc = { foo: string }

const itGC = gcAvailable ? it : it.skip
const nextTask = () => new Promise<void>(resolve => setImmediate(resolve))
const collectUntil = (done: () => boolean) => waitForGC(done, 2000)

/** Yield real tasks (inside `act`) until `done` holds, or `timeoutMs` passes. */
async function until(done: () => boolean, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (done()) return true
    await act(nextTask)
  }
  return false
}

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
  return { repo, open: () => open }
}

const repos: Repo[] = []
afterEach(async () => {
  vi.useRealTimers()
  cleanup()
  await Promise.all(repos.splice(0).map(repo => repo.shutdown()))
})

async function created(repo: Repo): Promise<AutomergeUrl> {
  const handle = await repo.create<Doc>({ foo: "bar" })
  return handle.url
}

describe("lookups for missing documents", () => {
  it("useDocHandle does not query the Repo again while a lookup is pending", () => {
    const { repo } = trackedRepo()
    const query = vi.spyOn(repo, "query")
    vi.spyOn(repo, "find").mockReturnValue(new Promise(() => {}))
    const url = generateAutomergeUrl()
    const wrapper = ({ children }: PropsWithChildren) => (
      <RepoContext.Provider value={repo}>{children}</RepoContext.Provider>
    )
    const { rerender } = renderHook(() => useDocHandle(url), { wrapper })
    rerender()
    rerender()
    expect(query).toHaveBeenCalledTimes(1)
    expect(repo.find).toHaveBeenCalledTimes(1)
  })

  it("useDocHandles does not query or look up a failed document again", async () => {
    const { repo } = trackedRepo()
    const query = vi.spyOn(repo, "query")
    const find = vi
      .spyOn(repo, "find")
      .mockRejectedValue(new Error("unavailable"))
    const url = generateAutomergeUrl()
    const wrapper = ({ children }: PropsWithChildren) => (
      <RepoContext.Provider value={repo}>{children}</RepoContext.Provider>
    )
    const { result, rerender } = renderHook(() => useDocHandles([url]), {
      wrapper,
    })
    // Let the lookup reject and the hook settle.
    await act(async () => {})
    const queries = query.mock.calls.length
    rerender()
    rerender()
    expect(query).toHaveBeenCalledTimes(queries)
    expect(find).toHaveBeenCalledTimes(1)
    expect(result.current.get(url)).toBeUndefined()
  })
})

describe("settled lookups", () => {
  it("keep a found handle cached until they expire", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] })
    const { repo } = trackedRepo()
    const url = generateAutomergeUrl()
    const cache = handleCache(repo)
    const handle = await created(repo).then(url => repo.find<Doc>(url))
    const found = Promise.resolve(handle) as Promise<DocHandle<unknown>>
    cacheLookup(cache, url, wrapPromise(found))
    await found
    // Covers the gap before a suspended component's retry render.
    expect(cache.has(url)).toBe(true)
    vi.advanceTimersByTime(SETTLED_LOOKUP_MS)
    expect(cache.has(url)).toBe(false)
  })

  /** A document stored by one Repo and not yet loaded by a second. */
  async function unloaded() {
    const backend = new MemoryBackend()
    const writer = new Repo({ backend })
    const repo = new Repo({ backend })
    repos.push(writer, repo)
    const url = (await writer.create<Doc>({ foo: "bar" })).url
    const wrapper = ({ children }: PropsWithChildren) => (
      <RepoContext.Provider value={repo}>{children}</RepoContext.Provider>
    )
    return { repo, url, wrapper }
  }

  it("give a component mounting later the found handle on its first render", async () => {
    const { url, wrapper } = await unloaded()
    const first = renderHook(() => useDocHandle(url), { wrapper })
    expect(await until(() => first.result.current !== undefined)).toBe(true)
    const rendered: unknown[] = []
    renderHook(() => rendered.push(useDocHandle(url)), { wrapper })
    expect(rendered[0]).toBe(first.result.current)
  })

  it("do not hand out a handle whose document was deleted since", async () => {
    const { repo, url, wrapper } = await unloaded()
    const first = renderHook(() => useDocHandle(url), { wrapper })
    expect(await until(() => first.result.current !== undefined)).toBe(true)
    await act(() => repo.delete(url))
    // Suspense reads the cached lookup during render. A new lookup reports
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

  it("retry a failed useDocHandle lookup only once it expires", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] })
    const { repo } = trackedRepo()
    const query = vi.spyOn(repo, "query")
    const find = vi
      .spyOn(repo, "find")
      .mockRejectedValue(new Error("unavailable"))
    const url = generateAutomergeUrl()
    const wrapper = ({ children }: PropsWithChildren) => (
      <RepoContext.Provider value={repo}>{children}</RepoContext.Provider>
    )
    const { rerender } = renderHook(() => useDocHandle(url), { wrapper })
    await act(async () => {})
    rerender()
    rerender()
    expect(query).toHaveBeenCalledTimes(1)
    expect(find).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(SETTLED_LOOKUP_MS)
    rerender()
    expect(find).toHaveBeenCalledTimes(2)
  })

  it("retry a failed lookup once it expires", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] })
    const { repo } = trackedRepo()
    const find = vi
      .spyOn(repo, "find")
      .mockRejectedValue(new Error("unavailable"))
    const url = generateAutomergeUrl()
    const wrapper = ({ children }: PropsWithChildren) => (
      <RepoContext.Provider value={repo}>{children}</RepoContext.Provider>
    )
    const { rerender } = renderHook(() => useDocHandles([url]), { wrapper })
    await act(async () => {})
    rerender()
    expect(find).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(SETTLED_LOOKUP_MS)
    rerender()
    expect(find).toHaveBeenCalledTimes(2)
  })
})

describe("document release", () => {
  for (const suspense of [false, true])
    itGC(
      `keeps a document loaded while mounted, then releases it (suspense: ${suspense})`,
      async () => {
        // Faked so the hooks' cached lookup can be expired without waiting.
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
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
        expect(
          await until(() => screen.getByTestId("value").textContent === "bar")
        ).toBe(true)
        await flushGC()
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
        // The hook's settled lookup holds the handle until it expires.
        vi.advanceTimersByTime(SETTLED_LOOKUP_MS)
        expect(await collectUntil(() => open() === 0)).toBe(true)
      }
    )

  itGC("releases a document once the hook's id is cleared", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    // Stored by another Repo, so this one loads it asynchronously.
    const backend = new MemoryBackend()
    const writer = new Repo({ backend })
    repos.push(writer)
    const url = await created(writer)
    const { repo, open } = trackedRepo(backend)
    const wrapper = ({ children }: PropsWithChildren) => (
      <RepoContext.Provider value={repo}>{children}</RepoContext.Provider>
    )
    const { result, rerender } = renderHook(
      ({ id }: { id?: AutomergeUrl }) => useDocHandle(id),
      { wrapper, initialProps: { id: url } }
    )
    expect(await until(() => result.current !== undefined)).toBe(true)
    rerender({ id: undefined })
    expect(result.current).toBeUndefined()
    // React keeps the previous render's state until the next one commits.
    rerender({ id: undefined })
    vi.advanceTimersByTime(SETTLED_LOOKUP_MS)
    expect(await collectUntil(() => open() === 0)).toBe(true)
  })
})
