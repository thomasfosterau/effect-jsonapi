import { it } from "@effect/vitest";
import { SqliteClient } from "@effect/sql-sqlite-node";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { describe, expect } from "vite-plus/test";
import * as ApiError from "./ApiError.js";
import * as Relationship from "./Relationship.js";
import * as Resource from "./Resource.js";
import * as ResourceService from "./ResourceService.js";
import * as SqlService from "./SqlService.js";

const Tag = Resource.make("tags", { attributes: { label: Schema.String } });

const Article = Resource.make("articles", {
  attributes: { title: Schema.String, rev: Schema.String },
  relationships: { tags: Relationship.many(() => Tag) },
  version: { attribute: "rev" },
});

const MetaArticle = Resource.make("articles", {
  attributes: { title: Schema.String, rev: Schema.String },
  meta: Schema.Struct({ rev: Schema.String }),
  version: { meta: "rev" },
});

const database = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE articles (id TEXT PRIMARY KEY, title TEXT NOT NULL, rev TEXT NOT NULL)`;
    yield* sql`CREATE TABLE article_tags (article_id TEXT NOT NULL, tag_id TEXT NOT NULL)`;
    yield* sql`INSERT INTO articles (id, title, rev) VALUES ('1', 'old', '1')`;
    yield* sql`INSERT INTO article_tags (article_id, tag_id) VALUES ('1', 't1')`;
  }),
).pipe(Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })));

const service = SqlService.make(Article, {
  table: "articles",
  notFound: (id): ApiError.NotFound | ApiError.DuplicateId =>
    new ApiError.NotFound({ detail: `Missing ${id}` }),
  conflict: (id) => new ApiError.DuplicateId({ id }),
  relationships: { tags: { table: "article_tags", from: "article_id", to: "tag_id" } },
});

const match = (value: string): ResourceService.WriteOptions => ({
  ifMatch: Option.some([{ _tag: "Strong", value }]),
});

const data = (rev: string) => ({
  type: "articles" as const,
  id: Article.Id.make("1"),
  attributes: { title: "new", rev },
});

describe("SqlService conditional writes", () => {
  it.effect("checks the version in UPDATE and DELETE, leaving stale writes untouched", () =>
    Effect.gen(function* () {
      const articles = yield* service;
      const id = Article.Id.make("1");

      const staleUpdate = yield* Effect.flip(articles.update(id, data("2"), match("stale")));
      expect(staleUpdate).toBeInstanceOf(ApiError.PreconditionFailed);
      expect((yield* articles.find(id, {})).attributes).toMatchObject({ title: "old", rev: "1" });

      const updated = yield* articles.update(id, data("2"), {
        ifMatch: Option.some([
          { _tag: "Strong", value: "stale" },
          { _tag: "Strong", value: "1" },
        ] as const),
      });
      expect(updated.attributes).toMatchObject({ title: "new", rev: "2" });

      const staleDelete = yield* Effect.flip(articles.delete(id, match("1")));
      expect(staleDelete).toBeInstanceOf(ApiError.PreconditionFailed);
      expect((yield* articles.find(id, {})).attributes).toMatchObject({ rev: "2" });
      const sql = yield* SqlClient.SqlClient;
      expect(yield* sql`SELECT tag_id FROM article_tags WHERE article_id = '1'`).toEqual([
        { tag_id: "t1" },
      ]);

      yield* articles.delete(id, match("2"));
      expect(yield* Effect.flip(articles.find(id, {}))).toBeInstanceOf(ApiError.NotFound);
      expect(yield* sql`SELECT tag_id FROM article_tags WHERE article_id = '1'`).toEqual([]);
    }).pipe(Effect.provide(database)),
  );

  it.effect("checks a precondition even when the update has no attribute assignments", () =>
    Effect.gen(function* () {
      const articles = yield* service;
      const result = yield* Effect.flip(
        articles.update(
          Article.Id.make("1"),
          { type: "articles", id: Article.Id.make("1"), attributes: {} },
          match("stale"),
        ),
      );
      expect(result).toBeInstanceOf(ApiError.PreconditionFailed);
      expect((yield* articles.find(Article.Id.make("1"), {})).attributes).toMatchObject({
        title: "old",
        rev: "1",
      });
    }).pipe(Effect.provide(database)),
  );

  it.effect("rejects a weak validator without requiring a meta version column", () =>
    Effect.gen(function* () {
      const articles = yield* SqlService.make(MetaArticle, {
        table: "articles",
        notFound: (id): ApiError.NotFound | ApiError.DuplicateId =>
          new ApiError.NotFound({ detail: `Missing ${id}` }),
        conflict: (id) => new ApiError.DuplicateId({ id }),
      });
      const result = yield* Effect.flip(
        articles.update(
          MetaArticle.Id.make("1"),
          {
            type: "articles",
            id: MetaArticle.Id.make("1"),
            attributes: { title: "new", rev: "2" },
          },
          { ifMatch: Option.some([{ _tag: "Weak", value: "1" } as const]) },
        ),
      );
      expect(result).toBeInstanceOf(ApiError.PreconditionFailed);
    }).pipe(Effect.provide(database)),
  );
});
