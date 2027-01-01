// Runs the tests shuffled and repeated to surface flaky ones. Extra arguments
// pass through to vitest; a default applies only when that option is not
// given, because vitest rejects an option passed twice.
import { spawnSync } from "node:child_process"

const args = process.argv.slice(2)
const has = (option: string) =>
  args.some(arg => arg === option || arg.startsWith(`${option}=`))

const defaults = [
  ...(has("--sequence.shuffle") ? [] : ["--sequence.shuffle"]),
  ...(has("--repeats") ? [] : ["--repeats", "10"]),
  ...(has("--reporter") ? [] : ["--reporter", "dot"]),
]

const result = spawnSync(
  "pnpm",
  ["exec", "vitest", "run", ...defaults, ...args],
  { stdio: "inherit" }
)
process.exit(result.status ?? 1)
