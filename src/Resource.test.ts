import * as DateTime from "effect/DateTime";
import { assert, describe, expect, expectTypeOf, it } from "vite-plus/test";
import * as Brand from "effect/Brand";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import * as Struct from "effect/Struct";
import * as Types from "effect/Types";
import { AnyMeta, CollectionDocument, DataDocument } from "./Document.js";
import * as Filter from "./Filter.js";
import * as Query from "./Query.js";
import * as Relationship from "./Relationship.js";
import {
  annotate,
  annotations,
  attribute,
  attributeAnnotations,
  attributeDescriptors,
  attributeKeys,
  attributes as attributesOf,
  declaredAttributes,
  directTargets,
  extend,
  family,
  fieldKeys,
  filterable,
  Identifier,
  make as Resource,
  readOnlyAttribute,
  relationships as relationshipsOf,
  sortable,
} from "./Resource.js";
import * as Sort from "./Sort.js";
import { parse, render } from "./internal/json.js";

const at = (input: string | number): Date => DateTime.toDateUtc(DateTime.makeUnsafe(input));

// ---------------------------------------------------------------------------
// Test fixtures: a small resource graph (DAG ordering: Person ← Comment ← Article)
// ---------------------------------------------------------------------------

// The issues a failed decode reports, each with its path, or `[]` on success.
const issuesOf = (result: Result.Result<unknown, Schema.SchemaError>) =>
  Result.match(result, {
    onFailure: (error) => SchemaIssue.makeFormatterStandardSchemaV1()(error.issue).issues,
    onSuccess: () => [],
  });

const Person = Resource("people", {
  attributes: {
    firstName: Schema.NonEmptyString,
    lastName: Schema.NonEmptyString,
  },
});

// A comment always has an author — `one`, required everywhere.
const Comment = Resource("comments", {
  attributes: { body: Schema.NonEmptyString },
  relationships: { author: Relationship.one(() => Person, { writable: true }) },
});

// An article's author is nullable (`optional`), its comments are inlined (`many`).
const Article = Resource("articles", {
  attributes: {
    title: Schema.NonEmptyString,
    body: Schema.String,
    createdAt: Schema.DateFromString,
  },
  relationships: {
    author: Relationship.optional(() => Person, { writable: true }),
    comments: Relationship.many(() => Comment),
  },
  meta: Schema.Struct({ rank: Schema.Int }),
});

// A resource with a required to-one and an unbounded (paginated) to-many.
const Author = Resource("authors", {
  attributes: { name: Schema.NonEmptyString },
  relationships: {
    profile: Relationship.one(() => Person, { writable: true }),
    posts: Relationship.paginated(() => Article),
  },
});

describe("Resource", () => {
  it("is itself the resource object schema", () => {
    const decoded = Schema.decodeSync(Article)({
      type: "articles",
      id: "1",
      attributes: { title: "Hello", body: "World", createdAt: "2024-01-01T00:00:00.000Z" },
      relationships: {
        author: { data: { type: "people", id: "9" } },
        comments: { data: [{ type: "comments", id: "5" }] },
      },
    });
    expect(decoded.type).toBe("articles");
    expect(decoded.id).toBe("1");
    expect(decoded.attributes.title).toBe("Hello");
    // DateFromString decodes to a Date instance
    expect(decoded.attributes.createdAt).toBeInstanceOf(Date);
    expect(decoded.relationships?.author.data?.id).toBe("9");
  });

  it("rejects a resource with the wrong type tag", () => {
    expect(() =>
      Schema.decodeUnknownSync(Article)({
        type: "people",
        id: "1",
        attributes: { title: "Hello", body: "World", createdAt: "2024-01-01T00:00:00.000Z" },
      }),
    ).toThrow();
  });

  it("exposes the resource type name", () => {
    expect(Article.type).toBe("articles");
    expect(Person.type).toBe("people");
    expectTypeOf(Article.type).toEqualTypeOf<"articles">();
  });

  it("brands ids per resource type", () => {
    const articleId = Article.Id.make("1");
    const personId = Person.Id.make("1");
    expect(articleId).toBe("1");
    expect(personId).toBe("1");
    // Branded ids are not assignable across resource types
    expectTypeOf(articleId).not.toEqualTypeOf(personId);
    // Branded ids flow into the resource object type
    expectTypeOf<(typeof Article.Type)["id"]>().toEqualTypeOf<typeof articleId>();
  });

  it("derives the resource identifier schema", () => {
    const decoded = Schema.decodeSync(Article.identifier)({ type: "articles", id: "1" });
    expect(decoded).toEqual({ type: "articles", id: "1" });
    expect(() =>
      Schema.decodeUnknownSync(Article.identifier)({ type: "people", id: "1" }),
    ).toThrow();
  });

  it("encodes decoded resources back to wire form", () => {
    const decoded = Schema.decodeSync(Article)({
      type: "articles",
      id: "1",
      attributes: { title: "Hello", body: "World", createdAt: "2024-01-01T00:00:00.000Z" },
    });
    const encoded = Schema.encodeUnknownSync(Article)(decoded);
    expect(encoded.attributes.createdAt).toBe("2024-01-01T00:00:00.000Z");
  });

  it("constructs values with make (type tag auto-filled)", () => {
    const article = Article.make({
      id: Article.Id.make("1"),
      attributes: { title: "Hello", body: "World", createdAt: at("2024-01-01") },
      relationships: {
        author: { data: { type: "people", id: Person.Id.make("9") } },
        comments: { data: [] },
      },
    });
    expect(article.type).toBe("articles");
  });
});

describe("Resource.createPayload", () => {
  it("accepts a payload without id", () => {
    const decoded = Schema.decodeSync(Article.createPayload)({
      data: {
        type: "articles",
        attributes: { title: "Hello", body: "World", createdAt: "2024-01-01T00:00:00.000Z" },
      },
    });
    expect(decoded.data.attributes.title).toBe("Hello");
  });

  it("accepts a payload with a client-generated lid", () => {
    const decoded = Schema.decodeSync(Article.createPayload)({
      data: {
        type: "articles",
        lid: "temp-1",
        attributes: { title: "Hello", body: "World", createdAt: "2024-01-01T00:00:00.000Z" },
      },
    });
    expect(decoded.data.lid).toBe("temp-1");
  });

  it("rejects a payload with a client-generated id at /data/id, rather than dropping it", () => {
    const result = Schema.decodeUnknownResult(Article.createPayload)({
      data: {
        type: "articles",
        id: "1",
        attributes: { title: "Hello", body: "World", createdAt: "2024-01-01T00:00:00.000Z" },
      },
    });
    expect(issuesOf(result)).toEqual([
      { path: ["data", "id"], message: "Client-generated ids are not supported by this endpoint" },
    ]);
  });

  it("refuses to encode a resource object carrying an id", () => {
    expect(() =>
      Schema.encodeUnknownSync(Article.createPayload)({
        data: {
          type: "articles",
          id: "1",
          attributes: { title: "Hello", body: "World", createdAt: at("2024-01-01") },
        },
      }),
    ).toThrow("Client-generated ids are not supported by this endpoint");
  });

  it("does not expose an id key in the payload type", () => {
    type CreateData = (typeof Article.createPayload.Type)["data"];
    expectTypeOf<CreateData>().not.toHaveProperty("id");
    expectTypeOf<CreateData["lid"]>().toEqualTypeOf<Schema.optional<Schema.String>["Type"]>();
  });

  it("requires relationships when the resource has a `one` relationship", () => {
    // Comment.author is `one` → the payload must carry it.
    expect(() =>
      Schema.decodeUnknownSync(Comment.createPayload)({
        data: { type: "comments", attributes: { body: "Nice" } },
      }),
    ).toThrow();

    const decoded = Schema.decodeSync(Comment.createPayload)({
      data: {
        type: "comments",
        attributes: { body: "Nice" },
        relationships: { author: { data: { type: "people", id: "9" } } },
      },
    });
    expect(decoded.data.relationships.author.data.id).toBe("9");
  });

  it("rejects null linkage for a `one` relationship in the payload", () => {
    expect(() =>
      Schema.decodeUnknownSync(Comment.createPayload)({
        data: {
          type: "comments",
          attributes: { body: "Nice" },
          relationships: { author: { data: null } },
        },
      }),
    ).toThrow();
  });

  it("keeps relationships optional when the resource has no `one` relationship", () => {
    // Article only has `optional` / `many` relationships.
    const decoded = Schema.decodeSync(Article.createPayload)({
      data: {
        type: "articles",
        attributes: { title: "Hello", body: "World", createdAt: "2024-01-01T00:00:00.000Z" },
      },
    });
    expect(decoded.data.relationships).toBeUndefined();
  });

  it("excludes paginated relationships from the payload", () => {
    // Author.posts is paginated → it cannot be supplied at create time.
    expect(() =>
      Schema.decodeUnknownSync(Author.createPayload)(
        {
          data: {
            type: "authors",
            attributes: { name: "Dan" },
            relationships: {
              profile: { data: { type: "people", id: "9" } },
              posts: { data: [{ type: "articles", id: "1" }] },
            },
          },
        },
        { onExcessProperty: "error" },
      ),
    ).toThrow();

    // Without the paginated key the payload decodes (profile is required).
    const decoded = Schema.decodeSync(Author.createPayload)({
      data: {
        type: "authors",
        attributes: { name: "Dan" },
        relationships: { profile: { data: { type: "people", id: "9" } } },
      },
    });
    expect(decoded.data.relationships.profile.data.id).toBe("9");
    // ... and the paginated key does not exist in the payload type.
    type CreateRels = (typeof Author.createPayload.Type)["data"]["relationships"];
    expectTypeOf<CreateRels>().not.toHaveProperty("posts");
  });
});

describe("Resource.updatePayload", () => {
  it("requires id and accepts partial attributes", () => {
    const decoded = Schema.decodeSync(Article.updatePayload)({
      data: {
        type: "articles",
        id: "1",
        attributes: { title: "Updated" },
      },
    });
    expect(decoded.data.id).toBe("1");
    expect(decoded.data.attributes?.title).toBe("Updated");
  });

  it("rejects a payload without id", () => {
    expect(() =>
      Schema.decodeUnknownSync(Article.updatePayload)({
        data: { type: "articles", attributes: { title: "Updated" } },
      }),
    ).toThrow();
  });

  it("keeps all relationships optional (PATCH semantics), even `one`", () => {
    // Omitting a required relationship in a PATCH means "leave it unchanged".
    const decoded = Schema.decodeSync(Comment.updatePayload)({
      data: { type: "comments", id: "5", attributes: { body: "Updated" } },
    });
    expect(decoded.data.relationships).toBeUndefined();

    // But when present, `one` linkage still can't be null.
    expect(() =>
      Schema.decodeUnknownSync(Comment.updatePayload)({
        data: {
          type: "comments",
          id: "5",
          relationships: { author: { data: null } },
        },
      }),
    ).toThrow();
  });

  it("excludes paginated relationships from the payload", () => {
    expect(() =>
      Schema.decodeUnknownSync(Author.updatePayload)(
        {
          data: {
            type: "authors",
            id: "7",
            relationships: { posts: { data: [] } },
          },
        },
        { onExcessProperty: "error" },
      ),
    ).toThrow();
    type UpdateRels = NonNullable<(typeof Author.updatePayload.Type)["data"]["relationships"]>;
    expectTypeOf<UpdateRels>().not.toHaveProperty("posts");
  });
});

