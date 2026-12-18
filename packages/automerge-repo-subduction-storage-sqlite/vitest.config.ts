import { defineConfig } from "vitest/config"

export default defineConfig({
  test: {
    name: "repo-subduction-storage-sqlite",
    environment: "node",
    include: ["test/**/*.test.ts"],
  },
})
