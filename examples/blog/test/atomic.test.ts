/**
 * End-to-end test of the blog example's atomic operations endpoint
 * (https://jsonapi.org/ext/atomic/): real HTTP round-trips through the
 * in-memory `HttpApiTest` client, exercising multi-operation requests,
 * lid-based references, relationship operations (including on `paginated`
 * relationships) and all-or-nothing semantics.
 */
import { layer } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import { assert, describe, expect, expectTypeOf } from "vite-plus/test";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import { HttpApiTest, OpenApi } from "effect/http-api";
import { ApiError, Atomic, Middleware, Registry } from "@thomasfosterau/effect-jsonapi";
import { Api } from "../api.js";
import { ArticleNotFound, CommentNotFound, PersonNotFound, TagNotFound } from "../errors.js";
import {
  ArticlesLive,
  CommentsLive,
  OperationsLive,
  sampleArticle,
  sampleAuthor,
  sampleComments,
  sampleTag,
} from "../handlers.js";
import { Article, Comment, Person, Tag } from "../resources.js";

const at = (input: string | number): Date => DateTime.toDateUtc(DateTime.makeUnsafe(input));
const now = (): Date => DateTime.toDateUtc(DateTime.nowUnsafe());

const buildClient = HttpApiTest.groups(Api, ["articles", "comments", "operations"]);

const middleware = Middleware.layerWith({ extensions: [Atomic.EXTENSION_URI] });

const jsonText = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

// What the effects under test read: the group services of the live layers, and
// the platform services `HttpApiTest` names but a JSON:API never uses.
const Provided = Layer.mergeAll(
  Layer.provideMerge(Layer.mergeAll(ArticlesLive, CommentsLive, OperationsLive), middleware),
  Registry.layerPlatform,
);

const run = <A, E>(
  effect: Effect.Effect<A, E, Layer.Success<typeof Provided> | Scope.Scope>,
): Effect.Effect<A, E, Layer.Success<typeof Provided>> => Effect.scoped(effect);

const runExit = <A, E>(
  effect: Effect.Effect<A, E, Layer.Success<typeof Provided> | Scope.Scope>,
): Effect.Effect<Exit.Exit<A, E>, never, Layer.Success<typeof Provided>> =>
  Effect.exit(Effect.scoped(effect));

