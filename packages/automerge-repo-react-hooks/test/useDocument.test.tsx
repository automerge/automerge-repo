import {
  AutomergeUrl,
  Doc,
  generateAutomergeUrl,
} from "@automerge/automerge-repo"
import { render, renderHook, screen, waitFor } from "@testing-library/react"
import React, { Suspense, useLayoutEffect } from "react"
import { describe, expect, it, vi } from "vitest"
import "@testing-library/jest-dom"

import { useDocument } from "../src/useDocument"
import { ErrorBoundary } from "react-error-boundary"
import { setup, setupDelayedRepo, ExampleDoc } from "./testSetup"

describe("useDocument", () => {
  const Component = ({
    url,
    onDoc,
  }: {
    url: AutomergeUrl
    onDoc: (doc: Doc<ExampleDoc>) => void
  }) => {
    const [doc] = useDocument<ExampleDoc>(url, { suspense: true })
    onDoc(doc)
    return <div data-testid="content">{doc.foo}</div>
  }

  it("should load a document", async () => {
    const { handleA, wrapper } = await setup()
    const onDoc = vi.fn()

    render(
      <Suspense fallback={<div data-testid="loading">Loading...</div>}>
        <Component url={handleA.url} onDoc={onDoc} />
      </Suspense>,
      { wrapper }
    )

    // Because this document is already loaded locally (we made it)
    // we should see results immediately.
    expect(screen.getByTestId("content")).toHaveTextContent("A")

    // Now check our spy got called with the document
    expect(onDoc).toHaveBeenCalledWith({ foo: "A" })
  })

  it("returns persistence completion and failures from the updater", async () => {
    const { wrapper, handleA } = await setup()
    const { result } = renderHook(() => useDocument<ExampleDoc>(handleA.url), {
      wrapper,
    })

    await React.act(async () => {
      const persistence = result.current[1](doc => (doc.foo = "changed"))
      expect(handleA.doc()?.foo).toBe("changed")
      expect(persistence).toBeInstanceOf(Promise)
      await persistence
    })

    const error = new Error("Persistence failed")
    vi.spyOn(handleA, "change").mockImplementationOnce(() =>
      Promise.reject(error)
    )
    await expect(result.current[1](() => {})).rejects.toBe(error)
  })

  it("should update if the doc changes", async () => {
    const { wrapper, handleA } = await setup()
    const onDoc = vi.fn()

    render(
      <Suspense fallback={<div data-testid="loading">Loading...</div>}>
        <Component url={handleA.url} onDoc={onDoc} />
      </Suspense>,
      { wrapper }
    )

    // Wait for initial render
    expect(screen.getByTestId("content")).toHaveTextContent("A")
    expect(onDoc).toHaveBeenCalledWith({ foo: "A" })

    // Change the document
    await React.act(() => handleA.change(doc => (doc.foo = "new value")))

    // Check the update
    await waitFor(() => {
      expect(screen.getByTestId("content")).toHaveTextContent("new value")
    })
    expect(onDoc).toHaveBeenCalledWith({ foo: "new value" })
  })

  it("should throw error if the doc is deleted", async () => {
    // suppress console.error from the error boundary
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {})

    const { wrapper, handleA } = await setup()
    const onDoc = vi.fn()
    const onError = vi.fn()

    render(
      <ErrorBoundary
        fallback={<div data-testid="error">Error</div>}
        onError={onError}
      >
        <Suspense fallback={<div data-testid="loading">Loading...</div>}>
          <Component url={handleA.url} onDoc={onDoc} />
        </Suspense>
      </ErrorBoundary>,
      { wrapper }
    )

    // Wait for initial render
    await waitFor(() => {
      expect(screen.getByTestId("content")).toHaveTextContent("A")
    })

    // Delete the document
    await React.act(() => handleA.delete())

    // Should trigger error boundary
    expect(screen.getByTestId("error")).toHaveTextContent("Error")

    consoleSpy.mockRestore()
  })

  it("should switch documents when url changes", async () => {
    const { handleA, handleB, wrapper } = await setup()
    const onDoc = vi.fn()

    const { rerender } = render(
      <Suspense fallback={<div data-testid="loading">Loading...</div>}>
        <Component url={handleA.url} onDoc={onDoc} />
      </Suspense>,
      { wrapper }
    )

    // Wait for first document
    expect(screen.getByTestId("content")).toHaveTextContent("A")
    expect(onDoc).toHaveBeenCalledWith({ foo: "A" })

    // Switch to second document
    rerender(
      <Suspense fallback={<div data-testid="loading">Loading...</div>}>
        <Component url={handleB.url} onDoc={onDoc} />
      </Suspense>
    )

    // Should show loading then new content
    expect(screen.getByTestId("content")).toHaveTextContent("B")
    expect(onDoc).toHaveBeenCalledWith({ foo: "B" })
  })

  it("never returns the last document for a new url", async () => {
    const { handleA, handleB, wrapper } = await setup()
    const seen: [AutomergeUrl | undefined, string | undefined][] = []
    const { rerender } = renderHook(
      ({ url }: { url: AutomergeUrl | undefined }) => {
        const [doc] = useDocument<ExampleDoc>(url)
        useLayoutEffect(() => {
          seen.push([url, doc?.foo])
        })
      },
      {
        wrapper,
        initialProps: { url: handleA.url as AutomergeUrl | undefined },
      }
    )
    rerender({ url: handleB.url })
    rerender({ url: undefined })

    expect(seen).toEqual([
      [handleA.url, "A"],
      [handleB.url, "B"],
      [undefined, undefined],
    ])
  })

  it("mounts a child keyed by the url with that url's document", async () => {
    const { handleA, handleB, wrapper } = await setup()
    const Editor = ({ url }: { url: AutomergeUrl }) => {
      const [doc] = useDocument<ExampleDoc>(url, { suspense: true })
      return <input key={url} data-testid="foo" defaultValue={doc.foo} />
    }
    const { rerender } = render(<Editor url={handleA.url} />, { wrapper })
    expect(screen.getByTestId("foo")).toHaveValue("A")

    rerender(<Editor url={handleB.url} />)
    expect(screen.getByTestId("foo")).toHaveValue("B")
  })

  it("should show a change made between render and subscription", async () => {
    const { handleA, wrapper } = await setup()
    const { result } = renderHook(
      () => {
        useLayoutEffect(() => {
          void handleA.change(doc => (doc.foo = "changed"))
        }, [])
        return useDocument<ExampleDoc>(handleA.url)
      },
      { wrapper }
    )
    expect(result.current[0]?.foo).toBe("changed")
  })

  it("should handle unavailable documents", async () => {
    // suppress console.error from the error boundary
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {})

    const { wrapper, repo } = await setup()

    // Create handle for nonexistent document
    const url = generateAutomergeUrl()

    render(
      <ErrorBoundary fallback={<div data-testid="error">Error</div>}>
        <Suspense fallback={<div data-testid="loading">Loading...</div>}>
          <Component url={url} onDoc={vi.fn()} />
        </Suspense>
      </ErrorBoundary>,
      { wrapper }
    )

    await waitFor(() => {
      expect(screen.getByTestId("error")).toHaveTextContent("Error")
    })

    consoleSpy.mockRestore()
  })

  // Test slow-loading document
  it("should handle slow-loading documents", async () => {
    const { repoCreator, wrapper } = setupDelayedRepo()

    // Create document in first repo
    const handle = await repoCreator.create({ foo: "slow" })
    const onDoc = vi.fn()

    render(
      <Suspense fallback={<div data-testid="loading">Loading...</div>}>
        <Component url={handle.url} onDoc={onDoc} />
      </Suspense>,
      { wrapper }
    )

    // Should show loading state initially
    expect(screen.getByTestId("loading")).toBeInTheDocument()

    // Eventually shows content after lookup delay
    await waitFor(() => {
      expect(screen.getByTestId("content")).toHaveTextContent("slow")
    })
    expect(onDoc).toHaveBeenCalledWith({ foo: "slow" })
  })

  // Test concurrent document switches
  it("should handle rapid document switches correctly", async () => {
    const { wrapper, handleA, handleB, handleC } = await setup()
    const onDoc = vi.fn()

    const { rerender } = render(
      <Suspense fallback={<div data-testid="loading">Loading...</div>}>
        <Component url={handleA.url} onDoc={onDoc} />
      </Suspense>,
      { wrapper }
    )

    // Quick switches between documents
    rerender(
      <Suspense fallback={<div data-testid="loading">Loading...</div>}>
        <Component url={handleB.url} onDoc={onDoc} />
      </Suspense>
    )
    rerender(
      <Suspense fallback={<div data-testid="loading">Loading...</div>}>
        <Component url={handleC.url} onDoc={onDoc} />
      </Suspense>
    )

    // Should eventually settle on final document
    await waitFor(() => {
      expect(screen.getByTestId("content")).toHaveTextContent("C")
    })
    expect(onDoc).toHaveBeenCalledWith({ foo: "C" })
  })

  // Test document changes during loading
  it("should handle document changes while loading", async () => {
    const { wrapper, repoCreator } = setupDelayedRepo()
    const onDoc = vi.fn()

    const handle = await repoCreator.create({ foo: "initial" })

    render(
      <Suspense fallback={<div data-testid="loading">Loading...</div>}>
        <Component url={handle.url} onDoc={onDoc} />
      </Suspense>,
      { wrapper }
    )

    // Modify document while it's still loading
    handle.change(doc => (doc.foo = "changed"))

    // Should show final state
    await waitFor(() => {
      expect(screen.getByTestId("content")).toHaveTextContent("changed")
    })
    expect(onDoc).toHaveBeenCalledWith({ foo: "changed" })
  })

  // Test cleanup on unmount
  it("should cleanup subscriptions on unmount", async () => {
    const { wrapper, handleA } = await setup()
    const { unmount } = render(
      <Suspense fallback={<div data-testid="loading">Loading...</div>}>
        <Component url={handleA.url} onDoc={vi.fn()} />
      </Suspense>,
      { wrapper }
    )

    // Wait for initial render
    await waitFor(() => {
      expect(screen.getByTestId("content")).toBeInTheDocument()
    })

    // Spy on removeListener
    const removeListenerSpy = vi.spyOn(handleA, "removeListener")

    // Unmount component
    unmount()

    // Should have cleaned up listeners
    expect(removeListenerSpy).toHaveBeenCalledWith(
      "change",
      expect.any(Function)
    )
    expect(removeListenerSpy).toHaveBeenCalledWith(
      "delete",
      expect.any(Function)
    )
  })

  describe("with ref (sub-document) URLs", () => {
    const NestedComponent = ({
      url,
      onDoc,
    }: {
      url: AutomergeUrl
      onDoc: (doc: { value: string } | undefined) => void
    }) => {
      const [doc] = useDocument<{ value: string }>(url, { suspense: true })
      onDoc(doc)
      return <div data-testid="content">{doc?.value}</div>
    }

    it("should load a sub-document addressed by a ref URL", async () => {
      const { wrapper, handleA } = await setup()
      await React.act(() =>
        handleA.change(d => (d.nested = { value: "nested-A" }))
      )

      // A ref URL carries a `/path` suffix (e.g. automerge:<id>/nested).
      const subUrl = handleA.sub("nested").url
      expect(subUrl).toBe(`${handleA.url}/nested`)

      const onDoc = vi.fn()
      render(
        <Suspense fallback={<div data-testid="loading">Loading...</div>}>
          <NestedComponent url={subUrl} onDoc={onDoc} />
        </Suspense>,
        { wrapper }
      )

      // The hook should resolve the scoped value, not the whole document.
      expect(screen.getByTestId("content")).toHaveTextContent("nested-A")
      expect(onDoc).toHaveBeenCalledWith({ value: "nested-A" })
    })

    it("should update when the referenced sub-tree changes", async () => {
      const { wrapper, handleA } = await setup()
      await React.act(() =>
        handleA.change(d => (d.nested = { value: "before" }))
      )
      const subUrl = handleA.sub("nested").url

      render(
        <Suspense fallback={<div data-testid="loading">Loading...</div>}>
          <NestedComponent url={subUrl} onDoc={vi.fn()} />
        </Suspense>,
        { wrapper }
      )

      expect(screen.getByTestId("content")).toHaveTextContent("before")

      // Mutating the sub-tree via the root handle should re-render the
      // scoped sub-handle (path-filtered change dispatch).
      await React.act(() => handleA.change(d => (d.nested!.value = "after")))

      await waitFor(() => {
        expect(screen.getByTestId("content")).toHaveTextContent("after")
      })
    })

    it("updates to undefined when the referenced array element is deleted", async () => {
      const { wrapper, handleA } = await setup()
      await React.act(() =>
        handleA.change(d => {
          ;(d as any).items = [
            { id: "a", value: "AA" },
            { id: "b", value: "BB" },
          ]
        })
      )
      // A pattern sub-URL: the element of `items` matching `{ id: "b" }`.
      const subUrl = (handleA as any).sub("items", { id: "b" }).url

      const onDoc = vi.fn()
      render(
        <Suspense fallback={<div data-testid="loading">Loading...</div>}>
          <NestedComponent url={subUrl} onDoc={onDoc} />
        </Suspense>,
        { wrapper }
      )

      await waitFor(() =>
        expect(screen.getByTestId("content")).toHaveTextContent("BB")
      )

      // Delete the matched element via the root handle. The scoped sub-handle
      // must be notified (dispatch resolves patterns against before+after),
      // so the component re-renders to the now-undefined scope.
      await React.act(() =>
        handleA.change(d => {
          ;(d as any).items.deleteAt(1)
        })
      )

      await waitFor(() =>
        expect(screen.getByTestId("content")).toHaveTextContent("")
      )
      expect(onDoc).toHaveBeenLastCalledWith(undefined)
    })

    it("should resolve a ref URL pinned at heads (heads + path)", async () => {
      const { wrapper, handleA } = await setup()
      await React.act(() => handleA.change(d => (d.nested = { value: "v1" })))
      const headsAtV1 = handleA.heads()
      await React.act(() => handleA.change(d => (d.nested!.value = "v2")))

      // URL carries both a path suffix and fixed heads.
      const pinnedSubUrl = handleA.sub("nested").view(headsAtV1).url
      expect(pinnedSubUrl).toContain("/nested")
      expect(pinnedSubUrl).toContain("#")

      const onDoc = vi.fn()
      render(
        <Suspense fallback={<div data-testid="loading">Loading...</div>}>
          <NestedComponent url={pinnedSubUrl} onDoc={onDoc} />
        </Suspense>,
        { wrapper }
      )

      // Reflects the scoped value at the pinned heads, not the latest.
      expect(screen.getByTestId("content")).toHaveTextContent("v1")
      expect(onDoc).toHaveBeenCalledWith({ value: "v1" })
    })
  })
})
