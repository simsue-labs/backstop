import { defineConfig } from "vitest/config";

export default defineConfig({
  // GitHub Pages serves the app from https://simsue-labs.github.io/backstop/
  base: "/backstop/",
  server: { host: "127.0.0.1", port: 5173 },
  build: { outDir: "dist", target: "es2022" },
  define: { global: "globalThis" },
  test: {
    // @pm-amm/sdk re-exports the CommonJS @anchor-lang/core; let Vite transform
    // both so named imports resolve inside the test runner.
    server: { deps: { inline: ["@pm-amm/sdk", "@anchor-lang/core"] } },
  },
});