describe("Resource relationships", () => {
  it("optional accepts null data (empty linkage)", () => {
    const decoded = Schema.decodeSync(Article)({
      type: "articles",
      id: "1",
      attributes: { title: "Hello", body: "World", createdAt: "2024-01-01T00:00:00.000Z" },
      relationships: {
        author: { data: null },
        comments: { data: [] },
      },
    });
    expect(decoded.relationships?.author.data).toBeNull();
  });

  it("one rejects null data (required linkage)", () => {
    expect(() =>
      Schema.decodeUnknownSync(Comment)({
        type: "comments",
        id: "5",
        attributes: { body: "Nice" },
        relationships: { author: { data: null } },
      }),
    ).toThrow();
  });

  it("many accepts an empty array but not null", () => {
    const decode = (data: Schema.Json) =>
      Schema.decodeUnknownSync(Article)({
        type: "articles",
        id: "1",
        attributes: { title: "Hello", body: "World", createdAt: "2024-01-01T00:00:00.000Z" },
        relationships: {
          author: { data: { type: "people", id: "9" } },
          comments: { data },
        },
      });
    expect(decode([]).relationships?.comments.data).toEqual([]);
    expect(() => decode(null)).toThrow();
  });

  it("paginated carries only links (no inline data)", () => {
    const decoded = Schema.decodeSync(Author)({
      type: "authors",
      id: "7",
      attributes: { name: "Dan" },
      relationships: {
        profile: { data: { type: "people", id: "9" } },
        posts: { links: { related: "/authors/7/posts" }, meta: { count: 42 } },
      },
    });
    expect(decoded.relationships?.posts.links.related).toBe("/authors/7/posts");
    expect(decoded.relationships?.posts.meta?.count).toBe(42);
    assert(decoded.relationships !== undefined);
    expectTypeOf(decoded.relationships.posts).not.toHaveProperty("data");
  });

  it("rejects relationship identifiers of the wrong type", () => {
    expect(() =>
      Schema.decodeUnknownSync(Comment)({
        type: "comments",
        id: "5",
        attributes: { body: "Nice" },
        relationships: { author: { data: { type: "articles", id: "1" } } },
      }),
    ).toThrow();
  });

  it("exposes relationship descriptors for graph walking", () => {
    expect(Record.keys(Article.relationships)).toEqual(["author", "comments"]);
    expect(Article.relationships.author.kind).toBe("optional");
    expect(Article.relationships.comments.kind).toBe("many");
    expect(Comment.relationships.author.kind).toBe("one");
    expect(Author.relationships.posts.kind).toBe("paginated");
    expect(Article.relationships.author.ref().type).toBe("people");
  });
});

describe("Resource.document / Resource.collection", () => {
  it("document produces non-null primary data", () => {
    const doc = Article.document();
    const withData = Schema.decodeSync(doc)({
      data: {
        type: "articles",
        id: "1",
        attributes: { title: "Hello", body: "World", createdAt: "2024-01-01T00:00:00.000Z" },
      },
    });
    expect(withData.data.id).toBe("1");
    expectTypeOf(withData.data).toEqualTypeOf<typeof Article.Type>();
    // `data` is the resource verbatim now — `null` is rejected
    expect(() => Schema.decodeUnknownSync(doc)({ data: null })).toThrow();
  });

  it("collection requires array data", () => {
    const doc = Article.collection();
    const decoded = Schema.decodeSync(doc)({ data: [] });
    expect(decoded.data).toEqual([]);
    expect(() => Schema.decodeUnknownSync(doc)({ data: null })).toThrow();
  });

  it("included union is derived from the relationship graph (one hop)", () => {
    const doc = Article.document();
    const decoded = Schema.decodeSync(doc)({
      data: {
        type: "articles",
        id: "1",
        attributes: { title: "Hello", body: "World", createdAt: "2024-01-01T00:00:00.000Z" },
        relationships: {
          author: { data: { type: "people", id: "9" } },
          comments: { data: [{ type: "comments", id: "5" }] },
        },
      },
      included: [
        { type: "people", id: "9", attributes: { firstName: "John", lastName: "Doe" } },
        { type: "comments", id: "5", attributes: { body: "Nice" } },
      ],
    });
    expect(decoded.included).toHaveLength(2);
  });

  it("included rejects resources outside the relationship graph", () => {
    const doc = Comment.document();
    expect(() =>
      Schema.decodeUnknownSync(doc)({
        data: { type: "comments", id: "5", attributes: { body: "Nice" } },
        included: [
          // articles is not reachable from Comment's relationships
          {
            type: "articles",
            id: "1",
            attributes: { title: "Hello", body: "World", createdAt: "2024-01-01T00:00:00.000Z" },
          },
        ],
      }),
    ).toThrow();
  });

  it("paginated relationship targets are excluded from the included union", () => {
    // Author.posts is paginated → Article is NOT an includable target of Author;
    // only Person (via the `one` profile relationship) is.
    const doc = Author.document();
    expect(() =>
      Schema.decodeUnknownSync(doc)({
        data: {
          type: "authors",
          id: "7",
          attributes: { name: "Dan" },
          relationships: {
            profile: { data: { type: "people", id: "9" } },
            posts: { links: { related: "/authors/7/posts" } },
          },
        },
        included: [
          {
            type: "articles",
            id: "1",
            attributes: { title: "Hello", body: "World", createdAt: "2024-01-01T00:00:00.000Z" },
          },
        ],
      }),
    ).toThrow();

    // The linkable target (Person) still works.
    const decoded = Schema.decodeSync(doc)({
      data: {
        type: "authors",
        id: "7",
        attributes: { name: "Dan" },
        relationships: {
          profile: { data: { type: "people", id: "9" } },
          posts: { links: { related: "/authors/7/posts" } },
        },
      },
      included: [{ type: "people", id: "9", attributes: { firstName: "John", lastName: "Doe" } }],
    });
    expect(decoded.included).toHaveLength(1);
  });

  it("included can be overridden explicitly for deeper compound documents", () => {
    const doc = Article.document({ included: Schema.Union([Person, Comment]) });
    const decoded = Schema.decodeSync(doc)({
      data: {
        type: "articles",
        id: "1",
        attributes: { title: "Hello", body: "World", createdAt: "2024-01-01T00:00:00.000Z" },
      },
      included: [{ type: "people", id: "9", attributes: { firstName: "John", lastName: "Doe" } }],
    });
    expect(decoded.included).toHaveLength(1);
  });

  it("typed resource meta flows into documents", () => {
    const decoded = Schema.decodeSync(Article)({
      type: "articles",
      id: "1",
      attributes: { title: "Hello", body: "World", createdAt: "2024-01-01T00:00:00.000Z" },
      meta: { rank: 3 },
    });
    expect(decoded.meta?.rank).toBe(3);
    expectTypeOf<NonNullable<(typeof Article.Type)["meta"]>["rank"]>().toEqualTypeOf<number>();
  });

  it("document meta can be overridden per document", () => {
    const PageMeta = Schema.Struct({ total: Schema.Int });
    const doc = Article.collection({ meta: PageMeta });
    const decoded = Schema.decodeSync(doc)({ data: [], meta: { total: 0 } });
    expect(decoded.meta?.total).toBe(0);
  });
});

describe("DataDocument nullability is compositional", () => {
  const article = {
    type: "articles",
    id: "1",
    attributes: { title: "Hello", body: "World", createdAt: "2024-01-01T00:00:00.000Z" },
  };

  it("non-null: `data` is the resource verbatim and `null` is rejected", () => {
    const doc = DataDocument(Article);
    const decoded = Schema.decodeUnknownSync(doc)({ data: article });
    expect(decoded.data.id).toBe("1");
    expectTypeOf(decoded.data).toEqualTypeOf<typeof Article.Type>();
    expect(() => Schema.decodeUnknownSync(doc)({ data: null })).toThrow();
  });

  it("NullOr: `data` is `resource | null` and round-trips `null` on the wire", () => {
    const doc = DataDocument(Schema.NullOr(Article));
    const decoded = Schema.decodeSync(doc)({ data: null });
    expect(decoded.data).toBeNull();
    expectTypeOf(decoded.data).toEqualTypeOf<Schema.NullOr<typeof Article>["Type"]>();
    expect(Schema.encodeUnknownSync(doc)({ data: null })).toEqual({ data: null });
  });

  it("OptionFromNullOr: `data` is `Option<resource>`, encoding `None ⇆ null`", () => {
    const doc = DataDocument(Article.nullable());
    const none = Schema.decodeSync(doc)({ data: null });
    expect(Option.isNone(none.data)).toBe(true);
    const some = Schema.decodeUnknownSync(doc)({ data: article });
    expect(Option.isSome(some.data)).toBe(true);
    expectTypeOf(some.data).toEqualTypeOf<Option.Option<typeof Article.Type>>();
    // `None` encodes back to a spec-conformant `data: null`
    expect(Schema.encodeUnknownSync(doc)({ data: Option.none() })).toEqual({ data: null });
  });

  it("generalises to linkage unions with no special case", () => {
    const doc = DataDocument(
      Schema.NullOr(Schema.Union([Comment.identifier, Schema.Array(Comment.identifier)])),
    );
    expect(Schema.decodeSync(doc)({ data: null }).data).toBeNull();
    expect(Schema.decodeSync(doc)({ data: { type: "comments", id: "5" } }).data).toEqual({
      type: "comments",
      id: "5",
    });
    expect(Schema.decodeSync(doc)({ data: [{ type: "comments", id: "5" }] }).data).toEqual([
      { type: "comments", id: "5" },
    ]);
  });

  it("included derivation still works when `data` is wrapped", () => {
    // `included` keys off the underlying resource graph (Article's non-paginated
    // relationship targets), independent of how the primary `data` is wrapped.
    expect(directTargets(Article).map((target) => target.type)).toEqual(["people", "comments"]);
    const doc = DataDocument(Schema.NullOr(Article), {
      included: Schema.Union([Person, Comment]),
    });
    const decoded = Schema.decodeSync(doc)({
      data: null,
      included: [{ type: "people", id: "9", attributes: { firstName: "John", lastName: "Doe" } }],
    });
    expect(decoded.data).toBeNull();
    expect(decoded.included).toHaveLength(1);
    // resources outside the relationship graph are still rejected
    expect(() =>
      Schema.decodeUnknownSync(doc)({
        data: null,
        included: [{ type: "tags", id: "1", attributes: { name: "x" } }],
      }),
    ).toThrow();
  });
});

describe("Resource without relationships", () => {
  it("decodes documents without included", () => {
    const doc = Person.document();
    const decoded = Schema.decodeSync(doc)({
      data: { type: "people", id: "9", attributes: { firstName: "John", lastName: "Doe" } },
    });
    expect(decoded.data.attributes.firstName).toBe("John");
  });
});

describe("Resource.ref", () => {
  it("creates a typed resource-identifier value", () => {
    const ref = Article.ref("1");
    expect(ref).toEqual({ type: "articles", id: "1" });
    // the id is branded with the resource type
    expectTypeOf(ref.id).toEqualTypeOf<typeof Article.Id.Type>();
    expectTypeOf(ref.type).toEqualTypeOf<"articles">();
  });

  it("refs are usable as relationship linkage", () => {
    const article = Article.make({
      id: Article.Id.make("1"),
      attributes: { title: "Hello", body: "World", createdAt: at("2024-01-01") },
      relationships: {
        author: { data: Person.ref("9") },
        comments: { data: [Comment.ref("5")] },
      },
    });
    expect(article.relationships?.author.data?.id).toBe("9");
    expect(article.relationships?.comments.data[0]?.type).toBe("comments");
  });

  it("refs validate against the identifier schema", () => {
    const decoded = Schema.decodeSync(Article.identifier)(Article.ref("1"));
    expect(decoded.id).toBe("1");
  });
});

describe("heterogeneous (union) documents", () => {
  // A polymorphic feed: data items are either articles or people,
  // discriminated by the `type` tag.
  const FeedItem = Schema.Union([Article, Person]);

  it("single-resource documents accept a union of resources", () => {
    const doc = DataDocument(FeedItem);
    const asArticle = Schema.decodeSync(doc)({
      data: {
        type: "articles",
        id: "1",
        attributes: { title: "Hello", body: "World", createdAt: "2024-01-01T00:00:00.000Z" },
      },
    });
    expect(asArticle.data.type).toBe("articles");

    const asPerson = Schema.decodeSync(doc)({
      data: { type: "people", id: "9", attributes: { firstName: "John", lastName: "Doe" } },
    });
    expect(asPerson.data.type).toBe("people");
  });

  it("collection documents accept mixed resource types", () => {
    const feed = CollectionDocument(FeedItem);
    const decoded = Schema.decodeSync(feed)({
      data: [
        {
          type: "articles",
          id: "1",
          attributes: { title: "Hello", body: "World", createdAt: "2024-01-01T00:00:00.000Z" },
        },
        { type: "people", id: "9", attributes: { firstName: "John", lastName: "Doe" } },
      ],
    });
    expect(decoded.data.map((item) => item.type)).toEqual(["articles", "people"]);
    // the union is discriminated by the `type` tag
    const first = decoded.data[0];
    if (first?.type === "articles") {
      expectTypeOf(first.attributes.title).toEqualTypeOf<string>();
    }
  });

  it("rejects resources outside the union", () => {
    const feed = CollectionDocument(FeedItem);
    expect(() =>
      Schema.decodeUnknownSync(feed)({
        data: [{ type: "comments", id: "5", attributes: { body: "Nice" } }],
      }),
    ).toThrow();
  });
});

describe("Identifier", () => {
  it("can be used standalone", () => {
    const PersonIdentifier = Identifier("people");
    const decoded = Schema.decodeSync(PersonIdentifier)({ type: "people", id: "9" });
    expect(decoded.id).toBe("9");
  });
});

