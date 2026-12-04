import React, { act, Suspense, useEffect } from "react"
import {
  AutomergeUrl,
  DocHandle,
  generateAutomergeUrl,
  Repo,
} from "@automerge/automerge-repo"
import { render, screen, waitFor } from "@testing-library/react"
import "@testing-library/jest-dom"

import { describe, expect, it, vi } from "vitest"
import { useDocHandle, wrapperCache } from "../src/useDocHandle"
import { ErrorBoundary } from "react-error-boundary"
import { setup, setupPairedRepos } from "./testSetup"
import { RepoContext } from "../src/useRepo"
import { pause } from "../src/helpers/DummyNetworkAdapter"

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
    const { handleA, wrapper } = setup()
    const onHandle = vi.fn()

    render(
      <Suspense fallback={null}>
        <Component url={handleA.url} onHandle={onHandle} />
      </Suspense>,
      { wrapper }
    )
    await waitFor(() => expect(onHandle).toHaveBeenLastCalledWith(handleA))
  })

  it("updates the handle when the url changes", async () => {
    const { wrapper, handleA, handleB } = setup()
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
    const { wrapper, handleA, handleB } = setup()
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

  it("handles slow network correctly", async () => {
    const { repoCreator, wrapper } = setupPairedRepos()
    const handleA = repoCreator.create({ foo: "A" })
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
    const { repoCreator, wrapper } = setupPairedRepos()
    const handleA = repoCreator.create({ foo: "A" })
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
    const { repoCreator, repoFinder, wrapper } = setupPairedRepos()
    const handleA = repoCreator.create({ foo: "A" })
    const handleB = repoFinder.create({ foo: "B" })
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

  it("keeps a mounted component on its handle after the document is deleted", async () => {
    const { repo, handleA, wrapper } = setup()
    const onHandle = vi.fn()

    const { rerender } = render(
      <Suspense fallback={<div>fallback</div>}>
        <Component url={handleA.url} onHandle={onHandle} />
      </Suspense>,
      { wrapper }
    )
    await waitFor(() => expect(onHandle).toHaveBeenLastCalledWith(handleA))

    repo.delete(handleA.url)
    const find = vi.spyOn(repo, "find")
    rerender(
      <Suspense fallback={<div>fallback</div>}>
        <Component url={handleA.url} onHandle={onHandle} />
      </Suspense>
    )
    expect(find).not.toHaveBeenCalled()
    expect(screen.queryByText("fallback")).toBeNull()
    expect(onHandle).toHaveBeenLastCalledWith(handleA)
  })

  it("switches a mounted component to a document re-imported after a delete", async () => {
    const { repo, handleA, wrapper } = setup()
    const onHandle = vi.fn()
    const tree = () => (
      <Suspense fallback={null}>
        <Component url={handleA.url} onHandle={onHandle} />
      </Suspense>
    )
    const { rerender } = render(tree(), { wrapper })
    await waitFor(() => expect(onHandle).toHaveBeenLastCalledWith(handleA))

    const binary = (await repo.export(handleA.url))!
    repo.delete(handleA.url)
    const reimported = repo.import(binary, { docId: handleA.documentId })
    rerender(tree())
    expect(onHandle).toHaveBeenLastCalledWith(reimported)
  })

  describe("when the repo changes", () => {
    const tree = (
      repo: Repo,
      onHandle: (handle: DocHandle<unknown>) => void,
      url: AutomergeUrl
    ) => (
      <RepoContext.Provider value={repo}>
        <ErrorBoundary fallback={<div>error</div>}>
          <Suspense fallback={<div>fallback</div>}>
            <Component url={url} onHandle={onHandle} />
          </Suspense>
        </ErrorBoundary>
      </RepoContext.Provider>
    )

    it("switches a mounted component to the new repo's handle", async () => {
      const { repo, handleA } = setup()
      const otherRepo = new Repo()
      const binary = (await repo.export(handleA.url))!
      const other = otherRepo.import(binary, { docId: handleA.documentId })
      const onHandle = vi.fn()

      const { rerender } = render(tree(repo, onHandle, handleA.url))
      await waitFor(() => expect(onHandle).toHaveBeenLastCalledWith(handleA))

      rerender(tree(otherRepo, onHandle, handleA.url))
      expect(onHandle).toHaveBeenLastCalledWith(other)
    })

    it("doesn't keep the old repo's handle when the new repo lacks it", async () => {
      const { repo, handleA } = setup()
      const onHandle = vi.fn()

      const { rerender } = render(tree(repo, onHandle, handleA.url))
      await waitFor(() => expect(onHandle).toHaveBeenLastCalledWith(handleA))
      const calls = onHandle.mock.calls.length

      rerender(tree(new Repo(), onHandle, handleA.url))
      expect(onHandle).toHaveBeenCalledTimes(calls)
      expect(screen.getByText("fallback")).toBeInTheDocument()
    })
  })

  describe("with suspense: false", () => {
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

    it("returns undefined while loading then resolves to handle", async () => {
      const { repoCreator, wrapper } = setupPairedRepos()
      const handleA = repoCreator.create({ foo: "A" })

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
      const { repo, wrapper } = await setup()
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
        expect(wrapperCache(repo).has(url)).toBe(false)
      })
    })

    it("does not hand a deleted document's handle to a later mount", async () => {
      const { repo, nonLocalDocUrlD: url, wrapper } = setup()
      const first = vi.fn()
      const later = vi.fn()

      render(<NonSuspenseComponent url={url} onHandle={first} />, { wrapper })
      await waitFor(() =>
        expect(first).toHaveBeenLastCalledWith(expect.anything())
      )
      const deleted = first.mock.lastCall![0]
      // Something else, such as a pending Suspense render, still holds the
      // settled wrapper.
      const held = wrapperCache(repo).get(url)
      expect(held).toBeDefined()

      repo.delete(url)
      const find = vi.spyOn(repo, "find")
      render(<NonSuspenseComponent url={url} onHandle={later} />, { wrapper })
      expect(find).toHaveBeenCalledTimes(1)

      await act(async () => {})
      expect(later).not.toHaveBeenCalledWith(deleted)
    })

    it("does not look a handle up again after the handle is deleted", async () => {
      const { repo, handleA, wrapper } = setup()
      const onHandle = vi.fn()

      const { rerender } = render(
        <NonSuspenseComponent url={handleA.url} onHandle={onHandle} />,
        { wrapper }
      )
      await waitFor(() => expect(onHandle).toHaveBeenLastCalledWith(handleA))

      handleA.delete()
      const find = vi.spyOn(repo, "find")
      for (let i = 0; i < 3; i++) {
        rerender(<NonSuspenseComponent url={handleA.url} onHandle={onHandle} />)
      }
      expect(find).not.toHaveBeenCalled()
      expect(onHandle).toHaveBeenLastCalledWith(handleA)
    })

    it("does not hand one repo's handle to a component under another", async () => {
      const { repo, nonLocalDocUrlD: url, wrapper } = setup()
      const first = vi.fn()
      const other = vi.fn()

      render(<NonSuspenseComponent url={url} onHandle={first} />, { wrapper })
      await waitFor(() =>
        expect(first).toHaveBeenLastCalledWith(expect.anything())
      )
      const loaded = first.mock.lastCall![0]
      // Something else, such as a pending Suspense render, still holds the
      // settled wrapper.
      const held = wrapperCache(repo).get(url)
      expect(held).toBeDefined()

      const otherRepo = new Repo()
      const find = vi.spyOn(otherRepo, "find")
      render(<NonSuspenseComponent url={url} onHandle={other} />, {
        wrapper: ({ children }) => (
          <RepoContext.Provider value={otherRepo}>
            {children}
          </RepoContext.Provider>
        ),
      })
      expect(find).toHaveBeenCalledTimes(1)

      await act(async () => {})
      expect(other).not.toHaveBeenCalledWith(loaded)
    })

    it("updates the handle when url changes (docs are loaded)", async () => {
      const { wrapper, handleA, handleB } = setup()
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
      const { wrapper, nonLocalDocUrlD, nonLocalDocUrlE, repo } = setup()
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
        <NonSuspenseComponent url={nonLocalDocUrlD} onHandle={onHandle} />,
        { wrapper }
      )

      // Wait for first handle to load
      const handleD = await repo.find(nonLocalDocUrlD)
      await waitFor(() => expect(onHandle).toHaveBeenLastCalledWith(handleD))

      // Change URL
      rerender(
        <NonSuspenseComponent url={nonLocalDocUrlE} onHandle={onHandle} />
      )

      // Then resolve to new handle
      const handleE = await repo.find(nonLocalDocUrlE)
      await waitFor(() => expect(onHandle).toHaveBeenLastCalledWith(handleE))
    })

    it("does not re-render unnecessarily when the handle does not change", async () => {
      const { wrapper, handleA } = setup()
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
      await act(pause) // allow time for extra re-renders
      expect(onHandle).toHaveBeenCalledTimes(1)

      // On explicit second render with no changes, we should render once more
      rerender(<NonSuspenseComponent url={handleA.url} onHandle={onHandle} />)
      await act(pause) // allow time for extra re-renders
      expect(onHandle).toHaveBeenCalledTimes(2)
    })
  })
})
