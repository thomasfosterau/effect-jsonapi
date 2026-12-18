/**
 * `Group.operations` derives the atomic endpoint from the api's write
 * endpoints: it accepts exactly the operations the given groups' writes make
 * one at a time, with `create`'s `clientId`, and declares their errors. A
 * write built with `atomic: false` has no operation.
 */
import { assert, describe, expect, it } from "vite-plus/test";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import type { HttpApiEndpoint } from "effect/http-api";
import * as ApiError from "./ApiError.js";
import * as Endpoint from "./Endpoint.js";
import * as Group from "./Group.js";
import { MEDIA_TYPE } from "./internal/media.js";
import * as Relationship from "./Relationship.js";
import * as Resource from "./Resource.js";

const Person = Resource.make("people", { attributes: { name: Schema.String } });
const Tag = Resource.make("tags", { attributes: { name: Schema.String } });
const Article = Resource.make("articles", {
  attributes: { title: Schema.String },
  relationships: {
    author: Relationship.one(() => Person, { writable: true }),
    tags: Relationship.many(() => Tag),
  },
});
const Comment = Resource.make("comments", { attributes: { body: Schema.String } });

class ArticleNotFound extends ApiError.make<ArticleNotFound>()("ArticleNotFound", {
  status: 404,
  fields: { id: Schema.String },
}) {}
class CommentLocked extends ApiError.make<CommentLocked>()("CommentLocked", {
  status: 423,
  fields: {},
}) {}
class Busy extends ApiError.make<Busy>()("Busy", { status: 503, fields: {} }) {}

const articles = Group.resource(Article, {
  error: [ArticleNotFound],
  endpoints: { delete: { atomic: false } },
  relationships: { tags: { remove: { atomic: false } } },
});
const comments = Group.make(
  Comment,
  Endpoint.create(Comment, { clientId: "optional", name: "post", path: "/posts" }),
  Endpoint.delete(Comment, { error: CommentLocked }),
  Endpoint.update(Comment, { atomic: false }),
);

// An endpoint holds its schemas as `Schema.Top`; decoding fails at runtime
// on one that needs services, so a schema is all there is to check.
const isCodec = (schema: Schema.Top): schema is Schema.Codec<unknown> => Schema.isSchema(schema);

const payloadOf = (endpoint: HttpApiEndpoint.Top): Schema.Top => {
  const entry = endpoint.payload.get(MEDIA_TYPE);
  assert(entry !== undefined && "schemas" in entry, "no JSON:API payload");
  return entry.schemas[0];
};

const decodes = (group: { readonly endpoints: { readonly operations: HttpApiEndpoint.Top } }) => {
  const payload = payloadOf(group.endpoints.operations);
  assert(isCodec(payload));
  const decode = Schema.decodeUnknownExit(payload);
  return (...operations: ReadonlyArray<unknown>) =>
    Exit.isSuccess(decode({ "atomic:operations": operations }));
};

describe("Group.operations", () => {
  const operations = Group.operations([articles, comments], { error: Busy });
  const accepts = decodes(operations);

  it("accepts the operation of every write the groups declare", () => {
    expect(
      accepts({
        op: "add",
        data: {
          type: "articles",
          attributes: { title: "Hi" },
          relationships: { author: { data: { type: "people", id: "1" } } },
        },
      }),
    ).toBe(true);
    expect(
      accepts({ op: "update", data: { type: "articles", id: "1", attributes: { title: "Hi" } } }),
    ).toBe(true);
    expect(
      accepts({
        op: "update",
        ref: { type: "articles", id: "1", relationship: "author" },
        data: { type: "people", id: "2" },
      }),
    ).toBe(true);
    expect(
      accepts({
        op: "add",
        ref: { type: "articles", id: "1", relationship: "tags" },
        data: [{ type: "tags", id: "2" }],
      }),
    ).toBe(true);
    expect(
      accepts({ op: "update", ref: { type: "articles", id: "1", relationship: "tags" }, data: [] }),
    ).toBe(true);
    // a renamed, re-pathed create still corresponds
    expect(accepts({ op: "add", data: { type: "comments", attributes: { body: "Hi" } } })).toBe(
      true,
    );
    expect(accepts({ op: "remove", ref: { type: "comments", id: "1" } })).toBe(true);
  });

  it("refuses the operation of a write built with atomic: false", () => {
    expect(accepts({ op: "remove", ref: { type: "articles", id: "1" } })).toBe(false);
    expect(
      accepts({ op: "remove", ref: { type: "articles", id: "1", relationship: "tags" }, data: [] }),
    ).toBe(false);
    expect(
      accepts({ op: "update", data: { type: "comments", id: "1", attributes: { body: "Hi" } } }),
    ).toBe(false);
  });

  it("refuses the operations of a resource whose group is left out", () => {
    const only = decodes(Group.operations([comments]));
    expect(
      only({
        op: "add",
        data: {
          type: "articles",
          attributes: { title: "Hi" },
          relationships: { author: { data: { type: "people", id: "1" } } },
        },
      }),
    ).toBe(false);
    expect(only({ op: "remove", ref: { type: "comments", id: "1" } })).toBe(true);
  });

  it("follows create's clientId", () => {
    expect(
      accepts({ op: "add", data: { type: "comments", id: "c1", attributes: { body: "Hi" } } }),
    ).toBe(true);
    expect(
      accepts({
        op: "add",
        data: {
          type: "articles",
          id: "a1",
          attributes: { title: "Hi" },
          relationships: { author: { data: { type: "people", id: "1" } } },
        },
      }),
    ).toBe(false);
  });

  it("declares its own errors and those of the writes it corresponds to", () => {
    // `HttpApiEndpoint` stores each error transformed, so compare against
    // the endpoint `Endpoint.operations` builds from the same list.
    const expected = Endpoint.operations([Article, Comment], {
      error: [Busy, ArticleNotFound, CommentLocked],
    });
    expect(operations.endpoints.operations.error.size).toBe(expected.error.size);
    expect(Group.operations([comments]).endpoints.operations.error.size).toBe(1);
  });

  it("counts a write served under two paths once", () => {
    const twice = Group.make("twice", Endpoint.create(Comment, { path: "/drafts" }));
    expect(() => Group.operations([comments, twice])).not.toThrow();
  });

  it("takes Endpoint.operations' options", () => {
    const renamed = Group.operations([comments], { name: "batch", path: "/batch" });
    expect(renamed.identifier).toBe("operations");
    expect(renamed.endpoints.batch.path).toBe("/batch");
  });

  it("refuses groups with no corresponding write", () => {
    const readOnly = Group.resource(Person, {
      endpoints: { create: false, update: false, delete: false },
    });
    expect(() => Group.operations([readOnly])).toThrow(/no write endpoint/);
  });
});
