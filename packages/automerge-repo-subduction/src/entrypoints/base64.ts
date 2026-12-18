export * from "../index.js"

// Initializes Subduction's WASM synchronously from the inlined base64 binary
// with no top-level await, avoiding the SharedWorker initial `connect` race.
// Note that our lint config restricts non-slim imports here, which we disable.
//
// eslint-disable-next-line no-restricted-imports
import "@automerge/subduction/base64"