// Every test gets a fresh in-memory application.
layer(Provided, { buildPerTest: true })((it) => {
  describe("atomic operations: creating with lids", () => {
    it.effect("creates an article and a comment linked to it by lid, atomically", () =>
      Effect.gen(function* () {
        const { document, linkage } = yield* run(
          Effect.gen(function* () {
            const client = yield* buildClient;
            const document = yield* client.operations.operations({
              payload: Atomic.request(
                // 1. create an article — it has no id yet, so it declares a lid.
                //    `author` is a required (`one`) relationship.
                Atomic.add(Article, {
                  lid: "a1",
                  attributes: {
                    title: "Atomic bikeshedding",
                    body: "Both or neither.",
                    createdAt: at("2024-06-01T00:00:00.000Z"),
                  },
                  relationships: {
                    author: { data: Person.ref(sampleAuthor.id) },
                    tags: { data: [Tag.ref(sampleTag.id)] },
                  },
                }),
                // 2. create a comment on it
                Atomic.add(Comment, {
                  lid: "c1",
                  attributes: { body: "Witty remark" },
                  relationships: { author: { data: Person.ref(sampleAuthor.id) } },
                }),
                // 3. link the comment into the article's paginated comments
                //    relationship — both sides referenced by lid
                Atomic.addToRelationship(Article, { lid: "a1" }, "comments", [
                  Comment.lidRef("c1"),
                ]),
              ),
            });

            // the paginated comments relationship is only reachable through its
            // relationship endpoint — verify the linkage landed there
            const articleIdData = document["atomic:results"][0]?.data;
            assert.exists(articleIdData);
            const articleId = articleIdData.id;
            const linkage = yield* client.articles.commentsRelationship({
              params: { id: Article.Id.make(articleId) },
              query: {},
            });

            return { document, linkage };
          }),
        );

        const results = document["atomic:results"];
        expect(results).toHaveLength(3);

        // results arrive in operation order; relationship operations return no data
        const article = results[0]?.data;
        const comment = results[1]?.data;
        expect(article?.type).toBe("articles");
        expect(comment?.type).toBe("comments");
        expect(results[2]?.data).toBeUndefined();

        assert(article?.type === "articles");
        assert(comment?.type === "comments");
        expect(article.attributes.createdAt).toBeInstanceOf(Date);
        // the data union is discriminated by `type`
        expectTypeOf(article.attributes.title).toEqualTypeOf<string>();
        expectTypeOf(comment.attributes.body).toEqualTypeOf<string>();
        // the lid-based linkage was resolved to the comment's real id
        expect(linkage.data.map((ref) => ref.id)).toEqual([comment.id]);
      }),
    );

    it.effect("the created resources are visible through the regular endpoints", () =>
      Effect.gen(function* () {
        const fetched = yield* run(
          Effect.gen(function* () {
            const client = yield* buildClient;

            const created = yield* client.operations.operations({
              payload: Atomic.request(
                Atomic.add(Article, {
                  attributes: {
                    title: "Fetch me later",
                    body: "",
                    createdAt: at("2024-06-02T00:00:00.000Z"),
                  },
                  relationships: {
                    author: { data: Person.ref(sampleAuthor.id) },
                  },
                }),
              ),
            });

            const idData = created["atomic:results"][0]?.data;

            assert.exists(idData);

            const id = idData.id;
            return yield* client.articles.get({ params: { id: Article.Id.make(id) }, query: {} });
          }),
        );

        expect(fetched.data?.attributes.title).toBe("Fetch me later");
      }),
    );
  });

  describe("atomic operations: updating and removing", () => {
    it.effect("updates and removes resources in one request", () =>
      Effect.gen(function* () {
        const document = yield* run(
          Effect.gen(function* () {
            const client = yield* buildClient;

            // create a comment to remove (so the sample data stays intact)
            const created = yield* client.operations.operations({
              payload: Atomic.request(
                Atomic.add(Comment, {
                  attributes: { body: "Doomed" },
                  relationships: { author: { data: Person.ref(sampleAuthor.id) } },
                }),
              ),
            });
            const doomedIdData = created["atomic:results"][0]?.data;
            assert.exists(doomedIdData);
            const doomedId = doomedIdData.id;

            return yield* client.operations.operations({
              payload: Atomic.request(
                Atomic.update(Article, {
                  id: sampleArticle.id,
                  attributes: { title: "Atomically retitled" },
                }),
                Atomic.remove(Comment, doomedId),
              ),
            });
          }),
        );

        const results = document["atomic:results"];
        expect(results).toHaveLength(2);
        // updates return the updated resource; removals return no data
        expect(results[0]?.data?.attributes).toMatchObject({ title: "Atomically retitled" });
        expect(results[1]?.data).toBeUndefined();
      }),
    );

    it.effect("removes a resource created earlier in the same request, by lid", () =>
      Effect.gen(function* () {
        const document = yield* run(
          Effect.gen(function* () {
            const client = yield* buildClient;
            return yield* client.operations.operations({
              payload: Atomic.request(
                Atomic.add(Comment, {
                  lid: "ephemeral",
                  attributes: { body: "Now you see me" },
                  relationships: { author: { data: Person.ref(sampleAuthor.id) } },
                }),
                Atomic.remove(Comment, { lid: "ephemeral" }),
              ),
            });
          }),
        );

        expect(document["atomic:results"]).toHaveLength(2);
        expect(document["atomic:results"][1]?.data).toBeUndefined();
      }),
    );
  });

  describe("atomic operations: relationship operations", () => {
    it.effect("replaces a required (`one`) to-one relationship", () =>
      Effect.gen(function* () {
        const document = yield* run(
          Effect.gen(function* () {
            const client = yield* buildClient;

            // create a second person to point the comment's author at
            const comment = sampleComments[0];
            if (comment === undefined) return yield* Effect.die("no sample comment");
            return yield* client.operations.operations({
              payload: Atomic.request(
                // `one` relationships are replaced with another identifier — never null
                Atomic.updateRelationship(
                  Comment,
                  comment.id,
                  "author",
                  Person.ref(sampleAuthor.id),
                ),
              ),
            });
          }),
        );

        // relationship operations return no data
        expect(document["atomic:results"]).toEqual([{}]);
      }),
    );

    it.effect("replaces an article's tags (`many`, inline linkage)", () =>
      Effect.gen(function* () {
        const { after, document } = yield* run(
          Effect.gen(function* () {
            const client = yield* buildClient;
            const document = yield* client.operations.operations({
              payload: Atomic.request(
                Atomic.updateRelationship(Article, sampleArticle.id, "tags", []),
              ),
            });
            const after = yield* client.articles.get({
              params: { id: sampleArticle.id },
              query: {},
            });
            // restore the original tag for other tests
            yield* client.operations.operations({
              payload: Atomic.request(
                Atomic.updateRelationship(Article, sampleArticle.id, "tags", [
                  Tag.ref(sampleTag.id),
                ]),
              ),
            });

            return { after, document };
          }),
        );

        expect(document["atomic:results"]).toEqual([{}]);
        expect(after.data?.relationships?.tags?.data).toEqual([]);
      }),
    );

    it.effect("adds to and removes from a `paginated` relationship", () =>
      Effect.gen(function* () {
        const { added, removed } = yield* run(
          Effect.gen(function* () {
            const client = yield* buildClient;

            // create a standalone comment, then link it to the article's comments
            const created = yield* client.operations.operations({
              payload: Atomic.request(
                Atomic.add(Comment, {
                  lid: "linked",
                  attributes: { body: "Link me" },
                  relationships: { author: { data: Person.ref(sampleAuthor.id) } },
                }),
                Atomic.addToRelationship(Article, sampleArticle.id, "comments", [
                  Comment.lidRef("linked"),
                ]),
              ),
            });

            const commentIdData = created["atomic:results"][0]?.data;

            assert.exists(commentIdData);

            const commentId = commentIdData.id;
            const afterAdd = yield* client.articles.commentsRelationship({
              params: { id: sampleArticle.id },
              query: {},
            });

            // now unlink it again
            yield* client.operations.operations({
              payload: Atomic.request(
                Atomic.removeFromRelationship(Article, sampleArticle.id, "comments", [
                  Comment.ref(commentId),
                ]),
              ),
            });
            const afterRemove = yield* client.articles.commentsRelationship({
              params: { id: sampleArticle.id },
              query: {},
            });

            return {
              added: afterAdd.data.map((ref) => ref.id),
              removed: afterRemove.data.map((ref) => ref.id),
            };
          }),
        );

        expect(added.length).toBe(removed.length + 1);
      }),
    );
  });

  describe("atomic operations: all-or-nothing", () => {
    it.effect("a failing operation rolls back every earlier operation", () =>
      Effect.gen(function* () {
        const exit = yield* runExit(
          Effect.gen(function* () {
            const client = yield* buildClient;
            return yield* client.operations.operations({
              payload: Atomic.request(
                // this one would succeed...
                Atomic.add(Article, {
                  attributes: { title: "Never persisted", body: "", createdAt: now() },
                  relationships: { author: { data: Person.ref(sampleAuthor.id) } },
                }),
                // ...but this one fails (unknown article), so nothing is applied
                Atomic.update(Article, {
                  id: Article.Id.make("does-not-exist"),
                  attributes: { title: "Nope" },
                }),
              ),
            });
          }),
        );

        assert(Exit.isFailure(exit));
        const error = Cause.findErrorOption(exit.cause);
        // the article's own 404, as `PATCH /articles/:id` answers it
        assert(Option.isSome(error) && error.value instanceof ArticleNotFound);
        expect(error.value.id).toBe("does-not-exist");

        // the first operation's article was not committed
        const list = yield* run(
          Effect.gen(function* () {
            const client = yield* buildClient;
            return yield* client.articles.list({ query: {} });
          }),
        );
        expect(list.data.map((article) => article.attributes.title)).not.toContain(
          "Never persisted",
        );
      }),
    );

    it.effect("referencing an unknown lid fails the whole request", () =>
      Effect.gen(function* () {
        const exit = yield* runExit(
          Effect.gen(function* () {
            const client = yield* buildClient;
            return yield* client.operations.operations({
              payload: Atomic.request(
                Atomic.add(Article, {
                  attributes: { title: "Refers to nothing", body: "", createdAt: now() },
                  relationships: {
                    author: { data: Person.lidRef("never-declared") },
                  },
                }),
              ),
            });
          }),
        );

        assert(Exit.isFailure(exit));
        const error = Cause.findErrorOption(exit.cause);
        assert(Option.isSome(error) && error.value instanceof ApiError.BadRequest);
        expect(error.value.detail).toMatch(/Operation 0 .*never-declared/);
      }),
    );
  });

  describe("atomic operations: linkage to an absent resource", () => {
    it.effect("an author op naming an unknown person 404s and rolls back the whole request", () =>
      Effect.gen(function* () {
        const { exit, articles, author } = yield* run(
          Effect.gen(function* () {
            const client = yield* buildClient;
            const exit = yield* Effect.exit(
              client.operations.operations({
                payload: Atomic.request(
                  // this one would succeed...
                  Atomic.add(Article, {
                    attributes: {
                      title: "Orphaned by a 404",
                      body: "",
                      createdAt: sampleArticle.attributes.createdAt,
                    },
                    relationships: { author: { data: Person.ref(sampleAuthor.id) } },
                  }),
                  // ...but this one names a person the store does not hold
                  Atomic.updateRelationship(
                    Article,
                    sampleArticle.id,
                    "author",
                    Person.ref("does-not-exist"),
                  ),
                ),
              }),
            );
            const list = yield* client.articles.list({ query: {} });
            const after = yield* client.articles.get({
              params: { id: sampleArticle.id },
              query: {},
            });

            return {
              exit,
              articles: list.data.map((article) => article.attributes.title),
              author: after.data?.relationships?.author?.data.id,
            };
          }),
        );

        assert(Exit.isFailure(exit));
        const error = Cause.findErrorOption(exit.cause);
        assert(Option.isSome(error) && error.value instanceof PersonNotFound);
        expect(error.value.id).toBe("does-not-exist");
        // the pointer locates the linkage inside the failing operation
        expect(error.value.pointer).toBe("/atomic:operations/1/data");
        // all-or-nothing: neither operation was committed
        expect(articles).not.toContain("Orphaned by a 404");
        expect(author).toBe(sampleAuthor.id);
      }),
    );

    it.effect("a resource op linking an unknown author 404s, pointing at its relationship", () =>
      Effect.gen(function* () {
        const exit = yield* runExit(
          Effect.gen(function* () {
            const client = yield* buildClient;
            return yield* client.operations.operations({
              payload: Atomic.request(
                Atomic.add(Comment, {
                  attributes: { body: "Who wrote this?" },
                  relationships: { author: { data: Person.ref("does-not-exist") } },
                }),
              ),
            });
          }),
        );

        assert(Exit.isFailure(exit));
        const error = Cause.findErrorOption(exit.cause);
        assert(Option.isSome(error) && error.value instanceof PersonNotFound);
        expect(error.value.pointer).toBe("/atomic:operations/0/data/relationships/author/data");
      }),
    );

    it.effect("a tags op naming an unknown tag 404s at that identifier and rolls back", () =>
      Effect.gen(function* () {
        const { exit, tags } = yield* run(
          Effect.gen(function* () {
            const client = yield* buildClient;
            const exit = yield* Effect.exit(
              client.operations.operations({
                payload: Atomic.request(
                  // this one would succeed (clearing the tags)...
                  Atomic.updateRelationship(Article, sampleArticle.id, "tags", []),
                  // ...but this one names a tag the store does not hold
                  Atomic.addToRelationship(Article, sampleArticle.id, "tags", [
                    Tag.ref(sampleTag.id),
                    Tag.ref("does-not-exist"),
                  ]),
                ),
              }),
            );
            const after = yield* client.articles.get({
              params: { id: sampleArticle.id },
              query: {},
            });

            return { exit, tags: after.data?.relationships?.tags?.data };
          }),
        );

        assert(Exit.isFailure(exit));
        const error = Cause.findErrorOption(exit.cause);
        assert(Option.isSome(error) && error.value instanceof TagNotFound);
        expect(error.value.id).toBe("does-not-exist");
        expect(error.value.pointer).toBe("/atomic:operations/1/data/1");
        // all-or-nothing: the clearing operation was not committed either
        expect(tags).toEqual([Tag.ref(sampleTag.id)]);
      }),
    );

    it.effect("an article add linking an unknown tag 404s at its relationship", () =>
      Effect.gen(function* () {
        const exit = yield* runExit(
          Effect.gen(function* () {
            const client = yield* buildClient;
            return yield* client.operations.operations({
              payload: Atomic.request(
                Atomic.add(Article, {
                  attributes: {
                    title: "Tagged with nothing",
                    body: "",
                    createdAt: sampleArticle.attributes.createdAt,
                  },
                  relationships: {
                    author: { data: Person.ref(sampleAuthor.id) },
                    tags: { data: [Tag.ref("does-not-exist")] },
                  },
                }),
              ),
            });
          }),
        );

        assert(Exit.isFailure(exit));
        const error = Cause.findErrorOption(exit.cause);
        assert(Option.isSome(error) && error.value instanceof TagNotFound);
        expect(error.value.pointer).toBe("/atomic:operations/0/data/relationships/tags/data/0");
      }),
    );

    it.effect("a comments op naming an unknown comment 404s and links none of its batch", () =>
      Effect.gen(function* () {
        const { exit, linked } = yield* run(
          Effect.gen(function* () {
            const client = yield* buildClient;
            const before = yield* client.articles.commentsRelationship({
              params: { id: sampleArticle.id },
              query: {},
            });
            const exit = yield* Effect.exit(
              client.operations.operations({
                payload: Atomic.request(
                  // a comment created earlier in the same request is linkable...
                  Atomic.add(Comment, {
                    lid: "fresh",
                    attributes: { body: "Created in this request" },
                    relationships: { author: { data: Person.ref(sampleAuthor.id) } },
                  }),
                  // ...but the unknown one fails the whole request
                  Atomic.addToRelationship(Article, sampleArticle.id, "comments", [
                    Comment.lidRef("fresh"),
                    Comment.ref("does-not-exist"),
                  ]),
                ),
              }),
            );
            const after = yield* client.articles.commentsRelationship({
              params: { id: sampleArticle.id },
              query: {},
            });

            return {
              exit,
              linked: {
                before: before.data.map((ref) => ref.id),
                after: after.data.map((ref) => ref.id),
              },
            };
          }),
        );

        assert(Exit.isFailure(exit));
        const error = Cause.findErrorOption(exit.cause);
        assert(Option.isSome(error) && error.value instanceof CommentNotFound);
        expect(error.value.id).toBe("does-not-exist");
        expect(error.value.pointer).toBe("/atomic:operations/1/data/1");
        expect(linked.after).toEqual(linked.before);
      }),
    );

    it.effect("a remove naming an unknown tag or comment succeeds, removing the rest", () =>
      Effect.gen(function* () {
        // A resource that does not exist is already missing from the
        // relationship, so a `remove` naming one is applied, not refused with a
        // 404. The article is the request's own, so the shared sample is untouched.
        const comment = sampleComments[0];
        assert(comment !== undefined);
        const { tags, comments } = yield* run(
          Effect.gen(function* () {
            const client = yield* buildClient;
            const created = yield* client.operations.operations({
              payload: Atomic.request(
                Atomic.add(Article, {
                  lid: "a1",
                  attributes: {
                    title: "Removing what is not there",
                    body: "",
                    createdAt: sampleArticle.attributes.createdAt,
                  },
                  relationships: {
                    author: { data: Person.ref(sampleAuthor.id) },
                    tags: { data: [Tag.ref(sampleTag.id)] },
                  },
                }),
                Atomic.addToRelationship(Article, { lid: "a1" }, "comments", [
                  Comment.ref(comment.id),
                ]),
              ),
            });
            const added = created["atomic:results"][0]?.data;
            assert(added !== undefined && added !== null);
            const id = Article.Id.make(added.id);
            yield* client.operations.operations({
              payload: Atomic.request(
                Atomic.removeFromRelationship(Article, id, "tags", [
                  Tag.ref(sampleTag.id),
                  Tag.ref("does-not-exist"),
                ]),
                Atomic.removeFromRelationship(Article, id, "comments", [
                  Comment.ref("does-not-exist"),
                  Comment.ref(comment.id),
                ]),
              ),
            });
            const article = yield* client.articles.get({ params: { id }, query: {} });
            const linked = yield* client.articles.commentsRelationship({
              params: { id },
              query: {},
            });

            return {
              tags: article.data?.relationships?.tags?.data,
              comments: linked.data.map((ref) => ref.id),
            };
          }),
        );

        expect(tags).toEqual([]);
        expect(comments).toEqual([]);
      }),
    );

    it("the 404's error document carries the pointer as source.pointer", () => {
      const encoded = Schema.encodeSync(PersonNotFound.wire)(
        new PersonNotFound({ id: "does-not-exist", pointer: "/atomic:operations/1/data" }),
      );
      expect(encoded.errors[0]?.status).toBe("404");
      expect(encoded.errors[0]?.code).toBe("person_not_found");
      expect(encoded.errors[0]?.source).toEqual({ pointer: "/atomic:operations/1/data" });
    });
  });

  describe("the REST writes: one operation each, over the same services", () => {
    it.effect("a comment created over REST is removed by an operation", () =>
      Effect.gen(function* () {
        const { removed, after } = yield* run(
          Effect.gen(function* () {
            const client = yield* buildClient;
            const created = yield* client.comments.create({
              payload: {
                data: {
                  type: "comments",
                  attributes: { body: "Over REST" },
                  relationships: { author: { data: Person.ref(sampleAuthor.id) } },
                },
              },
            });
            const removed = yield* client.operations.operations({
              payload: Atomic.request(Atomic.remove(Comment, created.data.id)),
            });
            const after = yield* Effect.exit(
              client.comments.get({ params: { id: created.data.id }, query: {} }),
            );

            return { removed, after };
          }),
        );
        expect(removed["atomic:results"]).toEqual([{}]);
        assert(Exit.isFailure(after));
        const error = Cause.findErrorOption(after.cause);
        assert(Option.isSome(error) && error.value instanceof CommentNotFound);
      }),
    );

    it.effect("a REST write linking an unknown author 404s at the payload's pointer", () =>
      Effect.gen(function* () {
        const exit = yield* run(
          Effect.gen(function* () {
            const client = yield* buildClient;
            return yield* Effect.exit(
              client.comments.create({
                payload: {
                  data: {
                    type: "comments",
                    attributes: { body: "Orphan" },
                    relationships: {
                      author: { data: Person.ref(Person.Id.make("does-not-exist")) },
                    },
                  },
                },
              }),
            );
          }),
        );
        assert(Exit.isFailure(exit));
        const error = Cause.findErrorOption(exit.cause);
        assert(Option.isSome(error) && error.value instanceof PersonNotFound);
        expect(error.value.pointer).toBe("/data/relationships/author/data");
      }),
    );
  });

  describe("atomic operations: the wire format", () => {
    it("OpenAPI documents the operations endpoint with the extension media type", () => {
      const spec = OpenApi.fromApi(Api);
      expect(spec.paths["/operations"]?.post).toBeDefined();
      const json = jsonText(spec.paths["/operations"]);
      expect(json).toContain("atomic");
    });

    it("content negotiation accepts the extension media type only when configured", () => {
      expect(
        Middleware.contentTypeIsAcceptable(Atomic.MEDIA_TYPE, {
          extensions: [Atomic.EXTENSION_URI],
        }),
      ).toBe(true);
      expect(Middleware.contentTypeIsAcceptable(Atomic.MEDIA_TYPE)).toBe(false);
    });
  });
});
