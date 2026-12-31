# @thomasfosterau/effect-jsonapi-domain

Serves [effect-domain](https://github.com/thomasfosterau/effect-domain) entities over JSON:API: derives each resource from an entity type, and answers its endpoints through the type's `Read`. It is the only package here that depends on effect-domain; the library itself never does.

> [!CAUTION]
> Experimental and pre-1.0.

## Install

```sh
pnpm add @thomasfosterau/effect-jsonapi-domain @thomasfosterau/effect-jsonapi @thomasfosterau/effect-domain effect
```

`@thomasfosterau/effect-domain` and `effect` are peers.

## Modules

| Module | What it is |
| --- | --- |
| `Encoding` | `resource(ontology, type, options)` derives a `Resource` from an entity type: fields become attributes (managed ones read-only, write-once ones fixed after create, sensitive ones left off), relationships become linkage, inverses become links-only relationships served by a related endpoint, and open statements a read-only `statements` attribute on opt-in. `family(ontology, type, members)` groups the resources of a type's extent. |
| `Filter` | `toExpr` turns the filter profile's tree into an effect-ext `Query` filter, keeping its three-valued logic; `toQuery` adds the sort, an id tie-break and the page window. |
| `Commands` | `service(catalog, resource, { type, aggregate, create, update, delete })` adds writes to a catalog's service: each one is a command on the type's aggregate, committed in its own `Transaction`, and answered with the stored resource. `atomically` is `operationsLayer`'s `transaction`, so an atomic request is one `Transaction` and a rejection rolls it all back. With `client`, commands go through an Alchemy Domain aggregate's client. Kernel failures map to `404`, `409`, `422` and `503`, and the aggregate's own rejections map to what `rejection` returns (`422` by default). |
| `Service` | `make({ reads, resources, notFound })` builds a `ResourceService.Service` for each derived resource, the include targets that load them, and the handler of a family's address (the instance's own document, or a `308` to its member's). |
| `Locale` | `Negotiation` is a middleware for an api whose types have translatable fields: `Accept-Language` becomes the reads' preference list, a write's `Content-Language` the locale its command is given, and the locales served the response's `Content-Language`, with `Vary: Accept-Language`. |

## Locales

```ts skip-type-checking
const Api = HttpApi.make("catalogue").add(works).middleware(Locale.Negotiation);

const workService = Commands.service(catalog, WorkResource, {
  type: Work,
  aggregate: Works,
  update: (_id, changes, locale) => new ReviseWork({ ...changes, locale }),
});

HttpApiBuilder.layer(Api).pipe(Layer.provide(Locale.layer) /* … */);
```

A resource is served in one locale: the first its instance carries of those the request prefers (RFC 4647 lookup, so `fr-CA` finds `fr`), or its base. Collections are filtered and sorted in the locale they serve. Instances can fall back to different locales, so a document's `Content-Language` lists each one served, and is absent when none of its text is translatable.

The command decides what a write's locale means: pass it to effect-domain's `Locale.patch`, and treat `None` as the instance's base locale. A write is answered in the locale it wrote. A `Content-Language` that isn't exactly one tag is a `400`. The `Idempotency-Key` fingerprint doesn't cover the header, so a client needs a new key for each locale it writes.

## Alchemy Domain aggregates

```ts skip-type-checking
const Works = DomainOntology.aggregate(WorkAggregate, { partition });

const workService = Commands.service(catalog, WorkResource, {
  type: Work,
  aggregate: Works,
  client: WorkAggregate,
  update: (id, changes) => new Revise({ id, ...changes }),
});
```

An aggregate declared with [`@alchemy.run/domain`](https://www.npmjs.com/package/@alchemy.run/domain) and hosted by effect-domain's `DomainPlatform` (0.3 or later) takes its writes through its own client: pass the aggregate as `client`, and the views and policies of its model run and commit with each write. Without `client`, a write goes to the kernel and skips them. An atomic request still commits or rolls back as one. What the platform refuses without the command declaring it (a lost race, another tenant's instance, an archived one) is answered as the same kernel failure is.

Commands name their own instance, so build each with the id `create`, `update` or `delete` is given.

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

[`test/fixture.ts`](test/fixture.ts) is a whole api: a family whose collection lists the extent (`Endpoint.collection` over its members, annotated as the base's `list`), relationships to it, inverses, open statements, filtered lists, translated titles, and writes and atomic requests as commands on a rooted aggregate. `ResourceService.operationsLayer` can't infer the error and requirement `Commands.atomically` adds, so the fixture names its type arguments.

Resources that reach each other are annotated with `Encoding.ResourceOf`, as mutually recursive `Resource.make` definitions are. The catalog's handlers need the reads' implementations when they run, so provide them to the server, not only to the group layers.