describe("forward references", () => {
  it("resolves thunks regardless of declaration order", () => {
    // Tag references Post which is declared *after* it.
    const Tag = Resource("tags", {
      attributes: { name: Schema.String },
      relationships: { posts: Relationship.many((): typeof Post => Post) },
    });
    const Post = Resource("posts", {
      attributes: { title: Schema.String },
    });
    expect(Tag.relationships.posts.ref().type).toBe("posts");
    const doc = Tag.document();
    const decoded = Schema.decodeSync(doc)({
      data: {
        type: "tags",
        id: "1",
        attributes: { name: "effect" },
        relationships: { posts: { data: [{ type: "posts", id: "2" }] } },
      },
      included: [{ type: "posts", id: "2", attributes: { title: "Hello" } }],
    });
    expect(decoded.included).toHaveLength(1);
  });
});

describe("type-level guarantees", () => {
  it("attribute types flow into the resource Type", () => {
    expectTypeOf<(typeof Article.Type)["attributes"]["title"]>().toEqualTypeOf<string>();
    expectTypeOf<(typeof Article.Type)["attributes"]["createdAt"]>().toEqualTypeOf<Date>();
    // Encoded side keeps the wire form
    expectTypeOf<(typeof Article.Encoded)["attributes"]["createdAt"]>().toEqualTypeOf<string>();
  });

  it("relationship identifier types are tagged with the target resource type", () => {
    type AuthorData = NonNullable<
      NonNullable<(typeof Article.Type)["relationships"]>["author"]["data"]
    >;
    expectTypeOf<AuthorData["type"]>().toEqualTypeOf<"people">();
  });

  it("default meta is a free-form record", () => {
    expectTypeOf<NonNullable<(typeof Person.Type)["meta"]>>().toEqualTypeOf<
      Record.ReadonlyRecord<string, unknown>
    >();
  });
});

describe("AnyMeta", () => {
  it("accepts arbitrary records", () => {
    const decoded = Schema.decodeSync(AnyMeta)({ anything: [1, 2, 3], nested: { a: true } });
    expect(decoded.anything).toEqual([1, 2, 3]);
  });
});

describe("Resource.attributes / Resource.relationships", () => {
  it("extracts the attribute field map", () => {
    const fields = attributesOf(Article);
    expect(Record.keys(fields)).toEqual(["title", "body", "createdAt"]);
    // the extracted schemas are the ones the resource was defined with
    expect(Schema.decodeSync(fields.title)("Hello")).toBe("Hello");
  });

  it("attributes can be spread into a new resource definition", () => {
    const Profile = Resource("profiles", {
      attributes: { ...attributesOf(Person), bio: Schema.String },
    });
    const decoded = Schema.decodeSync(Profile)({
      type: "profiles",
      id: "1",
      attributes: { firstName: "John", lastName: "Doe", bio: "hi" },
    });
    expect(decoded.attributes.firstName).toBe("John");
    expect(decoded.attributes.bio).toBe("hi");
  });

  it("extracts the relationship descriptor record", () => {
    const rels = relationshipsOf(Article);
    expect(Record.keys(rels)).toEqual(["author", "comments"]);
    expect(rels.author.kind).toBe("optional");
    expect(rels.comments.ref().type).toBe("comments");
    // it is the same record the resource exposes
    expect(rels).toBe(Article.relationships);
  });
});

describe("Resource.extend", () => {
  // The shared shape, defined once.
  const Account = Resource("accounts", {
    attributes: {
      email: Schema.NonEmptyString,
      createdAt: Schema.DateFromString,
    },
    relationships: { profile: Relationship.one(() => Person, { writable: true }) },
    meta: Schema.Struct({ tier: Schema.Int }),
  });

  const Admin = extend(Account, "admins", {
    attributes: { permissions: Schema.Array(Schema.String) },
    relationships: { manages: Relationship.many(() => Account) },
  });

  it("creates a distinct resource type with its own branded id", () => {
    expect(Admin.type).toBe("admins");
    expectTypeOf(Admin.type).toEqualTypeOf<"admins">();
    const adminId = Admin.Id.make("1");
    const accountId = Account.Id.make("1");
    expectTypeOf(adminId).not.toEqualTypeOf(accountId);
    expect(() =>
      Schema.decodeUnknownSync(Admin.identifier)({ type: "accounts", id: "1" }),
    ).toThrow();
  });

  it("inherits the base attributes and relationships, adding its own", () => {
    const decoded = Schema.decodeSync(Admin)({
      type: "admins",
      id: "1",
      attributes: { email: "a@b.c", createdAt: "2024-01-01T00:00:00.000Z", permissions: ["write"] },
      relationships: {
        profile: { data: { type: "people", id: "9" } },
        manages: { data: [{ type: "accounts", id: "2" }] },
      },
    });
    // inherited attribute, decoded by the inherited schema (string ⇆ Date)
    expect(decoded.attributes.createdAt).toBeInstanceOf(Date);
    // added attribute
    expect(decoded.attributes.permissions).toEqual(["write"]);
    // inherited + added relationships
    expect(decoded.relationships?.profile.data.id).toBe("9");
    expect(decoded.relationships?.manages.data[0]?.type).toBe("accounts");
    // type-level: the attribute map is the merge of base and extra
    expectTypeOf<(typeof Admin.Type)["attributes"]>().toEqualTypeOf<{
      readonly email: string;
      readonly createdAt: Date;
      readonly permissions: ReadonlyArray<string>;
    }>();
  });

  it("derives payloads afresh for the new type, carrying inherited `one` relationships", () => {
    // Account.profile is `one` → inherited as required in the create payload.
    expect(() =>
      Schema.decodeUnknownSync(Admin.createPayload)({
        data: {
          type: "admins",
          attributes: { email: "a@b.c", createdAt: "2024-01-01T00:00:00.000Z", permissions: [] },
        },
      }),
    ).toThrow();

    const decoded = Schema.decodeSync(Admin.createPayload)({
      data: {
        type: "admins",
        attributes: { email: "a@b.c", createdAt: "2024-01-01T00:00:00.000Z", permissions: [] },
        relationships: { profile: { data: { type: "people", id: "9" } } },
      },
    });
    expect(decoded.data.relationships.profile.data.id).toBe("9");
  });

  it("inherits the base meta by default", () => {
    const decoded = Schema.decodeSync(Admin)({
      type: "admins",
      id: "1",
      attributes: { email: "a@b.c", createdAt: "2024-01-01T00:00:00.000Z", permissions: [] },
      meta: { tier: 3 },
    });
    expect(decoded.meta?.tier).toBe(3);
    expectTypeOf<NonNullable<(typeof Admin.Type)["meta"]>["tier"]>().toEqualTypeOf<number>();
  });

  it("can override the meta", () => {
    const Flagged = extend(Account, "flagged", {
      meta: Schema.Struct({ isFlagged: Schema.Boolean }),
    });
    const decoded = Schema.decodeSync(Flagged)({
      type: "flagged",
      id: "1",
      attributes: { email: "a@b.c", createdAt: "2024-01-01T00:00:00.000Z" },
      meta: { isFlagged: true },
    });
    expect(decoded.meta?.isFlagged).toBe(true);
  });

  it("lets extra fields override the base on key collision", () => {
    const Restricted = extend(Account, "restricted", {
      attributes: { email: Schema.Literal("fixed@example.com") },
    });
    const decoded = Schema.decodeSync(Restricted)({
      type: "restricted",
      id: "1",
      attributes: { email: "fixed@example.com", createdAt: "2024-01-01T00:00:00.000Z" },
    });
    expect(decoded.attributes.email).toBe("fixed@example.com");
    expect(() =>
      Schema.decodeUnknownSync(Restricted)({
        type: "restricted",
        id: "1",
        attributes: { email: "anything@example.com", createdAt: "2024-01-01T00:00:00.000Z" },
      }),
    ).toThrow();
  });

  it("extends with attributes only (relationships optional)", () => {
    const Named = extend(Person, "named", { attributes: { nickname: Schema.String } });
    const decoded = Schema.decodeSync(Named)({
      type: "named",
      id: "1",
      attributes: { firstName: "John", lastName: "Doe", nickname: "JD" },
    });
    expect(decoded.attributes.nickname).toBe("JD");
    expect(Record.keys(Named.relationships)).toEqual([]);
  });

  it("derives the included union from the merged relationship graph", () => {
    // Admin's linkable targets: Person (inherited `profile`) and Account (added `manages`).
    expect(directTargets(Admin).map((target) => target.type)).toEqual(["people", "accounts"]);
    const doc = Admin.document();
    const decoded = Schema.decodeSync(doc)({
      data: {
        type: "admins",
        id: "1",
        attributes: { email: "a@b.c", createdAt: "2024-01-01T00:00:00.000Z", permissions: [] },
        relationships: {
          profile: { data: { type: "people", id: "9" } },
          manages: { data: [{ type: "accounts", id: "2" }] },
        },
      },
      included: [
        { type: "people", id: "9", attributes: { firstName: "John", lastName: "Doe" } },
        {
          type: "accounts",
          id: "2",
          attributes: { email: "x@y.z", createdAt: "2024-01-01T00:00:00.000Z" },
        },
      ],
    });
    expect(decoded.included).toHaveLength(2);
  });

  it("leaves the base resource unchanged", () => {
    expect(Record.keys(attributesOf(Account))).toEqual(["email", "createdAt"]);
    expect(Record.keys(Account.relationships)).toEqual(["profile"]);
  });
});

// ---------------------------------------------------------------------------
// Custom id-schema injection
// ---------------------------------------------------------------------------

describe("Resource custom id injection", () => {
  // The consumer's own externally-defined branded id schema — here a single
  // brand, but it could be a hierarchical multi-brand or any codec to `string`.
  const PersonId = Schema.String.pipe(Schema.brand("PersonId"));
  const Person = Resource("people", {
    id: PersonId,
    attributes: { name: Schema.NonEmptyString },
  });

  it("uses the injected id schema as the resource's Id", () => {
    expectTypeOf<typeof Person.Id>().toEqualTypeOf<typeof PersonId>();
    const decoded = Schema.decodeSync(Person)({
      type: "people",
      id: "9",
      attributes: { name: "Dan" },
    });
    expect(decoded.id).toBe("9");
    // the resource object's id carries the injected brand
    expectTypeOf<(typeof Person.Type)["id"]>().toEqualTypeOf<typeof PersonId.Type>();
  });

  it("threads the injected id through the identifier", () => {
    expectTypeOf<(typeof Person.identifier.Type)["id"]>().toEqualTypeOf<typeof PersonId.Type>();
    const decoded = Schema.decodeSync(Person.identifier)({ type: "people", id: "9" });
    expect(decoded).toEqual({ type: "people", id: "9" });
  });

  it("threads the injected id through the update payload and documents", () => {
    expectTypeOf<(typeof Person.updatePayload.Type)["data"]["id"]>().toEqualTypeOf<
      typeof PersonId.Type
    >();
    const doc = DataDocument(Person);
    expectTypeOf<(typeof doc.Type)["data"]["id"]>().toEqualTypeOf<typeof PersonId.Type>();
  });

  it("ref produces a value carrying the injected brand", () => {
    const ref = Person.ref("9");
    expect(ref).toEqual({ type: "people", id: "9" });
    expectTypeOf<typeof ref.id>().toEqualTypeOf<typeof PersonId.Type>();
  });

  it("Identifier accepts a custom id schema standalone", () => {
    const PersonIdentifier = Identifier("people", PersonId);
    const decoded = Schema.decodeSync(PersonIdentifier)({ type: "people", id: "9" });
    expect(decoded.id).toBe("9");
    expectTypeOf<(typeof PersonIdentifier.Type)["id"]>().toEqualTypeOf<typeof PersonId.Type>();
  });

  it("defaults to the auto branded id when none is injected (no breaking change)", () => {
    const Tag = Resource("tags", { attributes: { name: Schema.String } });
    const tagId = Tag.Id.make("1");
    expect(tagId).toBe("1");
    // the default brand is still the per-type one
    expectTypeOf<(typeof Tag.Type)["id"]>().toEqualTypeOf<typeof tagId>();
  });

  it("can be extended (the new type gets its own default id)", () => {
    const Member = extend(Person, "members", { attributes: { role: Schema.String } });
    const decoded = Schema.decodeSync(Member)({
      type: "members",
      id: "1",
      attributes: { name: "Dan", role: "admin" },
    });
    expect(decoded.attributes.role).toBe("admin");
  });

  it("create payload still carries no id member (server-assigned), custom id or not", () => {
    const decoded = Schema.decodeSync(Person.createPayload)({
      data: { type: "people", attributes: { name: "Dan" } },
    });
    expect("id" in decoded.data).toBe(false);
    type CreateData = (typeof Person.createPayload.Type)["data"];
    expectTypeOf<CreateData>().not.toHaveProperty("id");
  });

  it("collection data carries the injected id brand", () => {
    const doc = Person.collection();
    expectTypeOf<(typeof doc.Type)["data"][number]["id"]>().toEqualTypeOf<typeof PersonId.Type>();
  });
});

