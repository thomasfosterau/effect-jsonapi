---
"@thomasfosterau/effect-jsonapi": minor
---

A create can be accepted now and finished later, by the JSON:API [asynchronous processing](https://jsonapi.org/recommendations/#asynchronous-processing) recommendation.

- `Resource.job(type)` declares the job that tracks the work, with read-only `status`, `createdAt` and `finishedAt`.
- `Endpoint.create(Report, { async: ExportJob })` also declares a 202 with the job and its `Content-Location`. `Endpoint.get(ExportJob, { completion: Report })` answers 200 while the work runs and 303 to the report once it is done. Both are in the OpenAPI document.
- `Handlers.accepted`, `Handlers.pending` and `Handlers.completed` build those answers, with an optional `Retry-After`.
- `Client.awaitCompletion(create, { schedule })` runs the create and waits for the resource. It honours `Retry-After`, and fails with `Client.JobFailed` or `Client.CompletionTimeout`.
- Conformance rules `profile/async/accepted-content-location` and `profile/async/see-other-target`.
- An MCP tool that reads a finished job answers with what the job produced.

`Endpoint.get` and `Endpoint.create` have a new type parameter, which matters only where you write their type arguments out.
