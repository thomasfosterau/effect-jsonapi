/**
 * Type-level tests for a `Pagination.Strategy` as an endpoint's `page`
 * option: the endpoint's query carries the strategy's fields, and its error
 * union the strategy's errors, so a handler can fail with them undeclared.
 *
 * This file is type-checked by `tsconfig.test.json`; the `@ts-expect-error`
 * annotations are the assertions.
 */
import * as Schema from "effect/Schema";
import type { HttpApiEndpoint } from "effect/http-api";
import {
  CursorPagination,
  Endpoint,
  Pagination,
  Relationship,
  Resource,
} from "@thomasfosterau/effect-jsonapi";

const Article = Resource.make("articles", { attributes: { title: Schema.String } });

const byCursor = Endpoint.list(Article, { page: Pagination.cursor({ defaultSize: 10 }) });
const byOffset = Endpoint.list(Article, { page: Pagination.offset({ defaultLimit: 10 }) });
const byFields = Endpoint.list(Article, { page: CursorPagination.page() });

type QueryOf<E> = HttpApiEndpoint.Query<E>["Type"];
type ErrorOf<E> = HttpApiEndpoint.Error<E>["Type"];

// The strategy's fields are the decoded `page`.
export const cursorPage: QueryOf<typeof byCursor>["page"] = { size: 2, after: "a" };
export const offsetPage: QueryOf<typeof byOffset>["page"] = { offset: 0, limit: 10 };
// @ts-expect-error — and only its fields
export const wrongPage: QueryOf<typeof byOffset>["page"] = { size: 2 };

// A cursor strategy's errors join the endpoint's…
export const maxSize: ErrorOf<typeof byCursor> = new CursorPagination.MaxSizeExceeded({
  maxSize: 3,
});
export const unsupportedSort: ErrorOf<typeof byCursor> = new CursorPagination.UnsupportedSort();
// @ts-expect-error — bare fields add none
export const undeclared: ErrorOf<typeof byFields> = new CursorPagination.UnsupportedSort();
// @ts-expect-error — nor does an offset strategy
export const offsetErrors: ErrorOf<typeof byOffset> = new CursorPagination.UnsupportedSort();

// ---------------------------------------------------------------------------
// Through Endpoint.resource / Group.resource
// ---------------------------------------------------------------------------

const Comment = Resource.make("comments", { attributes: { body: Schema.String } });
const Post = Resource.make("posts", {
  attributes: { title: Schema.String },
  relationships: { comments: Relationship.paginated(() => Comment) },
});
const generated = Endpoint.resource(Post, { page: Pagination.cursor({ defaultSize: 10 }) });
type Generated<N extends string> = Extract<(typeof generated)[number], { readonly identifier: N }>;

// The strategy's errors reach the generated list and paged relationship endpoints…
export const listError: ErrorOf<Generated<"list">> = new CursorPagination.UnsupportedSort();
export const relatedError: ErrorOf<Generated<"comments">> = new CursorPagination.UnsupportedSort();
export const linkageError: ErrorOf<Generated<"commentsRelationship">> =
  new CursorPagination.UnsupportedSort();
// @ts-expect-error — but not an endpoint that doesn't page
export const getError: ErrorOf<Generated<"get">> = new CursorPagination.UnsupportedSort();
