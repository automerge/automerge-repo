import * as Subduction from "@automerge/subduction/slim"

export * from "../index.js"
// The Subduction API SubductionBackend uses, so apps share its version and WASM instance.
export { Subduction }

type InitSync = (input: {
  module: BufferSource | WebAssembly.Module
}) => unknown

export type SubductionWasmInput =
  | BufferSource
  | WebAssembly.Module
  | Response
  | Request
  | URL
  | string
  | Promise<BufferSource | WebAssembly.Module | Response>

/**
 * Initialize Subduction's WASM module when using the `/slim` entrypoint.
 *
 * Call this before constructing a `SubductionBackend` or using `Subduction`.
 * Accepts raw WASM bytes, a compiled `WebAssembly.Module`, a `Response`, a
 * `Request`, a `URL`, or a URL string to `fetch()`.
 */
export async function initializeWasm(wasm: SubductionWasmInput): Promise<void> {
  const initSync = (Subduction as { initSync?: InitSync }).initSync
  if (typeof initSync !== "function") {
    throw new Error("@automerge/subduction/slim does not export initSync")
  }
  const input = await wasm
  let module: WebAssembly.Module
  if (input instanceof WebAssembly.Module) {
    module = input
  } else if (
    typeof input === "string" ||
    input instanceof URL ||
    isRequest(input)
  ) {
    module = await compileResponse(await fetch(input))
  } else if (isResponse(input)) {
    module = await compileResponse(input)
  } else {
    module = await WebAssembly.compile(input)
  }
  initSync({ module })
}

function isRequest(value: unknown): value is Request {
  return typeof Request === "function" && value instanceof Request
}

function isResponse(value: unknown): value is Response {
  return typeof Response === "function" && value instanceof Response
}

/**
 * Initialize Subduction's WASM module from a base64-encoded `.wasm` binary.
 */
export function initializeBase64Wasm(wasmBase64: string): Promise<void> {
  return initializeWasm(Uint8Array.from(atob(wasmBase64), c => c.charCodeAt(0)))
}

async function compileResponse(
  response: Response
): Promise<WebAssembly.Module> {
  if (!response.ok) {
    throw new Error(
      `Failed to fetch Subduction WASM: ${response.status} ${response.statusText}`
    )
  }
  const contentType = response.headers
    .get("Content-Type")
    ?.split(";")[0]
    ?.trim()
  if (
    typeof WebAssembly.compileStreaming === "function" &&
    contentType === "application/wasm"
  ) {
    return await WebAssembly.compileStreaming(response)
  }
  return await WebAssembly.compile(await response.arrayBuffer())
}
