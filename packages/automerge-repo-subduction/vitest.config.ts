import { defineConfig } from "vitest/config"

export default defineConfig({
  test: {
    name: "repo-subduction",
    environment: "node",
    include: ["test/**/*.test.ts"],
    setupFiles: ["test/setup.ts"],
    // Exposes globalThis.gc, which the memory profile harness needs.
    execArgv: ["--expose-gc"],
  },
})
