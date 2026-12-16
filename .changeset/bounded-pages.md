---
"@thomasfosterau/effect-jsonapi": minor
---

Bound every page size by default, so an unpaged or oversized list request can no longer read and serialise a whole table.

- `Query.Page.Offset`, `Query.Page.Number` and `Query.Page.Cursor` cap `page[limit]` / `page[size]` at 100; a larger value is a 400.
- `Query.Page.offset()` / `Query.Page.number()` and `Pagination.offset()` / `Pagination.number()` default `maxLimit` / `maxSize` to 100 (`Pagination.MAX_SIZE`).
- `Pagination.offset()` / `Pagination.number()` resolve a request with no page size to `defaultLimit` / `defaultSize`, else 25 (`Pagination.DEFAULT_SIZE`), kept under a lower cap, instead of every item.
- `CursorPagination.resolve` and `Pagination.cursor()` default `maxSize` to the larger of 100 and `defaultSize`.
- `SqlService.make` takes `maxPageSize` (default 100): a `list` or paginated-relationship page with no limit gets that many rows, and a larger limit is cut to it.

To migrate, name the cap you want (`maxLimit: 500`, `maxPageSize: 500`). To keep an endpoint unbounded, pass `Infinity`: `Pagination.offset({ maxLimit: Infinity })` with no `defaultLimit` resolves an unpaged request to every item again, and `SqlService.make(…, { maxPageSize: Infinity })` emits no `LIMIT` for it.
