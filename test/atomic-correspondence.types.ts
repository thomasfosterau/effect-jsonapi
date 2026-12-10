/**
 * Type-level tests for `Group.operations`: the atomic payload's operation
 * union is derived from the groups' write endpoints, so a write built with
 * `atomic: false` (or left out) has no operation, `create`'s `clientId`
 * carries over to `add`, and the endpoint declares the writes' errors.
 *
 * The `// rejects` annotations are the assertions.
 */
import * as Schema from "effect/Schema";
import { ApiError, Endpoint, Group, Relationship, Resource } from "@thomasfosterau/effect-jsonapi";

const Tag = Resource.make("tags", { attributes: { name: Schema.String } });
const Article = Resource.make("articles", {
  attributes: { title: Schema.String },
  relationships: { tags: Relationship.many(() => Tag) },
});
const Comment = Resource.make("comments", { attributes: { body: Schema.String } });

class ArticleNotFound extends ApiError.make<ArticleNotFound>()("ArticleNotFound", {
  status: 404,
  fields: { id: Schema.String },
}) {}

const articles = Group.resource(Article, {
  error: [ArticleNotFound],
  endpoints: { delete: { atomic: false } },
  relationships: { tags: { remove: { atomic: false } } },
});
const comments = Group.make(
  Comment,
  Endpoint.create(Comment, { clientId: "required" }),
  Endpoint.update(Comment, { atomic: false }),
);

const operations = Group.operations([articles, comments]);
type Operation =
  (typeof operations.endpoints.operations)["~Request"]["payload"]["atomic:operations"][number];

declare const operation: Operation;

// Every corresponding operation is in the union…
export const add: Extract<
  Operation,
  { readonly op: "add"; readonly data: { readonly type: "articles" } }
>["data"]["attributes"]["title"] = "Hello";
export const tagsAdd: Extract<
  Operation,
  { readonly ref: { readonly relationship: "tags" }; readonly op: "add" }
>["op"] = "add";
// rejects: but not an articles `remove`, built with atomic: false
export const remove: Extract<
  Operation,
  {
    readonly op: "remove";
    readonly ref: { readonly type: "articles"; readonly id: string; readonly relationship?: never };
  }
>["op"] = "remove";
// rejects: nor the `tags` relationship's `remove`
export const tagsRemove: Extract<
  Operation,
  { readonly ref: { readonly relationship: "tags" }; readonly op: "remove" }
>["op"] = "remove";
// rejects: nor a comments `update`
export const commentUpdate: Extract<
  Operation,
  { readonly op: "update"; readonly data: { readonly type: "comments" } }
>["op"] = "update";

// create's `clientId: "required"` makes the comments `add`'s `data.id` required
declare const commentAdd: Extract<
  Operation,
  { readonly op: "add"; readonly data: { readonly type: "comments" } }
>;
export const commentId: string = commentAdd.data.id;

// The endpoint declares the writes' errors
type Errors = (typeof operations.endpoints.operations)["~Error"]["Type"];
export const notFound: Errors = new ArticleNotFound({ id: "1" });
