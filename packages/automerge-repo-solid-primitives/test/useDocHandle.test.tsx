import {
  type AutomergeUrl,
  type DocHandle,
  MemoryBackend,
  Repo,
  stringifyAutomergeUrl,
} from "@automerge/automerge-repo"
import { render, renderHook, waitFor } from "@solidjs/testing-library"
import { afterEach, describe, expect, it, vi } from "vitest"
import useDocHandle from "../src/useDocHandle.js"
import { RepoContext } from "../src/context.js"
import {
  createEffect,
  createSignal,
  on,
  Suspense,
  untrack,
  type ParentComponent,
} from "solid-js"
import type { UseDocHandleOptions } from "../src/types.js"

interface ExampleDoc {
  foo: string
}

function getRepoWrapper(repo: Repo): ParentComponent {
  return props => (
    <RepoContext.Provider value={repo}>{props.children}</RepoContext.Provider>
  )
}

describe("useDocHandle", () => {
  afterEach(() => {
    document.body.innerHTML = ""
  })
  const repo = new Repo()

  async function setup() {
    const handleA = await repo.create<ExampleDoc>()
    handleA.change(doc => (doc.foo = "A"))

    const handleB = await repo.create<ExampleDoc>()
    handleB.change(doc => (doc.foo = "B"))

    return {
      repo,
      handleA,
      handleB,
      wrapper: getRepoWrapper(repo),
    }
  }

  const Component = (props: {
    url: AutomergeUrl | undefined
    onHandle: (handle: DocHandle<unknown> | undefined) => void
    options?: UseDocHandleOptions
  }) => {
    const handle = useDocHandle(
      () => props.url,
      untrack(() => props.options)
    )
    createEffect(
      on([handle], () => {
        props.onHandle(handle())
      })
    )

    return (
      <Suspense fallback={<div>fallback</div>}>
        <button>{handle.latest?.url ?? "🕯️🕯️🕯️🕯️"}</button>
      </Suspense>
    )
  }

  it("loads a handle", async () => {
    const { handleA, wrapper } = await setup()
    const onHandle = vi.fn()

    render(() => <Component url={handleA.url} onHandle={onHandle} />, {
      wrapper,
    })
    await waitFor(() => expect(onHandle).toHaveBeenLastCalledWith(handleA))
  })

  it("throws if called without any kinda repo", async () => {
    const { handleA } = await setup()
    const onHandle = vi.fn()

    expect(() =>
      render(() => <Component url={handleA.url} onHandle={onHandle} />, {})
    ).toThrowErrorMatchingInlineSnapshot(
      `[Error: use outside <RepoContext> requires options.repo]`
    )
  })

  it("works without a context if given a repo in options", async () => {
    const { handleA } = await setup()
    const onHandle = vi.fn()

    render(
      () => (
        <Component url={handleA.url} onHandle={onHandle} options={{ repo }} />
      ),
      {}
    )
    await waitFor(() => expect(onHandle).toHaveBeenLastCalledWith(handleA))
  })

  it("returns undefined when no url given", async () => {
    const { wrapper } = await setup()
    const onHandle = vi.fn()

    render(() => <Component url={undefined} onHandle={onHandle} />, { wrapper })
    await waitFor(() => expect(onHandle).toHaveBeenLastCalledWith(undefined))
  })

  it("returns view at heads when url contains heads", async () => {
    const { handleA, wrapper } = await setup()
    const initialHeads = handleA.heads()!
    handleA.change(d => (d.foo = "later"))

    const urlWithHeads = stringifyAutomergeUrl({
      documentId: handleA.documentId,
      heads: initialHeads,
    }) as AutomergeUrl

    let captured: DocHandle<ExampleDoc> | undefined
    const onHandle = (h: DocHandle<unknown> | undefined) => {
      captured = h as DocHandle<ExampleDoc> | undefined
    }

    render(() => <Component url={urlWithHeads} onHandle={onHandle} />, {
      wrapper,
    })

    await waitFor(() => expect(captured).toBeDefined())
    expect(captured!.doc()?.foo).toBe("A") // original value, not "later"
    expect(captured).not.toBe(handleA) // it's the view, not the live handle
  })

  it("updates the handle when the url changes", async () => {
    const { handleA, handleB, wrapper } = await setup()
    const onHandle = vi.fn()
    const [url, updateURL] = createSignal<AutomergeUrl | undefined>(undefined)

    let hookResult = renderHook(useDocHandle, {
      initialProps: [url],
      wrapper,
    })

    let componentResult = render(
      () => <Component url={url()} onHandle={onHandle} />,
      { wrapper }
    )
    let button = componentResult.getByRole("button")

    // set url to doc A
    updateURL(handleA.url)
    await waitFor(() => expect(hookResult.result.latest).toBe(handleA))
    await waitFor(() => expect(onHandle).toHaveBeenLastCalledWith(handleA))

    await waitFor(() => expect(button).toHaveTextContent(handleA.url))

    // set url to doc B
    updateURL(handleB.url)
    await waitFor(() => expect(hookResult.result.latest?.url).toBe(handleB.url))

    await waitFor(() => expect(button).toHaveTextContent(handleB.url))

    // set url to undefined
    updateURL(undefined)
    await waitFor(() => expect(hookResult.result.latest?.url).toBe(undefined))

    await waitFor(() => expect(button).toHaveTextContent("🕯️🕯️🕯️🕯️"))
  })

  it("does not return undefined after the url is updated", async () => {
    const { wrapper, handleA, handleB } = await setup()
    const onHandle = vi.fn()
    const [url, updateURL] = createSignal<AutomergeUrl | undefined>(handleA.url)

    render(() => <Component url={url()} onHandle={onHandle} />, { wrapper })
    await waitFor(() => expect(onHandle).toHaveBeenLastCalledWith(handleA))

    const onHandle2 = vi.fn()

    // set url to doc B
    updateURL(handleB.url)
    await waitFor(() => expect(onHandle2).not.toHaveBeenCalledWith(undefined))
  })

  it("does not return a handle for a different url after the url is updated", async () => {
    const { wrapper, handleA, handleB } = await setup()
    const onHandle = vi.fn()
    const [url, updateURL] = createSignal<AutomergeUrl | undefined>(handleA.url)

    render(() => <Component url={url()} onHandle={onHandle} />, { wrapper })
    await waitFor(() => expect(onHandle).toHaveBeenLastCalledWith(handleA))

    const onHandle2 = vi.fn()

    // set url to doc B
    updateURL(handleB.url)
    await waitFor(() => expect(onHandle2).not.toHaveBeenCalledWith(handleA))
  })

  it("gives no handle after an unload, until the document is loaded again", async () => {
    const { handleA, wrapper } = await setup()
    const { result } = renderHook(useDocHandle, {
      initialProps: [handleA.url],
      wrapper,
    })
    await waitFor(() => expect(result()).toBe(handleA))
    const find = vi.spyOn(repo, "find")
    await repo.unload(handleA.url)
    await waitFor(() => expect(result()).toBeUndefined())
    expect(find).not.toHaveBeenCalled()
    find.mockRestore()
    // Recovering: load the document again.
    const found = await repo.find<ExampleDoc>(handleA.url)
    await waitFor(() => expect(result()).toBe(found))
    expect(found.isUnloaded()).toBe(false)
  })

  it("gives no handle when unloaded while loading, until the document is loaded again", async () => {
    // Stored by one Repo, so another loads it asynchronously.
    const backend = new MemoryBackend()
    const writer = new Repo({ backend })
    const { url } = await writer.create<ExampleDoc>({ foo: "A" })
    const reader = new Repo({ backend })
    try {
      const { result } = renderHook(useDocHandle, {
        initialProps: [url],
        wrapper: getRepoWrapper(reader),
      })
      expect(result.loading).toBe(true)
      await reader.unload(url)
      await waitFor(() => expect(result.loading).toBe(false))
      expect(result.error).toBeUndefined()
      expect(result()).toBeUndefined()
      const found = await reader.find<ExampleDoc>(url)
      await waitFor(() => expect(result()).toBe(found))
    } finally {
      await Promise.all([writer.shutdown(), reader.shutdown()])
    }
  })
})