// ---------------------------------------------------------------------------
// Variant-aware attributes: tri-state update + per-attribute annotations
// ---------------------------------------------------------------------------

describe("Resource attribute annotations", () => {
  const Widget = Resource("widgets", {
    attributes: {
      name: Schema.NonEmptyString.annotate({ dbColumn: "widget_name" }),
      note: Schema.NullOr(Schema.String).annotate({ dbColumn: "note_text" }),
      plain: Schema.String,
    },
  });

  it("reads per-attribute annotations off the resource", () => {
    const annotations = attributeAnnotations(Widget);
    expect(annotations.name?.dbColumn).toBe("widget_name");
    expect(annotations.note?.dbColumn).toBe("note_text");
    // an attribute with no annotations has no dbColumn
    expect(annotations.plain?.dbColumn).toBeUndefined();
  });

  it("exposes a key for every annotated attribute, and none for the rest", () => {
    expect(Struct.keys(attributeAnnotations(Widget))).toEqual(["name", "note"]);
  });
});

describe("Resource.updatePayload tri-state semantics", () => {
  const Widget = Resource("widgets", {
    attributes: {
      name: Schema.NonEmptyString,
      note: Schema.NullOr(Schema.String),
    },
  });
  const decode = (
    attributes: NonNullable<(typeof Widget.updatePayload.Encoded)["data"]["attributes"]>,
  ) =>
    Schema.decodeSync(Widget.updatePayload)({
      data: { type: "widgets", id: "1", attributes },
    });

  it("set: a present value updates the attribute", () => {
    const decoded = decode({ note: "hello" });
    expect(decoded.data.attributes?.note).toBe("hello");
  });

  it("unset (null): a nullable attribute accepts null to clear it", () => {
    const decoded = decode({ note: null });
    expect(decoded.data.attributes?.note).toBeNull();
  });

  it("unset (undefined): a present `undefined` is accepted", () => {
    const decoded = decode({ note: undefined });
    expect(decoded.data.attributes && "note" in decoded.data.attributes).toBe(true);
    expect(decoded.data.attributes?.note).toBeUndefined();
  });

  it("leave unchanged: an absent key is accepted and stays absent", () => {
    const decoded = decode({});
    expect(decoded.data.attributes && "note" in decoded.data.attributes).toBe(false);
  });

  it("over a JSON wire: null clears a nullable attribute, absent leaves it unchanged", () => {
    // A real HTTP body is JSON (no `undefined`): null is the wire clear signal.
    const cleared = Schema.decodeUnknownSync(Widget.updatePayload)(
      parse('{"data":{"type":"widgets","id":"1","attributes":{"note":null}}}'),
    );
    expect(cleared.data.attributes?.note).toBeNull();
    const unchanged = Schema.decodeUnknownSync(Widget.updatePayload)(
      parse('{"data":{"type":"widgets","id":"1","attributes":{}}}'),
    );
    expect(unchanged.data.attributes && "note" in unchanged.data.attributes).toBe(false);
  });

  it("a non-nullable attribute accepts undefined (in-process unset) but rejects null", () => {
    const accepted = decode({ name: undefined });
    expect(accepted.data.attributes && "name" in accepted.data.attributes).toBe(true);
    expect(() =>
      Schema.decodeUnknownSync(Widget.updatePayload)({
        data: { type: "widgets", id: "1", attributes: { name: null } },
      }),
    ).toThrow();
  });

  it("types a nullable attribute as value | null | undefined", () => {
    type Attrs = NonNullable<(typeof Widget.updatePayload.Type)["data"]["attributes"]>;
    expectTypeOf<Attrs["note"]>().toEqualTypeOf<
      Schema.optional<Schema.NullOr<Schema.String>>["Type"]
    >();
    expectTypeOf<Attrs["name"]>().toEqualTypeOf<Schema.optional<Schema.String>["Type"]>();
  });
});

// ---------------------------------------------------------------------------
// Flat ("command-style") payload projections
// ---------------------------------------------------------------------------

describe("Resource flat inputs", () => {
  const PersonId = Schema.String.pipe(Schema.brand("PersonId"));
  const Person = Resource("people", {
    id: PersonId,
    attributes: {
      name: Schema.NonEmptyString,
      bio: Schema.NullOr(Schema.String),
    },
  });

  it("createInput is a flat attributes struct (no JSON:API envelope)", () => {
    const decoded = Schema.decodeSync(Person.createInput)({ name: "Dan", bio: null });
    expect(decoded).toEqual({ name: "Dan", bio: null });
    expectTypeOf<typeof Person.createInput.Type>().toEqualTypeOf<{
      readonly name: string;
      readonly bio: Schema.NullOr<Schema.String>["Type"];
    }>();
  });

  it("updateInput is flat: id plus tri-state attributes", () => {
    const decoded = Schema.decodeSync(Person.updateInput)({ id: "1", bio: null });
    expect(decoded.id).toBe("1");
    expect(decoded.bio).toBeNull();
    // omitting an attribute leaves it unchanged
    const minimal = Schema.decodeSync(Person.updateInput)({ id: "1" });
    expect("name" in minimal).toBe(false);
    // the id carries the injected brand; nullable attribute is value | null | undefined
    expectTypeOf<(typeof Person.updateInput.Type)["id"]>().toEqualTypeOf<typeof PersonId.Type>();
    expectTypeOf<(typeof Person.updateInput.Type)["bio"]>().toEqualTypeOf<
      Schema.optional<Schema.NullOr<Schema.String>>["Type"]
    >();
  });
});

// ---------------------------------------------------------------------------
// extend with inheritId: encode the subtype relationship in the branded id
// ---------------------------------------------------------------------------

describe("Resource.extend inheritId (subtype ids)", () => {
  const Account = Resource("accounts", { attributes: { email: Schema.NonEmptyString } });

  it("default extend keeps an independent brand — child id is NOT a base id", () => {
    const Admin = extend(Account, "admins", { attributes: { level: Schema.Int } });
    // not assignable to an account id: test/rejected-calls.types.ts
    expectTypeOf<typeof Admin.Id.Type>().not.toMatchTypeOf<typeof Account.Id.Type>();
    expect(Admin.Id.make("1")).toBe("1");
  });

  it("inheritId makes the child id a subtype of the base id (assignable, not vice-versa)", () => {
    const Manager = extend(Account, "managers", { inheritId: true });
    const managerId = Manager.Id.make("1");
    // a manager id IS an account id — this assignment compiles
    const asAccount: typeof Account.Id.Type = managerId;
    expect(asAccount).toBe("1");
    // ...but an account id is NOT a manager id
    expectTypeOf<typeof Account.Id.Type>().not.toMatchTypeOf<typeof Manager.Id.Type>();
  });

  it("inheritId is transitive through an extend chain", () => {
    const Manager = extend(Account, "managers", { inheritId: true });
    const Director = extend(Manager, "directors", {
      inheritId: true,
      attributes: { region: Schema.String },
    });
    const directorId = Director.Id.make("1");
    const asManager: typeof Manager.Id.Type = directorId; // director ⊂ manager
    const asAccount: typeof Account.Id.Type = directorId; // director ⊂ account
    expect(asManager).toBe("1");
    expect(asAccount).toBe("1");
  });

  it("inheritId composes with a custom base id", () => {
    const NodeId = Schema.String.pipe(Schema.brand("NodeId"));
    const Node = Resource("nodes", { id: NodeId, attributes: { name: Schema.String } });
    const Person = extend(Node, "people", { inheritId: true });
    const personId = Person.Id.make("1");
    const asNode: typeof NodeId.Type = personId; // a person id IS a node id
    expect(asNode).toBe("1");
  });
});

// ---------------------------------------------------------------------------
// extend with a custom id: the subtype carries the consumer's own brand
// ---------------------------------------------------------------------------

describe("Resource.extend custom id injection", () => {
  // The consumer's own brand catalogue: the subtype's id is branded at the
  // row-mapping seam (`AdminId.make(row.id)`), so `extend` must use it as-is.
  const AdminId = Schema.String.pipe(Schema.brand("AdminId"));
  const Account = Resource("accounts", {
    attributes: { email: Schema.NonEmptyString },
    relationships: { organisation: Relationship.one(() => Person, { writable: true }) },
  });
  const Admin = extend(Account, "admins", { id: AdminId, attributes: { level: Schema.Int } });

  it("uses the injected id schema as the subtype's Id, with no package brand added", () => {
    expectTypeOf<typeof Admin.Id>().toEqualTypeOf<typeof AdminId>();
    expectTypeOf<typeof Admin.Id.Type>().toEqualTypeOf<typeof AdminId.Type>();
    expectTypeOf<(typeof Admin.Type)["id"]>().toEqualTypeOf<typeof AdminId.Type>();
    expect(Admin.Id).toBe(AdminId);
    // an externally branded id is accepted where the subtype's id is expected
    const asAdmin: typeof Admin.Id.Type = AdminId.make("1");
    expect(asAdmin).toBe("1");
    // ...and the subtype id is neither the base's auto id nor the auto `adminsId`
    expectTypeOf<typeof Admin.Id.Type>().not.toMatchTypeOf<typeof Account.Id.Type>();
  });

  it("still inherits the base's attributes and relationships", () => {
    expect(attributeKeys(Admin)).toEqual(["email", "level"]);
    expect(Record.keys(Admin.relationships)).toEqual(["organisation"]);
    const decoded = Schema.decodeSync(Admin)({
      type: "admins",
      id: "1",
      attributes: { email: "a@example.com", level: 3 },
      relationships: { organisation: { data: { type: "people", id: "9" } } },
    });
    expect(decoded.id).toBe("1");
    expect(decoded.attributes.level).toBe(3);
  });

  it("ref produces a value carrying the consumer brand", () => {
    const ref = Admin.ref("1");
    expect(ref).toEqual({ type: "admins", id: "1" });
    expectTypeOf<typeof ref.id>().toEqualTypeOf<typeof AdminId.Type>();
  });

  it("threads the injected id through the identifier, update payload and documents", () => {
    expectTypeOf<(typeof Admin.identifier.Type)["id"]>().toEqualTypeOf<typeof AdminId.Type>();
    const identifier = Schema.decodeSync(Admin.identifier)({ type: "admins", id: "1" });
    expect(identifier).toEqual({ type: "admins", id: "1" });

    expectTypeOf<(typeof Admin.updatePayload.Type)["data"]["id"]>().toEqualTypeOf<
      typeof AdminId.Type
    >();
    const update = Schema.decodeSync(Admin.updatePayload)({
      data: { type: "admins", id: "1", attributes: { level: 4 } },
    });
    expect(update.data.id).toBe("1");

    const doc = Admin.document();
    expectTypeOf<(typeof doc.Type)["data"]["id"]>().toEqualTypeOf<typeof AdminId.Type>();
    const decoded = Schema.decodeSync(doc)({
      data: { type: "admins", id: "1", attributes: { email: "a@example.com", level: 3 } },
    });
    expect(decoded.data.id).toBe("1");
    const collection = Admin.collection();
    expectTypeOf<(typeof collection.Type)["data"][number]["id"]>().toEqualTypeOf<
      typeof AdminId.Type
    >();
  });

  it("composes through an extend chain: each level takes its own custom id", () => {
    const SuperAdminId = Schema.String.pipe(Schema.brand("SuperAdminId"));
    const SuperAdmin = extend(Admin, "superadmins", {
      id: SuperAdminId,
      attributes: { scope: Schema.String },
    });
    expectTypeOf<typeof SuperAdmin.Id.Type>().toEqualTypeOf<typeof SuperAdminId.Type>();
    expect(attributeKeys(SuperAdmin)).toEqual(["email", "level", "scope"]);
    expect(SuperAdmin.ref("7")).toEqual({ type: "superadmins", id: "7" });
    // a super-admin id is the consumer's brand only — not an admin id
    expectTypeOf<typeof SuperAdmin.Id.Type>().not.toMatchTypeOf<typeof Admin.Id.Type>();
  });

  it("a chain from a custom-id subtype may still inherit or mint a default id", () => {
    const Inherited = extend(Admin, "auditors", { inheritId: true });
    const asAdmin: typeof Admin.Id.Type = Inherited.Id.make("2"); // an auditor id IS an admin id
    expect(asAdmin).toBe("2");
    const Fresh = extend(Admin, "reviewers", { attributes: { queue: Schema.String } });
    expectTypeOf<typeof Fresh.Id.Type>().toEqualTypeOf<string & Brand.Brand<"reviewersId">>();
  });

  it("rejects `id` together with `inheritId: true` — at the type level and at definition time", () => {
    // a compile error too: test/rejected-calls.types.ts
    expect(() =>
      // @ts-expect-error: deliberately ill-typed, to reach the definition-time check.
      extend(Account, "contradictory", { id: AdminId, inheritId: true }),
    ).toThrow("Resource.extend: `id` and `inheritId: true` are contradictory");
    // `inheritId: false` alongside `id` is redundant but not contradictory
    const Explicit = extend(Account, "explicit", { id: AdminId, inheritId: false });
    expectTypeOf<typeof Explicit.Id.Type>().toEqualTypeOf<typeof AdminId.Type>();
  });
});

