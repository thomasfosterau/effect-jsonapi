/**
 * Type-level tests for relationship counts: `countable` adds its member to
 * the relationship's `meta`, and `withCount` admits only countable
 * relationships.
 *
 * Type-checked by `test/typecheck.ts`; the `// rejects` annotations are the
 * assertions.
 */
import * as Schema from "effect/Schema";
import { Endpoint, Query, Relationship, Resource } from "@thomasfosterau/effect-jsonapi";

type Equals<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const assertTrue = <T extends true>(): T[] => [];

const Tag = Resource.make("tags", { attributes: { name: Schema.String } });
const Article = Resource.make("articles", {
  attributes: { title: Schema.String },
  relationships: {
    author: Relationship.one(() => Tag),
    comments: Relationship.paginated(() => Tag, { countable: true }),
    tags: Relationship.many(() => Tag, {
      countable: "total",
      meta: Schema.Struct({ source: Schema.String }),
    }),
    drafts: Relationship.paginated(() => Tag),
  },
});

export const keys =
  assertTrue<Equals<Resource.CountableKeys<typeof Article>, "comments" | "tags">>();

type Relationships = NonNullable<(typeof Article.Type)["relationships"]>;
type CommentsMeta = NonNullable<Relationships["comments"]["meta"]>;
type TagsMeta = NonNullable<Relationships["tags"]["meta"]>;
export const count = assertTrue<Equals<Required<CommentsMeta>["count"], number>>();
export const total = assertTrue<Equals<Required<TagsMeta>["total"], number>>();
export const source = assertTrue<Equals<TagsMeta["source"], string>>();

// The annotation type a recursive definition writes.
export const annotated: Relationship.paginated<typeof Tag, never, Relationship.CountMeta, "count"> =
  Relationship.paginated(() => Tag, { countable: true });

const all = Query.schema(Article, { withCount: true });
export const allNames =
  assertTrue<
    Equals<NonNullable<(typeof all.Type)["withCount"]>, ReadonlyArray<"comments" | "tags">>
  >();
const renamed = Query.schema(Article, {
  withCount: { parameter: "with-totals", relationships: ["tags"] },
});
export const renamedNames =
  assertTrue<Equals<NonNullable<(typeof renamed.Type)["with-totals"]>, ReadonlyArray<"tags">>>();
const off = Query.schema(Article, { include: true });
export const offKeys = assertTrue<Equals<keyof typeof off.Type, "include">>();

const list = Endpoint.list(Article, { withCount: ["comments"] });
type ListQuery = (typeof list)["~Query"]["Type"];
export const listNames =
  assertTrue<Equals<NonNullable<ListQuery["withCount"]>, ReadonlyArray<"comments">>>();
Endpoint.resource(Article, { endpoints: { get: { withCount: true } } });

// rejects: `drafts` is not declared `countable`
Endpoint.get(Article, { withCount: ["drafts"] });
// rejects: a to-one relationship is not countable
Relationship.one(() => Tag, { countable: true });
