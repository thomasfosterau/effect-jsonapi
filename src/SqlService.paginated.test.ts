import { expect } from "vite-plus/test";
import { layer } from "@effect/vitest";
import { SqliteClient } from "@effect/sql-sqlite-node";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as ApiError from "./ApiError.js";
import * as CursorPagination from "./CursorPagination.js";
import type * as Pagination from "./Pagination.js";
import * as Relationship from "./Relationship.js";
import { make as Resource } from "./Resource.js";
import type * as ResourceService from "./ResourceService.js";
import * as SqlService from "./SqlService.js";

const Person = Resource("people", { attributes: { name: Schema.String } });
const Comment = Resource("comments", {
  attributes: { body: Schema.String, votes: Schema.Int },
});
const Article = Resource("articles", {
  attributes: { title: Schema.String },
  relationships: {
    comments: Relationship.paginated(() => Comment, {
      order: [{ field: "votes", direction: "desc" }],
    }),
    readers: Relationship.paginated(() => Person),
    likes: Relationship.paginated(() => Person),
  },
});

class NotFound extends ApiError.make<NotFound>()("NotFound", {
  status: 404,
  fields: { id: Schema.String },
}) {}

const database = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE articles (id TEXT PRIMARY KEY, title TEXT NOT NULL)`;
    yield* sql`CREATE TABLE comments (id TEXT PRIMARY KEY, body TEXT NOT NULL, votes INTEGER NOT NULL, article_id TEXT NOT NULL)`;
    yield* sql`CREATE TABLE people (id TEXT PRIMARY KEY, name TEXT NOT NULL)`;
    yield* sql`CREATE TABLE article_readers (article_id TEXT NOT NULL, person_id TEXT NOT NULL)`;
    yield* sql`INSERT INTO articles (id, title) VALUES ('a1', 'Hello'), ('a2', 'World')`;
    yield* sql`INSERT INTO comments (id, body, votes, article_id) VALUES
      ('c1', 'First', 1, 'a1'),
      ('c2', 'Second', 5, 'a1'),
      ('c3', 'Third', 3, 'a1'),
      ('c4', 'Elsewhere', 9, 'a2')`;
    yield* sql`INSERT INTO people (id, name) VALUES ('p1', 'Dan'), ('p2', 'Tyler'), ('p3', 'Ana')`;
    yield* sql`INSERT INTO article_readers (article_id, person_id) VALUES ('a1', 'p3'), ('a1', 'p1'), ('a2', 'p2')`;
  }),
).pipe(Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })));

const articles = SqlService.make<
  typeof Article,
  NotFound | CursorPagination.InvalidCursor | ApiError.DuplicateId
>(Article, {
  table: "articles",
  notFound: (id): NotFound | ApiError.DuplicateId => new NotFound({ id }),
  conflict: (id) => new ApiError.DuplicateId({ id }),
  invalidCursor: (parameter) => new CursorPagination.InvalidCursor({ parameter }),
  relationships: {
    comments: { target: { table: "comments" }, owner: { column: "article_id" } },
    readers: {
      target: { table: "people" },
      owner: { table: "article_readers", from: "article_id", to: "person_id" },
    },
  },
});

const ids = (page: ResourceService.Page<{ readonly id: string }>) =>
  page.items.map((item) => item.id);

layer(database)("SqlService.make, paginated relationships", (it) => {
  it.effect("pages the members a column ties to the resource, in the declared order", () =>
    Effect.gen(function* () {
      const service = yield* articles;
      const all = yield* service.related(Article.Id.make("a1"), "comments", {});
      expect(ids(all)).toEqual(["c2", "c3", "c1"]);
      expect(all.total).toBe(3);
      expect(all.items[0]).toMatchObject({ type: "comments", attributes: { body: "Second" } });
      const sorted = yield* service.related(Article.Id.make("a1"), "comments", {
        sort: [{ field: "body", direction: "asc" }],
        page: { offset: 1, limit: 1 },
      });
      expect(ids(sorted)).toEqual(["c2"]);
      expect(sorted.total).toBe(3);
    }),
  );

  it.effect("pages the members a join table ties to the resource, by cursor", () =>
    Effect.gen(function* () {
      const service = yield* articles;
      const cursor = (page: Partial<Pagination.CursorPage>): Pagination.CursorPage => ({
        size: 1,
        after: Option.none(),
        before: Option.none(),
        order: Option.none(),
        ...page,
      });
      const first = yield* service.related(Article.Id.make("a1"), "readers", {
        pagination: cursor({}),
      });
      expect(ids(first)).toEqual(["p1"]);
      expect(first.served).toMatchObject({ hasNext: Option.some(true), total: 2 });
      const next = yield* service.related(Article.Id.make("a1"), "readers", {
        pagination: cursor({ after: Option.some("p1") }),
      });
      expect(ids(next)).toEqual(["p3"]);
      expect(next.served).toMatchObject({ hasNext: Option.some(false) });
      const outside = yield* Effect.flip(
        service.related(Article.Id.make("a1"), "readers", {
          pagination: cursor({ after: Option.some("p9") }),
        }),
      );
      expect(outside).toBeInstanceOf(CursorPagination.InvalidCursor);
    }),
  );

  it.effect("counts the members of many resources at once, through either owner", () =>
    Effect.gen(function* () {
      const service = yield* articles;
      const owners = ["a1", "a2", "a9"];
      expect(yield* service.count(owners, "comments")).toEqual({ a1: 3, a2: 1 });
      // `readers` pages the stored people, so a join row naming none, or
      // naming one twice, counts for nothing.
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO article_readers (article_id, person_id) VALUES ('a2', 'p2'), ('a2', 'gone')`;
      expect(yield* service.count(owners, "readers")).toEqual({ a1: 2, a2: 1 });
      const { total } = yield* service.related(Article.Id.make("a2"), "readers", {});
      expect(total).toBe(1);
      expect(yield* service.count([], "comments")).toEqual({});
      const exit = yield* Effect.exit(service.count(owners, "likes"));
      expect(String(exit)).toMatch(/has no storage/);
    }),
  );

  it.effect("fails for a missing resource, and dies for a relationship with no storage", () =>
    Effect.gen(function* () {
      const service = yield* articles;
      const missing = yield* Effect.flip(service.related(Article.Id.make("a9"), "comments", {}));
      expect(missing).toBeInstanceOf(NotFound);
      const exit = yield* Effect.exit(service.related(Article.Id.make("a1"), "likes", {}));
      expect(Exit.isFailure(exit)).toBe(true);
      expect(String(exit)).toMatch(/needs a \{ target, owner \}/);
    }),
  );
});