// ---------------------------------------------------------------------------
// Read-only (server-set) attributes
// ---------------------------------------------------------------------------

describe("Resource.readOnlyAttribute", () => {
  // `createdAt`/`updatedAt` are server-set: present on the resource and in
  // documents, but never accepted as create/update input.
  const Post = Resource("posts", {
    attributes: {
      title: Schema.NonEmptyString,
      createdAt: readOnlyAttribute(Schema.Date),
      // annotate the inner schema first, then wrap (readOnlyAttribute outermost)
      updatedAt: readOnlyAttribute(Schema.NullOr(Schema.Date).annotate({ dbColumn: "updated_at" })),
    },
    relationships: { author: Relationship.one(() => Person, { writable: true }) },
  });

  it("keeps read-only attributes in the resource object schema", () => {
    const decoded = Schema.decodeSync(Post)({
      type: "posts",
      id: "1",
      attributes: { title: "Hello", createdAt: at("2024-01-01"), updatedAt: null },
      relationships: { author: { data: { type: "people", id: "9" } } },
    });
    expect(decoded.attributes.title).toBe("Hello");
    expect(decoded.attributes.createdAt).toBeInstanceOf(Date);
    expect(decoded.attributes.updatedAt).toBeNull();
    expectTypeOf<(typeof Post.Type)["attributes"]["title"]>().toEqualTypeOf<string>();
    expectTypeOf<(typeof Post.Type)["attributes"]["createdAt"]>().toEqualTypeOf<Date>();
    expectTypeOf<(typeof Post.Type)["attributes"]["updatedAt"]>().toEqualTypeOf<
      Schema.NullOr<Schema.Date>["Type"]
    >();
  });

  it("surfaces read-only attributes in attributeKeys and attributeAnnotations", () => {
    expect(attributeKeys(Post)).toEqual(["title", "createdAt", "updatedAt"]);
    // the underlying schema's annotations still flow through
    expect(attributeAnnotations(Post).updatedAt?.dbColumn).toBe("updated_at");
  });

  it("includes read-only attributes in the resource's documents", () => {
    const Doc = DataDocument(Post);
    type DocAttrs = (typeof Doc.Type)["data"]["attributes"];
    expectTypeOf<DocAttrs["createdAt"]>().toEqualTypeOf<Date>();
    expectTypeOf<DocAttrs["updatedAt"]>().toEqualTypeOf<Schema.NullOr<Schema.Date>["Type"]>();
    const decoded = Schema.decodeSync(Doc)({
      data: {
        type: "posts",
        id: "1",
        attributes: { title: "Hello", createdAt: at("2024-01-01"), updatedAt: null },
        relationships: { author: { data: { type: "people", id: "9" } } },
      },
    });
    expect(decoded.data.attributes.createdAt).toBeInstanceOf(Date);
  });

  it("excludes read-only attributes from the create payload", () => {
    type CreateAttrs = (typeof Post.createPayload.Type)["data"]["attributes"];
    expectTypeOf<CreateAttrs>().toHaveProperty("title");
    expectTypeOf<CreateAttrs>().not.toHaveProperty("createdAt");
    expectTypeOf<CreateAttrs>().not.toHaveProperty("updatedAt");
    // a create body that omits the server-set attributes decodes cleanly
    const decoded = Schema.decodeSync(Post.createPayload)({
      data: {
        type: "posts",
        attributes: { title: "Hello" },
        relationships: { author: { data: { type: "people", id: "9" } } },
      },
    });
    expect(decoded.data.attributes).toEqual({ title: "Hello" });
    // a stray read-only attribute on the wire is rejected at its path
    const stray = Schema.decodeUnknownResult(Post.createPayload)({
      data: {
        type: "posts",
        attributes: { title: "Hello", createdAt: at("2024-01-01") },
        relationships: { author: { data: { type: "people", id: "9" } } },
      },
    });
    expect(issuesOf(stray)).toEqual([
      { path: ["data", "attributes", "createdAt"], message: "Expected no excess property" },
    ]);
  });

  it("excludes read-only attributes from the update payload", () => {
    type UpdateAttrs = NonNullable<(typeof Post.updatePayload.Type)["data"]["attributes"]>;
    expectTypeOf<UpdateAttrs>().toHaveProperty("title");
    expectTypeOf<UpdateAttrs>().not.toHaveProperty("createdAt");
    expectTypeOf<UpdateAttrs>().not.toHaveProperty("updatedAt");
    const decoded = Schema.decodeSync(Post.updatePayload)({
      data: { type: "posts", id: "1", attributes: { title: "Renamed" } },
    });
    expect(decoded.data.attributes).toEqual({ title: "Renamed" });
  });

  it("excludes read-only attributes from the flat create and update inputs", () => {
    type CreateIn = typeof Post.createInput.Type;
    expectTypeOf<CreateIn>().toHaveProperty("title");
    expectTypeOf<CreateIn>().not.toHaveProperty("createdAt");
    expectTypeOf<CreateIn>().not.toHaveProperty("updatedAt");

    type UpdateIn = typeof Post.updateInput.Type;
    expectTypeOf<UpdateIn>().toHaveProperty("id");
    expectTypeOf<UpdateIn>().toHaveProperty("title");
    expectTypeOf<UpdateIn>().not.toHaveProperty("createdAt");
    expectTypeOf<UpdateIn>().not.toHaveProperty("updatedAt");

    const createIn = Schema.decodeSync(Post.createInput)({ title: "Hello" });
    expect(createIn).toEqual({ title: "Hello" });
    const updateIn = Schema.decodeSync(Post.updateInput)({ id: "1", title: "Renamed" });
    expect(updateIn).toEqual({ id: "1", title: "Renamed" });
  });

  it("leaves a plain attribute read-write (opt-in, non-breaking)", () => {
    const Plain = Resource("plains", { attributes: { name: Schema.NonEmptyString } });
    type CreateAttrs = (typeof Plain.createPayload.Type)["data"]["attributes"];
    expectTypeOf<CreateAttrs>().toHaveProperty("name");
    expectTypeOf<typeof Plain.createInput.Type>().toEqualTypeOf<{ readonly name: string }>();
  });

  it("carries read-only attributes through Resource.extend", () => {
    const Article = extend(Post, "articles", { attributes: { body: Schema.String } });
    // resource projection: read-only attribute is inherited and present
    expect(attributeKeys(Article)).toEqual(["title", "createdAt", "updatedAt", "body"]);
    expectTypeOf<(typeof Article.Type)["attributes"]["createdAt"]>().toEqualTypeOf<Date>();
    // write projections: still excluded after extend
    type CreateAttrs = (typeof Article.createPayload.Type)["data"]["attributes"];
    expectTypeOf<CreateAttrs>().toHaveProperty("title");
    expectTypeOf<CreateAttrs>().toHaveProperty("body");
    expectTypeOf<CreateAttrs>().not.toHaveProperty("createdAt");
    expectTypeOf<CreateAttrs>().not.toHaveProperty("updatedAt");
    const decoded = Schema.decodeSync(Article.createPayload)({
      data: {
        type: "articles",
        attributes: { title: "Hello", body: "World" },
        relationships: { author: { data: { type: "people", id: "9" } } },
      },
    });
    expect(decoded.data.attributes).toEqual({ title: "Hello", body: "World" });
  });
});

// ---------------------------------------------------------------------------
// Per-attribute projection descriptors
// ---------------------------------------------------------------------------

describe("Resource.attribute", () => {
  const Widget = Resource("widgets", {
    attributes: {
      name: Schema.NonEmptyString, // plain: create required, update optional
      // server-set: excluded from every write projection
      createdAt: attribute(Schema.Date, { create: false, update: false }),
      // set at create only, never updatable
      slug: attribute(Schema.String, { create: "required", update: false }),
      // optional at create; clearable (nullable) on update
      summary: attribute(Schema.NullOr(Schema.String), { create: "optional" }),
      // optional key in the resource object itself, optional at create
      nickname: attribute(Schema.String, { resource: "optional", create: "optional" }),
      // nullable schema, but update must not accept null to clear
      status: attribute(Schema.NullOr(Schema.String), { clearable: false }),
    },
  });

  it("keeps every attribute in the resource object schema, honouring `resource`", () => {
    expect(attributeKeys(Widget)).toEqual([
      "name",
      "createdAt",
      "slug",
      "summary",
      "nickname",
      "status",
    ]);
    // `resource: "optional"` makes the key optional on the resource object
    const decoded = Schema.decodeSync(Widget)({
      type: "widgets",
      id: "1",
      attributes: {
        name: "x",
        createdAt: at("2024-01-01"),
        slug: "s",
        summary: null,
        status: null,
      },
    });
    expect("nickname" in decoded.attributes).toBe(false);
    expectTypeOf<(typeof Widget.Type)["attributes"]["nickname"]>().toEqualTypeOf<
      Schema.optional<Schema.String>["Type"]
    >();
  });

  it("projects the create payload by each attribute's `create` setting", () => {
    type CreateAttrs = (typeof Widget.createPayload.Type)["data"]["attributes"];
    // excluded (create: false)
    expectTypeOf<CreateAttrs>().not.toHaveProperty("createdAt");
    // required
    expectTypeOf<CreateAttrs>().toHaveProperty("name");
    expectTypeOf<CreateAttrs>().toHaveProperty("slug");
    expectTypeOf<CreateAttrs>().toHaveProperty("status");
    // optional create keys may be omitted
    expectTypeOf<CreateAttrs["summary"]>().toEqualTypeOf<
      Schema.optional<Schema.NullOr<Schema.String>>["Type"]
    >();
    expectTypeOf<CreateAttrs["nickname"]>().toEqualTypeOf<Schema.optional<Schema.String>["Type"]>();

    const decoded = Schema.decodeSync(Widget.createPayload)({
      data: { type: "widgets", attributes: { name: "x", slug: "s", status: "ok" } },
    });
    expect(decoded.data.attributes).toEqual({ name: "x", slug: "s", status: "ok" });
  });

  it("projects the update payload by each attribute's `update` setting", () => {
    type UpdateAttrs = NonNullable<(typeof Widget.updatePayload.Type)["data"]["attributes"]>;
    // excluded from updates
    expectTypeOf<UpdateAttrs>().not.toHaveProperty("createdAt");
    expectTypeOf<UpdateAttrs>().not.toHaveProperty("slug");
    // present (tri-state)
    expectTypeOf<UpdateAttrs>().toHaveProperty("name");
    expectTypeOf<UpdateAttrs>().toHaveProperty("summary");
    expectTypeOf<UpdateAttrs>().toHaveProperty("status");

    const decoded = Schema.decodeSync(Widget.updatePayload)({
      data: { type: "widgets", id: "1", attributes: { name: "y", summary: null } },
    });
    expect(decoded.data.attributes).toEqual({ name: "y", summary: null });
  });

  it("clears a clearable attribute with null but rejects null for a non-clearable one", () => {
    // `summary` is clearable (nullable, default) → null accepted
    const cleared = Schema.decodeSync(Widget.updatePayload)({
      data: { type: "widgets", id: "1", attributes: { summary: null } },
    });
    expect(cleared.data.attributes?.summary).toBeNull();
    // `status` is `clearable: false` → null rejected, value accepted
    expect(() =>
      Schema.decodeUnknownSync(Widget.updatePayload)({
        data: { type: "widgets", id: "1", attributes: { status: null } },
      }),
    ).toThrow();
    const set = Schema.decodeSync(Widget.updatePayload)({
      data: { type: "widgets", id: "1", attributes: { status: "active" } },
    });
    expect(set.data.attributes?.status).toBe("active");
    // type-level: status update value excludes null
    type UpdateAttrs = NonNullable<(typeof Widget.updatePayload.Type)["data"]["attributes"]>;
    expectTypeOf<UpdateAttrs["status"]>().toEqualTypeOf<Schema.optional<Schema.String>["Type"]>();
    expectTypeOf<UpdateAttrs["summary"]>().toEqualTypeOf<
      Schema.optional<Schema.NullOr<Schema.String>>["Type"]
    >();
  });

  it("makes a non-nullable attribute clearable on update when asked", () => {
    const res = Resource("clears", {
      attributes: { bio: attribute(Schema.String, { clearable: true }) },
    });
    type UpdateAttrs = NonNullable<(typeof res.updatePayload.Type)["data"]["attributes"]>;
    expectTypeOf<UpdateAttrs["bio"]>().toEqualTypeOf<
      Schema.optional<Schema.NullOr<Schema.String>>["Type"]
    >();
    const decoded = Schema.decodeSync(res.updatePayload)({
      data: { type: "clears", id: "1", attributes: { bio: null } },
    });
    expect(decoded.data.attributes?.bio).toBeNull();
  });

  it("projects the flat create/update inputs the same way", () => {
    type CreateIn = typeof Widget.createInput.Type;
    expectTypeOf<CreateIn>().not.toHaveProperty("createdAt");
    expectTypeOf<CreateIn>().toHaveProperty("slug");

    type UpdateIn = typeof Widget.updateInput.Type;
    expectTypeOf<UpdateIn>().toHaveProperty("id");
    expectTypeOf<UpdateIn>().not.toHaveProperty("createdAt");
    expectTypeOf<UpdateIn>().not.toHaveProperty("slug");

    const createIn = Schema.decodeSync(Widget.createInput)({
      name: "x",
      slug: "s",
      status: "ok",
    });
    expect(createIn).toEqual({ name: "x", slug: "s", status: "ok" });
    const updateIn = Schema.decodeSync(Widget.updateInput)({ id: "1", name: "y" });
    expect(updateIn).toEqual({ id: "1", name: "y" });
  });

  it("readOnlyAttribute is the { create: false, update: false } shorthand", () => {
    const firstResource = Resource("as", {
      attributes: { x: Schema.String, t: readOnlyAttribute(Schema.Date) },
    });
    const secondResource = Resource("bs", {
      attributes: { x: Schema.String, t: attribute(Schema.Date, { create: false, update: false }) },
    });
    type ACreate = (typeof firstResource.createPayload.Type)["data"]["attributes"];
    type BCreate = (typeof secondResource.createPayload.Type)["data"]["attributes"];
    expectTypeOf<ACreate>().toEqualTypeOf<BCreate>();
    expect(attributeKeys(firstResource)).toEqual(attributeKeys(secondResource));
  });

  it("carries descriptors through Resource.extend", () => {
    const Child = extend(Widget, "gadgets", { attributes: { extra: Schema.String } });
    type CreateAttrs = (typeof Child.createPayload.Type)["data"]["attributes"];
    expectTypeOf<CreateAttrs>().not.toHaveProperty("createdAt");
    expectTypeOf<CreateAttrs>().toHaveProperty("extra");
    type UpdateAttrs = NonNullable<(typeof Child.updatePayload.Type)["data"]["attributes"]>;
    expectTypeOf<UpdateAttrs>().not.toHaveProperty("slug");
  });

  it("leaves a plain attribute read-write (the descriptor defaults)", () => {
    const Plain = Resource("plains", { attributes: { name: Schema.NonEmptyString } });
    expectTypeOf<typeof Plain.createInput.Type>().toEqualTypeOf<{ readonly name: string }>();
    type UpdateAttrs = NonNullable<(typeof Plain.updatePayload.Type)["data"]["attributes"]>;
    expectTypeOf<UpdateAttrs["name"]>().toEqualTypeOf<Schema.optional<Schema.String>["Type"]>();
  });
});

