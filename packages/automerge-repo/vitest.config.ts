import { configDefaults, defineConfig, mergeConfig } from "vitest/config"
import { sharedConfig } from "../../vitest.config.ts"

export default mergeConfig(
  sharedConfig,
  defineConfig({
    test: {
      exclude: [
        ...configDefaults.exclude,
        "test/sedimentree/**",
        "test/sedimentree-automerge/**",
      ],
    },
  })
)
