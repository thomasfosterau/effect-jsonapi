# @thomasfosterau/effect-jsonapi-domain

Serves [effect-domain](https://github.com/thomasfosterau/effect-domain) entities over JSON:API: derives each resource from an entity type, and answers its endpoints through the type's `Read`. It is the only package here that depends on effect-domain; the library itself never does.

> [!CAUTION]
> Private and experimental until effect-domain publishes the version it needs.

## Modules

| Module | What it is |
| --- | --- |
| `Encoding` | `resource(ontology, type, options)` derives a `Resource` from an entity type: fields become attributes (managed ones read-only, write-once ones fixed after create, sensitive ones left off), relationships become linkage, inverses become links-only relationships served by a related endpoint, and open statements a read-only `statements` attribute on opt-in. `family(ontology, type, members)` groups the resources of a type's extent. |
| `Filter` | `toExpr` turns the filter profile's tree into an effect-ext `Query` filter, keeping its three-valued logic; `toQuery` adds the sort, an id tie-break and the page window. |
| `Commands` | `service(catalog, resource, { type, aggregate, create, update, delete })` adds writes to a catalog's service: each one is a command on the type's aggregate, committed in its own `Transaction`, and answered with the stored resource. `atomically` is `operationsLayer`'s `transaction`, so an atomic request is one `Transaction` and a rejection rolls it all back. Kernel failures map to `404`, `409`, `422` and `503`, and the aggregate's own rejections map to what `rejection` returns (`422` by default). |
| `Service` | `make({ reads, resources, notFound })` builds a `ResourceService.Service` for each derived resource, the include targets that load them, and the handler of a family's address (the instance's own document, or a `308` to its member's). |

## Example

```ts skip-type-checking
const AgentResource: AgentResource = Encoding.resource(ontology, Agent, {
  type: "agents",
  inverses: { works: () => WorkResource },
});
const AnyAgent = Encoding.family(ontology, Agent, [AgentResource, PersonResource]);

const catalog = Service.make({
  reads: [AllAgents, AllPeople, AllWorks],
  resources: [AnyAgent, AgentResource, PersonResource, WorkResource],
  notFound: (id) => new ApiError.NotFound({ detail: `no resource has the id ${id}` }),
});

ResourceService.layer(Api, "works", WorkResource, catalog.service(WorkResource), {
  include: catalog.include,
});
```

[`test/fixture.ts`](test/fixture.ts) is a whole api: a family whose collection lists the extent (`Endpoint.collection` over its members, annotated as the base's `list`), relationships to it, inverses, open statements, filtered lists, and writes and atomic requests as commands on a rooted aggregate. `ResourceService.operationsLayer` can't infer the error and requirement `Commands.atomically` adds, so the fixture names its type arguments.

Resources that reach each other are annotated with `Encoding.ResourceOf`, as mutually recursive `Resource.make` definitions are. The catalog's handlers need the reads' implementations when they run, so provide them to the server, not only to the group layers.
