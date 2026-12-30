---
"@thomasfosterau/effect-jsonapi": patch
---

`Endpoint.ResourceDocument`, `FlatCollectionDocument`, `WriteDocument`, `CommittedDocument` and `RelatedDocument` build their schema when it is first read (decoded or encoded with, asked for its `fields` or `members`, or rendered into an OpenAPI document) instead of when the endpoint is declared. Importing a large api is quicker, and a program that calls a few of its operations never builds the others' documents. A definition such a document can't be built from now fails at that first read rather than at import.
