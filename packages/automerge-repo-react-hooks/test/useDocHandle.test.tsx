import React, { act, Suspense, useEffect } from "react"
import {
  AutomergeUrl,
  DocHandle,
  generateAutomergeUrl,
} from "@automerge/automerge-repo"
import { render, screen, waitFor } from "@testing-library/react"
import "@testing-library/jest-dom"

import { describe, expect, it, vi } from "vitest"
import { useDocHandle } from "../src/useDocHandle"
import { cacheKey, handleCache } from "../src/handleCache"
import { ErrorBoundary } from "react-error-boundary"
import {
  longUrl,
  setup,
  setupDelayedRepo,
  setupLateDoc,
  setupLongUrl,
  setupSharedDoc,
} from "./testSetup"

describe("useDocHandle", () => {
  const Component = ({
    url,
    onHandle,
  }: {
    url: AutomergeUrl
    onHandle: (handle: DocHandle<unknown>) => void
  }) => {
    const handle = useDocHandle(url, { suspense: true })
    onHandle(handle)
    return null
  }

  it("loads a handle", async () => {
    const { handleA, wrapper } = await setup()
    const onHandle = vi.fn()

    render(
      <Suspense fallback={null}>
        <Component url={handleA.url} onHandle={onHandle} />
      </Suspense>,
      { wrapper }
    )
    await waitFor(() => expect(onHandle).toHaveBeenLastCalledWith(handleA))
  })

  it("loads a long URL and keeps its handle across rerenders", async () => {
    const { handle, wrapper } = await setupLongUrl()
    const onHandle = vi.fn()
    const { rerender } = render(
      <Suspense fallback={null}>
        <Component url={longUrl} onHandle={onHandle} />
      </Suspense>,
      { wrapper }
    )
    await waitFor(() => expect(onHandle).toHaveBeenLastCalledWith(handle))
    rerender(
      <Suspense fallback={null}>
        <Component url={longUrl} onHandle={onHandle} />
      </Suspense>
    )
    expect(onHandle).toHaveBeenLastCalledWith(handle)
  })

  it("updates the handle when the url changes", async () => {
    const { wrapper, handleA, handleB } = await setup()
    const onHandle = vi.fn()

    const { rerender } = render(
      <Component url={handleA.url} onHandle={onHandle} />,
      { wrapper }
    )
    await waitFor(() => expect(onHandle).toHaveBeenLastCalledWith(handleA))

    // set url to doc B
    rerender(<Component url={handleB.url} onHandle={onHandle} />)
    await waitFor(() => expect(onHandle).toHaveBeenLastCalledWith(handleB))
  })

  it("does not return undefined after the url is updated", async () => {
    const { wrapper, handleA, handleB } = await setup()
    const onHandle = vi.fn()

    const { rerender } = render(
      <Component url={handleA.url} onHandle={onHandle} />,
      { wrapper }
    )
    await waitFor(() => expect(onHandle).toHaveBeenLastCalledWith(handleA))

    const onHandle2 = vi.fn()

    // set url to doc B
    rerender(<Component url={handleB.url} onHandle={onHandle2} />)
    await waitFor(() => expect(onHandle2).not.toHaveBeenCalledWith(undefined))
  })

  it("handles unavailable documents correctly", async () => {
    // suppress console.error from the error boundary
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {})

    const { repo, wrapper } = await setup()
    const url = generateAutomergeUrl()

    render(
      <ErrorBoundary fallback={<div data-testid="error">Error</div>}>
        <Suspense fallback={<div data-testid="loading">Loading...</div>}>
          <Component
            url={url}
            onHandle={() => {
              throw new Error("Should not reach here")
            }}
          />
        </Suspense>
      </ErrorBoundary>,
      { wrapper }
    )

    // Then wait for the error boundary to render its fallback
    await waitFor(() => {
      expect(screen.getByTestId("error")).toBeInTheDocument()
      // Optional: verify loading is no longer shown
      expect(screen.queryByTestId("loading")).not.toBeInTheDocument()
    })

    consoleSpy.mockRestore()
  })

  it("handles delayed lookup correctly", async () => {
    const { repoCreator, wrapper } = setupDelayedRepo()
    const handleA = await repoCreator.create({ foo: "A" })
    const onHandle = vi.fn()

    render(
      <ErrorBoundary fallback={<div data-testid="error">Error</div>}>
        <Suspense fallback={<div data-testid="loading">Loading...</div>}>
          <Component url={handleA.url} onHandle={onHandle} />
        </Suspense>
      </ErrorBoundary>,
      { wrapper }
    )

    // Verify loading state is shown initially
    expect(screen.getByTestId("loading")).toBeInTheDocument()
    expect(onHandle).not.toHaveBeenCalled()

    // Wait for successful resolution
    await waitFor(() => {
      // Loading state should be gone
      expect(screen.queryByTestId("loading")).not.toBeInTheDocument()
    })

    // Verify callback was called with correct handle
    expect(onHandle).toHaveBeenCalledWith(
      expect.objectContaining({ url: handleA.url })
    )

    // Verify error boundary never rendered
    expect(screen.queryByTestId("error")).not.toBeInTheDocument()
  })

  it("suspends while loading a handle", async () => {
    const { repoCreator, wrapper } = setupDelayedRepo()
    const handleA = await repoCreator.create({ foo: "A" })
    const onHandle = vi.fn()

    render(
      <Suspense fallback={<div data-testid="loading">Loading...</div>}>
        <Component url={handleA.url} onHandle={onHandle} />
      </Suspense>,
      { wrapper }
    )

    // Should show loading state
    expect(screen.getByTestId("loading")).toBeInTheDocument()
    expect(onHandle).not.toHaveBeenCalled()

    // Should show content
    await waitFor(() => {
      expect(onHandle).toHaveBeenCalledWith(
        expect.objectContaining({ url: handleA.url })
      )
    })
  })

  it("handles rapid url changes during loading", async () => {
    const { repoCreator, repoFinder, wrapper } = setupDelayedRepo()
    const handleA = await repoCreator.create({ foo: "A" })
    const handleB = await repoFinder.create({ foo: "B" })
    const onHandle = vi.fn()

    const { rerender } = render(
      <Suspense fallback={<div data-testid="loading">Loading...</div>}>
        <Component url={handleA.url} onHandle={onHandle} />
      </Suspense>,
      { wrapper }
    )

    // Quickly switch to B before A loads
    rerender(
      <Suspense fallback={<div data-testid="loading">Loading...</div>}>
        <Component url={handleB.url} onHandle={onHandle} />
      </Suspense>
    )

    // Should eventually resolve with B, not A
    await waitFor(() => {
      expect(onHandle).toHaveBeenLastCalledWith(handleB)
      expect(onHandle).not.toHaveBeenCalledWith(
        expect.objectContaining({ url: handleA.url })
      )
    })
  })

  describe("with suspense: false", () => {
    it("returns undefined while loading then resolves to handle", async () => {
      const { repoCreator, wrapper } = setupDelayedRepo()
      const handleA = await repoCreator.create({ foo: "A" })

      const onHandle = vi.fn()

      const NonSuspenseComponent = ({
        url,
        onHandle,
      }: {
        url: AutomergeUrl
        onHandle: (handle: DocHandle<unknown> | undefined) => void
      }) => {
        const handle = useDocHandle(url, { suspense: false })
        onHandle(handle)
        return null
      }

      render(<NonSuspenseComponent url={handleA.url} onHandle={onHandle} />, {
        wrapper,
      })

      // Initially should be called with undefined
      expect(onHandle).toHaveBeenCalledWith(undefined)

      // Wait for handle to load
      await waitFor(() => {
        expect(onHandle).toHaveBeenCalledWith(
          expect.objectContaining({ url: handleA.url })
        )
      })
    })

    it("handles unavailable documents by returning undefined", async () => {
      const { repo, wrapper } = await setup()
      const url = generateAutomergeUrl()
      const onHandle = vi.fn()

      const NonSuspenseComponent = ({
        url,
        onHandle,
      }: {
        url: AutomergeUrl
        onHandle: (handle: DocHandle<unknown> | undefined) => void
      }) => {
        const handle = useDocHandle(url, { suspense: false })
        onHandle(handle)
        return null
      }

      render(<NonSuspenseComponent url={url} onHandle={onHandle} />, {
        wrapper,
      })

      // Should start with undefined
      expect(onHandle).toHaveBeenCalledWith(undefined)

      // Should continue to return undefined after attempted load
      await waitFor(() => {
        expect(onHandle).toHaveBeenLastCalledWith(undefined)
      })
    })

    it("evicts a rejected wrapper so a later attempt can retry", async () => {
      const { wrapper, repo } = await setup()
      const url = generateAutomergeUrl() // unavailable document
      const onHandle = vi.fn()

      const NonSuspenseComponent = ({
        url,
        onHandle,
      }: {
        url: AutomergeUrl
        onHandle: (handle: DocHandle<unknown> | undefined) => void
      }) => {
        const handle = useDocHandle(url, { suspense: false })
        onHandle(handle)
        return null
      }

      render(<NonSuspenseComponent url={url} onHandle={onHandle} />, {
        wrapper,
      })

      // Once the unavailable find rejects, the cached wrapper is dropped, so a
      // later render re-fetches instead of replaying the stored rejection.
      await waitFor(() => {
        expect(onHandle).toHaveBeenLastCalledWith(undefined)
        expect(handleCache(repo).has(cacheKey(url))).toBe(false)
      })
    })

    it("returns the handle once an unavailable document becomes ready", async () => {
      const { repo, url, handle, ready, wrapper } = await setupLateDoc()
      const onHandle = vi.fn()

      const NonSuspenseComponent = ({ url }: { url: AutomergeUrl }) => {
        onHandle(useDocHandle(url, { suspense: false }))
        return null
      }

      render(<NonSuspenseComponent url={url} />, { wrapper })

      // The first lookup gives up: find rejects and its wrapper is dropped.
      await waitFor(() =>
        expect(handleCache(repo).has(cacheKey(url))).toBe(false)
      )
      expect(onHandle).toHaveBeenLastCalledWith(undefined)

      // The records arrive later, with nothing re-rendering the component.
      act(() => ready())

      await waitFor(() => expect(onHandle).toHaveBeenLastCalledWith(handle))
    })

    it("updates the handle when url changes (docs are loaded)", async () => {
      const { wrapper, handleA, handleB } = await setup()
      const onHandle = vi.fn()

      const NonSuspenseComponent = ({
        url,
        onHandle,
      }: {
        url: AutomergeUrl
        onHandle: (handle: DocHandle<unknown> | undefined) => void
      }) => {
        const handle = useDocHandle(url, { suspense: false })

        onHandle(handle)
        return null
      }

      const { rerender } = render(
        <NonSuspenseComponent url={handleA.url} onHandle={onHandle} />,
        { wrapper }
      )

      // Wait for first handle to load
      await waitFor(() => expect(onHandle).toHaveBeenLastCalledWith(handleA))

      // Change URL
      rerender(<NonSuspenseComponent url={handleB.url} onHandle={onHandle} />)

      // Then resolve to new handle
      await waitFor(() => expect(onHandle).toHaveBeenLastCalledWith(handleB))
    })

    it("updates the handle when url changes (docs are not loaded)", async () => {
      const { wrapper, delayedDocUrlD, delayedDocUrlE, repo } = await setup()
      const onHandle = vi.fn()

      const NonSuspenseComponent = ({
        url,
        onHandle,
      }: {
        url: AutomergeUrl
        onHandle: (handle: DocHandle<unknown> | undefined) => void
      }) => {
        const handle = useDocHandle(url, { suspense: false })

        onHandle(handle)
        return null
      }

      const { rerender } = render(
        <NonSuspenseComponent url={delayedDocUrlD} onHandle={onHandle} />,
        { wrapper }
      )

      // Wait for first handle to load
      const handleD = await repo.find(delayedDocUrlD)
      await waitFor(() => expect(onHandle).toHaveBeenLastCalledWith(handleD))

      // Change URL
      rerender(
        <NonSuspenseComponent url={delayedDocUrlE} onHandle={onHandle} />
      )

      // Then resolve to new handle
      const handleE = await repo.find(delayedDocUrlE)
      await waitFor(() => expect(onHandle).toHaveBeenLastCalledWith(handleE))
    })

    it("does not re-render unnecessarily when the handle does not change", async () => {
      const { wrapper, handleA, repo } = await setup()
      const onHandle = vi.fn()

      const NonSuspenseComponent = ({
        url,
        onHandle,
      }: {
        url: AutomergeUrl
        onHandle: (handle: DocHandle<unknown> | undefined) => void
      }) => {
        const handle = useDocHandle(url, { suspense: false })
        onHandle(handle)
        return null
      }

      // On first render, we should only render once
      const { rerender } = render(
        <NonSuspenseComponent url={handleA.url} onHandle={onHandle} />,
        { wrapper }
      )
      const [lookup] = vi.mocked(repo.find).mock.results
      await act(() => lookup.value) // allow time for extra re-renders
      expect(onHandle).toHaveBeenCalledTimes(1)

      // On explicit second render with no changes, we should render once more
      rerender(<NonSuspenseComponent url={handleA.url} onHandle={onHandle} />)
      // It starts no lookup, and the first one's result re-renders nothing.
      expect(repo.find).toHaveBeenCalledTimes(1)
      await act(() => lookup.value) // allow time for extra re-renders
      expect(onHandle).toHaveBeenCalledTimes(2)
    })
  })

  describe("lookup cache", () => {
    it("gives each Repo its own handle for one document", async () => {
      const { first, second, source, copy } = await setupSharedDoc()
      const onFirst = vi.fn()
      const onSecond = vi.fn()

      render(
        <Suspense fallback={null}>
          <Component url={source.url} onHandle={onFirst} />
        </Suspense>,
        { wrapper: first.wrapper }
      )
      await waitFor(() => expect(onFirst).toHaveBeenLastCalledWith(source))
      render(
        <Suspense fallback={null}>
          <Component url={source.url} onHandle={onSecond} />
        </Suspense>,
        { wrapper: second.wrapper }
      )
      await waitFor(() => expect(onSecond).toHaveBeenLastCalledWith(copy))
    })

    it("gives the new Repo's handle when the provided Repo changes", async () => {
      const { first, second, source, copy, Provider } = await setupSharedDoc()
      const onHandle = vi.fn()
      const NonSuspense = () => {
        onHandle(useDocHandle(source.url, { suspense: false }))
        return null
      }

      const { rerender } = render(
        <Provider repo={first.repoFinder}>
          <NonSuspense />
        </Provider>
      )
      await waitFor(() => expect(onHandle).toHaveBeenLastCalledWith(source))
      onHandle.mockClear()
      rerender(
        <Provider repo={second.repoFinder}>
          <NonSuspense />
        </Provider>
      )
      await waitFor(() => expect(onHandle).toHaveBeenLastCalledWith(copy))
      // Dropped at once, not shown until the new Repo's handle loads.
      expect(onHandle).not.toHaveBeenCalledWith(source)
    })

    it("shares one lookup between a URL and its document ID", async () => {
      const { repoCreator, repoFinder, wrapper } = setupDelayedRepo()
      const handle = await repoCreator.create({ foo: "same" })
      const onUrl = vi.fn()
      const onId = vi.fn()

      render(
        <Suspense fallback={null}>
          <Component url={handle.url} onHandle={onUrl} />
          <Component
            url={handle.documentId as unknown as AutomergeUrl}
            onHandle={onId}
          />
        </Suspense>,
        { wrapper }
      )
      await waitFor(() => {
        expect(onUrl).toHaveBeenLastCalledWith(handle)
        expect(onId).toHaveBeenLastCalledWith(handle)
      })
      expect(repoFinder.find).toHaveBeenCalledTimes(1)
    })
  })
})
