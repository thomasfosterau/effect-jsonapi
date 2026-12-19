---
"@thomasfosterau/effect-jsonapi": minor
---

Backlog triage: security, correctness, performance and maintenance fixes.

- `Idempotency.layer(store, { scope })` scopes idempotency records to the caller by default (a SHA-256 digest of the `Authorization` and `Cookie` headers; `scope: "global"` opts out), and recorded responses no longer carry `set-cookie` or hop-by-hop headers. Closes #849.
- A create with a client-generated id that already exists answers 409 (`ApiError.DuplicateId`, pointer `/data/id`) instead of overwriting (memory) or 500ing (SqlService). `ResourceService.MemoryOptions` and `SqlService.Options` gain a required `conflict` option. Closes #848.
- Atomic `lid` resolution is keyed by `(type, lid)` — `Lid.LidMap.assign/id` take the type, and a duplicate lid within one type is a 400 naming `/atomic:operations/N/data/lid`. Closes #845.
- `Registry.layer` runs `Registry.checkRegistry` at module init, failing on an api group with no family (`MissingFamily`) or two families naming one group (`DuplicateFamily`). Closes #851.
- `SqlService` emits dialect-correct SQL for an offset with no limit (no `LIMIT -1` outside SQLite), pins `NULLS LAST`/`NULLS FIRST` and code-point collation in `ORDER BY`, and its keyset predicate is NULL-aware with an index-friendly leading bound, so cursor pages visit every row and can use an index. Closes #833, #834, #838, and the SqlService half of #847.
- `ResourceService.memory` honors the resolved `Pagination` page (offset, number and cursor, with cursor `served` for links) and sorts in the sort profile's order (NULLs last ascending, code-point strings, `id` tie-break). Closes #846 and the memory half of #847.
- Performance: the page `COUNT(*)` runs concurrently with the page query, to-many join rows are grouped once per batch, write pre-checks use `SELECT 1`, and linkage-only requests skip target loaders. Closes #839–#842.
- `Query.IncludeList` no longer trims whitespace, matching the `CommaSeparated` codec endpoints use; `identifiersOf` and the page-window derivation (`windowOf`) are shared internal helpers. Closes #850.
- The release workflow completes a half-finished release on re-run (publish and tag steps decide from their own state). Closes #855.
