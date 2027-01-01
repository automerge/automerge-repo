import React, { Suspense, act, useLayoutEffect } from "react"
import { AutomergeUrl, type DocHandle } from "@automerge/automerge-repo"
import { render, renderHook, waitFor } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import { useDocuments } from "../src/useDocuments"
import { ErrorBoundary } from "react-error-boundary"
import {
  ExampleDoc,
  longUrl,
  setup,
  setupDelayedRepo,
  setupLongUrl,
  setupSharedDoc,
} from "./testSetup"

describe("useDocuments", () => {
  const DocumentsComponent = ({
    urls,
    onState,
  }: {
    urls: AutomergeUrl[]
    onState: (docs: Map<AutomergeUrl, ExampleDoc>, change: any) => void
  }) => {
    const [docs, change] = useDocuments<ExampleDoc>(urls)
    onState(docs, change)
    return null
  }

  it("returns persistence completion and failures from the updater", async () => {
    const { handleA, wrapper } = await setup()
    const { result } = renderHook(
      () =>
        useDocuments<ExampleDoc>([handleA.url], {
          suspense: false,
        }),
      { wrapper }
    )

    await act(async () => {
      const persistence = result.current[1](
        handleA.url,
        doc => (doc.foo = "changed")
      )
      expect(handleA.doc()?.foo).toBe("changed")
      expect(persistence).toBeInstanceOf(Promise)
      await persistence
    })

    const error = new Error("Persistence failed")
    vi.spyOn(handleA, "change").mockImplementationOnce(() =>
      Promise.reject(error)
    )
    await expect(result.current[1](handleA.url, () => {})).rejects.toBe(error)
  })

  it("keys a long URL's document by the URL passed in", async () => {
    const { handle, wrapper } = await setupLongUrl()
    const { result } = renderHook(
      () => useDocuments<ExampleDoc>([longUrl], { suspense: false }),
      { wrapper }
    )

    await waitFor(() =>
      expect(result.current[0].get(longUrl)?.foo).toBe("Long")
    )
    expect([...result.current[0].keys()]).toEqual([longUrl])

    await act(async () => {
      await result.current[1](longUrl, doc => (doc.foo = "Changed"))
    })
    expect(handle.doc()?.foo).toBe("Changed")
    await waitFor(() =>
      expect(result.current[0].get(longUrl)?.foo).toBe("Changed")
    )
  })

  it("should sync documents and handle changes", async () => {
    const { handleA, wrapper } = await setup()
    const onState = vi.fn()

    const Wrapped = () => (
      <ErrorBoundary fallback={<div>Error!</div>}>
        <Suspense fallback={<div>Loading...</div>}>
          <DocumentsComponent urls={[handleA.url]} onState={onState} />
        </Suspense>
      </ErrorBoundary>
    )

    await act(async () => {
      render(<Wrapped />, { wrapper })
    })

    await act(async () => {
      await Promise.resolve()
    })

    // Initial state
    expect(onState).toHaveBeenCalled()
    const [docs] = onState.mock.lastCall || []
    expect(docs.get(handleA.url)?.foo).toBe("A")

    // Make a change
    const [, change] = onState.mock.lastCall || []
    await act(async () => {
      await change(handleA.url, (doc: ExampleDoc) => (doc.foo = "Changed"))
      await Promise.resolve()
    })

    // Verify change was synced
    const [finalDocs] = onState.mock.lastCall || []
    expect(finalDocs.get(handleA.url)?.foo).toBe("Changed")
  })

  it("should handle multiple documents and parallel changes", async () => {
    const { handleA, handleB, wrapper } = await setup()
    const onState = vi.fn()

    const Wrapped = () => (
      <ErrorBoundary fallback={<div>Error!</div>}>
        <Suspense fallback={<div>Loading...</div>}>
          <DocumentsComponent
            urls={[handleA.url, handleB.url]}
            onState={onState}
          />
        </Suspense>
      </ErrorBoundary>
    )

    await act(async () => {
      render(<Wrapped />, { wrapper })
    })

    await act(async () => {
      await Promise.resolve()
    })

    // Check initial state
    const [docs, change] = onState.mock.lastCall || []
    expect(docs.get(handleA.url)?.foo).toBe("A")
    expect(docs.get(handleB.url)?.foo).toBe("B")

    // Make parallel changes
    await act(async () => {
      await change(handleA.url, (doc: ExampleDoc) => {
        doc.counter = 1
        doc.nested = { value: "A1" }
      })
      await change(handleB.url, (doc: ExampleDoc) => {
        doc.counter = 2
        doc.nested = { value: "B1" }
      })
      await Promise.resolve()
    })

    // Verify both changes were synced
    const [finalDocs] = onState.mock.lastCall || []
    expect(finalDocs.get(handleA.url)).toEqual({
      foo: "A",
      counter: 1,
      nested: { value: "A1" },
    })
    expect(finalDocs.get(handleB.url)).toEqual({
      foo: "B",
      counter: 2,
      nested: { value: "B1" },
    })
  })

  it("should handle document removal and cleanup listeners", async () => {
    const { handleA, handleB, wrapper } = await setup()
    const onState = vi.fn()

    const Wrapped = ({ urls }: { urls: AutomergeUrl[] }) => (
      <ErrorBoundary fallback={<div>Error!</div>}>
        <Suspense fallback={<div>Loading...</div>}>
          <DocumentsComponent urls={urls} onState={onState} />
        </Suspense>
      </ErrorBoundary>
    )

    const { rerender, unmount } = render(
      <Wrapped urls={[handleA.url, handleB.url]} />,
      { wrapper }
    )

    await act(async () => {
      await Promise.resolve()
    })

    // Initial state
    let [docs] = onState.mock.lastCall || []
    expect(docs.size).toBe(2)

    // Remove one document
    rerender(<Wrapped urls={[handleA.url]} />)

    await act(async () => {
      await Promise.resolve()
    })

    // Check document was removed
    docs = onState.mock.lastCall?.[0]
    expect(docs.size).toBe(1)
    expect(docs.has(handleA.url)).toBe(true)
    expect(docs.has(handleB.url)).toBe(false)

    // Test cleanup
    unmount()

    // Make a change - should not trigger update
    const callCount = onState.mock.calls.length
    handleA.change(doc => (doc.foo = "Changed after unmount"))
    expect(onState.mock.calls.length).toBe(callCount)
  })

  it.each([true, false])(
    "never returns the last documents for new urls (suspense: %s)",
    async suspense => {
      const { handleA, handleB, handleC, wrapper } = await setup()
      const seen: [AutomergeUrl, string][][] = []
      const { result, rerender } = renderHook(
        ({ urls }: { urls: AutomergeUrl[] }) => {
          // A new array on each render must not cause a render loop
          const [docs, change] = useDocuments<ExampleDoc>([...urls], {
            suspense,
          })
          useLayoutEffect(() => {
            seen.push([...docs].map(([url, doc]) => [url, doc.foo]))
          })
          return change
        },
        {
          wrapper,
          reactStrictMode: true,
          initialProps: { urls: [handleA.url, handleB.url] },
        }
      )
      await act(async () => {})
      seen.length = 0

      rerender({ urls: [handleB.url, handleC.url] })
      await act(async () => {})
      expect(seen.length).toBeGreaterThan(0)
      for (const docs of seen) {
        expect(docs).toEqual([
          [handleB.url, "B"],
          [handleC.url, "C"],
        ])
      }

      await act(() => result.current(handleC.url, doc => (doc.foo = "new")))
      expect(seen.at(-1)).toEqual([
        [handleB.url, "B"],
        [handleC.url, "new"],
      ])
    }
  )

  it("should show a change made between render and subscription", async () => {
    const { handleA, wrapper } = await setup()
    const { result } = renderHook(
      () => {
        useLayoutEffect(() => {
          void handleA.change(doc => (doc.foo = "changed"))
        }, [])
        return useDocuments<ExampleDoc>([handleA.url])
      },
      { wrapper }
    )
    expect(result.current[0].get(handleA.url)?.foo).toBe("changed")
  })

  it("should handle rapid successive changes", async () => {
    const { handleA, wrapper } = await setup()
    const onState = vi.fn()

    const Wrapped = () => (
      <ErrorBoundary fallback={<div>Error!</div>}>
        <Suspense fallback={<div>Loading...</div>}>
          <DocumentsComponent urls={[handleA.url]} onState={onState} />
        </Suspense>
      </ErrorBoundary>
    )

    await act(async () => {
      render(<Wrapped />, { wrapper })
    })

    await act(async () => {
      await Promise.resolve()
    })

    const [, change] = onState.mock.lastCall || []

    // Make rapid changes
    await act(async () => {
      for (let i = 0; i < 5; i++) {
        await change(handleA.url, (doc: ExampleDoc) => {
          doc.counter = i
        })
      }
      await Promise.resolve()
    })

    // Should have final value
    const [finalDocs] = onState.mock.lastCall || []
    expect(finalDocs.get(handleA.url)?.counter).toBe(4)
  })

  describe("useDocuments with suspense: false", () => {
    const NonSuspendingDocumentsComponent = ({
      urls,
      onState,
    }: {
      urls: AutomergeUrl[]
      onState: (docs: Map<AutomergeUrl, ExampleDoc>, change: any) => void
    }) => {
      const [docs, change] = useDocuments<ExampleDoc>(urls, { suspense: false })
      onState(docs, change)
      return null
    }

    it("should start with already-loaded documents and load other documents asynchronously", async () => {
      const { repoCreator, repoFinder, wrapper } = setupDelayedRepo()
      const handleA = await repoFinder.create({ foo: "A" })
      const handleB = await repoCreator.create({ foo: "B" })

      const onState = vi.fn()

      const Wrapped = () => (
        <ErrorBoundary fallback={<div>Error!</div>}>
          <NonSuspendingDocumentsComponent
            urls={[handleA.url, handleB.url]}
            onState={onState}
          />
        </ErrorBoundary>
      )

      render(<Wrapped />, { wrapper })

      // Initial state should include local document
      expect(onState).toHaveBeenCalled()
      let docs = onState.mock.lastCall?.[0]
      expect(docs.size).toBe(1)
      expect(docs.get(handleA.url)?.foo).toBe("A")

      // Wait for remote document to load
      await act(async () => {
        await repoFinder.find(handleB.url)
      })

      // Both should now be loaded
      docs = onState.mock.lastCall?.[0]
      expect(docs.size).toBe(2)
      expect(docs.get(handleA.url)?.foo).toBe("A")
      expect(docs.get(handleB.url)?.foo).toBe("B")
    })

    it("should handle loading multiple documents asynchronously", async () => {
      const { repoCreator, repoFinder, wrapper } = setupDelayedRepo()
      const handleA = await repoCreator.create({ foo: "A" })
      const handleB = await repoCreator.create({ foo: "B" })
      const onState = vi.fn()

      const Wrapped = () => (
        <ErrorBoundary fallback={<div>Error!</div>}>
          <NonSuspendingDocumentsComponent
            urls={[handleA.url, handleB.url]}
            onState={onState}
          />
        </ErrorBoundary>
      )

      render(<Wrapped />, { wrapper })

      // Initial state should be empty
      let docs = onState.mock.lastCall?.[0]
      expect(docs.size).toBe(0)

      // Wait for documents to load
      await act(async () => {
        await Promise.all([
          repoFinder.find(handleA.url),
          repoFinder.find(handleB.url),
        ])
      })

      // Check loaded state
      docs = onState.mock.lastCall?.[0]
      expect(docs.size).toBe(2)
      expect(docs.get(handleA.url)?.foo).toBe("A")
      expect(docs.get(handleB.url)?.foo).toBe("B")

      // Make changes after loading
      const [, change] = onState.mock.lastCall || []
      await act(async () => {
        await change(handleA.url, (doc: ExampleDoc) => {
          doc.counter = 1
          doc.nested = { value: "A1" }
        })
        await change(handleB.url, (doc: ExampleDoc) => {
          doc.counter = 2
          doc.nested = { value: "B1" }
        })
      })

      // Verify changes
      const [finalDocs] = onState.mock.lastCall || []
      expect(finalDocs.get(handleA.url)).toEqual({
        foo: "A",
        counter: 1,
        nested: { value: "A1" },
      })
      expect(finalDocs.get(handleB.url)).toEqual({
        foo: "B",
        counter: 2,
        nested: { value: "B1" },
      })
    })

    it("should handle document removal with pending loads", async () => {
      const { repoCreator, repoFinder, wrapper } = setupDelayedRepo()
      const handleA = await repoCreator.create({ foo: "A" })
      const handleB = await repoCreator.create({ foo: "B" })

      const onState = vi.fn()

      const Wrapped = ({ urls }: { urls: AutomergeUrl[] }) => (
        <ErrorBoundary fallback={<div>Error!</div>}>
          <NonSuspendingDocumentsComponent urls={urls} onState={onState} />
        </ErrorBoundary>
      )

      const { rerender } = render(
        <Wrapped urls={[handleA.url, handleB.url]} />,
        { wrapper }
      )

      // Initial state should be empty
      let docs = onState.mock.lastCall?.[0]
      expect(docs).toBeDefined()
      expect(docs.size).toBe(0)

      // Remove one document before load completes
      rerender(<Wrapped urls={[handleA.url]} />)

      // Wait for remaining document to load
      await act(async () => {
        await Promise.all([
          repoFinder.find(handleA.url),
          repoFinder.find(handleB.url),
        ])
      })

      // Should only have loaded the remaining document
      await waitFor(() => {
        docs = onState.mock.lastCall?.[0]
        expect(docs.size).toBe(1)
        expect(docs.has(handleA.url)).toBe(true)
        expect(docs.has(handleB.url)).toBe(false)
      })
    })

    it("should clean up listeners when unmounting with pending loads", async () => {
      const { repoCreator, repoFinder, wrapper } = setupDelayedRepo()
      const onState = vi.fn()

      const handleA = await repoCreator.create({ foo: "bar" })
      const Wrapped = () => (
        <ErrorBoundary fallback={<div>Error!</div>}>
          <NonSuspendingDocumentsComponent
            urls={[handleA.url]}
            onState={onState}
          />
        </ErrorBoundary>
      )

      const { unmount } = render(<Wrapped />, { wrapper })

      // Initial state empty
      expect(onState.mock.lastCall?.[0].size).toBe(0)

      // Unmount before load completes
      unmount()

      // Wait for what would have been load completion
      let finderHandleA: DocHandle<ExampleDoc> | undefined
      await act(async () => {
        finderHandleA = await repoFinder.find<ExampleDoc>(handleA.url)
      })

      // Should not have received any updates after unmount
      const callCount = onState.mock.calls.length
      await finderHandleA!.change(doc => (doc.foo = "Changed after unmount"))
      expect(onState.mock.calls.length).toBe(callCount)
    })

    it("should handle document changes during loading", async () => {
      const { handleA, wrapper } = await setup()
      const onState = vi.fn()

      const Wrapped = () => (
        <ErrorBoundary fallback={<div>Error!</div>}>
          <NonSuspendingDocumentsComponent
            urls={[handleA.url]}
            onState={onState}
          />
        </ErrorBoundary>
      )

      render(<Wrapped />, { wrapper })

      // Make a change while document is loading
      await act(async () => {
        handleA.change(doc => (doc.counter = 1))
      })

      // Should have latest state
      await waitFor(() => {
        const [docs] = onState.mock.lastCall || []
        expect(docs.get(handleA.url)).toEqual({
          foo: "A",
          counter: 1,
        })
      })
    })

    it("should handle invalid urls with empty map", async () => {
      const { wrapper } = await setup()
      const onState = vi.fn()
      const invalidUrl = "invalid-url" as AutomergeUrl

      const Wrapped = () => (
        <ErrorBoundary fallback={<div>Error!</div>}>
          <NonSuspendingDocumentsComponent
            urls={[invalidUrl]}
            onState={onState}
          />
        </ErrorBoundary>
      )

      render(<Wrapped />, { wrapper })

      // Initial state empty
      let docs = onState.mock.lastCall?.[0]
      expect(docs).toBeDefined()
      expect(docs.size).toBe(0)

      // Should remain empty after attempted load
      await act(async () => {
        await Promise.resolve()
      })

      docs = onState.mock.lastCall?.[0]
      expect(docs).toBeDefined()
      expect(docs.size).toBe(0)
    })

    it("follows the provided Repo when it changes", async () => {
      const { first, second, source, copy, Provider } = await setupSharedDoc()
      await copy.change(doc => (doc.foo = "second"))
      const onState = vi.fn()
      const Component = () => {
        const [docs] = useDocuments<ExampleDoc>([source.url], {
          suspense: false,
        })
        onState(docs.get(source.url)?.foo)
        return null
      }

      const { rerender } = render(
        <Provider repo={first.repoFinder}>
          <Component />
        </Provider>
      )
      await waitFor(() => expect(onState).toHaveBeenLastCalledWith("shared"))
      rerender(
        <Provider repo={second.repoFinder}>
          <Component />
        </Provider>
      )
      await waitFor(() => expect(onState).toHaveBeenLastCalledWith("second"))
      // Settles: no render loop from a handle map that changes every render.
      const renders = onState.mock.calls.length
      await act(() => copy.change(doc => (doc.foo = "third")))
      expect(onState).toHaveBeenLastCalledWith("third")
      expect(onState.mock.calls.length).toBe(renders + 1)
    })
  })
})
