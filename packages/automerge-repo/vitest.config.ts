import { configDefaults, defineConfig, mergeConfig } from "vitest/config"
import rootConfig from "../../vitest.config.ts"

export default mergeConfig(
  rootConfig,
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
