import { Counter } from "@automerge/automerge"
import { Repo, type DocHandle } from "@automerge/automerge-repo"

import { renderHook, testEffect } from "@solidjs/testing-library"
import { describe, expect, it, vi } from "vitest"
import {
  createEffect,
  createRenderEffect,
  createRoot,
  createSignal,
  type ParentComponent,
} from "solid-js"
import makeDocumentProjection from "../src/makeDocumentProjection.js"
import { RepoContext } from "../src/context.js"

describe("makeDocumentProjection", () => {
  async function setup() {
    const repo = new Repo()

    const create = () =>
      repo.create<ExampleDoc>({
        key: "value",
        array: [1, 2, 3],
        hellos: [{ hello: "world" }, { hello: "hedgehog" }],
        projects: [
          { title: "one", items: [{ title: "go shopping" }] },
          { title: "two", items: [] },
        ],
      })

    const handle = await create()
    const wrapper: ParentComponent = props => {
      return (
        <RepoContext.Provider value={repo}>
          {props.children}
        </RepoContext.Provider>
      )
    }

    return {
      repo,
      handle,
      wrapper,
      create,
    }
  }

  it("should notify on a property change", async () => {
    const { handle } = await setup()
    const { result: doc, owner } = renderHook(
      makeDocumentProjection as (handle: DocHandle<ExampleDoc>) => ExampleDoc,
      {
        initialProps: [handle],
      }
    )

    const done = testEffect(done => {
      createEffect((run: number = 0) => {
        if (run == 0) {
          expect(doc.key).toBe("value")
          handle.change(doc => (doc.key = "hello world!"))
        } else if (run == 1) {
          expect(doc.key).toBe("hello world!")
          handle.change(doc => (doc.key = "friday night!"))
        } else if (run == 2) {
          expect(doc.key).toBe("friday night!")
          done()
        }
        return run + 1
      })
    }, owner!)
    return done
  })

  it("should not apply patches multiple times just because there are multiple projections of the same handle", async () => {
    const { handle } = await setup()
    const { result: one, owner: owner1 } = renderHook(
      makeDocumentProjection as (handle: DocHandle<ExampleDoc>) => ExampleDoc,
      {
        initialProps: [handle],
      }
    )
    const { result: two, owner: owner2 } = renderHook(
      makeDocumentProjection as (handle: DocHandle<ExampleDoc>) => ExampleDoc,
      {
        initialProps: [handle],
      }
    )

    const done2 = testEffect(done => {
      createEffect((run: number = 0) => {
        if (run == 0) {
          expect(two.array).toEqual([1, 2, 3])
        } else if (run == 1) {
          expect(two.array).toEqual([1, 2, 3, 4])
        } else if (run == 2) {
          expect(two.array).toEqual([1, 2, 3, 4, 5])
          done()
        }
        return run + 1
      })
    }, owner2!)

    const done1 = testEffect(done => {
      createEffect((run: number = 0) => {
        if (run == 0) {
          expect(one.array).toEqual([1, 2, 3])
          handle.change(doc => doc.array.push(4))
        } else if (run == 1) {
          expect(one.array).toEqual([1, 2, 3, 4])
          handle.change(doc => doc.array.push(5))
        } else if (run == 2) {
          expect(one.array).toEqual([1, 2, 3, 4, 5])
          done()
        }
        return run + 1
      })
    }, owner1!)

    return Promise.allSettled([done1, done2])
  })

  it("should notify on a deep property change", async () => {
    const { handle } = await setup()
    return createRoot(() => {
      const doc = makeDocumentProjection<ExampleDoc>(handle)
      return testEffect(done => {
        createEffect((run: number = 0) => {
          if (run == 0) {
            expect(doc.projects[0].title).toBe("one")
            handle.change(doc => (doc.projects[0].title = "hello world!"))
          } else if (run == 1) {
            expect(doc.projects[0].title).toBe("hello world!")
            handle.change(doc => (doc.projects[0].title = "friday night!"))
          } else if (run == 2) {
            expect(doc.projects[0].title).toBe("friday night!")
            done()
          }
          return run + 1
        })
      })
    })
  })

  it("should not clean up when it should not clean up", async () => {
    const { handle } = await setup()

    return createRoot(() => {
      const [one, clean1] = createRoot(c => [makeDocumentProjection(handle), c])
      const [two, clean2] = createRoot(c => [makeDocumentProjection(handle), c])
      const [three, clean3] = createRoot(c => [
        makeDocumentProjection(handle),
        c,
      ])
      const [signal, setSignal] = createSignal(0)
      return testEffect(done => {
        createEffect((run: number = 0) => {
          signal()
          expect(one.projects[0].title).not.toBeUndefined()
          expect(two.projects[0].title).not.toBeUndefined()
          expect(three.projects[0].title).not.toBeUndefined()

          if (run == 0) {
            // immediately clean up the first projection. updates should
            // carry on because there is still another reference
            clean1()
            expect(one.projects[0].title).toBe("one")
            expect(two.projects[0].title).toBe("one")
            expect(three.projects[0].title).toBe("one")
            handle.change(doc => (doc.projects[0].title = "hello world!"))
          } else if (run == 1) {
            // clean up another projection. updates should carry on
            // because there is still one left
            clean3()
            expect(one.projects[0].title).toBe("hello world!")
            expect(two.projects[0].title).toBe("hello world!")
            expect(three.projects[0].title).toBe("hello world!")
            setSignal(1)
          } else if (run == 2) {
            // now all the stores are cleaned up so further updates
            // should not show in the store
            clean2()
            setSignal(2)
          } else if (run == 3) {
            handle.change(doc => (doc.projects[0].title = "friday night!"))
            // force the test to run again
            setSignal(3)
          } else if (run == 4) {
            expect(one.projects[0].title).toBe("hello world!")
            expect(two.projects[0].title).toBe("hello world!")
            expect(three.projects[0].title).toBe("hello world!")
            done()
          }
          return run + 1
        })
      })
    })
  })

  it("should not notify on properties nobody cares about", async () => {
    const { handle } = await setup()
    let fn = vi.fn()

    const { result: doc, owner } = renderHook(
      makeDocumentProjection as (handle: DocHandle<ExampleDoc>) => ExampleDoc,
      {
        initialProps: [handle],
      }
    )
    testEffect(() => {
      createEffect(() => {
        fn(doc?.projects[1].title)
      })
    })
    const arrayDotThree = testEffect(done => {
      createEffect((run: number = 0) => {
        if (run == 0) {
          expect(doc.array[3]).toBeUndefined()

          handle.change(doc => (doc.array[2] = 22))

          handle.change(doc => (doc.key = "hello world!"))
          handle.change(doc => (doc.array[1] = 11))
          handle.change(doc => (doc.array[3] = 145))
        } else if (run == 1) {
          expect(doc?.array[3]).toBe(145)
          handle.change(doc => (doc.projects[0].title = "hello world!"))
          handle.change(
            doc => (doc.projects[0].items[0].title = "hello world!")
          )
          handle.change(doc => (doc.array[3] = 147))
        } else if (run == 2) {
          expect(doc?.array[3]).toBe(147)
          done()
        }
        return run + 1
      })
    }, owner!)
    const projectZeroItemZeroTitle = testEffect(done => {
      createEffect((run: number = 0) => {
        if (run == 0) {
          expect(doc?.projects[0].items[0].title).toBe("hello world!")
          done()
        }
        return run + 1
      })
    }, owner!)

    expect(fn).toHaveBeenCalledOnce()
    expect(fn).toHaveBeenCalledWith("two")

    return Promise.all([arrayDotThree, projectZeroItemZeroTitle])
  })

  it("should remain reactive on an mount, unmount, and then remount of the same doc handle", async () => {
    const { handle } = await setup()

    for (let i = 0; i < 2; ++i) {
      const [doc, clean] = createRoot(c => [makeDocumentProjection(handle), c])
      const lastRun = await testEffect<number>(done => {
        createEffect((run: number = 0) => {
          if (run == 0) {
            expect(doc.key).toBe("value")
            handle.change(doc => (doc.key = "hello world!"))
          } else if (run == 1) {
            expect(doc.key).toBe("hello world!")
            handle.change(doc => (doc.key = "friday night!"))
          } else if (run == 2) {
            expect(doc.key).toBe("friday night!")
            handle.change(doc => (doc.key = "value"))
            done(run)
          }
          return run + 1
        })
      })
      expect(lastRun).toBe(2)
      clean()
    }
  })

  it("should not share state between projections of a handle and its clone", async () => {
    const { repo, handle } = await setup()
    const clone = await repo.clone(handle)
    createRoot(dispose => {
      const original = makeDocumentProjection(handle)
      const cloned = makeDocumentProjection(clone)
      expect(cloned).toEqual(handle.doc())

      clone.change(doc => doc.array.push(4))
      expect(cloned.array).toEqual([1, 2, 3, 4])
      expect(original).toEqual(handle.doc())
      dispose()
    })
  })

  it("should show the document as it is on a remount", async () => {
    const { handle } = await setup()
    for (let i = 0; i < 2; ++i) {
      createRoot(dispose => {
        expect(makeDocumentProjection(handle)).toEqual(handle.doc())
        dispose()
      })
    }
  })

  it("should not share state between projections of a handle and its sub-handle", async () => {
    const { handle } = await setup()
    createRoot(dispose => {
      const patches: unknown[] = []
      const root = makeDocumentProjection(handle)
      const project = makeDocumentProjection(handle.sub("projects", 0))
      handle.on("change", payload => patches.push(...payload.patches))

      handle.change(doc => {
        doc.projects[0].items = [{ title: "go home" }]
      })
      expect(root).toEqual(handle.doc())
      expect(project).toEqual(handle.doc()?.projects[0])
      expect(patches[0]).toMatchObject({ action: "put", value: [] })
      dispose()
    })
  })

  it("should project a sub-handle of a list", async () => {
    const { handle } = await setup()
    createRoot(dispose => {
      const array = makeDocumentProjection(handle.sub("array"))
      handle.change(doc => doc.array.push(4))
      expect(array).toEqual([1, 2, 3, 4])
      dispose()
    })
  })

  it("should not write to earlier values of the document after a sub-handle's value is replaced", async () => {
    const { handle } = await setup()
    createRoot(dispose => {
      const project = makeDocumentProjection(handle.sub("projects", 0))
      handle.change(doc => {
        doc.projects[0] = { title: "new", items: [{ title: "go home" }] }
      })
      const before = handle.doc()
      handle.change(doc => doc.projects[0].items.push({ title: "sleep" }))
      expect(before?.projects[0].items).toHaveLength(1)
      expect(project).toEqual(handle.doc()?.projects[0])
      dispose()
    })
  })

  it("should notify on deleted keys and apply the patches after them", async () => {
    const { repo } = await setup()
    const handle = await repo.create<{ a?: string; b: number[] }>({
      a: "here",
      b: [1],
    })
    const seen: unknown[] = []
    const [doc, dispose] = createRoot(dispose => {
      const doc = makeDocumentProjection(handle)
      createRenderEffect(() => seen.push(doc.a))
      return [doc, dispose]
    })

    handle.change(d => {
      delete d.a
      d.b.push(2)
    })
    expect(doc).toEqual({ b: [1, 2] })
    expect(seen).toEqual(["here", undefined])
    dispose()
  })

  it("should notify on incremented counters and apply the patches after them", async () => {
    const { repo } = await setup()
    const handle = await repo.create({ clicks: new Counter(1), total: 0 })
    const seen: number[] = []
    const [doc, dispose] = createRoot(dispose => {
      const doc = makeDocumentProjection(handle)
      createRenderEffect(() => seen.push(doc.clicks.value))
      return [doc, dispose]
    })

    handle.change(d => {
      d.clicks.increment(2)
      d.total = 1
    })
    expect(doc.total).toBe(1)
    expect(seen).toEqual([1, 3])
    dispose()
  })
})

interface ExampleDoc {
  key: string
  array: number[]
  hellos: { hello: string }[]
  projects: {
    title: string
    items: { title: string; complete?: number }[]
  }[]
}
