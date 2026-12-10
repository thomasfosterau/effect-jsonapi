---
"@thomasfosterau/effect-jsonapi": patch
---

The endpoint constructors (`Endpoint.get`, `list`, `create`, `update`, `delete`, `collection`, `polymorphic`, `polymorphicCreate`, `related`, the relationship endpoints, `action`, `collectionAction` and `operations`) are now function declarations whose overload names their return type, over an implementation with the type parameters erased. Their types are unchanged. `Idempotency.headersFor` names the header struct it returns, and `Endpoint.collection` called from untyped code with neither `identifier` nor `name` throws a declaration error.
