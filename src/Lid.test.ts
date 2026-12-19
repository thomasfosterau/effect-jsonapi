import { describe, expect, it } from "vite-plus/test";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { make as lidMap, UnknownLidError } from "./Lid.js";
import * as Relationship from "./Relationship.js";
import { make as Resource } from "./Resource.js";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const Person = Resource("people", {
  attributes: {
    firstName: Schema.NonEmptyString,
    lastName: Schema.NonEmptyString,
  },
});

const Comment = Resource("comments", {
  attributes: { body: Schema.NonEmptyString },
  relationships: { author: Relationship.one(() => Person) },
});

const Article = Resource("articles", {
  attributes: {
    title: Schema.NonEmptyString,
    body: Schema.String,
  },
  relationships: {
    author: Relationship.optional(() => Person),
    comments: Relationship.many(() => Comment),
  },
});

// ---------------------------------------------------------------------------
// Lid resolution
// ---------------------------------------------------------------------------

describe("lidMap", () => {
  it("assigns and resolves lids, scoped by type", () => {
    const lids = lidMap();
    expect(lids.id("articles", "a1")).toStrictEqual(Option.none());
    lids.assign("articles", "a1", "42");
    expect(lids.id("articles", "a1")).toStrictEqual(Option.some("42"));
    // the same lid string under another type is a different pair
    expect(lids.id("people", "a1")).toStrictEqual(Option.none());
    lids.assign("people", "a1", "7");
    expect(lids.id("people", "a1")).toStrictEqual(Option.some("7"));
    expect(lids.id("articles", "a1")).toStrictEqual(Option.some("42"));
  });

  it("resolves lid-based refs to typed identifiers", () => {
    const lids = lidMap();
    lids.assign("articles", "a1", "42");
    expect(lids.identifier(Article, { type: "articles", lid: "a1" })).toEqual({
      type: "articles",
      id: "42",
    });
  });

  it("passes id-based refs through unchanged", () => {
    const lids = lidMap();
    expect(lids.identifier(Article, { type: "articles", id: "7" })).toEqual({
      type: "articles",
      id: "7",
    });
  });

  it("throws UnknownLidError for unassigned lids", () => {
    const lids = lidMap();
    expect(() => lids.identifier(Article, { type: "articles", lid: "nope" })).toThrow(
      UnknownLidError,
    );
    expect(() => lids.identifier(Article, { type: "articles", lid: "nope" })).toThrow(
      expect.objectContaining({ lid: "nope" }),
    );
  });

  it("throws when the ref type does not match the resource", () => {
    const lids = lidMap();
    expect(() => lids.identifier(Article, { type: "people", id: "9" })).toThrow(/does not match/);
  });

  it("resolves relationship linkage with mixed id- and lid-based refs", () => {
    const lids = lidMap();
    lids.assign("comments", "c1", "100");

    const linkage = lids.resolveLinkage(Article, {
      author: { data: { type: "people", id: "9" } },
      comments: {
        data: [
          { type: "comments", lid: "c1" },
          { type: "comments", id: "5" },
        ],
      },
    });

    expect(linkage).toEqual({
      author: { data: { type: "people", id: "9" } },
      comments: {
        data: [
          { type: "comments", id: "100" },
          { type: "comments", id: "5" },
        ],
      },
    });
  });

  it("resolves null linkage and undefined relationships", () => {
    const lids = lidMap();
    expect(lids.resolveLinkage(Article, { author: { data: null } })).toEqual({
      author: { data: null },
    });
    expect(lids.resolveLinkage(Article, undefined)).toEqual({});
  });

  // A decoded body only carries declared relationships, but the linkage
  // a caller hands in is a plain record: an own `__proto__` member stays a key
  // of the result rather than re-parenting it.
  it("keeps an own __proto__ member as a key, never as the result's prototype", () => {
    const linkage = Schema.decodeSync(
      Schema.fromJsonString(
        Schema.Record(
          Schema.String,
          Schema.Struct({ data: Schema.Struct({ type: Schema.String, id: Schema.String }) }),
        ),
      ),
    )('{"__proto__":{"data":{"type":"people","id":"1"}}}');
    const resolved = lidMap().resolveLinkage(Article, linkage);
    expect(Object.getPrototypeOf(resolved)).toBe(Object.prototype);
    expect(Reflect.ownKeys(resolved)).toEqual(["__proto__"]);
    expect(resolved).toEqual(linkage);
  });

  it("throws UnknownLidError for unassigned lids in linkage", () => {
    const lids = lidMap();
    expect(() =>
      lids.resolveLinkage(Article, {
        comments: { data: [{ type: "comments", lid: "never-created" }] },
      }),
    ).toThrow(UnknownLidError);
  });

  it("works with refs made by Resource.lidRef", () => {
    const lids = lidMap();
    lids.assign("comments", "c1", "100");
    expect(lids.identifier(Comment, Comment.lidRef("c1"))).toEqual({ type: "comments", id: "100" });
    // a ref whose type disagrees with the type the lid was assigned for does not resolve
    expect(() => lids.identifier(Article, { type: "articles", lid: "c1" })).toThrow(
      UnknownLidError,
    );
  });
});
