/**
 * `include` / `fields` on the relationship writes that answer with the
 * linkage (`Endpoint.updateRelationship`, `Endpoint.addRelationship`), as
 * `getRelationship` takes them: `POST /articles/1/relationships/comments
 * ?include=comments.author` answers with the resulting linkage and the
 * comments and their authors in `included`. The type-level half is the last
 * section of `test/relationship-include.types.ts`.
 */
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { HttpRouter } from "effect/http";
import { HttpApi, HttpApiBuilder } from "effect/http-api";
import * as Endpoint from "./Endpoint.js";
import * as Group from "./Group.js";
import * as Handlers from "./Handlers.js";
import * as Middleware from "./Middleware.js";
import * as Relationship from "./Relationship.js";
import { layerPlatform } from "./Registry.js";
import * as Resource from "./Resource.js";
import { MEDIA_TYPE } from "./internal/media.js";

const Person = Resource.make("people", {
  attributes: { name: Schema.String, email: Schema.String },
});
const Comment = Resource.make("comments", {
  attributes: { body: Schema.String },
  relationships: { author: Relationship.one(() => Person) },
});
const Article = Resource.make("articles", {
  attributes: { title: Schema.String },
  relationships: {
    comments: Relationship.many(() => Comment),
    editor: Relationship.optional(() => Person),
  },
});

const ada = Person.make({
  id: Person.Id.make("9"),
  attributes: { name: "Ada", email: "ada@example.com" },
});
const comment = Comment.make({
  id: Comment.Id.make("5"),
  attributes: { body: "First" },
  relationships: { author: { data: Person.ref(ada.id) } },
});

const Api = HttpApi.make("blog").add(
  Group.make(
    Article,
    Endpoint.addRelationship(Article, "comments", { include: true, fields: true }),
    Endpoint.updateRelationship(Article, "editor", { include: true }),
    Endpoint.removeRelationship(Article, "comments"),
  ),
);

// The decoded query each write's handler saw.
const seen: Array<unknown> = [];

const Live = HttpApiBuilder.group(Api, "articles", (handlers) =>
  handlers
    .handle("addCommentsRelationship", ({ query }) => {
      seen.push(query);
      return Effect.succeed(
        Handlers.linkage(
          [Comment.ref(comment.id)],
          query.include === undefined
            ? {}
            : { included: [comment, ada].map(Handlers.project(query.fields)) },
        ),
      );
    })
    .handle("updateEditorRelationship", ({ query }) => {
      seen.push(query);
      return Effect.succeed(
        Handlers.linkage(
          Person.ref(ada.id),
          query.include === undefined ? {} : { included: [ada] },
        ),
      );
    })
    .handle("removeCommentsRelationship", () => Effect.void),
);

interface Identifier {
  readonly type: string;
  readonly id: string;
}

const send = async (method: string, path: string, data: Identifier | ReadonlyArray<Identifier>) => {
  const appLayer = HttpApiBuilder.layer(Api).pipe(
    Layer.provide(Live),
    Layer.provide(Middleware.layer),
    Layer.provide(layerPlatform),
  );
  const { dispose, handler } = HttpRouter.toWebHandler(appLayer);
  onTestFinished(() => dispose());
  const response = await handler(
    new Request(`http://localhost${path}`, {
      method,
      headers: { accept: MEDIA_TYPE, "content-type": MEDIA_TYPE },
      body: Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))({ data }),
    }),
  );
  const text = await response.text();
  return {
    status: response.status,
    body: text === "" ? undefined : Schema.decodeSync(Schema.fromJsonString(Schema.Unknown))(text),
  };
};

const comments = [{ type: "comments", id: "5" }];

describe("include and fields on relationship writes", () => {
  it("answers a to-many add with the linkage and the included resources", async () => {
    seen.length = 0;
    const { status, body } = await send(
      "POST",
      "/articles/1/relationships/comments?include=comments.author&fields[people]=name",
      comments,
    );
    expect(status).toBe(200);
    expect(seen).toEqual([{ include: ["comments.author"], fields: { people: ["name"] } }]);
    expect(body).toMatchObject({
      data: comments,
      included: [
        { type: "comments", id: "5" },
        { type: "people", id: "9", attributes: { name: "Ada" } },
      ],
    });
  });

  it("answers without `included` when the request names no include", async () => {
    const { status, body } = await send("POST", "/articles/1/relationships/comments", comments);
    expect(status).toBe(200);
    expect(body).toEqual({ data: comments });
  });

  it("refuses an include path outside the relationship", async () => {
    const { status } = await send(
      "POST",
      "/articles/1/relationships/comments?include=editor",
      comments,
    );
    expect(status).toBe(400);
  });

  it("takes include on a to-one update", async () => {
    const { status, body } = await send(
      "PATCH",
      "/articles/1/relationships/editor?include=editor",
      { type: "people", id: "9" },
    );
    expect(status).toBe(200);
    expect(body).toMatchObject({ data: { type: "people", id: "9" }, included: [{ id: "9" }] });
  });

  it("still refuses include on a write that does not declare it", async () => {
    const { status } = await send(
      "DELETE",
      "/articles/1/relationships/comments?include=comments",
      comments,
    );
    expect(status).toBe(400);
  });
});
