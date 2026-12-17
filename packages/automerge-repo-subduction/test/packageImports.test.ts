import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { fileURLToPath } from "node:url"
import { describe, it } from "vitest"

const run = promisify(execFile)
const cwd = fileURLToPath(new URL("../", import.meta.url))

// Test the built package exports in fresh processes, not Vitest's initialized
// runtimes or source aliases. The resolver also catches unwanted imports that
// happen not to initialize WASM in their current implementation.
describe("lightweight package entrypoints", () => {
  it("exposes the plain contract through Repo", async () => {
    const script = `
      import { strict as assert } from 'node:assert'
      const contract = await import('@automerge/automerge-repo/sedimentree')
      assert.equal(typeof contract.sedimentreeId, 'function')
    `
    await run(process.execPath, ["--input-type=module", "--eval", script], {
      cwd,
    })
  })

  it.each([
    ["@automerge/automerge-repo/sedimentree", "sedimentreeId", []],
    [
      "@automerge/automerge-repo/sedimentree/automerge",
      "extractRecords",
      ["@automerge/automerge/slim"],
    ],
    [
      "@automerge/automerge-repo-subduction/slim",
      "SubductionBackend",
      ["@automerge/subduction/slim"],
    ],
    [
      "@automerge/automerge-repo-subduction/helpers/DummySubductionStorageAdapter.js",
      "DummySubductionStorageAdapter",
      [],
    ],
  ] as const)(
    "imports %s without orchestration or WASM initialization",
    async (specifier, exported, allowed) => {
      const loader = String.raw`
      export async function resolve(specifier, context, nextResolve) {
        if (specifier === '@automerge/automerge-repo' ||
            specifier === '@automerge/automerge-repo/slim' ||
            (/^@automerge\/(automerge|subduction)(\/|$)/.test(specifier) &&
             !${JSON.stringify(allowed)}.includes(specifier))) {
          throw new Error('Unexpected runtime import: ' + specifier)
        }
        const result = await nextResolve(specifier, context)
        if (/\/automerge-repo\/dist\/(?!sedimentree\/)/.test(new URL(result.url).pathname)) {
          throw new Error('Unexpected Repo orchestration import: ' + result.url)
        }
        return result
      }
    `
      const loaderUrl = `data:text/javascript,${encodeURIComponent(loader)}`
      const script = `
      import { strict as assert } from 'node:assert'
      import { register } from 'node:module'
      register(${JSON.stringify(loaderUrl)}, import.meta.url)
      const forbidden = new Set(['Module', 'Instance', 'instantiate', 'instantiateStreaming', 'compile', 'compileStreaming'])
      globalThis.WebAssembly = new Proxy(globalThis.WebAssembly, {
        get(target, name) {
          if (forbidden.has(name)) return function () { throw new Error('Unexpected WASM initialization: ' + name) }
          return Reflect.get(target, name)
        }
      })
      const api = await import(${JSON.stringify(specifier)})
      assert.equal(typeof api[${JSON.stringify(exported)}], 'function')
    `
      await run(process.execPath, ["--input-type=module", "--eval", script], {
        cwd,
      })
    }
  )

  it("initializes Subduction WASM from the default fullfat entrypoint", async () => {
    const script = `
      import { strict as assert } from 'node:assert'
      import * as api from '@automerge/automerge-repo-subduction'
      import * as slim from '@automerge/automerge-repo-subduction/slim'
      import { DummySubductionStorageAdapter } from '@automerge/automerge-repo-subduction/helpers/DummySubductionStorageAdapter.js'

      for (const name of Object.keys(api)) assert.ok(name in slim, name)
      assert.equal(typeof slim.initializeWasm, 'function')
      assert.equal(typeof slim.initializeBase64Wasm, 'function')
      assert.equal(typeof slim.Subduction.createMemorySigner, 'function')
      assert.equal(typeof api.MemoryStorageAdapter, 'function')
      assert.equal(api.MemoryStorageAdapter, slim.MemoryStorageAdapter)

      const backend = new api.SubductionBackend()
      try {
        assert.match(backend.peerId, /^[0-9a-f]{64}$/)
      } finally {
        await backend.close()
      }
      const explicit = new api.SubductionBackend({
        storage: new DummySubductionStorageAdapter(),
      })
      try {
        assert.match(explicit.peerId, /^[0-9a-f]{64}$/)
      } finally {
        await explicit.close()
      }
    `
    await run(process.execPath, ["--input-type=module", "--eval", script], {
      cwd,
    })
  })

  it("initializes Subduction WASM synchronously from the base64 entrypoint", async () => {
    const script = `
      import { strict as assert } from 'node:assert'
      import * as base64 from '@automerge/automerge-repo-subduction/base64'
      import * as slim from '@automerge/automerge-repo-subduction/slim'

      for (const name of Object.keys(base64)) assert.ok(name in slim, name)
      assert.equal(slim.Subduction.isInitialized(), true)

      const backend = new base64.SubductionBackend()
      try {
        assert.match(backend.peerId, /^[0-9a-f]{64}$/)
      } finally {
        await backend.close()
      }
    `
    await run(process.execPath, ["--input-type=module", "--eval", script], {
      cwd,
    })
  })

  it("initializes Subduction WASM via slim initializeWasm and initializeBase64Wasm", async () => {
    const wasmBytesScript = `
      import { strict as assert } from 'node:assert'
      import { readFileSync } from 'node:fs'
      import { fileURLToPath } from 'node:url'
      import {
        SubductionBackend,
        initializeWasm,
      } from '@automerge/automerge-repo-subduction/slim'
      import { DummySubductionStorageAdapter } from '@automerge/automerge-repo-subduction/helpers/DummySubductionStorageAdapter.js'

      const wasmPath = fileURLToPath(import.meta.resolve('@automerge/subduction/wasm'))
      await initializeWasm(readFileSync(wasmPath))
      const backend = new SubductionBackend({
        storage: new DummySubductionStorageAdapter(),
      })
      try {
        assert.match(backend.peerId, /^[0-9a-f]{64}$/)
      } finally {
        await backend.close()
      }
    `
    await run(
      process.execPath,
      ["--input-type=module", "--eval", wasmBytesScript],
      { cwd }
    )

    const base64Script = `
      import { strict as assert } from 'node:assert'
      import {
        SubductionBackend,
        initializeBase64Wasm,
      } from '@automerge/automerge-repo-subduction/slim'
      import { DummySubductionStorageAdapter } from '@automerge/automerge-repo-subduction/helpers/DummySubductionStorageAdapter.js'
      import { wasmBase64 } from '@automerge/subduction/wasm-base64'

      await initializeBase64Wasm(wasmBase64)
      const backend = new SubductionBackend({
        storage: new DummySubductionStorageAdapter(),
      })
      try {
        assert.match(backend.peerId, /^[0-9a-f]{64}$/)
      } finally {
        await backend.close()
      }
    `
    await run(
      process.execPath,
      ["--input-type=module", "--eval", base64Script],
      { cwd }
    )
  })

  it("throws a clear error when constructing SubductionBackend before initializing WASM", async () => {
    const script = `
      import { strict as assert } from 'node:assert'
      import { SubductionBackend } from '@automerge/automerge-repo-subduction/slim'

      assert.throws(
        () => new SubductionBackend(),
        /Subduction WASM is not initialized/
      )
      assert.throws(
        () => new SubductionBackend({
          signer: {
            verifyingKey: () => new Uint8Array(32),
            sign: () => new Uint8Array(64),
          },
        }),
        /Subduction WASM is not initialized/
      )
    `
    await run(process.execPath, ["--input-type=module", "--eval", script], {
      cwd,
    })
  })
})
