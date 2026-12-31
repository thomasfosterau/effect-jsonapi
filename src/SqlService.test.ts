import { assert, describe, expect } from "vite-plus/test";
import { it } from "@effect/vitest";
import { SqliteClient } from "@effect/sql-sqlite-node";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { HttpApi } from "effect/http-api";
import * as ApiError from "./ApiError.js";
import * as Conformance from "./Conformance.js";
import * as CursorPagination from "./CursorPagination.js";
import type * as Filter from "./Filter.js";
import * as Group from "./Group.js";
import * as Middleware from "./Middleware.js";
import * as Pagination from "./Pagination.js";
import * as Query from "./Query.js";
import * as Relationship from "./Relationship.js";
import { layerPlatform } from "./Registry.js";
import { make as Resource } from "./Resource.js";
import * as ResourceService from "./ResourceService.js";
import * as SqlService from "./SqlService.js";

const Person = Resource("people", { attributes: { name: Schema.NonEmptyString } });
const Tag = Resource("tags", { attributes: { label: Schema.String } });
const Article = Resource("articles", {
  clientId: "optional",
  attributes: {
    title: Schema.NonEmptyString.annotate({ sqlColumn: "headline" }),
    rank: Schema.Int,
    published: Schema.optionalKey(Schema.Date),
  },
  relationships: {
    author: Relationship.one(() => Person, { writable: true, key: "authorId" }),
    editor: Relationship.optional(() => Person, { writable: true }),
    tags: Relationship.many(() => Tag),
  },
});

class NotFound extends ApiError.make<NotFound>()("NotFound", {
  status: 404,
  fields: { id: Schema.String },
}) {}

const Api = HttpApi.make("blog")
  .add(
    Group.resource(Article, {
      error: [NotFound, ApiError.DuplicateId],
      page: Query.Page.Offset,
      endpoints: { list: { filter: { author: Schema.optionalKey(Schema.String) } } },
    }),
  )
  .add(
    Group.resource(Person, {
      error: [NotFound, ApiError.DuplicateId],
      endpoints: { create: false, update: false, delete: false },
      relationships: false,
    }),
  );

const notFound = (id: string): NotFound | ApiError.DuplicateId => new NotFound({ id });
const conflict = (id: string) => new ApiError.DuplicateId({ id });
const at = (input: string): Date => DateTime.toDateUtc(DateTime.makeUnsafe(input));

