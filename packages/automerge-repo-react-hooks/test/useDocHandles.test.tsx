import React, { act, Suspense } from "react"
import {
  AutomergeUrl,
  DocHandle,
  generateAutomergeUrl,
} from "@automerge/automerge-repo"
import { render, screen, waitFor } from "@testing-library/react"
import "@testing-library/jest-dom"

import { describe, expect, it, vi } from "vitest"
import { ErrorBoundary } from "react-error-boundary"
import {
  longUrl,
  setup,
  setupDelayedRepo,
  setupLateDoc,
  setupLongUrl,
  setupSharedDoc,
} from "./testSetup"
import { useDocHandles } from "../src/useDocHandles"

describe("useDocHandles", () => {
  function mockOnHandles() {
    return vi.fn<
      (result: Map<AutomergeUrl, DocHandle<unknown> | undefined>) => void
    >()
  }

  describe("suspense", () => {
    const Component = ({
      urls,
      onHandles,
    }: {
      urls: AutomergeUrl[]
      onHandles: (
        handles: Map<AutomergeUrl, DocHandle<unknown> | undefined>
      ) => void
    }) => {
      const handle = useDocHandles(urls, { suspense: true })
      onHandles(handle)
      return null
    }

    it("keys a long URL's handle by the URL passed in", async () => {
      const { handle, wrapper } = await setupLongUrl()
      const onHandles = mockOnHandles()

      render(
        <Suspense fallback={null}>
          <Component urls={[longUrl]} onHandles={onHandles} />
        </Suspense>,
        { wrapper }
      )

      await waitFor(() =>
        expect(onHandles.mock.lastCall?.at(0)?.get(longUrl)).toBe(handle)
      )
      expect(handle.url).not.toBe(longUrl)
    })

    it("loads some handles", async () => {
      const { handleA, handleB, wrapper } = await setup()
      const onHandles = mockOnHandles()

      render(
        <Suspense fallback={null}>
          <Component urls={[handleA.url, handleB.url]} onHandles={onHandles} />
        </Suspense>,
        { wrapper }
      )

      const result = onHandles.mock.lastCall?.at(0)

      expect(result?.size).toBe(2)
      expect(result?.get(handleA.url)?.url).toEqual(handleA.url)
      expect(result?.get(handleB.url)?.url).toEqual(handleB.url)
    })

    it("updates the result map when the url changes", async () => {
      const { wrapper, handleA, handleB } = await setup()
      const onHandles = mockOnHandles()

      const { rerender } = render(
        <Component urls={[handleA.url]} onHandles={onHandles} />,
        { wrapper }
      )

      const result1 = onHandles.mock.lastCall?.at(0)
      expect(result1?.size).toBe(1)
      expect(result1?.get(handleA.url)?.url).toEqual(handleA.url)

      rerender(<Component urls={[handleB.url]} onHandles={onHandles} />)

      await waitFor(() =>
        expect(onHandles.mock.lastCall?.at(0)?.get(handleB.url)).toBe(handleB)
      )

      const result2 = onHandles.mock.lastCall?.at(0)
      expect(result2?.size).toBe(1)
      expect(result2?.get(handleB.url)?.url).toEqual(handleB.url)
    })

    it("does not update the result map when the urls do not change", async () => {
      const { wrapper, handleA, handleB, repo } = await setup()
      const onHandles = mockOnHandles()

      const { rerender } = render(
        <Component urls={[handleA.url, handleB.url]} onHandles={onHandles} />,
        { wrapper }
      )

      const result1 = onHandles.mock.lastCall?.at(0)
      expect(result1?.size).toBe(2)
      expect(result1?.get(handleA.url)?.url).toEqual(handleA.url)
      expect(result1?.get(handleB.url)?.url).toEqual(handleB.url)

      const lookups = vi.mocked(repo.find).mock.results
      const count = lookups.length
      rerender(
        <Component urls={[handleA.url, handleB.url]} onHandles={onHandles} />
      )
      // It starts no lookup, and the earlier ones' results update nothing.
      expect(repo.find).toHaveBeenCalledTimes(count)
      await act(() => Promise.allSettled(lookups.map(r => r.value)))

      const result2 = onHandles.mock.lastCall?.at(0)
      expect(result2).toBe(result1)
    })

    it("handles unavailable documents correctly", async () => {
      // suppress console.error from the error boundary
      const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {})

      const { handleA, wrapper } = await setup()
      const noSuchDocUrl = generateAutomergeUrl()

      render(
        <ErrorBoundary fallback={<div data-testid="error">Error</div>}>
          <Suspense fallback={<div data-testid="loading">Loading...</div>}>
            <Component
              urls={[noSuchDocUrl, handleA.url]}
              onHandles={() => {
                throw new Error("Should not reach here")
              }}
            />
          </Suspense>
        </ErrorBoundary>,
        { wrapper }
      )

      await waitFor(() => {
        expect(screen.getByTestId("error")).toBeInTheDocument()
      })

      consoleSpy.mockRestore()
    })

    it("handles delayed lookup correctly", async () => {
      const { repoCreator, wrapper } = setupDelayedRepo()
      const handleA = await repoCreator.create({ foo: "A" })
      const onHandles = mockOnHandles()

      render(
        <ErrorBoundary fallback={<div data-testid="error">Error</div>}>
          <Suspense fallback={<div data-testid="loading">Loading...</div>}>
            <Component urls={[handleA.url]} onHandles={onHandles} />
          </Suspense>
        </ErrorBoundary>,
        { wrapper }
      )

      // Verify loading state is shown initially
      expect(screen.getByTestId("loading")).toBeInTheDocument()
      expect(onHandles).not.toHaveBeenCalled()

      // Wait for successful resolution
      await waitFor(() => {
        // Loading state should be gone
        expect(screen.queryByTestId("loading")).not.toBeInTheDocument()
      })

      const result = onHandles.mock.lastCall?.at(0)
      expect(result?.size).toBe(1)
      expect(result?.get(handleA.url)?.url).toEqual(handleA.url)

      // Verify error boundary never rendered
      expect(screen.queryByTestId("error")).not.toBeInTheDocument()
    })

    it("suspends while loading a handle", async () => {
      const { repoCreator, wrapper } = setupDelayedRepo()
      const handleA = await repoCreator.create({ foo: "A" })
      const onHandles = mockOnHandles()

      render(
        <Suspense fallback={<div data-testid="loading">Loading...</div>}>
          <Component urls={[handleA.url]} onHandles={onHandles} />
        </Suspense>,
        { wrapper }
      )

      // Should show loading state
      expect(screen.getByTestId("loading")).toBeInTheDocument()
      expect(onHandles).not.toHaveBeenCalled()

      // Should show content
      await waitFor(() => {
        expect(onHandles).toHaveBeenCalled()
      })

      const result = onHandles.mock.lastCall?.at(0)
      expect(result?.size).toBe(1)
      expect(result?.get(handleA.url)?.url).toEqual(handleA.url)
    })

    it("handles rapid url changes during loading", async () => {
      const { repoCreator, repoFinder, wrapper } = setupDelayedRepo()
      const handleA = await repoCreator.create({ foo: "A" })
      const handleB = await repoFinder.create({ foo: "B" })
      const onHandles = mockOnHandles()

      const { rerender } = render(
        <Suspense fallback={<div data-testid="loading">Loading...</div>}>
          <Component urls={[handleA.url]} onHandles={onHandles} />
        </Suspense>,
        { wrapper }
      )

      // Quickly switch to B before A loads
      rerender(
        <Suspense fallback={<div data-testid="loading">Loading...</div>}>
          <Component urls={[handleB.url]} onHandles={onHandles} />
        </Suspense>
      )

      // Should eventually resolve with B, not A
      await waitFor(() => {
        expect(onHandles).toHaveBeenCalled()
      })

      const result = onHandles.mock.lastCall?.at(0)
      expect(result?.size).toBe(1)
      expect(result?.get(handleB.url)?.url).toEqual(handleB.url)
    })
  })

  describe("useDocHandles with suspense: false", () => {
    function Component({
      urls,
      onHandles,
    }: {
      urls: AutomergeUrl[]
      onHandles: (
        handles: Map<AutomergeUrl, DocHandle<unknown> | undefined>
      ) => void
    }) {
      const handle = useDocHandles(urls, { suspense: false })
      onHandles(handle)
      return null
    }

    it("adds a handle once an unavailable document becomes ready", async () => {
      const { url, handle, ready, wrapper } = await setupLateDoc()
      const onHandles = mockOnHandles()

      render(<Component urls={[url]} onHandles={onHandles} />, { wrapper })

      // The first lookup gives up and the map settles without the handle.
      await act(() => pause(10))
      expect(onHandles.mock.lastCall?.at(0)?.get(url)).toBeUndefined()

      // The records arrive later, with nothing re-rendering the component.
      act(() => ready())

      await waitFor(() =>
        expect(onHandles.mock.lastCall?.at(0)?.get(url)).toBe(handle)
      )
    })

    it("keys a loaded long URL's handle by the URL passed in", async () => {
      const { handle, wrapper } = await setupLongUrl()
      const onHandles = mockOnHandles()

      render(<Component urls={[longUrl]} onHandles={onHandles} />, {
        wrapper,
      })

      await waitFor(() =>
        expect(onHandles.mock.lastCall?.at(0)?.get(longUrl)).toBe(handle)
      )
      expect(onHandles.mock.lastCall?.at(0)?.size).toBe(1)
    })

    it("returns and empty map while loading then resolves to handle", async () => {
      const { repoCreator, wrapper } = setupDelayedRepo()
      const handleA = await repoCreator.create({ foo: "A" })

      const onHandles = mockOnHandles()

      render(<Component urls={[handleA.url]} onHandles={onHandles} />, {
        wrapper,
      })

      const result1 = onHandles.mock.lastCall?.at(0)
      expect(result1?.size).toBe(0)

      // Wait for handle to load
      await waitFor(() => {
        expect(onHandles).toHaveBeenCalledWith(
          expect.objectContaining({ size: 1 })
        )
      })

      const result2 = onHandles.mock.lastCall?.at(0)
      expect(result2?.get(handleA.url)?.url).toEqual(handleA.url)
    })

    it("handles unavailable documents by omitting them", async () => {
      const { handleA, wrapper } = await setup()
      const noSuchDocUrl = generateAutomergeUrl()
      const onHandles = mockOnHandles()

      render(
        <ErrorBoundary fallback={<div data-testid="error">Error</div>}>
          <Component urls={[handleA.url, noSuchDocUrl]} onHandles={onHandles} />
        </ErrorBoundary>,
        { wrapper }
      )

      const result = onHandles.mock.lastCall?.at(0)
      expect(result?.size).toBe(1)
      expect(result?.get(handleA.url)?.url).toEqual(handleA.url)
    })

    it("updates the handle map when urls change", async () => {
      const { wrapper, handleA, handleB } = await setup()
      const onHandles = mockOnHandles()

      const { rerender } = render(
        <Component urls={[handleA.url]} onHandles={onHandles} />,
        { wrapper }
      )

      const result1 = onHandles.mock.lastCall?.at(0)
      expect(result1?.size).toBe(1)
      expect(result1?.get(handleA.url)?.url).toEqual(handleA.url)

      // Change URL
      rerender(<Component urls={[handleB.url]} onHandles={onHandles} />)
      await waitFor(() =>
        expect(onHandles.mock.lastCall?.at(0)?.get(handleB.url)).toBe(handleB)
      )

      const result2 = onHandles.mock.lastCall?.at(0)
      expect(result2?.size).toBe(1)
      expect(result2?.get(handleB.url)?.url).toEqual(handleB.url)
    })

    it("gives the new Repo's handles when the provided Repo changes", async () => {
      const { first, second, source, copy, Provider } = await setupSharedDoc()
      const onHandles = mockOnHandles()
      const last = () => onHandles.mock.lastCall?.at(0)?.get(source.url)

      const { rerender } = render(
        <Provider repo={first.repoFinder}>
          <Component urls={[source.url]} onHandles={onHandles} />
        </Provider>
      )
      await waitFor(() => expect(last()).toBe(source))
      onHandles.mockClear()
      rerender(
        <Provider repo={second.repoFinder}>
          <Component urls={[source.url]} onHandles={onHandles} />
        </Provider>
      )
      await waitFor(() => expect(last()).toBe(copy))
      // Dropped at once, not shown until the new Repo's handle loads.
      expect(
        onHandles.mock.calls.map(([handles]) => handles.get(source.url))
      ).not.toContain(source)
    })

    it("does not let a superseded url set overwrite the current one", async () => {
      const { repoCreator, repoFinder, wrapper } = setupDelayedRepo()
      const handleA = await repoCreator.create({ foo: "A" })
      const handleB = await repoFinder.create({ foo: "B" })
      const onHandles = mockOnHandles()

      const { rerender } = render(
        <Component urls={[handleA.url]} onHandles={onHandles} />,
        { wrapper }
      )

      // Switch to B before A resolves.
      rerender(<Component urls={[handleB.url]} onHandles={onHandles} />)

      // The committed map settles on B; A's superseded find must not overwrite
      // it back in.
      await waitFor(() => {
        const result = onHandles.mock.lastCall?.at(0)
        expect(result?.get(handleB.url)?.url).toEqual(handleB.url)
      })
      expect(onHandles.mock.lastCall?.at(0)?.has(handleA.url)).toBe(false)
    })
  })
})
