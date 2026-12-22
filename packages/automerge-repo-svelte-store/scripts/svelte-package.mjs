// Runs svelte-package, or skips it on a Node version that svelte-package
// does not support. The supported range is svelte-package's `engines.node`.
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { pathToFileURL } from "node:url"

const [major, minor] = process.versions.node.split(".").map(Number)
const supported =
  (major === 24 && minor >= 22) || (major === 26 && minor >= 9) || major > 26

if (!supported) {
  console.log(
    `svelte-store: skipping svelte-package, which needs Node ^24.22.0 || >=26.9.0 (running ${process.versions.node}). dist is not rebuilt.`
  )
  process.exit(0)
}

// The CLI reads its options from process.argv, so the arguments pass through.
const require = createRequire(import.meta.url)
const manifest = require.resolve("@sveltejs/package/package.json")
const { bin } = JSON.parse(readFileSync(manifest, "utf8"))
await import(pathToFileURL(join(dirname(manifest), bin["svelte-package"])).href)