describe("Resource.attribute with resource: false (input-only)", () => {
  // An upload: the binary `file` is accepted at create and never on the
  // resource object; `secret` is accepted at create and update, never shown.
  const Upload = Resource("uploads", {
    attributes: {
      fileName: attribute(Schema.NonEmptyString, { filter: true, sort: true }),
      file: attribute(Schema.Uint8Array, { resource: false, update: false }),
      secret: attribute(Schema.String, { resource: false }),
      note: attribute(Schema.String, { resource: false, create: "optional", update: false }),
    },
  });
  const bytes = new Uint8Array([1, 2, 3]);

  it("omits input-only attributes from the resource object schema", () => {
    expect(attributeKeys(Upload)).toEqual(["fileName"]);
    expect(Record.keys(Upload.fields.attributes.fields)).toEqual(["fileName"]);
    expectTypeOf<(typeof Upload.Type)["attributes"]>().toEqualTypeOf<{
      readonly fileName: string;
    }>();
    expectTypeOf<(typeof Upload.Type)["attributes"]>().not.toHaveProperty("file");
    // `Schema.Struct` drops unknown keys: a `file` on the wire is not an error,
    // it is simply not part of the decoded resource object
    const decoded = Schema.decodeUnknownSync(Upload)({
      type: "uploads",
      id: "1",
      attributes: { fileName: "a.png", file: bytes, secret: "s" },
    });
    expect(decoded.attributes).toEqual({ fileName: "a.png" });
    expect("file" in decoded.attributes).toBe(false);
  });

  it("omits input-only attributes from the documents", () => {
    const document = Schema.decodeUnknownSync(Upload.document())({
      data: { type: "uploads", id: "1", attributes: { fileName: "a.png", file: bytes } },
    });
    expect(document.data.attributes).toEqual({ fileName: "a.png" });
    type DocumentAttrs = ReturnType<typeof Upload.document>["Type"]["data"]["attributes"];
    expectTypeOf<DocumentAttrs>().not.toHaveProperty("file");
    // encoding a resource object never needs the input-only attribute
    const encoded = Schema.encodeUnknownSync(Upload)({
      type: "uploads",
      id: Upload.Id.make("1"),
      attributes: { fileName: "a.png" },
    });
    expect(encoded.attributes).toEqual({ fileName: "a.png" });
  });

  it("projects input-only attributes into createPayload / createInput per `create`", () => {
    type CreateIn = typeof Upload.createInput.Type;
    expectTypeOf<CreateIn>().toEqualTypeOf<{
      readonly fileName: string;
      readonly file: Uint8Array;
      readonly secret: string;
      readonly note?: Schema.optional<Schema.String>["Type"];
    }>();
    type CreateAttrs = (typeof Upload.createPayload.Type)["data"]["attributes"];
    expectTypeOf<CreateAttrs>().toEqualTypeOf<CreateIn>();

    const input = Schema.decodeSync(Upload.createInput)({
      fileName: "a.png",
      file: bytes,
      secret: "s",
    });
    expect(input).toEqual({ fileName: "a.png", file: bytes, secret: "s" });
    // required: `file` cannot be omitted
    expect(() =>
      Schema.decodeUnknownSync(Upload.createInput)({ fileName: "a.png", secret: "s" }),
    ).toThrow();
    // optional (`create: "optional"`): `note` may be present or absent
    const withNote = Schema.decodeSync(Upload.createInput)({
      fileName: "a.png",
      file: bytes,
      secret: "s",
      note: "n",
    });
    expect(withNote.note).toBe("n");

    const payload = Schema.decodeSync(Upload.createPayload)({
      data: { type: "uploads", attributes: { fileName: "a.png", file: bytes, secret: "s" } },
    });
    expect(payload.data.attributes).toEqual({ fileName: "a.png", file: bytes, secret: "s" });
  });

  it("projects input-only attributes into updatePayload / updateInput per `update`", () => {
    type UpdateIn = typeof Upload.updateInput.Type;
    // `update: "optional"` (the default) keeps `secret` as a tri-state key
    expectTypeOf<UpdateIn>().toHaveProperty("secret");
    expectTypeOf<UpdateIn["secret"]>().toEqualTypeOf<Schema.optional<Schema.String>["Type"]>();
    // `update: false` excludes `file` and `note`
    expectTypeOf<UpdateIn>().not.toHaveProperty("file");
    expectTypeOf<UpdateIn>().not.toHaveProperty("note");
    type UpdateAttrs = NonNullable<(typeof Upload.updatePayload.Type)["data"]["attributes"]>;
    expectTypeOf<UpdateAttrs>().toHaveProperty("secret");
    expectTypeOf<UpdateAttrs>().not.toHaveProperty("file");

    const input = Schema.decodeSync(Upload.updateInput)({ id: "1", secret: "t" });
    expect(input).toEqual({ id: "1", secret: "t" });
    // `file` on the wire is rejected at its path
    expect(
      issuesOf(Schema.decodeUnknownResult(Upload.updateInput)({ id: "1", file: bytes })),
    ).toEqual([{ path: ["file"], message: "Expected no excess property" }]);
    const payload = Schema.decodeSync(Upload.updatePayload)({
      data: { type: "uploads", id: "1", attributes: { secret: "t" } },
    });
    expect(payload.data.attributes).toEqual({ secret: "t" });
  });

  it("keeps input-only attributes out of attributeKeys, attributeAnnotations, filterable and sortable", () => {
    expect(attributeKeys(Upload)).toEqual(["fileName"]);
    expect(Struct.keys(attributeAnnotations(Upload))).toEqual(["fileName"]);
    expect(Record.keys(filterable(Upload))).toEqual(["fileName"]);
    expect(sortable(Upload)).toEqual(["fileName"]);
  });

  it("keeps input-only attributes out of sparse fieldsets", () => {
    const fieldset = Query.Fieldset(Upload);
    expectTypeOf<typeof fieldset.Type>().toEqualTypeOf<ReadonlyArray<"fileName">>();
    expect(Schema.decodeSync(fieldset)("fileName")).toEqual(["fileName"]);
    expect(() => Schema.decodeSync(fieldset)("file")).toThrow();

    const query = Query.schema(Upload, { fields: true });
    expect(Schema.decodeSync(query)({ "fields[uploads]": "fileName" })).toEqual({
      fields: { uploads: ["fileName"] },
    });
    expect(() => Schema.decodeSync(query)({ "fields[uploads]": "fileName,file" })).toThrow();
  });

  it("exposes the declared map through declaredAttributes, the resource-object map through attributes", () => {
    expect(Record.keys(attributesOf(Upload))).toEqual(["fileName"]);
    expect(Record.keys(declaredAttributes(Upload))).toEqual(["fileName", "file", "secret", "note"]);
    expect(Upload.declaredAttributes).toBe(declaredAttributes(Upload));
    expectTypeOf(declaredAttributes(Upload)).toHaveProperty("file");
    expectTypeOf(attributesOf(Upload)).not.toHaveProperty("file");
    // a plain resource's declared map is its resource-object map
    expect(declaredAttributes(Person)).toEqual(attributesOf(Person));
  });

  it("is inherited through Resource.extend", () => {
    const Image = extend(Upload, "images", { attributes: { width: Schema.Int } });
    expect(attributeKeys(Image)).toEqual(["fileName", "width"]);
    expect(Record.keys(declaredAttributes(Image))).toEqual([
      "fileName",
      "file",
      "secret",
      "note",
      "width",
    ]);
    type CreateIn = typeof Image.createInput.Type;
    expectTypeOf<CreateIn>().toHaveProperty("file");
    expectTypeOf<CreateIn["file"]>().toEqualTypeOf<Uint8Array>();
    expectTypeOf<CreateIn>().toHaveProperty("width");
    expectTypeOf<(typeof Image.Type)["attributes"]>().not.toHaveProperty("file");
    const input = Schema.decodeSync(Image.createInput)({
      fileName: "a.png",
      file: bytes,
      secret: "s",
      width: 4,
    });
    expect(input).toEqual({ fileName: "a.png", file: bytes, secret: "s", width: 4 });
    expect(() =>
      Schema.decodeUnknownSync(Image.createInput)({ fileName: "a.png", secret: "s", width: 4 }),
    ).toThrow();
    // the child may override the inherited descriptor
    const Shown = extend(Upload, "shown", { attributes: { file: Schema.Uint8Array } });
    expect(attributeKeys(Shown)).toEqual(["fileName", "file"]);
  });

  it("families see only the resource-object attributes", () => {
    const Image = extend(Upload, "images", { inheritId: true, attributes: { width: Schema.Int } });
    // base-anchored: the base's resource-object attributes
    const Anchored = family(Upload, [Image]);
    expect(Record.keys(Anchored.fields.attributes.fields)).toEqual(["fileName"]);
    expect(attributeKeys(Anchored)).toEqual(["fileName"]);
    // name-only: the by-key intersection of the members' resource-object fields
    const Named = family("blobs", [Upload, Image]);
    expect(Record.keys(Named.fields.attributes.fields)).toEqual(["fileName"]);
    // a family declares nothing itself: its declared map is its resource-object map
    expect(declaredAttributes(Named)).toBe(Named.fields.attributes.fields);
    expect(declaredAttributes(Anchored)).toBe(Anchored.fields.attributes.fields);
  });

  it("refuses an input-only attribute that declares no write projection", () => {
    expect(() =>
      Resource("ghosts", {
        attributes: {
          ghost: attribute(Schema.String, { resource: false, create: false, update: false }),
        },
      }),
    ).toThrow(/attribute "ghost" declares resource: false with create: false and update: false/);
  });

  it("refuses an input-only attribute declared filterable or sortable", () => {
    // the sugar options
    expect(() =>
      Resource("uploads", {
        attributes: { file: attribute(Schema.String, { resource: false, filter: true }) },
      }),
    ).toThrow(/attribute "file" is input-only \(resource: false\) but declared filterable/);
    expect(() =>
      Resource("uploads", {
        attributes: { file: attribute(Schema.String, { resource: false, sort: true }) },
      }),
    ).toThrow(/attribute "file" is input-only \(resource: false\) but declared sortable/);
    // the piped declarations
    expect(() =>
      Resource("uploads", {
        attributes: {
          file: attribute(Schema.String.pipe(Filter.able(["eq"])), { resource: false }),
        },
      }),
    ).toThrow(/attribute "file" is input-only \(resource: false\) but declared filterable/);
    expect(() =>
      Resource("uploads", {
        attributes: { file: attribute(Schema.String.pipe(Sort.able()), { resource: false }) },
      }),
    ).toThrow(/attribute "file" is input-only \(resource: false\) but declared sortable/);
  });
});

