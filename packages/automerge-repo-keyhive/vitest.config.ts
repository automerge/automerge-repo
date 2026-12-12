import { defineConfig } from "vitest/config"

export default defineConfig({
  test: {
    name: "repo-keyhive",
    environment: "node",
    include: ["test/**/*.test.ts"],
  },
})
