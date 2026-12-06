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
const wrongWrites = [ResourceService.writes(Article, undeclared)] as const;
// rejects: but not one failing with an error the endpoint doesn't declare
export const wrong = ResourceService.operationsLayer(Api, "operations", wrongWrites);

// A service value inline in the list builds without error or requirement.
const plain: Partial<ResourceService.Service<typeof Article, NotFound>> = {
  delete: () => Effect.fail(new NotFound({ id: "1" })),
};
export const inline = ResourceService.operationsLayer(Api, "operations", [
  ResourceService.writes(Article, plain),
]);
export const builds: [Layer.Error<typeof inline>] extends [never] ? true : false = true;
export const needsNothing: [Layer.Services<typeof inline>] extends [never] ? true : false = true;
