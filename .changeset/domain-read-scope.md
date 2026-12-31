---
"@thomasfosterau/effect-jsonapi-domain": patch
---

Serve each resource through `Read.run`, so a read's own filter and the current tenant narrow every query. The catalog called the read's implementation directly, which skipped both. A tenant-scoped type is now served only within `Tenancy.CurrentTenant`: without one the request dies with `CrossTenantAccess`.
