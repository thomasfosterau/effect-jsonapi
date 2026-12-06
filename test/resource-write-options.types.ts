/**
 * Type-level tests for the write options `Endpoint.resource` threads into the
 * endpoints it generates: `create`'s `clientId`, and each relationship's
 * `update` / `add` / `remove` config. A generated endpoint's types must follow
 * its option, and an endpoint without one must keep the constructor's default.
 *
 * The `@ts-expect-error` annotations are the assertions.
 */
import * as Schema from "effect/Schema";
import { HttpApiSchema } from "effect/http-api";
import { Document, Endpoint, Relationship, Resource } from "@thomasfosterau/effect-jsonapi";

const Tag = Resource.make("tags", { attributes: { name: Schema.String } });
const Article = Resource.make("articles", {
  attributes: { title: Schema.String },
  relationships: { tags: Relationship.many(() => Tag) },
});

const Count = Document.MetaDocument(Schema.Struct({ count: Schema.Int }));

const configured = Endpoint.resource(Article, {
  endpoints: { create: { clientId: "required" } },
  relationships: {
    tags: {
      update: { include: true },
      add: { success: Count },
      remove: { success: HttpApiSchema.NoContent, idempotency: "required" },
    },
  },
});
const plain = Endpoint.resource(Article);

type Named<E, N extends string> = Extract<E, { readonly identifier: N }>;
type Configured = (typeof configured)[number];
type Plain = (typeof plain)[number];

// ---------------------------------------------------------------------------
// create's clientId
// ---------------------------------------------------------------------------

declare const createRequest: Named<Configured, "create">["~Request"];
declare const plainCreateRequest: Named<Plain, "create">["~Request"];

// `"required"` makes `data.id` a required string…
export const clientId: string = createRequest.payload.data.id;
// @ts-expect-error — and without the option the payload carries no id
export const noClientId = plainCreateRequest.payload.data.id;

// ---------------------------------------------------------------------------
// The relationship writes
// ---------------------------------------------------------------------------

declare const updateRequest: Named<Configured, "updateTagsRelationship">["~Request"];
declare const plainUpdateRequest: Named<Plain, "updateTagsRelationship">["~Request"];

// `include` declares the query…
export const include = updateRequest.query.include;
// @ts-expect-error — which an update without it doesn't
export const noInclude = plainUpdateRequest.query.include;

// `success` replaces the linkage document…
export const added: Named<Configured, "addTagsRelationship">["~Success"]["Type"] = {
  meta: { count: 1 },
};
// @ts-expect-error — which a meta-only answer doesn't satisfy without it
export const plainAdded: Named<Plain, "addTagsRelationship">["~Success"]["Type"] = {
  meta: { count: 1 },
};

// `idempotency` declares the header.
declare const removeRequest: Named<Configured, "removeTagsRelationship">["~Request"];
export const key: string = removeRequest.headers["idempotency-key"];
