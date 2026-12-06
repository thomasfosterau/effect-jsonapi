/**
 * Type-level tests for `SqlService.Options.relationships`: a
 * `Relationship.paginated` relationship takes a `PaginatedStorage` over its
 * own target, and the other relationships keep their column or join table.
 *
 * This file is type-checked by `tsconfig.test.json`; the `@ts-expect-error`
 * annotations are the assertions.
 */
import * as Schema from "effect/Schema";
import { Relationship, Resource } from "@thomasfosterau/effect-jsonapi";
import type * as SqlService from "@thomasfosterau/effect-jsonapi/SqlService";

const Comment = Resource.make("comments", { attributes: { body: Schema.String } });
const Article = Resource.make("articles", {
  attributes: { title: Schema.String },
  relationships: {
    comments: Relationship.paginated(() => Comment),
    related: Relationship.many(() => Comment),
  },
});

export const paginated: SqlService.Options<typeof Article, never>["relationships"] = {
  comments: { target: { table: "comments", columns: { body: "text" } }, owner: { column: "a" } },
  related: { table: "article_comments", from: "article_id", to: "comment_id" },
};

export const joinTableOnPaginated: SqlService.Options<typeof Article, never>["relationships"] = {
  // @ts-expect-error a paginated relationship's members need a target table
  comments: { table: "article_comments", from: "article_id", to: "comment_id" },
};

export const targetColumnsChecked: SqlService.Options<typeof Article, never>["relationships"] = {
  // @ts-expect-error the target's columns are the target's attributes
  comments: { target: { table: "comments", columns: { title: "t" } }, owner: { column: "a" } },
};

export const storageOnInline: SqlService.Options<typeof Article, never>["relationships"] = {
  // @ts-expect-error an inline to-many is a join table, not a paginated storage
  related: { target: { table: "comments" }, owner: { column: "a" } },
};
