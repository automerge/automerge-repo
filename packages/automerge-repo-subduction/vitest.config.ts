import { defineConfig } from "vitest/config"

export default defineConfig({
  test: {
    name: "repo-subduction",
    environment: "node",
    include: ["test/**/*.test.ts"],
    setupFiles: ["test/setup.ts"],
    // Lets GC-dependent tests run instead of skipping.
    execArgv: ["--expose-gc"],
  },
})
