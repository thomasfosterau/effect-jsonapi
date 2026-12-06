---
"@thomasfosterau/effect-jsonapi": minor
---

`SqlService.make` pages through a `Pagination` strategy's resolved page (`ResourceService.ListQuery.pagination`): offset and page-number pages with the strategy's defaults applied, and cursor pages by keyset in the sort order, serving the profile's cursors, `hasPrev` / `hasNext` and total. The new `invalidCursor` option is the failure for a cursor naming no row.
