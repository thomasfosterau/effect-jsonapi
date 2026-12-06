/**
 * Type-level tests for the shapes shared with `HttpApi`: the `identifier`
 * option (with `name` its deprecated alias), the data-last `MediaType` and
 * `Endpoint.withExtensions` combinators, and `Group.make`'s empty form.
 *
 * This file is type-checked by `test/typecheck.ts`; the `// rejects`
 * annotations are the assertions.
 */
import * as Schema from "effect/Schema";
import { HttpApi, type HttpApiEndpoint } from "effect/http-api";
import { Endpoint, Group, MediaType, Resource } from "@thomasfosterau/effect-jsonapi";

const Article = Resource.make("articles", { attributes: { title: Schema.String } });

type Equals<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;

type NameOf<E> = HttpApiEndpoint.Identifier<E>;
type EndpointNames<G> = G extends { readonly endpoints: infer E } ? keyof E : never;

const fetch = Endpoint.get(Article, { identifier: "fetch" });
const legacy = Endpoint.get(Article, { name: "fetchLegacy" });
const search = Endpoint.collection([Article], { identifier: "search", path: "/search" });
const searchLegacy = Endpoint.collection([Article], { name: "find", path: "/find" });

export const fetchName: Equals<NameOf<typeof fetch>, "fetch"> = true;
export const legacyName: Equals<NameOf<typeof legacy>, "fetchLegacy"> = true;
export const searchName: Equals<NameOf<typeof search>, "search"> = true;
export const searchLegacyName: Equals<NameOf<typeof searchLegacy>, "find"> = true;

// rejects: a collection has no conventional identifier
export const anonymous = Endpoint.collection([Article], { path: "/anonymous" });

// rejects: `identifier` and `name` together
export const both = Endpoint.collection([Article], { identifier: "a", name: "b", path: "/both" });

const group = Group.resource(Article, {
  relationships: false,
  endpoints: { get: { identifier: "show" }, delete: { name: "remove" } },
});
export const resourceNames: Equals<
  EndpointNames<typeof group>,
  "show" | "list" | "create" | "update" | "remove"
> = true;

const doc = Article.document();
const body = doc.pipe(MediaType.asJsonApi({ status: 201 }));
const firstBody = MediaType.asJsonApi(doc, 201);
export const bodyType: Equals<typeof body, typeof firstBody> = true;
const plain = Schema.String.pipe(MediaType.asMediaType("application/json"));
export const plainType: Equals<(typeof plain)["Type"], string> = true;

export const extended = Endpoint.get(Article).pipe(
  Endpoint.withExtensions(["https://example.com/ext"]),
);
export const extendedName: Equals<NameOf<typeof extended>, "get"> = true;

const empty = Group.make(Article, { topLevel: true });
export const emptyGroup: Equals<(typeof empty)["topLevel"], true> = true;
export const emptyEndpoints: Equals<EndpointNames<typeof empty>, never> = true;
export const filled = HttpApi.make("shapes").add(
  Group.make("search").add(Endpoint.collection([Article], { identifier: "q", path: "/q" })),
);
