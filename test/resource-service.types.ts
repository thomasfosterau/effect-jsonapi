/**
 * Type-level tests for `ResourceService`: a service is typed by its
 * resource, and `layer` accepts only failures the group declares.
 *
 * This file is type-checked by `test/typecheck.ts`; the `// rejects`
 * annotations are the assertions, each paired with a positive control.
 */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HttpApi } from "effect/http-api";
import * as ApiError from "../src/ApiError.js";
import * as Group from "../src/Group.js";
import * as Relationship from "../src/Relationship.js";
import * as Resource from "../src/Resource.js";
import * as ResourceService from "../src/ResourceService.js";

const Article = Resource.make("articles", { attributes: { title: Schema.String } });

class ArticleNotFound extends ApiError.make<ArticleNotFound>()("ArticleNotFound", {
  status: 404,
  fields: { id: Schema.String },
}) {}
class Undeclared extends ApiError.make<Undeclared>()("Undeclared", {
  status: 418,
  fields: {},
}) {}

const Api = HttpApi.make("blog").add(
  Group.resource(Article, { error: [ArticleNotFound], relationships: false }),
);

const declared: ResourceService.Service<typeof Article, ArticleNotFound> = {
  find: (id) => Effect.fail(new ArticleNotFound({ id })),
  create: (data) =>
    Effect.succeed(Article.make({ id: Article.Id.make("1"), attributes: data.attributes })),
};
ResourceService.layer(Api, "articles", Article, declared);

const undeclared: ResourceService.Service<typeof Article, Undeclared> = {
  find: () => Effect.fail(new Undeclared({})),
};
// @effect-diagnostics missingEffectError:off
// rejects: a failure the group does not declare would answer 500
ResourceService.layer(Api, "articles", Article, undeclared);
// @effect-diagnostics missingEffectError:error

ResourceService.layer(Api, "articles", Article, {
  // rejects: `find` takes the resource's branded id
  find: (id: number) => Effect.die(id),
});

// ---------------------------------------------------------------------------
// The `fields` policy of `ResourceService.authorize`
// ---------------------------------------------------------------------------

class Viewer extends Context.Service<Viewer, { readonly admin: boolean }>()("Viewer") {}

const Payroll = Resource.make("payrolls", {
  attributes: {
    name: Schema.String,
    salary: Schema.optional(Schema.Int),
  },
  relationships: {
    owner: Relationship.one(() => Article),
    assistant: Relationship.toOne(() => Article, { nullable: true, linkage: "optional" }),
  },
});

class PayrollNotFound extends ApiError.make<PayrollNotFound>()("PayrollNotFound", {
  status: 404,
  fields: { id: Schema.String },
}) {}

const payrolls: ResourceService.Service<typeof Payroll, PayrollNotFound> = {
  find: (id) => Effect.fail(new PayrollNotFound({ id })),
};

// A `read` predicate on an optional attribute, a `write` predicate on a
// required one, and one on an optional-linkage relationship: all legal, and the
// viewer's service joins the wrapped service's requirements.
const gated = ResourceService.authorize(Payroll, payrolls, {
  fields: {
    salary: { read: Effect.map(Viewer, (viewer) => viewer.admin), write: Effect.succeed(true) },
    name: { write: Effect.succeed(false) },
    assistant: { read: Effect.succeed(true) },
  },
});
export const gatedType: ResourceService.Service<
  typeof Payroll,
  PayrollNotFound | ApiError.ForbiddenField | ApiError.HiddenFieldParameter,
  Viewer
> = gated;

// rejects: `name` is required in a payroll's response schema, so a `read` policy may not name it
ResourceService.authorize(Payroll, payrolls, { fields: { name: { read: Effect.succeed(true) } } });

// rejects: `owner` carries always-on linkage, so its key is required in a resource object
ResourceService.authorize(Payroll, payrolls, { fields: { owner: { read: Effect.succeed(true) } } });

// rejects: not a field of the resource
ResourceService.authorize(Payroll, payrolls, { fields: { nope: { write: Effect.succeed(true) } } });
