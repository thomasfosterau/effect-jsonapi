# Performance

Benchmarks for the document pipeline live in [`examples/northwind/test/performance.bench.ts`](../examples/northwind/test/performance.bench.ts) and cover the known hot paths: `Include` resolution, collection document encoding, the filter grammar, sparse-fieldset projection, `Query.canonical` for links, and atomic (50-operation) request decoding.

## Running

```sh
vp run bench          # from the repo root
vp test bench --run   # from examples/northwind/
```

Benchmarks are **not a gate**. CI runs them in a separate, non-required `bench` job and uploads the results as the `bench-baseline` artifact.

## Baseline

Recorded on a GitHub `ubuntu-latest` runner (Node LTS, vitest bench, mean of each suite; absolute numbers vary by machine — compare ratios, not digits):

| Suite | Mean | Throughput |
| --- | --- | --- |
| Include walk, two hops over 100 resources | ~0.04 ms | ~34,000 ops/s |
| Collection document encode + serialise, 100 resources with `included` | ~0.08 ms | ~13,500 ops/s |
| Filter grammar: 50-condition tree encode + decode | ~0.64 ms | ~1,600 ops/s |
| `Query.canonical` on a large query | ~0.003 ms | ~388,000 ops/s |
| Sparse fieldsets: a `fields[products]` value decodes and encodes | ~0.09 ms | ~12,300 ops/s |
| Atomic request: 50 operations encode + decode | ~0.31 ms | ~3,500 ops/s |

## Comparing a branch against the baseline

1. Download the `bench-baseline` artifact from the `bench` job of a recent green run on `trunk`.
2. Run `vp run bench` locally (or in CI on the branch) with the same Node major version.
3. Compare per-suite means (`vitest bench` prints mean and rme per bench). A regression worth investigating is one outside the reported rme by a wide margin and reproducible across runs; single-digit differences are noise.

Optimisation work itself is tracked as separate issues per finding — the benchmarks only measure.
