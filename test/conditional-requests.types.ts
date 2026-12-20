/**
 * Type-level tests for conditional requests: resource versions, the headers
 * and errors endpoint options add, and the service's conditional write calls.
 *
 * This file is type-checked by `test/typecheck.ts`; the `// rejects`
 * annotations are the assertions.
 */
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpApi } from "effect/http-api";
import {
  ApiError,
  Client,
  Endpoint,
  Group,
  Resource,
  ResourceService,
} from "@thomasfosterau/effect-jsonapi";

const assertType = <Expected>(_value: Expected): void => {};
type Equals<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type ErrorOf<E> = E extends { readonly "~Error": infer S extends Schema.Top } ? S["Type"] : never;

const Meta = Schema.Struct({ rev: Schema.String });
const Article = Resource.make("articles", {
  attributes: { title: Schema.String, rev: Schema.String },
  meta: Meta,
  version: { attribute: "rev" },
});
const ByMeta = Resource.make("meta-articles", {
  attributes: { title: Schema.String },
  meta: Meta,
  version: { meta: "rev" },
});
const ByFunction = Resource.make("function-articles", {
  attributes: { title: Schema.String, rev: Schema.String },
  version: (value) => value.attributes.rev,
});
const Extended = Resource.extend(Article, "extended-articles", {
  attributes: { otherRev: Schema.String },
  version: { attribute: "otherRev" },
});
Resource.extend(Article, "bad-extended-articles", {
  // rejects: an extension's version attribute must be declared
  version: { attribute: "missing" },
});

Resource.make("bad-attribute", {
  attributes: { title: Schema.String },
  // rejects: a version attribute must be declared
  version: { attribute: "rev" },
});
Resource.make("bad-meta", {
  attributes: { title: Schema.String },
  meta: Meta,
  // rejects: a version meta member must be declared
  version: { meta: "missing" },
});
Resource.make("bad-function", {
  attributes: { title: Schema.String, rev: Schema.String },
  // rejects: a version function returns a string, not a number
  version: (value) => value.attributes.rev.length,
});

const plain = Endpoint.get(Article);
const conditional = Endpoint.get(Article, { conditional: true });
const optional = Endpoint.update(Article, { preconditions: "optional" });
const required = Endpoint.update(Article, { preconditions: "required" });
const removed = Endpoint.delete(Article, { preconditions: "required" });
declare const preconditionOption: "optional" | "required";
const unionPreconditions = Endpoint.update(Article, { preconditions: preconditionOption });

declare const plainRequest: (typeof plain)["~Request"];
declare const conditionalRequest: (typeof conditional)["~Request"];
declare const requiredRequest: (typeof required)["~Request"];

export const noneMatch: Option.Option<string> = Option.fromUndefinedOr(
  conditionalRequest.headers["if-none-match"],
);
export const readMatch: Option.Option<string> = Option.fromUndefinedOr(
  conditionalRequest.headers["if-match"],
);
export const writeMatch: Option.Option<string> = Option.fromUndefinedOr(
  requiredRequest.headers["if-match"],
);
// rejects: an endpoint that did not opt in declares no If-None-Match header
export const noHeader = plainRequest.headers["if-none-match"];

export const plainError: Equals<ErrorOf<typeof plain>, never> = true;
export const readError: Equals<ErrorOf<typeof conditional>, ApiError.PreconditionFailed> = true;
export const optionalError: Equals<ErrorOf<typeof optional>, ApiError.PreconditionFailed> = true;
export const requiredError: Equals<
  ErrorOf<typeof required>,
  ApiError.PreconditionFailed | ApiError.PreconditionRequired
> = true;
export const deleteError: Equals<
  ErrorOf<typeof removed>,
  ApiError.PreconditionFailed | ApiError.PreconditionRequired
> = true;
export const unionPreconditionError: Equals<
  ErrorOf<typeof unionPreconditions>,
  ApiError.PreconditionFailed | ApiError.PreconditionRequired
> = true;

const Api = HttpApi.make("conditional").add(Group.make(Article, conditional, required));
export const clientCalls = Effect.fn("clientCalls")(function* () {
  const client = yield* Client.make(Api, { baseUrl: "http://localhost", conditional: true });
  const document = yield* client.articles.get({
    params: { id: Article.Id.make("1") },
    query: {},
    headers: {},
  });
  yield* client.articles.update({
    params: { id: Article.Id.make("1") },
    payload: {
      data: {
        type: "articles",
        id: Article.Id.make("1"),
        attributes: { title: "Updated", rev: "2" },
      },
    },
    headers: Client.ifMatch(document),
  });
});
// rejects: Client.ifMatch associates an object document, not a string
Client.ifMatch("articles:1");
// rejects: the client cache is opt-in with a boolean
export const invalidClient = Client.make(Api, { conditional: "true" });

declare const service: ResourceService.Service<typeof Article>;
declare const id: ResourceService.IdOf<typeof Article>;
declare const data: ResourceService.UpdateData<typeof Article>;
declare const options: ResourceService.WriteOptions;
const noPrecondition = { ifMatch: Option.none() };

assertType<Effect.Effect<ResourceService.ValueOf<typeof Article>>>(service.update!(id, data));
assertType<Effect.Effect<ResourceService.ValueOf<typeof Article>>>(
  service.update!(id, data, noPrecondition),
);
assertType<Effect.Effect<ResourceService.ValueOf<typeof Article>, ApiError.PreconditionFailed>>(
  service.update!(id, data, options),
);
assertType<Effect.Effect<void>>(service.delete!(id));
assertType<Effect.Effect<void, ApiError.PreconditionFailed>>(service.delete!(id, options));
// rejects: ifMatch is a parsed Option, not a raw header
service.update!(id, data, { ifMatch: '"1"' });

export { Article, ByFunction, ByMeta, Extended, data, id, options, service };