// A fresh in-memory database with the blog's schema and rows.
const database = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE people (id TEXT PRIMARY KEY, name TEXT NOT NULL)`;
    yield* sql`CREATE TABLE tags (id TEXT PRIMARY KEY, label TEXT NOT NULL)`;
    yield* sql`CREATE TABLE articles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      headline TEXT NOT NULL,
      rank INTEGER NOT NULL,
      published TEXT,
      authorId TEXT NOT NULL,
      editor TEXT
    )`;
    yield* sql`CREATE TABLE article_tags (article_id TEXT NOT NULL, tag_id TEXT NOT NULL)`;
    yield* sql`INSERT INTO people (id, name) VALUES ('1', 'Dan'), ('2', 'Tyler')`;
    yield* sql`INSERT INTO tags (id, label) VALUES ('t1', 'news'), ('t2', 'opinion')`;
    yield* sql`INSERT INTO articles (headline, rank, published, authorId, editor) VALUES
      ('Bravo', 2, '2024-01-02T00:00:00.000Z', '1', NULL),
      ('Alpha', 1, NULL, '2', '1'),
      ('Charlie', 3, NULL, '1', NULL)`;
    yield* sql`INSERT INTO article_tags (article_id, tag_id) VALUES ('1', 't1'), ('1', 't2'), ('3', 't2')`;
  }),
).pipe(Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })));

const services = Effect.fn("services")(function* () {
  const articles = yield* SqlService.make(Article, {
    table: "articles",
    notFound,
    conflict,
    relationships: { tags: { table: "article_tags", from: "article_id", to: "tag_id" } },
  });
  const people = yield* SqlService.make(Person, { table: "people", notFound, conflict });
  const tags = yield* SqlService.make(Tag, { table: "tags", notFound, conflict });

  return { articles, people, tags };
});

const ids = (page: ResourceService.Page<{ readonly id: string }>) =>
  page.items.map((item) => item.id);

describe("SqlService.make", () => {
  it.effect("reads a row, its to-one columns and its join-table members", () =>
    Effect.gen(function* () {
      const { articles } = yield* services();
      const article = yield* articles.find(Article.Id.make("1"), {});
      expect(article).toEqual({
        type: "articles",
        id: "1",
        attributes: { title: "Bravo", rank: 2, published: at("2024-01-02T00:00:00.000Z") },
        relationships: {
          author: { data: { type: "people", id: "1" } },
          editor: { data: null },
          tags: {
            data: [
              { type: "tags", id: "t1" },
              { type: "tags", id: "t2" },
            ],
          },
        },
      });
      const missing = yield* Effect.flip(articles.find(Article.Id.make("9"), {}));
      expect(missing).toEqual(notFound("9"));
    }).pipe(Effect.provide(database)),
  );

  it.effect("loads a batch in one statement per table", () =>
    Effect.gen(function* () {
      const { articles } = yield* services();
      const found = yield* ResourceService.includeTarget(articles)(["3", "1", "9"]);
      expect(found.map((article) => article.id).toSorted()).toEqual(["1", "3"]);
    }).pipe(Effect.provide(database)),
  );

  it.effect("filters by a field map, sorts and pages", () =>
    Effect.gen(function* () {
      const { articles } = yield* services();
      const list = articles.list;
      expect(
        ids(yield* list({ filter: { author: "1" }, sort: [{ field: "rank", direction: "desc" }] })),
      ).toEqual(["3", "1"]);
      const page = yield* list({
        sort: [{ field: "title", direction: "asc" }],
        page: { offset: 1, limit: 1 },
      });
      expect(ids(page)).toEqual(["1"]);
      expect(page.total).toBe(3);
      expect(ids(yield* list({ page: { number: 2, size: 2 } }))).toEqual(["3"]);
    }).pipe(Effect.provide(database)),
  );

  it.effect("pages a resolved offset page, defaults applied", () =>
    Effect.gen(function* () {
      const { articles } = yield* services();
      const page = yield* articles.list({
        pagination: { offset: 1, limit: Option.some(1) } satisfies Pagination.OffsetPage,
      });
      expect(ids(page)).toEqual(["2"]);
    }).pipe(Effect.provide(database)),
  );

  it.effect("answers at most maxPageSize rows, whatever the request pages", () =>
    Effect.gen(function* () {
      const articles = yield* SqlService.make(Article, {
        table: "articles",
        notFound,
        conflict,
        relationships: { tags: { table: "article_tags", from: "article_id", to: "tag_id" } },
        maxPageSize: 2,
      });
      const unpaged = yield* articles.list({});
      expect(ids(unpaged)).toEqual(["1", "2"]);
      expect(unpaged.total).toBe(3);
      expect(ids(yield* articles.list({ page: { offset: 0, limit: 1_000 } }))).toEqual(["1", "2"]);
      expect(ids(yield* articles.list({ page: { offset: 1 } }))).toEqual(["2", "3"]);
      expect(
        ids(
          yield* articles.list({
            pagination: { offset: 0, limit: Option.none() } satisfies Pagination.OffsetPage,
          }),
        ),
      ).toEqual(["1", "2"]);
      const { articles: unbounded } = yield* services();
      expect(ids(yield* unbounded.list({}))).toEqual(["1", "2", "3"]);
      const lifted = yield* SqlService.make(Person, {
        table: "people",
        notFound,
        conflict,
        maxPageSize: Infinity,
      });
      expect(ids(yield* lifted.list({}))).toEqual(["1", "2"]);
    }).pipe(Effect.provide(database)),
  );

  it.effect("pages by cursor in the sort order, forwards and backwards", () =>
    Effect.gen(function* () {
      const articles = yield* SqlService.make<
        typeof Article,
        NotFound | CursorPagination.InvalidCursor | ApiError.DuplicateId
      >(Article, {
        table: "articles",
        notFound,
        conflict,
        invalidCursor: (parameter) => new CursorPagination.InvalidCursor({ parameter }),
        relationships: { tags: { table: "article_tags", from: "article_id", to: "tag_id" } },
      });
      const sort = [{ field: "title", direction: "asc" as const }];
      const cursor = (page: Partial<Pagination.CursorPage>): Pagination.CursorPage => ({
        size: 2,
        after: Option.none(),
        before: Option.none(),
        order: Option.none(),
        ...page,
      });
      // Alpha (2), Bravo (1), Charlie (3)
      const first = yield* articles.list({ sort, pagination: cursor({}) });
      expect(ids(first)).toEqual(["2", "1"]);
      expect(first.served).toMatchObject({
        first: Option.some("2"),
        last: Option.some("1"),
        hasPrev: Option.some(false),
        hasNext: Option.some(true),
        total: 3,
      });
      const next = yield* articles.list({ sort, pagination: cursor({ after: Option.some("1") }) });
      expect(ids(next)).toEqual(["3"]);
      expect(next.served).toMatchObject({ hasNext: Option.some(false) });
      const back = yield* articles.list({ sort, pagination: cursor({ before: Option.some("3") }) });
      expect(ids(back)).toEqual(["2", "1"]);
      expect(back.served).toMatchObject({
        hasPrev: Option.some(false),
        hasNext: Option.some(true),
      });
      const descending = yield* articles.list({
        sort: [{ field: "rank", direction: "desc" }],
        pagination: cursor({ after: Option.some("3"), size: 1 }),
      });
      expect(ids(descending)).toEqual(["1"]);
      const stale = yield* Effect.flip(
        articles.list({ sort, pagination: cursor({ after: Option.some("99") }) }),
      );
      expect(stale).toBeInstanceOf(CursorPagination.InvalidCursor);
    }).pipe(Effect.provide(database)),
  );

  it.effect("walks a cursor page over a NULL sort column without dropping rows", () =>
    Effect.gen(function* () {
      const articles = yield* SqlService.make<
        typeof Article,
        NotFound | CursorPagination.InvalidCursor | ApiError.DuplicateId
      >(Article, {
        table: "articles",
        notFound,
        conflict,
        invalidCursor: (parameter) => new CursorPagination.InvalidCursor({ parameter }),
        relationships: { tags: { table: "article_tags", from: "article_id", to: "tag_id" } },
      });
      const sort = [{ field: "published", direction: "asc" as const }];
      const cursor = (page: Partial<Pagination.CursorPage>): Pagination.CursorPage => ({
        size: 2,
        after: Option.none(),
        before: Option.none(),
        order: Option.none(),
        ...page,
      });
      // NULLS LAST ascending: Bravo (published set), then the NULLs by id.
      const first = yield* articles.list({ sort, pagination: cursor({}) });
      expect(ids(first)).toEqual(["1", "2"]);
      // A cursor on a NULL row must still reach the rows after it.
      const next = yield* articles.list({ sort, pagination: cursor({ after: Option.some("2") }) });
      expect(ids(next)).toEqual(["3"]);
      const back = yield* articles.list({ sort, pagination: cursor({ before: Option.some("3") }) });
      expect(ids(back)).toEqual(["1", "2"]);
      // Descending pins NULLS FIRST: the NULL rows lead, by id.
      const desc = yield* articles.list({
        sort: [{ field: "published", direction: "desc" as const }],
        pagination: cursor({}),
      });
      expect(ids(desc)).toEqual(["2", "3"]);
      const afterNull = yield* articles.list({
        sort: [{ field: "published", direction: "desc" as const }],
        pagination: cursor({ after: Option.some("3"), size: 2 }),
      });
      expect(ids(afterNull)).toEqual(["1"]);
    }).pipe(Effect.provide(database)),
  );

  it.effect("serves an offset page with no limit (LIMIT -1 on SQLite)", () =>
    Effect.gen(function* () {
      const { articles } = yield* services();
      // Through the strategy's resolved page: an offset with no limit.
      const paged = yield* articles.list({
        pagination: { offset: 1, limit: Option.none() } satisfies Pagination.OffsetPage,
      });
      expect(ids(paged)).toEqual(["2", "3"]);
      expect(paged.total).toBe(3);
      // And through bare page fields.
      const bare = yield* articles.list({ page: { offset: 1 } });
      expect(ids(bare)).toEqual(["2", "3"]);
    }).pipe(Effect.provide(database)),
  );

  it.effect("translates a Filter grammar tree", () =>
    Effect.gen(function* () {
      const { articles } = yield* services();
      const where = (node: Filter.Node) =>
        Effect.map(
          // @ts-expect-error: a list query types `filter` as the flat record; SqlService also takes a grammar tree.
          articles.list({ filter: node, sort: [{ field: "rank", direction: "asc" }] }),
          ids,
        );
      expect(yield* where({ _tag: "Compare", op: "gte", field: "rank", value: 2 })).toEqual([
        "1",
        "3",
      ]);
      expect(yield* where({ _tag: "In", field: "title", values: ["Alpha", "Charlie"] })).toEqual([
        "2",
        "3",
      ]);
      expect(yield* where({ _tag: "IsNull", field: "editor", negated: false })).toEqual(["1", "3"]);
      expect(yield* where({ _tag: "Text", op: "contains", field: "title", value: "ar" })).toEqual([
        "3",
      ]);
      // Case-sensitive, as `LIKE` is not.
      expect(yield* where({ _tag: "Text", op: "startsWith", field: "title", value: "b" })).toEqual(
        [],
      );
      expect(yield* where({ _tag: "Text", op: "endsWith", field: "title", value: "" })).toEqual([
        "2",
        "1",
        "3",
      ]);
      expect(
        yield* where({
          _tag: "Or",
          members: [
            { _tag: "Compare", op: "eq", field: "author", value: "2" },
            {
              _tag: "Not",
              member: {
                _tag: "Compare",
                op: "lt",
                field: "published",
                value: at("2025-01-01"),
              },
            },
          ],
        }),
      ).toEqual(["2"]);
      expect(yield* where({ _tag: "And", members: [] })).toEqual(["2", "1", "3"]);
      expect(yield* where({ _tag: "Or", members: [] })).toEqual([]);
    }).pipe(Effect.provide(database)),
  );

  it.effect("translates a custom operator through its SQL, and dies without one", () =>
    Effect.gen(function* () {
      const like = yield* SqlService.make(Article, {
        table: "articles",
        notFound,
        conflict,
        relationships: { tags: { table: "article_tags", from: "article_id", to: "tag_id" } },
        operators: {
          like: (sql, column, value) => {
            assert(Predicate.isString(value));
            return sql`${column} LIKE ${value}`;
          },
        },
      });
      const node: Filter.Custom = { _tag: "Custom", op: "like", field: "title", value: "%har%" };
      // @ts-expect-error: a list query types `filter` as the flat record; SqlService also takes a grammar tree.
      expect(ids(yield* like.list({ filter: node }))).toEqual(["3"]);
      const { articles } = yield* services();
      // @ts-expect-error: a list query types `filter` as the flat record; SqlService also takes a grammar tree.
      const exit = yield* Effect.exit(articles.list({ filter: node }));
      expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true);
    }).pipe(Effect.provide(database)),
  );

  it.effect("writes rows, columns and join-table members", () =>
    Effect.gen(function* () {
      const { articles } = yield* services();
      const created = yield* articles.create({
        type: "articles",
        attributes: { title: "Delta", rank: 4 },
        relationships: {
          author: { data: { type: "people", id: Person.Id.make("2") } },
          tags: { data: [{ type: "tags", id: Tag.Id.make("t1") }] },
        },
      });
      expect(created.id).toBe("4");
      expect(created.relationships?.tags.data).toEqual([{ type: "tags", id: "t1" }]);

      const updated = yield* articles.update(Article.Id.make("4"), {
        type: "articles",
        id: Article.Id.make("4"),
        attributes: { title: "Echo" },
        relationships: { editor: { data: { type: "people", id: Person.Id.make("1") } } },
      });
      expect(updated.attributes).toEqual({ title: "Echo", rank: 4 });
      expect(updated.relationships?.editor.data).toEqual({ type: "people", id: "1" });

      yield* articles.addToRelationship(Article.Id.make("4"), "tags", [
        { type: "tags", id: "t1" },
        { type: "tags", id: "t2" },
      ]);
      expect(yield* articles.count(["1", "2", "4"], "tags")).toEqual({ 1: 2, 4: 2 });
      yield* articles.removeFromRelationship(Article.Id.make("4"), "tags", [
        { type: "tags", id: "t1" },
      ]);
      yield* articles.setRelationship(Article.Id.make("4"), "author", { type: "people", id: "1" });
      const linked = yield* articles.find(Article.Id.make("4"), {});
      expect(linked.relationships?.tags.data).toEqual([{ type: "tags", id: "t2" }]);
      expect(linked.relationships?.author.data).toEqual({ type: "people", id: "1" });

      yield* articles.delete(Article.Id.make("4"));
      expect(yield* Effect.flip(articles.find(Article.Id.make("4"), {}))).toEqual(notFound("4"));
      const sql = yield* SqlClient.SqlClient;
      expect(yield* sql`SELECT * FROM article_tags WHERE article_id = '4'`).toEqual([]);
    }).pipe(Effect.provide(database)),
  );

  it.effect("answers a duplicate client-generated id with the conflict failure, not a defect", () =>
    Effect.gen(function* () {
      const { articles } = yield* services();
      const exit = yield* Effect.exit(
        articles.create({
          type: "articles",
          id: Article.Id.make("1"),
          attributes: { title: "Hijack", rank: 9 },
          relationships: {
            author: { data: { type: "people", id: Person.Id.make("2") } },
            tags: { data: [] },
          },
        }),
      );
      // A typed 409 failure, not a SqlError defect (which would be a 500).
      expect(exit).toEqual(Exit.fail(conflict("1")));
      const original = yield* articles.find(Article.Id.make("1"), {});
      expect(original.attributes.title).toBe("Bravo");
    }).pipe(Effect.provide(database)),
  );
});

// The blog served over the database.
const live = Layer.unwrap(
  Effect.map(services(), ({ articles, people, tags }) =>
    Layer.mergeAll(
      ResourceService.layer(Api, "articles", Article, articles, {
        include: {
          people: ResourceService.includeTarget(people),
          tags: ResourceService.includeTarget(tags),
        },
        missingTarget: (identifier) => notFound(identifier.id),
      }),
      ResourceService.layer(Api, "people", Person, people),
    ),
  ),
).pipe(Layer.provideMerge(Middleware.layer), Layer.provide(database));

const failedRules = (options: Conformance.Options) =>
  Conformance.verify(Api, {
    tiers: ["spec"],
    ids: { articles: "1", people: "1" },
    ...options,
  }).pipe(
    Effect.provide(Layer.mergeAll(live, layerPlatform)),
    Effect.scoped,
    Effect.map((report) =>
      report.outcomes
        .filter((outcome) => Predicate.isTagged(outcome, "Failed"))
        .map((outcome) => outcome.rule.id),
    ),
  );

describe("SqlService under the conformance kit", () => {
  it.effect("passes every spec read rule", () =>
    Effect.map(failedRules({}), (failed) => expect(failed).toEqual([])),
  );

  it.effect("passes every spec write rule", () =>
    Effect.map(
      failedRules({
        mutating: true,
        writes: {
          articles: {
            create: () => ({
              type: "articles",
              attributes: { title: "Probe", rank: 9 },
              relationships: { author: { data: { type: "people", id: "1" } } },
            }),
            update: () => ({ attributes: { title: "Probe (updated)" } }),
          },
        },
      }),
      (failed) => expect(failed).toEqual([]),
    ),
  );
});
