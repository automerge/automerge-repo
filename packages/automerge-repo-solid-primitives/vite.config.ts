import { defineConfig } from "vitest/config"
import solid from "vite-plugin-solid"
import { isAbsolute, resolve } from "path"
import dts from "vite-plugin-dts"
import wasm from "vite-plugin-wasm"
import { visualizer } from "rollup-plugin-visualizer"

export default defineConfig({
  plugins: [
    solid(),
    wasm(),
    dts({
      insertTypesEntry: true,
      tsconfigPath: "./tsconfig.build.json",
    }),
    process.env.VISUALIZE && visualizer(),
  ],
  build: {
    minify: false,
    sourcemap: true,
    lib: {
      entry: resolve(import.meta.dirname, "src/index.ts"),
      formats: ["es"],
      fileName: "index",
    },
    target: "esnext",
    rollupOptions: {
      // Bundle this package's own source and nothing else.
      external: (id: string) =>
        !id.startsWith("\0") && !id.startsWith(".") && !isAbsolute(id),
    },
  },
  resolve: {
    conditions: ["solid", "browser", "module", "import"],
    mainFields: ["browser", "module", "main"],
  },
  worker: {
    plugins: () => [wasm()],
  },
})
