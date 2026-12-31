/**
 * Type-level tests for `ResourceService.operationsLayer`: a service may fail
 * only with errors the operations endpoint declares, and the layer requires
 * what building its services requires.
 *
 * The `// rejects` annotations are the assertions.
 */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { HttpApi } from "effect/http-api";
import { ApiError, Group, Resource, ResourceService } from "@thomasfosterau/effect-jsonapi";

const Article = Resource.make("articles", { attributes: { title: Schema.String } });

class NotFound extends ApiError.make<NotFound>()("NotFound", {
  status: 404,
  fields: { id: Schema.String },
}) {}
class Undeclared extends ApiError.make<Undeclared>()("Undeclared", { status: 418, fields: {} }) {}

const articles = Group.resource(Article, { error: [NotFound] });
const Api = HttpApi.make("blog")
  .add(articles)
  .add(Group.operations([articles]));

class Articles extends Context.Service<
  Articles,
  ResourceService.Complete<typeof Article, NotFound>
>()("Articles") {}

// A service failing with the writes' errors is accepted, and the layer
// requires the context service it is built from…
export const live = ResourceService.operationsLayer(Api, "operations", [
  ResourceService.writes(Article, Effect.service(Articles)),
]);
export const requires: [Articles] extends [Layer.Services<typeof live>] ? true : false = true;

const undeclared: Partial<ResourceService.Service<typeof Article, Undeclared>> = {
  delete: () => Effect.fail(new Undeclared({})),
};
export const wrongWrites = [ResourceService.writes(Article, undeclared)] as const;
export const rightWrites = [ResourceService.writes(Article, Effect.service(Articles))] as const;
type Groups = typeof Api extends HttpApi.HttpApi<"blog", infer G> ? G : never;
export type Right = typeof ResourceService.operationsLayer<
  "blog",
  Groups,
  "operations",
  typeof rightWrites
>;
export type Wrong = typeof ResourceService.operationsLayer<
  "blog",
  Groups,
  "operations",
  // rejects: but not one failing with an error the endpoint doesn't declare
  typeof wrongWrites
>;

// A service value inline in the list builds without error or requirement.
const plain: Partial<ResourceService.Service<typeof Article, NotFound>> = {
  delete: () => Effect.fail(new NotFound({ id: "1" })),
};
export const inline = ResourceService.operationsLayer(Api, "operations", [
  ResourceService.writes(Article, plain),
]);
export const builds: [Layer.Error<typeof inline>] extends [never] ? true : false = true;
export const needsNothing: [Layer.Services<typeof inline>] extends [never] ? true : false = true;

// ---------------------------------------------------------------------------
// The `transaction` option: a transaction that adds an error and a
// requirement is inferred, without naming the layer's type arguments
// ---------------------------------------------------------------------------

class TransientFailure extends ApiError.make<TransientFailure>()("TransientFailure", {
  status: 503,
  fields: {},
}) {}
class Transaction extends Context.Service<Transaction, { readonly db: string }>()("Transaction") {}

// effect-domain's `Transaction.atomically`-shaped generic function: TS cannot
// infer TE/TR from `<A, E, R>(effect: Effect<A, E, R>) => Effect<A, E | TE, R | TR>`
// given as a generic parameter, but it assigns to the option's erased signature.
declare const atomically: <A, E, R>(
  effect: Effect.Effect<A, E, R>,
) => Effect.Effect<A, E | TransientFailure, R | Transaction>;

const txArticles = Group.resource(Article, { error: [NotFound, TransientFailure] });
const txApi = HttpApi.make("blog")
  .add(txArticles)
  .add(Group.operations([txArticles]));

const txWrites = [ResourceService.writes(Article, Effect.service(Articles))] as const;
export const withTransaction = ResourceService.operationsLayer(txApi, "operations", txWrites, {
  transaction: atomically,
});
// the transaction's requirement is inferred into the layer's requirements
export const addsRequirement: [Transaction] extends [Layer.Services<typeof withTransaction>]
  ? true
  : false = true;

class UndeclaredTx extends ApiError.make<UndeclaredTx>()("UndeclaredTx", {
  status: 500,
  fields: {},
}) {}
declare const bad: <A, E, R>(
  effect: Effect.Effect<A, E, R>,
) => Effect.Effect<A, E | UndeclaredTx, R>;
const currentTxApi = txApi;
const ws = txWrites;
export const badTx = ResourceService.operationsLayer(currentTxApi, "operations", ws, {
  // rejects: a transaction failure the operations endpoint does not declare
  transaction: bad,
});
