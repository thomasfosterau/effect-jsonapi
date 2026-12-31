import { fileURLToPath } from "node:url";
import { defineConfig } from "vite-plus";
import { pureCalls } from "../../scripts/pure-calls.ts";

/**
 * Input fingerprint for this package's cached tasks: auto tracking minus
 * node_modules bookkeeping churn, plus the library's own sources (the adapter
 * resolves the package to `src/`, so a change there must invalidate this
 * package's check and test runs) and the lockfile.
 */
const cacheInputs = [
  { auto: true },
  "!node_modules/**",
  { pattern: "!node_modules/**", base: "workspace" as const },
  { pattern: "src/**", base: "workspace" as const },
  { pattern: "pnpm-lock.yaml", base: "workspace" as const },
];

export default defineConfig({
  resolve: {
    // The library resolves to its source, as the root config's does.
    alias: [
      {
        find: /^@thomasfosterau\/effect-jsonapi$/,
        replacement: fileURLToPath(new URL("../../src/index.ts", import.meta.url)),
      },
      {
        find: /^@thomasfosterau\/effect-jsonapi\/(schema|[A-Z]\w*)$/,
        replacement: `${fileURLToPath(new URL("../../src/", import.meta.url))}$1.ts`,
      },
    ],
  },
  run: {
    tasks: {
      check: {
        command: "tsc -p tsconfig.json",
        cache: { input: cacheInputs, output: [] },
      },
      // JavaScript with `vp pack`, then per-module declarations with `tsc`,
      // which read the library's own.
      build: {
        command: "vp pack && tsc -p tsconfig.build.json",
        dependsOn: ["@thomasfosterau/effect-jsonapi#build"],
        cache: {
          input: [...cacheInputs, "!dist/**"],
          output: ["dist/**"],
        },
      },
      "test:unit": {
        command: "vp test run",
        cache: {
          env: ["VITEST_MAX_WORKERS", "NODE_OPTIONS"],
          input: cacheInputs,
          output: [],
        },
      },
    },
  },
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
  },
  // One ESM file per source module, as the library's own config has it.
  pack: {
    entry: ["src/*.ts"],
    format: "esm",
    platform: "neutral",
    dts: false,
    sourcemap: false,
    clean: true,
    fixedExtension: false,
    unbundle: true,
    plugins: [pureCalls()],
  },
});