describe('Resource.attribute with create: "optional" (Schema.optional, as update)', () => {
  const Note = Resource("notes", {
    attributes: {
      title: Schema.NonEmptyString,
      body: attribute(Schema.String, { create: "optional" }),
      summary: attribute(Schema.NullOr(Schema.String), { create: "optional" }),
    },
  });

  it("types the optional create field as value | undefined, matching updateInput", () => {
    type CreateIn = typeof Note.createInput.Type;
    expectTypeOf<CreateIn>().toEqualTypeOf<{
      readonly title: string;
      readonly body?: Schema.optional<Schema.String>["Type"];
      readonly summary?: Schema.optional<Schema.NullOr<Schema.String>>["Type"];
    }>();
    // the field schema itself is `Schema.optional` (a strict `optionalKey` would type as `string`)
    expectTypeOf<(typeof Note.createInput.fields.body)["Type"]>().toEqualTypeOf<
      Schema.optional<Schema.String>["Type"]
    >();
    expectTypeOf(Note.createInput.fields.body).toEqualTypeOf<Schema.optional<Schema.String>>();
    // the same shape as the update projection gives the attribute
    expectTypeOf<(typeof Note.createInput.fields.body)["Type"]>().toEqualTypeOf<
      (typeof Note.updateInput.fields.body)["Type"]
    >();
    // an explicit `undefined` is assignable — the form-adapter case of the issue
    const maybe: Schema.optional<Schema.String>["Type"] = undefined;
    const input: CreateIn = { title: "t", body: maybe };
    expect(input.body).toBeUndefined();
    // a required attribute is untouched
    expectTypeOf<(typeof Note.createInput.fields.title)["Type"]>().toEqualTypeOf<string>();
  });

  it("decodes an absent key, a value, and an explicit undefined through createInput", () => {
    expect(Schema.decodeSync(Note.createInput)({ title: "t" })).toEqual({ title: "t" });
    expect(Schema.decodeSync(Note.createInput)({ title: "t", body: "b" })).toEqual({
      title: "t",
      body: "b",
    });
    const explicit = Schema.decodeSync(Note.createInput)({ title: "t", body: undefined });
    expect(explicit).toEqual({ title: "t", body: undefined });
    expect("body" in explicit).toBe(true);
    // the nullable one still takes null
    expect(Schema.decodeSync(Note.createInput)({ title: "t", summary: null })).toEqual({
      title: "t",
      summary: null,
    });
  });

  it("decodes the same three states through createPayload", () => {
    type CreateAttrs = (typeof Note.createPayload.Type)["data"]["attributes"];
    expectTypeOf<CreateAttrs>().toEqualTypeOf<typeof Note.createInput.Type>();
    const decode = Schema.decodeUnknownSync(Note.createPayload);
    expect(decode({ data: { type: "notes", attributes: { title: "t" } } }).data.attributes).toEqual(
      { title: "t" },
    );
    expect(
      decode({ data: { type: "notes", attributes: { title: "t", body: "b" } } }).data.attributes,
    ).toEqual({
      title: "t",
      body: "b",
    });
    expect(
      decode({ data: { type: "notes", attributes: { title: "t", body: undefined } } }).data
        .attributes,
    ).toEqual({
      title: "t",
      body: undefined,
    });
  });

  it("leaves updateInput / updatePayload unchanged", () => {
    type UpdateIn = typeof Note.updateInput.Type;
    expectTypeOf<UpdateIn["body"]>().toEqualTypeOf<Schema.optional<Schema.String>["Type"]>();
    expectTypeOf<UpdateIn["summary"]>().toEqualTypeOf<
      Schema.optional<Schema.NullOr<Schema.String>>["Type"]
    >();
    expect(Schema.decodeSync(Note.updateInput)({ id: "1", body: undefined })).toEqual({
      id: "1",
      body: undefined,
    });
    expect(Schema.decodeSync(Note.updateInput)({ id: "1", summary: null })).toEqual({
      id: "1",
      summary: null,
    });
  });

  it("widens a bare Schema.optionalKey attribute the same way; a bare Schema.optional stays as declared", () => {
    const Profile = Resource("profiles", {
      attributes: {
        handle: Schema.NonEmptyString,
        bio: Schema.optionalKey(Schema.String),
        motto: Schema.optional(Schema.String),
      },
    });
    // type: `bio` is `Schema.optional<String>` at create, as it is at update
    expectTypeOf(Profile.createInput.fields.bio).toEqualTypeOf<Schema.optional<Schema.String>>();
    expectTypeOf<(typeof Profile.createInput.fields.bio)["Type"]>().toEqualTypeOf<
      Schema.optional<Schema.String>["Type"]
    >();
    expectTypeOf<(typeof Profile.createInput.fields.bio)["Type"]>().toEqualTypeOf<
      (typeof Profile.updateInput.fields.bio)["Type"]
    >();
    type CreateAttrs = (typeof Profile.createPayload.Type)["data"]["attributes"];
    expectTypeOf<CreateAttrs>().toEqualTypeOf<{
      readonly handle: string;
      readonly bio?: Schema.optional<Schema.String>["Type"];
      readonly motto?: Schema.optional<Schema.String>["Type"];
    }>();
    // `motto` was already `Schema.optional`: not wrapped again
    expect(Profile.createInput.fields.motto).toBe(Profile.fields.attributes.fields.motto);
    // the resource object itself keeps the strict `optionalKey`
    expectTypeOf<(typeof Profile.Type)["attributes"]>().toEqualTypeOf<{
      readonly handle: string;
      readonly bio?: string;
      readonly motto?: Schema.optional<Schema.String>["Type"];
    }>();

    // runtime: absent, a value, an explicit undefined
    expect(Schema.decodeSync(Profile.createInput)({ handle: "h" })).toEqual({ handle: "h" });
    expect(Schema.decodeSync(Profile.createInput)({ handle: "h", bio: "b" })).toEqual({
      handle: "h",
      bio: "b",
    });
    const explicit = Schema.decodeSync(Profile.createInput)({ handle: "h", bio: undefined });
    expect(explicit).toEqual({ handle: "h", bio: undefined });
    expect("bio" in explicit).toBe(true);
    expect(
      Schema.decodeSync(Profile.createPayload)({
        data: { type: "profiles", attributes: { handle: "h", bio: undefined, motto: undefined } },
      }).data.attributes,
    ).toEqual({ handle: "h", bio: undefined, motto: undefined });
    // the resource object still refuses an explicit undefined for the strict key
    expect(() =>
      Schema.decodeUnknownSync(Profile)({
        type: "profiles",
        id: "1",
        attributes: { handle: "h", bio: undefined },
      }),
    ).toThrow();
  });
});

describe("Resource.attribute `resource` option", () => {
  it("accepts the literals and refuses a non-literal boolean", () => {
    // a non-literal boolean is refused at compile time: test/rejected-calls.types.ts
    const shown = attribute(Schema.String, { resource: true });
    const optional = attribute(Schema.String, { resource: "optional" });
    const inputOnly = attribute(Schema.String, { resource: false });
    const res = Resource("literals", { attributes: { shown, optional, inputOnly } });
    expect(attributeKeys(res)).toEqual(["shown", "optional"]);
    expectTypeOf<(typeof res.Type)["attributes"]>().toEqualTypeOf<{
      readonly shown: string;
      readonly optional?: string;
    }>();
  });
});

// ---------------------------------------------------------------------------
// Resource-level annotations
// ---------------------------------------------------------------------------

