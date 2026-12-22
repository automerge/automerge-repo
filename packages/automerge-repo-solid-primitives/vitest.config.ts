import { defineConfig, mergeConfig } from "vitest/config"
import { sharedConfig } from "../../vitest.config.ts"
import solid from "vite-plugin-solid"

export default mergeConfig(
  sharedConfig,
  defineConfig({
    plugins: [solid()],
    test: {
      // environment inherited from the root config (happy-dom)
      // Naming jest-dom here stops vite-plugin-solid from adding its `vitest`
      // entry, which imports a second copy of vitest when run from the root.
      setupFiles: ["@testing-library/jest-dom"],
      deps: {
        optimizer: {
          client: {
            enabled: true,
          },
        },
      },
      server: {
        deps: {
          inline: [/solid-js/],
        },
      },
    },
  })
)
