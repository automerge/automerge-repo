import { defineConfig } from "vitest/config"
import path from "path"

const rootConfig = defineConfig({
  test: {
    projects: [
      "packages/*",
      {
        extends: true,
        test: {
          name: "repo-sedimentree",
          environment: "node",
          include: ["packages/automerge-repo/test/sedimentree/**/*.test.ts"],
        },
      },
      {
        extends: true,
        test: {
          name: "repo-sedimentree-automerge",
          environment: "node",
          include: [
            "packages/automerge-repo/test/sedimentree-automerge/**/*.test.ts",
          ],
        },
      },
    ],
    globals: true,
    setupFiles: [path.join(import.meta.dirname, "./testSetup.ts")],

    // This should _not_ be jsdom, because the jsdom polyfill breaks various
    // instanceof tests when going back and forth from wasm-bindgen
    environment: "happy-dom",

    // Expose globalThis.gc to test workers so GC-dependent tests can opt in.
    // Vitest 4 reads `test.execArgv` per project (cli-api: project.config.execArgv);
    // poolOptions on its own doesn't reach project workers under `projects`.
    execArgv: ["--expose-gc"],

    coverage: {
      provider: "v8",
      reporter: ["lcov", "text", "html"],
      skipFull: true,
      exclude: ["**/coverage", "docs/**/*", "**/test/**/*"],
    },
  },
})

// Package configs merge this instead of the default export, so they don't
// inherit `projects`, whose paths only resolve from the repo root.
export const sharedConfig = defineConfig({
  test: { ...rootConfig.test, projects: undefined },
})

export default rootConfig
