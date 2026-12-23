import { fileURLToPath } from "node:url";
import { recommended } from "@effect/tsgo/oxlint-presets";
import effect from "@enfect/oxlint";
import { defineConfig } from "vite-plus";

// Auto tracking minus node_modules churn, with the lockfile back so a
// dependency upgrade still invalidates a cached task.
const cacheInputs = [
  { auto: true },
  "!node_modules/**",
  "!examples/**",
  { pattern: "!node_modules/**", base: "workspace" as const },
  { pattern: "pnpm-lock.yaml", base: "workspace" as const },
];

const workerOptions = process.env.VITEST_MAX_WORKERS
  ? { maxWorkers: Number(process.env.VITEST_MAX_WORKERS) }
  : {};

export default defineConfig({
  // Lint without fixes, so a type-aware autofix never lands unverified.
  staged: {
    "*.{js,mjs,ts,json,md,yml,yaml}": [
      "vp check --fix --no-lint",
      "vp check --no-fmt --no-error-on-unmatched-pattern",
    ],
  },
  fmt: {
    // CHANGELOG.md is written by Changesets; docs/api/ is docgen output;
    // test/openapi/ is test/openapi.test.ts's file snapshots.
    ignorePatterns: ["**/dist/**", "CHANGELOG.md", "docs/api/**", "test/openapi/**"],
    overrides: [
      {
        files: ["**/*.md"],
        options: {
          proseWrap: "never",
        },
      },
    ],
  },
  lint: {
    // test/emitted/ and test/floor/ resolve the package through `dist/` or a
    // scratch install, so they are checked by their own tasks.
    ignorePatterns: [
      "**/dist/**",
      "**/node_modules/**",
      "**/coverage/**",
      "test/emitted/**",
      "test/floor/**",
      // Workspace packages carry their own vite.config.ts and lint gates.
      "packages/**",
    ],
    extends: [recommended, effect.configs.recommended],
    // `typeCheck` is off: tsrs's type check reports the Effect language
    // service's warnings (tsconfig.base.json's `diagnosticSeverity`) as errors,
    // ignoring `ignoreEffectWarningsInTscExitCode`. `vp run check` stays the
    // type gate.
    options: { typeAware: true, typeCheck: false },
    plugins: ["eslint", "typescript", "unicorn", "oxc", "import", "promise", "vitest"],
    categories: {
      correctness: "error",
      suspicious: "error",
      perf: "error",
    },
    rules: {
      "eslint/no-unused-vars": [
        "warn",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
        },
      ],
      "eslint/prefer-const": "error",
      // Fires on every `as`, including the narrowings the conditional-type
      // machinery structurally requires.
      "effect/casting-awareness": "warn",
      // Never bind effect's `Record` module as `Record` (use `R`): it hides
      // the built-in from `no-unsafe-dictionary-type`.

      // ---- Staged rollout ------------------------------------------------
      // These sit at `warn` because existing code predates them. A new site
      // is a defect, not headroom: flip a rule back to `error` (delete its
      // line) when its count reaches zero.
      "effect/require-safety-comment-for-type-assertion": "warn",
      "typescript/no-unsafe-type-assertion": "warn",
      "typescript/no-unnecessary-type-parameters": "warn",
      "typescript/no-generated-empty-object-type": "warn",
      "effecttsgo/any-unknown-in-error-context": "warn",
      "effecttsgo/unsafe-effect-type-assertion": "warn",
      // Raised from the preset's `warn` so a new site fails the gate.
      "effecttsgo/multiple-effect-provide": "error",
      "effecttsgo/catch-conditional-refail-to-catch-if": "error",
      "effecttsgo/global-error-in-effect-failure": "error",
      "effecttsgo/schema-class-missing-brand": "error",
      "effecttsgo/unnecessary-typeof-type": "error",
      "effecttsgo/prefer-typed-schema-decoder": "error",
      "effecttsgo/schema-number": "error",
      "typescript/no-explicit-any": "error",
      // The HTTP surface this library is built on is `@stability unstable`.
      "effecttsgo/unstable-api-usage": "off",
      "typescript/no-empty-object-type": "off",
      "typescript/ban-ts-comment": "off",
      "unicorn/no-empty-file": "off",
      "vite-plus/prefer-vite-plus-imports": "error",

      // ---- `suspicious` / `perf` / plugin rules this library opts out of ----
      // Effect code builds its handlers, layers and schema transformations
      // as closures over their arguments; hoisting each one out of its
      // factory would scatter one definition across a module.
      "unicorn/consistent-function-scoping": "off",
      // The module-as-namespace convention (`Option`, `Schema`, `Query`, …)
      // and the generic `R` / `A` / `E` parameters mean names deliberately
      // recur in nested scopes.
      "eslint/no-shadow": "off",
      // `_tag` is Effect's discriminant and `_`-prefixed bindings are the
      // unused-on-purpose convention `no-unused-vars` above honours.
      "eslint/no-underscore-dangle": "off",
      // Conditional members are spread in (`...definedMember(…)`) so an
      // absent one stays absent under `exactOptionalPropertyTypes`; the
      // copies are small, immutable error and fixture objects.
      "oxc/no-map-spread": "off",
      // `Effect.catch(effect, f)` takes two arguments; the rule reads every
      // `.catch` as `Promise#catch`.
      "promise/valid-params": "off",
      // `expect(value, message)` is Vitest API (two args), and the suites
      // assert through named helpers and `@effect/vitest` runners.
      // Staged rollout: kept at "warn" site-wide; the `**/*.test.ts` override
      // below carries the same level until pre-existing suites comply.
      "vitest/valid-expect": "warn",
      "vitest/expect-expect": "warn",
      // Test titles are computed (`it(name, …)` in table-driven helpers).
      "vitest/valid-title": "off",
      // Many `toThrow()` assertions pin only that a sync decode throws; the
      // message is Effect's, not ours, and checking it would test Effect.
      "vitest/require-to-throw-message": "off",
      // Reports prose comments that mention `expect(` as commented-out tests.
      "vitest/no-commented-out-tests": "off",
      // `@effect/vitest`'s runners are test blocks too, and so is the `it` a
      // `layer(…)` block passes its body.
      "vitest/no-standalone-expect": [
        "error",
        {
          additionalTestBlockFunctions: [
            "it",
            "it.effect",
            "it.live",
            "it.layer",
            "it.effect.each",
            "it.live.each",
          ],
        },
      ],
    },
    overrides: [
      {
        files: ["scripts/verify-release-artifact.ts"],
        rules: {
          "effect/avoid-direct-json": "off",
          "effect/avoid-native-fetch": "off",
          "effect/avoid-native-object-helpers": "off",
          "effect/avoid-node-imports": "off",
          "effect/avoid-process-env": "off",
          "effect/avoid-sync-fs": "off",
          "effect/avoid-try-catch": "off",
          "effect/avoid-untagged-errors": "off",
          "effect/casting-awareness": "off",
          "effect/imperative-loops": "off",
          "effect/no-length-comparison": "off",
          "effect/no-runtime-typeof": "off",
          "effect/no-unsafe-dictionary-type": "off",
          "effect/prefer-arr-match": "off",
          "effect/prefer-effect-is": "off",
          "effect/prefer-option-over-null": "off",
          "effect/use-command-executor-service": "off",
          "effect/use-console-service": "off",
          "effect/use-filesystem-service": "off",
          "effect/use-path-service": "off",
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      // Each test here runs the conformance kit as a whole program against a
      // fresh in-process server, so its `Effect.provide` is that program's
      // entry point.
      {
        files: [
          "src/Conformance.test.ts",
          "src/CursorPagination.test.ts",
          "src/Endpoint.relationshipInclude.test.ts",
          "src/Endpoint.memberNames.test.ts",
          "src/ResourceService.test.ts",
          "src/SqlService.test.ts",
          "examples/*/test/conformance.test.ts",
        ],
        rules: {
          "effecttsgo/strict-effect-provide": "off",
        },
      },
      // Type-level tests exist to be *checked*, not run: every binding is a
      // compile-time assertion that no runtime code reads.
      {
        files: ["**/*.types.ts"],
        rules: {
          "eslint/no-unused-vars": "off",
          // Runtime-error rules are meaningless in files that never execute.
          "effect/avoid-non-null-assertion": "warn",
          "effect/avoid-untagged-errors": "warn",
        },
      },
      // Run in bare Node, outside any Effect runtime.
      {
        files: [
          "**/vite.config.ts",
          "test/fixtures/**",
          "test/entry-points.test.ts",
          "test/declaration-emit.test.ts",
          "test/typecheck.ts",
        ],
        rules: {
          "effect/avoid-node-imports": "off",
          "effect/avoid-sync-fs": "off",
          "effect/avoid-process-env": "off",
          "effect/use-filesystem-service": "off",
          "effect/use-path-service": "off",
          "effect/use-command-executor-service": "off",
        },
      },
      // Sequential requests on purpose, and prototype-pollution probes. A test
      // that hands the runtime a value its types refuse (what an untyped
      // caller can still pass) marks the call with a TypeScript expect-error
      // directive, which also fails the build the day the call compiles.
      {
        files: ["**/*.test.ts"],
        rules: {
          "eslint/no-await-in-loop": "off",
          "eslint/no-extend-native": "off",
          "effect/avoid-ts-ignore": "off",
          // Staged rollout: these fire on pre-existing suites that assert
          // through helpers the rules cannot see into. Flip to "error" (delete
          // the line) as each file is brought into compliance.
          "vitest/expect-expect": "warn",
          "vitest/no-conditional-expect": "warn",
          "vitest/no-standalone-expect": "warn",
          "effect/avoid-untagged-errors": "warn",
          "effect/avoid-try-catch": "warn",
          "effect/throw-in-effect-gen": "warn",
          "effect/no-unknown-parameters": "warn",
          "effect/avoid-non-null-assertion": "warn",
          "typescript/consistent-return": "warn",
        },
      },
      {
        files: ["test/declaration-emit.test.ts"],
        rules: {
          "effect/use-temp-file-scoped": "off",
        },
      },
      // Staged rollout for source files with pre-existing violations.
      {
        files: [
          "src/internal/conformance/core.ts",
          "src/internal/conformance/crawl.ts",
          "src/internal/responseBody.ts",
          "src/ResourceHandlers.ts",
        ],
        rules: {
          "effect/prefer-option-over-null": "warn",
          "effect/no-unknown-parameters": "warn",
        },
      },
      {
        files: ["src/ResourceService.ts"],
        rules: {
          "effecttsgo/schema-number": "warn",
          "typescript/no-unnecessary-type-arguments": "warn",
        },
      },
      {
        files: ["src/Resource.test.ts"],
        rules: {
          "effecttsgo/prefer-typed-schema-decoder": "warn",
        },
      },
    ],
    jsPlugins: [
      {
        name: "vite-plus",
        specifier: "vite-plus/oxlint-plugin",
      },
    ],
  },
  run: {
    tasks: {
      // What CI runs. A shell chain, not `dependsOn`, so the gates run in
      // order and stop at the first failure.
      ci: {
        command: [
          "node --version",
          "vp run build",
          "vp check",
          "vp run --concurrency-limit 2 check",
          "vp run -r test:unit",
          "vp run docgen",
          "pnpm audit --audit-level high",
          "vp run typecheck:floor",
        ].join(" && "),
        cache: false,
      },
      // The `latest` CI leg: only what runs on Node, so the Node-independent
      // gates run once (create's docs/testing.md).
      "ci:node": {
        command: "vp run build && vp run -r test:unit",
        cache: false,
      },
      // Every type gate: sources and type-level tests, the emitted
      // declarations, and the examples.
      check: {
        command: "echo 'check: every type gate green'",
        dependsOn: [
          "typecheck",
          "typecheck:dist",
          "@thomasfosterau/effect-jsonapi-example-blog#check",
          "@thomasfosterau/effect-jsonapi-example-github#check",
          "@thomasfosterau/effect-jsonapi-example-northwind#check",
          "@thomasfosterau/effect-jsonapi-domain#check",
        ],
        cache: false,
      },
      // `tsc`, holding the type-level tests to their `// rejects` markers.
      typecheck: {
        command: "node test/typecheck.ts tsconfig.json",
        cache: {
          input: cacheInputs,
          output: [],
        },
      },
      // test/emitted/ against the built declarations consumers see.
      "typecheck:dist": {
        command: "node test/typecheck.ts tsconfig.dist.json",
        dependsOn: ["build"],
        cache: {
          input: [...cacheInputs, "dist/**"],
          output: [],
        },
      },
      // A consumer of the packed package on the lowest `effect` the peer range
      // admits (test/floor/check.sh). Needs network.
      "typecheck:floor": {
        command: "bash test/floor/check.sh",
        dependsOn: ["build"],
        cache: false,
      },
      // JavaScript with `vp pack`, then per-module declarations with `tsc`.
      build: {
        command: "vp pack && tsc -p tsconfig.build.json",
        cache: {
          input: cacheInputs,
          output: ["dist/**"],
        },
      },
      "test:unit": {
        command: "vp test run --silent=passed-only",
        cache: {
          env: ["VITEST_MAX_WORKERS", "NODE_OPTIONS"],
          input: cacheInputs,
          output: [],
        },
      },
      // Benchmarks for the document pipeline (issue #823), run in the
      // example that defines them. Not a gate; CI records the baseline as an
      // artifact. See docs/performance.md.
      bench: {
        command: "vp run -r bench",
        cache: false,
      },
      // The coverage map `fallow audit` reads; `build` because
      // test/entry-points.test.ts walks `dist/`.
      "test:coverage": {
        command: "vp test run --coverage",
        dependsOn: ["build"],
        cache: false,
      },
      // Blocks a commit on a `fail` verdict (.vite-hooks/pre-commit).
      "fallow:audit": {
        command: "vp exec fallow audit --base origin/trunk --quiet",
        dependsOn: ["test:coverage"],
        cache: false,
      },
      // alchemy.run.ts, the repository's GitHub settings. Owner-run: it needs
      // an admin GitHub token and the state store's Cloudflare credentials.
      "github:plan": { command: "alchemy plan alchemy.run.ts --stage github", cache: false },
      "github:deploy": { command: "alchemy deploy alchemy.run.ts --stage github", cache: false },
      fallow: {
        command: "vp exec fallow --summary",
        cache: false,
      },
      // The Changesets step release.yml runs to bump versions and changelogs.
      version: {
        command: "changeset version && vp fmt && vp install --lockfile-only",
        cache: false,
      },
      "release:pack": {
        command: "vp pm pack --pack-destination pack",
        dependsOn: ["build"],
        cache: false,
      },
      "release:tag": {
        command: "changeset git-tag",
        cache: false,
      },
      // What `release` would publish, without publishing or tagging.
      "release:dry-run": {
        command: "vp pm publish -r --access public --dry-run --no-git-checks -- --ignore-scripts",
        dependsOn: ["build"],
        cache: false,
      },
      // Compiles and runs every JSDoc `@example` against `dist/`; writes the
      // API reference to docs/api/.
      docgen: {
        command: 'PATH="$(cd scripts/bin && pwd):$PATH" docgen',
        dependsOn: ["build"],
        cache: false,
      },
    },
  },
  resolve: {
    // Tests import the package by name, resolved to `src/`.
    alias: [
      {
        find: /^@thomasfosterau\/effect-jsonapi$/,
        replacement: fileURLToPath(new URL("./src/index.ts", import.meta.url)),
      },
      {
        find: /^@thomasfosterau\/effect-jsonapi\/(schema|[A-Z]\w*)$/,
        replacement: `${fileURLToPath(new URL("./src/", import.meta.url))}$1.ts`,
      },
    ],
  },
  test: {
    environment: "node",
    include: ["src/**/*.test.ts", "test/**/*.test.ts"],
    coverage: {
      provider: "istanbul",
      reporter: ["text-summary", "json-summary", "json"],
      reportsDirectory: "./coverage",
      include: ["src/**/*.ts"],
      exclude: ["**/*.d.ts", "**/*.test.ts"],
    },
    ...workerOptions,
  },
  // One ESM entry per export, shared code in chunks. No `dts`: bundled
  // declarations put types in hashed chunks a consumer's declaration emit
  // cannot name, so `build` emits them per module with `tsc`.
  pack: {
    deps: {
      // tsdown <0.23 compatibility: resolve external dependency subpaths.
      // Remove to preserve subpath imports as written (the new default).
      // https://tsdown.dev/options/dependencies#deps-resolvedepsubpath
      resolveDepSubpath: true,
    },
    entry: [
      "src/index.ts",
      "src/schema.ts",
      "src/skeleton.ts",
      "src/[A-Z]*.ts",
      "!src/**/*.test.ts",
    ],
    format: "esm",
    platform: "neutral",
    dts: false,
    sourcemap: false,
    clean: true,
    fixedExtension: false,
  },
});