describe("Resource.annotate / Resource.annotations", () => {
  const Table = "acme/table";

  it("keeps every assigned resource member, where `schema.annotate` strips them", () => {
    const Base = Resource("widgets", { attributes: { name: Schema.NonEmptyString } });

    // The defect: Effect's own `annotate` rebuilds the *schema*, so the members
    // `make` assigned onto it are gone.
    const bare: Partial<typeof Base> = Base.annotate({ title: "Widget" });
    expect(bare.type).toBeUndefined();
    expect(bare.document).toBeUndefined();

    const annotated = annotate(Base, { [Table]: "widgets_v2" });
    expect(annotated.type).toBe("widgets");
    expect(Schema.decodeSync(annotated.Id)("1")).toBe("1");
    expect(Schema.is(annotated.identifier)({ type: "widgets", id: "1" })).toBe(true);
    expect(Schema.is(annotated.localIdentifier)({ type: "widgets", lid: "a1" })).toBe(true);
    expect(Record.keys(annotated.declaredAttributes)).toEqual(["name"]);
    expect(Record.keys(annotated.createPayload.fields)).toEqual(["data"]);
    expect(Record.keys(annotated.updatePayload.fields)).toEqual(["data"]);
    expect(attributeKeys(annotated)).toEqual(["name"]);
    expect(annotated.ref("1")).toEqual({ type: "widgets", id: "1" });
    expect(annotated.lidRef("a")).toEqual({ type: "widgets", lid: "a" });
    expect(annotated).toHaveProperty("document", expect.any(Function));
    expect(annotated).toHaveProperty("collection", expect.any(Function));
    expect(annotated).toHaveProperty("nullable", expect.any(Function));
    // and it still decodes as the resource it is
    expect(
      Schema.decodeSync(annotated)({ type: "widgets", id: "1", attributes: { name: "n" } }),
    ).toEqual({
      type: "widgets",
      id: "1",
      attributes: { name: "n" },
    });
  });

  it("reads back the annotations, merging repeated calls and defaulting to an empty bag", () => {
    const Plain = Resource("plains", { attributes: { name: Schema.String } });
    expect(annotations(Plain)).toEqual({});

    const once = annotate(Plain, { [Table]: "plains" });
    const twice = annotate(once, { "acme/level": 2 });
    expect(annotations(twice)).toEqual({ [Table]: "plains", "acme/level": 2 });
    // later keys win
    expect(annotations(annotate(twice, { [Table]: "renamed" }))[Table]).toBe("renamed");
    // Effect sees them as the schema annotations they are
    expect(Schema.resolveAnnotations(twice)?.["acme/level"]).toBe(2);
    // the bag is a copy: mutating it cannot corrupt the definition
    const bag: Types.Mutable<Record.ReadonlyRecord<string, unknown>> = annotations(twice);
    bag["acme/level"] = 99;
    expect(annotations(twice)["acme/level"]).toBe(2);
  });

  it("declares annotations up front through `make`", () => {
    const Declared = Resource("declareds", {
      attributes: { name: Schema.String },
      annotations: { [Table]: "declareds", title: "Declared" },
    });
    expect(annotations(Declared)).toEqual({ [Table]: "declareds", title: "Declared" });
    expect(annotations(annotate(Declared, { "acme/level": 1 }))).toEqual({
      [Table]: "declareds",
      title: "Declared",
      "acme/level": 1,
    });
  });

  it("survives `Resource.extend`, the child's own keys winning", () => {
    const Account = annotate(
      Resource("accounts", {
        attributes: { email: Schema.NonEmptyString },
        relationships: { author: Relationship.one(() => Person, { writable: true }) },
      }),
      { [Table]: "accounts", "acme/level": 1 },
    );

    const Admin = extend(Account, "admins", {
      attributes: { permissions: Schema.Array(Schema.String) },
    });
    expect(annotations(Admin)).toEqual({ [Table]: "accounts", "acme/level": 1 });
    expect(attributeKeys(Admin)).toEqual(["email", "permissions"]);

    const Auditor = extend(Account, "auditors", { annotations: { [Table]: "auditors" } });
    expect(annotations(Auditor)).toEqual({ [Table]: "auditors", "acme/level": 1 });

    // and an extension can be annotated in turn
    expect(annotations(annotate(Admin, { "acme/level": 2 }))).toEqual({
      [Table]: "accounts",
      "acme/level": 2,
    });
  });

  it("stays valid as a `Relationship.one` target, resolved lazily by identity", () => {
    // The round trip the issue pins: a relationship resolves its target through
    // a thunk, *by identity*, so an annotated resource has to remain a target.
    const Author = annotate(Resource("authors", { attributes: { name: Schema.NonEmptyString } }), {
      [Table]: "authors",
    });

    const Post = Resource("posts", {
      attributes: { title: Schema.NonEmptyString },
      relationships: {
        author: Relationship.one(() => Author, { writable: true }),
        editor: Relationship.optional(() => Author, { writable: true }),
        reviewers: Relationship.many(() => Author),
        drafts: Relationship.paginated(() => Author),
      },
    });

    // identity: the descriptor resolves to the annotated definition itself
    expect(Post.relationships.author.ref()).toBe(Author);
    expect(directTargets(Post)).toEqual([Author]);
    expect(annotations(directTargets(Post)[0] ?? Post)[Table]).toBe("authors");

    // linkage decodes against the annotated target's identifier
    const decoded = Schema.decodeSync(Post)({
      type: "posts",
      id: "1",
      attributes: { title: "T" },
      relationships: {
        author: { data: { type: "authors", id: "9" } },
        editor: { data: null },
        reviewers: { data: [{ type: "authors", id: "9" }] },
        drafts: { links: { related: "/posts/1/drafts" } },
      },
    });
    expect(decoded.relationships?.author.data).toEqual({ type: "authors", id: "9" });
    // a foreign type is refused, so the branded target really is in play
    expect(() =>
      Schema.decodeUnknownSync(Post)({
        type: "posts",
        id: "1",
        attributes: { title: "T" },
        relationships: { author: { data: { type: "people", id: "9" } } },
      }),
    ).toThrow();

    // and the annotated target is what the compound document includes
    const document = Schema.decodeSync(Post.document())({
      data: {
        type: "posts",
        id: "1",
        attributes: { title: "T" },
        relationships: {
          author: { data: { type: "authors", id: "9" } },
          editor: { data: null },
          reviewers: { data: [] },
          drafts: { links: { related: "/posts/1/drafts" } },
        },
      },
      included: [{ type: "authors", id: "9", attributes: { name: "n" } }],
    });
    expect(document.included).toEqual([{ type: "authors", id: "9", attributes: { name: "n" } }]);
  });

  it("refuses anything that is not a `make` / `extend` definition", () => {
    const Fam = family("actors", [Person, Comment]);
    expect(() => annotate(Fam, { [Table]: "actors" })).toThrow(/not a resource definition/);
  });
});

// ---------------------------------------------------------------------------
// Attribute introspection
// ---------------------------------------------------------------------------

describe("Resource.attributeDescriptors", () => {
  const Thing = Resource("things", {
    attributes: {
      title: Schema.NonEmptyString,
      caption: Schema.optionalKey(Schema.String),
      bio: Schema.NullOr(Schema.String).annotate({ dbColumn: "biography" }),
      summary: attribute(Schema.NullOr(Schema.String), { create: "optional" }),
      slug: attribute(Schema.String, { resource: "optional", update: false }),
      cleared: attribute(Schema.String, { clearable: true }),
      createdAt: readOnlyAttribute(Schema.DateFromString),
      draftBody: attribute(Schema.String, { resource: false, update: false }),
    },
  });

  const descriptors = attributeDescriptors(Thing);
  const byKey = Record.fromEntries(descriptors.map((descriptor) => [descriptor.key, descriptor]));

  it("reports every declared attribute in declaration order, input-only ones included", () => {
    expect(descriptors.map((descriptor) => descriptor.key)).toEqual([
      "title",
      "caption",
      "bio",
      "summary",
      "slug",
      "cleared",
      "createdAt",
      "draftBody",
    ]);
    // the resource-object subset is exactly `attributeKeys`, in the same order
    expect(
      descriptors
        .filter((descriptor) => descriptor.resource !== false)
        .map((descriptor) => descriptor.key),
    ).toEqual(attributeKeys(Thing));
  });

  it("reports the projections a plain schema attribute takes by default", () => {
    expect(byKey.title).toMatchObject({
      resource: "required",
      create: "required",
      update: "optional",
      clearable: false,
      nullable: false,
      readOnly: false,
    });
    // a bare `optionalKey` is an optional key on the resource object *and* at create
    expect(byKey.caption).toMatchObject({
      resource: "optional",
      create: "optional",
      update: "optional",
    });
    // a plain `NullOr` attribute is nullable, hence clearable on update
    expect(byKey.bio).toMatchObject({ nullable: true, clearable: true, readOnly: false });
  });

  it("reports what a projection descriptor declares", () => {
    expect(byKey.summary).toMatchObject({
      resource: "required",
      create: "optional",
      update: "optional",
      nullable: true,
      clearable: true,
      readOnly: false,
    });
    expect(byKey.slug).toMatchObject({
      resource: "optional",
      create: "required",
      update: false,
      readOnly: false,
    });
    // `clearable` is the declaration, not merely the schema's nullability
    expect(byKey.cleared).toMatchObject({ nullable: false, clearable: true });
    expect(byKey.createdAt).toMatchObject({ create: false, update: false, readOnly: true });
    expect(byKey.draftBody).toMatchObject({
      resource: false,
      create: "required",
      update: false,
      readOnly: false,
    });
  });

  it("hands over the attribute's own schema and annotation bag", () => {
    // the declared schema, with any key-optionality wrapper removed …
    expect(Schema.decodeSync(byKey.caption?.schema ?? Schema.String)("c")).toBe("c");
    expect(Schema.decodeSync(byKey.summary?.schema ?? Schema.Null)(null)).toBeNull();
    expect(
      Schema.decodeSync(byKey.createdAt?.schema ?? Schema.DateFromString)(
        "2024-01-02T03:04:05.000Z",
      ),
    ).toBeInstanceOf(Date);
    // … and the same annotation bag `attributeAnnotations` reports
    expect(byKey.bio?.annotations?.dbColumn).toBe("biography");
    expect(byKey.bio?.annotations).toBe(attributeAnnotations(Thing).bio);
    expect(byKey.title?.annotations).toBe(attributeAnnotations(Thing).title);
  });

  it("reports a family's resource-object attributes", () => {
    const Fam = family("actors", [Person, Comment]);
    // a name-only family declares nothing of its own: the members' intersection
    expect(attributeDescriptors(Fam).map((descriptor) => descriptor.key)).toEqual(
      attributeKeys(Fam),
    );
  });
});

// JSON:API 1.1 §Fields. The definitions are widened to `string`-keyed
// records so the compile-time half of the check (asserted in
// `test/reserved-field-names.types.ts`) steps aside and the throw is reached.
describe("field names", () => {
  const fields = (record: Record<string, Schema.Top>): Schema.Struct.Fields => record;
  const rels = (record: Relationship.Relationships): Relationship.Relationships => record;

  it.each(["type", "id"])("rejects an attribute named %s", (name) => {
    expect(() => Resource("things", { attributes: fields({ [name]: Schema.String }) })).toThrow(
      `Resource.make("things"): attribute "${name}" uses a name JSON:API reserves`,
    );
  });

  it.each(["type", "id"])("rejects a relationship named %s", (name) => {
    expect(() =>
      Resource("things", {
        attributes: {},
        relationships: rels({ [name]: Relationship.one(() => Person, { writable: true }) }),
      }),
    ).toThrow(`Resource.make("things"): relationship "${name}" uses a name JSON:API reserves`);
  });

  it("rejects an attribute and a relationship sharing a name", () => {
    expect(() =>
      Resource("articles", {
        attributes: fields({ author: Schema.String }),
        relationships: rels({ author: Relationship.one(() => Person, { writable: true }) }),
      }),
    ).toThrow(
      `Resource.make("articles"): "author" is declared as both an attribute and a relationship`,
    );
  });

  it("rejects a clash an extension introduces, naming extend", () => {
    const Base = Resource("bases", {
      attributes: { title: Schema.String },
      relationships: { author: Relationship.one(() => Person, { writable: true }) },
    });
    expect(() =>
      extend(Base, "children", { attributes: fields({ author: Schema.String }) }),
    ).toThrow(
      `Resource.extend("children"): "author" is declared as both an attribute and a relationship`,
    );
    expect(() => extend(Base, "children", { attributes: fields({ id: Schema.String }) })).toThrow(
      `Resource.extend("children"): attribute "id" uses a name JSON:API reserves`,
    );
    // overriding like with like is still allowed
    expect(
      fieldKeys(
        extend(Base, "children", {
          attributes: { title: Schema.NonEmptyString },
          relationships: { author: Relationship.optional(() => Person, { writable: true }) },
        }),
      ),
    ).toEqual(["title", "author"]);
  });

  // JSON:API 1.1 §Member Names.
  it.each(["bad type!", "", "a.b", "-lead", "trail_"])("rejects the type %j", (type) => {
    expect(() => Resource(type, { attributes: {} })).toThrow(
      `Resource.make: type ${render(type)} is not a legal JSON:API member name`,
    );
  });

  it.each(["first name!", "a.b", "x,y", "@context", "_hidden"])(
    "rejects the attribute name %j",
    (name) => {
      expect(() => Resource("things", { attributes: fields({ [name]: Schema.String }) })).toThrow(
        `Resource.make("things"): attribute ${render(name)} is not a legal JSON:API member name`,
      );
    },
  );

  it("rejects an illegal relationship name", () => {
    expect(() =>
      Resource("things", {
        attributes: {},
        relationships: rels({ "owner.id": Relationship.one(() => Person, { writable: true }) }),
      }),
    ).toThrow(
      `Resource.make("things"): relationship "owner.id" is not a legal JSON:API member name`,
    );
  });

  it("accepts legal names with inner spaces, dashes, underscores and non-ASCII", () => {
    expect(() =>
      Resource("blog-posts", {
        attributes: fields({ "first name": Schema.String, x_y: Schema.String, été: Schema.String }),
      }),
    ).not.toThrow();
  });

  it("rejects an illegal type in extend and family", () => {
    const Base = Resource("bases", { attributes: {} });
    expect(() => extend(Base, "a,b")).toThrow(`Resource.extend: type "a,b" is not a legal`);
    expect(() => family("a b!", [Base])).toThrow(`Resource.family: name "a b!" is not a legal`);
  });

  // JSON:API 1.1 §Attributes: no `links` / `relationships` in an attribute value.
  it.each([
    ["an object", Schema.Struct({ links: Schema.String })],
    ["a nested object", Schema.Struct({ geo: Schema.Struct({ relationships: Schema.String }) })],
    ["an array of objects", Schema.Array(Schema.Struct({ links: Schema.String }))],
    ["a union member", Schema.Union([Schema.String, Schema.Struct({ links: Schema.Finite })])],
  ])("rejects an attribute holding %s with a reserved member", (_, schema) => {
    expect(() => Resource("places", { attributes: { geo: schema } })).toThrow(
      /Resource\.make\("places"\): attribute "geo" holds an object with a "(links|relationships)" member/,
    );
  });

  it("checks the encoded side of an attribute", () => {
    const renamed = Schema.Struct({ link: Schema.String }).pipe(
      Schema.encodeKeys({ link: "links" }),
    );
    expect(() => Resource("places", { attributes: { geo: renamed } })).toThrow(
      'attribute "geo" holds an object with a "links" member',
    );
    expect(() =>
      Resource("places", { attributes: { geo: Schema.Struct({ link: Schema.String }) } }),
    ).not.toThrow();
  });
});
