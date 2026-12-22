import { configDefaults, defineConfig, mergeConfig } from "vitest/config"
import { sharedConfig } from "../../vitest.config.ts"

export default mergeConfig(
  sharedConfig,
  defineConfig({
    test: {
      projects: [
        {
          extends: true,
          test: {
            name: "core",
            exclude: [
              ...configDefaults.exclude,
              "test/sedimentree/**",
              "test/sedimentree-automerge/**",
            ],
          },
        },
        {
          extends: true,
          test: {
            name: "sedimentree",
            environment: "node",
            include: ["test/sedimentree/**/*.test.ts"],
          },
        },
        {
          extends: true,
          test: {
            name: "sedimentree-automerge",
            environment: "node",
            include: ["test/sedimentree-automerge/**/*.test.ts"],
          },
        },
      ],
    },
  })
)
