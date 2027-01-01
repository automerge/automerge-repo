import { describe, it, expect, beforeEach } from "vitest"
import { Repo } from "../../../src/Repo.js"
import type { DocHandle } from "../../../src/types/DocHandle.js"

type TestDoc = {
  content: string
  doc: { title: string }
  items: Array<{ text: string }>
  todos: Array<{ id: string; title: string; done: boolean }>
  users: Array<{ id: string; name: string }>
  item: { title: string; count: number; done?: boolean }
  count: number
  title: string
}

describe("RefContext", () => {
  let repo: Repo
  let handle: DocHandle<TestDoc>

  beforeEach(async () => {
    repo = new Repo()
    handle = await repo.create<TestDoc>()
  })

  describe("splice", () => {
    it("should splice text using MutableText", async () => {
      await handle.change(d => {
        d.content = "hello world"
      })

      const textRef = handle.sub("content")

      await textRef.change(text => {
        text.splice(0, 5, "goodbye")
      })

      expect(textRef.doc()).toBe("goodbye world")
    })

    it("should work with nested paths", async () => {
      await handle.change(d => {
        d.doc = { title: "hello" }
      })

      const titleRef = handle.sub("doc", "title")

      await titleRef.change(text => {
        text.splice(0, 0, "say ")
      })

      expect(titleRef.doc()).toBe("say hello")
    })

    it("should work with array paths", async () => {
      await handle.change(d => {
        d.items = [{ text: "first" }]
      })

      const itemRef = handle.sub("items", 0, "text")

      await itemRef.change(text => {
        text.splice(5, 0, " item")
      })

      expect(itemRef.doc()).toBe("first item")
    })
  })

  describe("updateText", () => {
    it("should update entire text using MutableText", async () => {
      await handle.change(d => {
        d.content = "hello"
      })

      const textRef = handle.sub("content")

      await textRef.change(text => {
        text.updateText("goodbye")
      })

      expect(textRef.doc()).toBe("goodbye")
    })

    it("should work with nested paths", async () => {
      await handle.change(d => {
        d.doc = { title: "old title" }
      })

      const titleRef = handle.sub("doc", "title")

      await titleRef.change(text => {
        text.updateText("new title")
      })

      expect(titleRef.doc()).toBe("new title")
    })
  })

  describe("MutableText with stable refs", () => {
    it("should work with match pattern refs", async () => {
      await handle.change(d => {
        d.todos = [
          { id: "a", title: "first", done: false },
          { id: "b", title: "second", done: false },
        ]
      })

      // Get stable ref using match pattern to find by id
      const titleRef = handle.sub("todos", { id: "a" }, "title")

      // Swap first two elements by inserting second at index 0 and deleting old second
      await handle.change((d: any) => {
        d.todos.insertAt(0, { id: "c", title: "third", done: false })
        d.todos.deleteAt(2) // Delete old second (now at index 2)
      })

      // Match pattern finds the item with id "a" (now at index 1)
      await titleRef.change(text => {
        text.updateText("updated first")
      })

      const todos = handle.doc()?.todos
      expect(todos[1].title).toBe("updated first")
      expect(todos[0].title).toBe("third")
    })

    it("should work with where clause refs", async () => {
      await handle.change(d => {
        d.users = [
          { id: "user1", name: "Alice" },
          { id: "user2", name: "Bob" },
        ]
      })

      const aliceRef = handle.sub("users", { id: "user1" }, "name")

      await aliceRef.change(name => {
        name.updateText("Alice Smith")
      })

      const users = handle.doc()?.users
      expect(users[0].name).toBe("Alice Smith")
    })
  })

  describe("regular mutation without MutableText", () => {
    it("should allow regular mutation for objects", async () => {
      await handle.change(d => {
        d.item = { title: "test", count: 0 }
      })

      const itemRef = handle.sub("item")

      await itemRef.change(item => {
        item.count++
        item.done = true
      })

      const item = handle.doc()?.item
      expect(item.count).toBe(1)
      expect(item.done).toBe(true)
    })

    it("should allow returning new value for primitives", async () => {
      await handle.change(d => {
        d.count = 5
      })

      const countRef = handle.sub("count")

      await countRef.change(count => {
        return count + 1
      })

      expect(handle.doc()?.count).toBe(6)
    })

    it("should pass plain string for non-Automerge text strings", async () => {
      await handle.change(d => {
        d.title = "hello"
      })

      const titleRef = handle.sub("title")

      await titleRef.change(title => {
        // Should receive MutableText which has splice method
        expect(typeof title.splice).toBe("function")
        expect(typeof title.updateText).toBe("function")
      })
    })
  })

  describe("string methods via Proxy forwarding", () => {
    it("should support toUpperCase()", async () => {
      await handle.change(d => {
        d.content = "hello world"
      })

      const textRef = handle.sub("content")

      await textRef.change(text => {
        return text.toUpperCase()
      })

      expect(textRef.doc()).toBe("HELLO WORLD")
    })

    it("should support toLowerCase()", async () => {
      await handle.change(d => {
        d.content = "HELLO WORLD"
      })

      const textRef = handle.sub("content")

      await textRef.change(text => {
        return text.toLowerCase()
      })

      expect(textRef.doc()).toBe("hello world")
    })

    it("should support slice()", async () => {
      await handle.change(d => {
        d.content = "hello world"
      })

      const textRef = handle.sub("content")

      await textRef.change(text => {
        return text.slice(0, 5)
      })

      expect(textRef.doc()).toBe("hello")
    })

    it("should support trim()", async () => {
      await handle.change(d => {
        d.content = "  hello  "
      })

      const textRef = handle.sub("content")

      await textRef.change(text => {
        return text.trim()
      })

      expect(textRef.doc()).toBe("hello")
    })

    it("should support length property", async () => {
      await handle.change(d => {
        d.content = "hello"
      })

      const textRef = handle.sub("content")

      await textRef.change(text => {
        expect(text.length).toBe(5)
      })
    })

    it("should support charAt()", async () => {
      await handle.change(d => {
        d.content = "hello"
      })

      const textRef = handle.sub("content")

      await textRef.change(text => {
        expect(text.charAt(0)).toBe("h")
        expect(text.charAt(4)).toBe("o")
      })
    })

    it("should support index access", async () => {
      await handle.change(d => {
        d.content = "hello"
      })

      const textRef = handle.sub("content")

      await textRef.change(text => {
        expect(text[0]).toBe("h")
        expect(text[4]).toBe("o")
      })
    })

    it("should support concat()", async () => {
      await handle.change(d => {
        d.content = "hello"
      })

      const textRef = handle.sub("content")

      await textRef.change(text => {
        return text.concat(" world")
      })

      expect(textRef.doc()).toBe("hello world")
    })

    it("should support replace()", async () => {
      await handle.change(d => {
        d.content = "hello world"
      })

      const textRef = handle.sub("content")

      await textRef.change(text => {
        return text.replace("world", "there")
      })

      expect(textRef.doc()).toBe("hello there")
    })

    it("should mix string methods with Automerge mutations", async () => {
      await handle.change(d => {
        d.content = "hello world"
      })

      const textRef = handle.sub("content")

      // First use a string method
      await textRef.change(text => {
        return text.toUpperCase()
      })

      expect(textRef.doc()).toBe("HELLO WORLD")

      // Then use Automerge splice
      await textRef.change(text => {
        text.splice(6, 5, "THERE")
      })

      expect(textRef.doc()).toBe("HELLO THERE")
    })
  })
})
