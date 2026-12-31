import { assert, describe, expect, expectTypeOf, it } from "vite-plus/test";
import * as Array from "effect/Array";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as Document from "./Document.js";
import * as Handlers from "./Handlers.js";
import * as Query from "./Query.js";
import * as Resource from "./Resource.js";

const article = {
  type: "articles",
  id: "1",
  attributes: { title: "Hello" },
  relationships: {
    author: { data: { type: "people", id: "9" } },
    comments: { data: [{ type: "comments", id: "5" }] },
  },
};

const author = { type: "people", id: "9", attributes: { firstName: "John" } };
const comment = {
  type: "comments",
  id: "5",
  attributes: { body: "Nice" },
  relationships: { author: { data: { type: "people", id: "9" } } },
};
const stranger = { type: "people", id: "404", attributes: { firstName: "Nobody" } };

describe("Handlers.data", () => {
  it("builds a minimal document", () => {
    expect(Handlers.data(article)).toEqual({ data: article });
  });

  it("builds a null-data document", () => {
    expect(Handlers.data(null)).toEqual({ data: null });
  });

  it("adds self links, extra links and meta", () => {
    const doc = Handlers.data(article, {
      self: "/articles/1",
      links: { related: "/articles/1/related" },
      meta: { copyright: "ACME" },
    });
    expect(doc).toEqual({
      data: article,
      links: { self: "/articles/1", related: "/articles/1/related" },
      meta: { copyright: "ACME" },
    });
  });

  it("includes referenced resources", () => {
    const doc = Handlers.data(article, { included: [author, comment] });
    expect(doc.included).toEqual([author, comment]);
  });

  it("deduplicates included resources by (type, id)", () => {
    const doc = Handlers.data(article, { included: [author, author, comment] });
    expect(doc.included).toEqual([author, comment]);
  });

  it("enforces full linkage: unreferenced included resources throw", () => {
    expect(() => Handlers.data(article, { included: [stranger] })).toThrow(/full linkage/);
  });

  it("allows transitively referenced included resources", () => {
    // `comment` references `author`; both are linked.
    const commentOnlyArticle = {
      type: "articles",
      id: "1",
      relationships: { comments: { data: [{ type: "comments", id: "5" }] } },
    };
    const doc = Handlers.data(commentOnlyArticle, { included: [comment, author] });
    expect(doc.included).toEqual([comment, author]);
  });

  it("linkage check can be disabled", () => {
    const doc = Handlers.data(article, { included: [stranger], checkLinkage: false });
    expect(doc.included).toEqual([stranger]);
  });

  it("does not repeat the primary resource in `included`", () => {
    // An article that links to itself: a `related` include resolves back to
    // the primary resource, which a document carries once, as `data`.
    const selfLinked = {
      ...article,
      relationships: {
        ...article.relationships,
        related: { data: [{ type: "articles", id: "1" }] },
      },
    };
    expect(Handlers.data(selfLinked, { included: [selfLinked, author] }).included).toEqual([
      author,
    ]);
    // …and when it was the only candidate, `included` is still there, empty:
    // the caller asked for a compound document.
    expect(Handlers.data(selfLinked, { included: [selfLinked] })).toEqual({
      data: selfLinked,
      included: [],
    });
  });

  it("emits `included: []` when the caller passed an empty array", () => {
    // JSON:API 1.1 §Fetching Includes: a response to a request carrying
    // `include` MUST be a compound document with an `included` key, even if it
    // holds an empty array. An array — however empty — is the caller saying so.
    expect(Handlers.data(article, { included: [] })).toEqual({ data: article, included: [] });
    expect(Handlers.data(null, { included: [] })).toEqual({ data: null, included: [] });
  });

  it("omits `included` when the caller passed none", () => {
    // No `included` is "no include was requested": the document stays bare.
    expect(Handlers.data(article, {})).toEqual({ data: article });
    expect("included" in Handlers.data(article, {})).toBe(false);
  });
});

describe("Handlers.collection", () => {
  it("builds a collection document", () => {
    const doc = Handlers.collection([article], {
      included: [author],
      meta: { total: 1 },
      self: "/articles",
    });
    expect(doc).toEqual({
      data: [article],
      included: [author],
      links: { self: "/articles" },
      meta: { total: 1 },
    });
  });

  it("builds an empty collection", () => {
    expect(Handlers.collection([])).toEqual({ data: [] });
  });

  it("does not repeat primary data in `included` for a heterogeneous collection", () => {
    // `/search?include=author`: `people:9` is both a search hit (primary data)
    // and the author of another hit. A compound document MUST NOT include more
    // than one resource object for each `(type, id)` pair.
    const doc = Handlers.collection([article, author], { included: [author, comment] });
    expect(doc.data).toEqual([article, author]);
    expect(doc.included).toEqual([comment]);
  });

  it("keeps an empty `included` when every candidate is already primary data", () => {
    // `/search?include=author` where every author is also a hit: the dedupe
    // against primary data leaves nothing, and the request still carried
    // `include`, so the compound document keeps its (empty) `included` key.
    expect(Handlers.collection([article, author], { included: [author, author] })).toEqual({
      data: [article, author],
      included: [],
    });
  });

  it("emits `included: []` for an empty array and omits it for `undefined`", () => {
    expect(Handlers.collection([article], { included: [] })).toEqual({
      data: [article],
      included: [],
    });
    expect(Handlers.collection([], { included: [] })).toEqual({ data: [], included: [] });
    expect(Handlers.collection([article], {})).toEqual({ data: [article] });
  });

  it("appends the request's canonical query to the self link", () => {
    const pairs: ReadonlyArray<Query.Pair> = [
      ["filter[status]", "open"],
      ["sort", "-createdAt"],
    ];
    expect(Handlers.collection([article], { self: "/articles", query: pairs }).links).toEqual({
      self: "/articles?filter[status]=open&sort=-createdAt",
    });
    // …or the already serialised string, and onto a path that has a query
    expect(
      Handlers.collection([article], { self: "/articles?x=1", query: "sort=-createdAt" }).links,
    ).toEqual({
      self: "/articles?x=1&sort=-createdAt",
    });
    // an empty query leaves the path alone
    expect(Handlers.collection([article], { self: "/articles", query: [] }).links).toEqual({
      self: "/articles",
    });
  });

  it("appends the query to links.self too, which wins over the self option", () => {
    const pairs: ReadonlyArray<Query.Pair> = [["sort", "-createdAt"]];
    expect(
      Handlers.collection([article], { links: { self: "/articles" }, query: pairs }).links,
    ).toEqual({
      self: "/articles?sort=-createdAt",
    });
    expect(
      Handlers.collection([article], {
        links: { self: { href: "/articles" }, next: null },
        query: pairs,
      }).links,
    ).toEqual({ self: { href: "/articles?sort=-createdAt" }, next: null });
    // both spellings: links.self wins (as before), and the query lands on it once
    expect(
      Handlers.collection([article], {
        self: "/ignored",
        links: { self: "/articles" },
        query: "sort=-createdAt",
      }).links,
    ).toEqual({ self: "/articles?sort=-createdAt" });
    // regression: without a query the precedence is unchanged
    expect(
      Handlers.collection([article], { self: "/ignored", links: { self: "/articles" } }).links,
    ).toEqual({
      self: "/articles",
    });
  });

  it("throws for a query with no self link to carry it", () => {
    expect(() => Handlers.collection([article], { query: [["sort", "-createdAt"]] })).toThrow(
      /self link/,
    );
    expect(() =>
      Handlers.collection([article], { links: { next: null }, query: "sort=-createdAt" }),
    ).toThrow(/self link/);
  });
});

describe("Handlers.linkage", () => {
  it("builds a to-one linkage document", () => {
    expect(Handlers.linkage({ type: "people", id: "9" })).toEqual({
      data: { type: "people", id: "9" },
    });
  });

  it("builds an empty to-one linkage document", () => {
    expect(Handlers.linkage(null)).toEqual({ data: null });
  });

  it("builds a to-many linkage document", () => {
    expect(
      Handlers.linkage([
        { type: "comments", id: "5" },
        { type: "comments", id: "12" },
      ]),
    ).toEqual({
      data: [
        { type: "comments", id: "5" },
        { type: "comments", id: "12" },
      ],
    });
  });

  it("adds self/related links and meta", () => {
    const doc = Handlers.linkage([{ type: "comments", id: "5" }], {
      self: "/articles/1/relationships/comments",
      related: "/articles/1/comments",
      meta: { count: 1 },
    });
    expect(doc).toEqual({
      data: [{ type: "comments", id: "5" }],
      links: {
        self: "/articles/1/relationships/comments",
        related: "/articles/1/comments",
      },
      meta: { count: 1 },
    });
  });

  it("merges extra links (e.g. pagination)", () => {
    const doc = Handlers.linkage([], {
      self: "/articles/1/relationships/comments",
      links: { next: "/articles/1/relationships/comments?page[offset]=10" },
    });
    expect(doc.links).toEqual({
      self: "/articles/1/relationships/comments",
      next: "/articles/1/relationships/comments?page[offset]=10",
    });
  });

  // A compound relationship document — `GET
  // /articles/1/relationships/comments?include=comments.author`.
  describe("with `included`", () => {
    const comment = (id: string, author = "9") => ({
      type: "comments",
      id,
      attributes: { body: `comment ${id}` },
      relationships: { author: { data: { type: "people", id: author } } },
    });
    const person = (id: string) => ({ type: "people", id, attributes: { name: `person ${id}` } });
    const ids = (...values: ReadonlyArray<string>) =>
      values.map((id) => ({ type: "comments", id }));

    it("carries the resources the identifiers name, and those reached from them", () => {
      const doc = Handlers.linkage(ids("5", "12"), {
        included: [comment("5"), comment("12"), person("9")],
      });
      expect(doc).toEqual({
        data: ids("5", "12"),
        included: [comment("5"), comment("12"), person("9")],
      });
      expectTypeOf<Pick<typeof doc, "included">>().toEqualTypeOf<{
        readonly included?: ReadonlyArray<ReturnType<typeof comment> | ReturnType<typeof person>>;
      }>();
    });

    it("does not dedupe against the identifiers, only among the members", () => {
      // `comments:5` is an identifier in `data` and a resource object in
      // `included`: no duplicate. Two `included` copies are.
      const doc = Handlers.linkage(ids("5"), {
        included: [comment("5"), comment("5"), person("9")],
      });
      expect(doc.included).toEqual([comment("5"), person("9")]);
    });

    it("keeps an empty `included`, and omits the member without one", () => {
      expect(Handlers.linkage(ids("5"), { included: [] })).toEqual({
        data: ids("5"),
        included: [],
      });
      expect(Handlers.linkage(ids("5"))).not.toHaveProperty("included");
      expect(Handlers.linkage(ids("5"), {})).not.toHaveProperty("included");
    });

    it("seeds full linkage from a to-one identifier", () => {
      const doc = Handlers.linkage({ type: "comments", id: "5" }, { included: [comment("5")] });
      expect(doc.included).toEqual([comment("5")]);
    });

    it("throws on a member no identifier reaches", () => {
      // `people:7` is linked from nothing; `comments:3` is not in `data`.
      expect(() => Handlers.linkage(ids("5"), { included: [comment("5"), person("7")] })).toThrow(
        /full linkage violation: included resource "people:7"/,
      );
      expect(() => Handlers.linkage(ids("5"), { included: [comment("3")] })).toThrow(
        /full linkage violation: included resource "comments:3"/,
      );
      // Empty linkage reaches nothing.
      expect(() => Handlers.linkage(null, { included: [comment("5")] })).toThrow(/full linkage/);
      expect(() => Handlers.linkage([], { included: [comment("5")] })).toThrow(/full linkage/);
    });

    it("skips the check with `checkLinkage: false`", () => {
      expect(
        Handlers.linkage(ids("5"), { included: [person("7")], checkLinkage: false }).included,
      ).toEqual([person("7")]);
    });

    it("projects a sparse fieldset onto the members, not the identifiers", () => {
      // `?include=comments.author&fields[comments]=body,author&fields[people]=name`:
      // an identifier has no attributes, so projecting it is a no-op.
      const doc = Handlers.linkage(ids("5"), {
        included: [comment("5"), { ...person("9"), attributes: { name: "Ada", email: "a@b" } }],
        onResource: Handlers.project({ comments: ["body", "author"], people: ["name"] }),
      });
      expect(doc.data).toEqual(ids("5"));
      expect(doc.included).toEqual([comment("5"), { ...person("9"), attributes: { name: "Ada" } }]);
    });

    // §Compound Documents: full linkage is waived "when relationship fields
    // that would otherwise contain linkage data are excluded due to sparse
    // fieldsets".
    it("exempts a member linked only through a relationship the fieldset excludes", () => {
      // `?include=comments.author&fields[comments]=body`: `author` goes, and
      // the person it linked is reachable only through it.
      const doc = Handlers.linkage(ids("5"), {
        included: [comment("5"), person("9")],
        onResource: Handlers.project({ comments: ["body"] }),
      });
      const { relationships: _relationships, ...bare } = comment("5");
      expect(doc.included).toEqual([bare, person("9")]);
      // A member the excluded relationship never linked still fails.
      expect(() =>
        Handlers.linkage(ids("5"), {
          included: [comment("5"), person("7")],
          onResource: Handlers.project({ comments: ["body"] }),
        }),
      ).toThrow(/full linkage violation: included resource "people:7"/);
    });

    it("shapes each identifier and each member from its own value", () => {
      // The identifier and the member share `comments:5`; neither is handed
      // the other's transformed value.
      const doc = Handlers.linkage(ids("5"), {
        included: [comment("5"), person("9")],
        onResource: Handlers.withMeta((resource) =>
          Option.some({
            slot: resource.attributes === undefined ? "identifier" : "resource",
          }),
        ),
      });
      expect(doc.data).toEqual([{ type: "comments", id: "5", meta: { slot: "identifier" } }]);
      expect(doc.included).toEqual([
        { ...comment("5"), meta: { slot: "resource" } },
        { ...person("9"), meta: { slot: "resource" } },
      ]);
    });
  });
});

// A resource type that appears on both sides of a compound document: an
// article whose `related` relationship points at other articles. This is the
// shape the per-resource transform exists for — one type, two slots.
const primaryArticle = {
  type: "articles",
  id: "1",
  attributes: { title: "Hi", body: "the body", draft: false },
  relationships: { related: { data: [{ type: "articles", id: "2" }] } },
};
const relatedArticle = {
  type: "articles",
  id: "2",
  attributes: { title: "Yo", body: "another body", draft: true },
};

describe("Handlers.project", () => {
  it("projects `attributes` to the requested set", () => {
    expect(Handlers.project(relatedArticle, { articles: ["title"] })).toEqual({
      type: "articles",
      id: "2",
      attributes: { title: "Yo" },
    });
  });

  it("is identity when the type has no requested set", () => {
    // absent entirely…
    expect(Handlers.project(relatedArticle, { people: ["firstName"] })).toBe(relatedArticle);
    expect(Handlers.project(relatedArticle, undefined)).toBe(relatedArticle);
    // …including a data-first call with no fieldset at all
    expect(Handlers.project(relatedArticle)).toBe(relatedArticle);
  });

  // §Sparse Fieldsets: "An empty value indicates that no fields should be
  // returned" — an empty `?fields[articles]=` is not the absent parameter.
  it("projects an empty requested set to no attributes", () => {
    expect(Handlers.project(relatedArticle, { articles: [] })).toEqual({
      type: "articles",
      id: "2",
      attributes: {},
    });
  });

  // A relationship is a field (§Resource Object Fields): an empty set
  // drops every one, and `relationships` with them; the resource's own
  // `links` and `meta` are no fields, and stay.
  it("drops every relationship under an empty set, keeping `links` and `meta`", () => {
    const decorated = { ...primaryArticle, links: { self: "/articles/1" }, meta: { views: 3 } };
    expect(Handlers.project(decorated, { articles: [] })).toEqual({
      type: "articles",
      id: "1",
      attributes: {},
      links: { self: "/articles/1" },
      meta: { views: 3 },
    });
  });

  it("applies an empty set to the primary data and `included` alike", () => {
    const document = Handlers.data(primaryArticle, {
      included: [relatedArticle],
      onResource: Handlers.project({ articles: [] }),
    });
    expect(document.data.attributes).toEqual({});
    expect("relationships" in document.data).toBe(false);
    expect(document.included?.map((resource) => resource.attributes)).toEqual([{}]);
  });

  it("projects `attributes` and `relationships` to the set — links and meta are left alone", () => {
    const decorated = { ...primaryArticle, links: { self: "/articles/1" }, meta: { views: 3 } };
    expect(Handlers.project(decorated, { articles: ["title"] })).toEqual({
      type: "articles",
      id: "1",
      attributes: { title: "Hi" },
      links: { self: "/articles/1" },
      meta: { views: 3 },
    });
    expect(Handlers.project(decorated, { articles: ["related"] })).toEqual({
      type: "articles",
      id: "1",
      attributes: {},
      relationships: { related: { data: [{ type: "articles", id: "2" }] } },
      links: { self: "/articles/1" },
      meta: { views: 3 },
    });
  });

  it("drops an unrequested relationship whole — its `links` and `meta` with its `data`", () => {
    const resource = {
      type: "articles",
      id: "1",
      attributes: { title: "Hi" },
      relationships: {
        author: { data: { type: "people", id: "9" }, links: { related: "/a" }, meta: { n: 1 } },
        comments: { links: { related: "/articles/1/comments" }, meta: { count: 2 } },
      },
    };
    expect(Handlers.project(resource, { articles: ["title", "comments"] })).toEqual({
      type: "articles",
      id: "1",
      attributes: { title: "Hi" },
      relationships: {
        comments: { links: { related: "/articles/1/comments" }, meta: { count: 2 } },
      },
    });
  });

  it("leaves a resource with no attributes (a resource identifier) alone", () => {
    const identifier = { type: "articles", id: "2" };
    expect(Handlers.project(identifier, { articles: ["title"] })).toBe(identifier);
  });

  it("ignores requested names the resource doesn't carry", () => {
    expect(Handlers.project(relatedArticle, { articles: ["title", "nope"] }).attributes).toEqual({
      title: "Yo",
    });
  });

  // Attributes parsed from JSON can carry `__proto__` as an own key; a
  // projection that assigned it would drop the member and re-parent the copy
  // onto its value.
  it("keeps a requested attribute keyed __proto__ as an own data member", () => {
    const Json = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
    const resource = {
      type: "articles",
      id: "3",
      attributes: Schema.decodeSync(Json)('{"__proto__":{"inner":2},"title":"T","body":"B"}'),
    };
    const { attributes } = Handlers.project(resource, { articles: ["__proto__", "title"] });
    expect(Object.getPrototypeOf(attributes)).toBe(Object.prototype);
    expect(Object.getOwnPropertyNames(attributes)).toEqual(["__proto__", "title"]);
    expect(Schema.encodeSync(Json)(attributes)).toBe('{"__proto__":{"inner":2},"title":"T"}');
    expect(Object.hasOwn(Object.prototype, "inner")).toBe(false);
  });

  // The projection defines `__proto__` and assigns every other name; one
  // that `Object.prototype` carries (or that a function does) is still an
  // own member of the copy, not a write to anything inherited.
  it.each(["constructor", "prototype", "toString", "__proto__"])(
    "keeps a requested attribute keyed %s as an own data member",
    (key) => {
      const resource = {
        type: "articles",
        id: "3",
        attributes: Record.fromEntries([
          [key, { inner: 2 }],
          ["title", "T"],
          ["body", "B"],
        ]),
      };
      const { attributes } = Handlers.project(resource, { articles: [key, "title"] });
      expect(Object.getPrototypeOf(attributes)).toBe(Object.prototype);
      expect(Object.getOwnPropertyNames(attributes)).toEqual([key, "title"]);
      expect(Object.getOwnPropertyDescriptor(attributes, key)).toEqual({
        value: { inner: 2 },
        enumerable: true,
        writable: true,
        configurable: true,
      });
      expect(Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))(attributes)).toBe(
        `{"${key}":{"inner":2},"title":"T"}`,
      );
      expect(Object.hasOwn(Object.prototype, "inner")).toBe(false);
    },
  );

  it("data-last builds the transform the builders take", () => {
    const onResource = Handlers.project({ articles: ["title"] });
    expect(onResource(relatedArticle)).toEqual({
      type: "articles",
      id: "2",
      attributes: { title: "Yo" },
    });
  });
});

describe("Handlers.withMeta", () => {
  it("merges the computed members over the resource's own meta", () => {
    const stamp = Handlers.withMeta((resource) =>
      Option.some({ href: `/${resource.type}/${resource.id}` }),
    );
    expect(stamp({ ...relatedArticle, meta: { views: 3 } }).meta).toEqual({
      views: 3,
      href: "/articles/2",
    });
    expect(stamp(relatedArticle).meta).toEqual({ href: "/articles/2" });
  });

  it("computed members win over the resource's own", () => {
    const stamp = Handlers.withMeta(() => Option.some({ views: 0 }));
    expect(stamp({ ...relatedArticle, meta: { views: 3 } }).meta).toEqual({ views: 0 });
  });

  it("emits no `meta` member when the merged result is empty", () => {
    // an empty `meta` object is a *present* meta to the spec — not the same
    // statement as having none
    expect(Handlers.withMeta(() => Option.some({}))(relatedArticle)).not.toHaveProperty("meta");
    expect(Handlers.withMeta(() => Option.none())(relatedArticle)).toBe(relatedArticle);
    // …including when the resource arrived carrying an empty one
    expect(
      Handlers.withMeta(() => Option.none())({ ...relatedArticle, meta: {} }),
    ).not.toHaveProperty("meta");
  });

  it("computes per resource, over every type in the document", () => {
    const stamp = Handlers.withMeta((resource) =>
      resource.type === "articles" ? Option.some({ kind: "article" }) : Option.none(),
    );
    expect(stamp(relatedArticle).meta).toEqual({ kind: "article" });
    expect(stamp(author)).not.toHaveProperty("meta");
  });
});

describe("Handlers.compose", () => {
  it("applies the first transform, then the second", () => {
    const onResource = Handlers.compose(
      Handlers.project({ articles: ["title"] }),
      Handlers.withMeta((resource) => Option.some({ href: `/${resource.type}/${resource.id}` })),
    );
    expect(onResource(relatedArticle)).toEqual({
      type: "articles",
      id: "2",
      attributes: { title: "Yo" },
      meta: { href: "/articles/2" },
    });
  });
});

describe("Handlers.transform", () => {
  it("wraps a runtime function as a transform", () => {
    const withSelfLink = Handlers.transform<Handlers.IdentityLambda>((resource) => ({
      ...resource,
      links: { self: `/${resource.type}/${resource.id}` },
    }));
    expect(Handlers.data(relatedArticle, { onResource: withSelfLink }).data).toEqual({
      ...relatedArticle,
      links: { self: "/articles/2" },
    });
  });

  it("refuses a transform whose result is not a resource object", () => {
    // An untyped value is not held to the signature: here `id` is absent at
    // runtime though typed.
    const dropsId = Handlers.transform<Handlers.IdentityLambda>(({ type }) => ({
      type,
      id: Schema.decodeSync(Schema.Any)(undefined),
    }));
    expect(() => Handlers.data(relatedArticle, { onResource: dropsId })).toThrow(
      /without a string `type` and `id`/,
    );
  });
});

describe("the per-resource transform pass", () => {
  it("shapes a type identically wherever it appears — primary and included", () => {
    // The regression this hook exists to prevent: a sparse fieldset applied to
    // the primary data but not to `included` leaves one document describing
    // "articles" two different ways.
    const document = Handlers.data(primaryArticle, {
      included: [relatedArticle],
      onResource: Handlers.project({ articles: ["title"] }),
    });

    expect(document.data.attributes).toEqual({ title: "Hi" });
    expect(document.included?.[0]?.attributes).toEqual({ title: "Yo" });
    // the assertion that matters: one type, one shape
    assert(document.included !== undefined);
    expect(Record.keys<string, unknown>(document.data?.attributes ?? {})).toEqual(
      Record.keys<string, unknown>(document.included?.[0]?.attributes ?? {}),
    );
    // …and the relationship that carried the linkage went with the
    // fieldset, which exempts the member it linked
    expect("relationships" in document.data).toBe(false);
  });

  it("applies to a collection's `data` and `included` alike", () => {
    const document = Handlers.collection([primaryArticle], {
      included: [relatedArticle],
      onResource: Handlers.project({ articles: ["title"] }),
    });
    expect(document.data[0]?.attributes).toEqual({ title: "Hi" });
    expect(document.included?.[0]?.attributes).toEqual({ title: "Yo" });
    assert(document.included !== undefined);
    expect(Record.keys<string, unknown>(document.data[0]?.attributes ?? {})).toEqual(
      Record.keys<string, unknown>(document.included?.[0]?.attributes ?? {}),
    );
  });

  it("leaves types with no requested set untouched, in either slot", () => {
    const document = Handlers.data(article, {
      included: [author, comment],
      onResource: Handlers.project({ articles: ["title"] }),
    });
    expect(document.data.attributes).toEqual({ title: "Hello" });
    expect(document.included).toEqual([author, comment]);
  });

  it("runs after dedup: once per distinct included resource, not once per occurrence", () => {
    const seen: Array<string> = [];
    const document = Handlers.data(article, {
      included: [author, author, comment],
      onResource: (resource) => {
        seen.push(`${resource.type}:${resource.id}`);
        return resource;
      },
    });
    expect(document.included).toEqual([author, comment]);
    expect(seen).toEqual(["articles:1", "people:9", "comments:5"]);
  });

  it("runs once for a resource offered as both primary data and an `included` member", () => {
    // The builders emit it once, as primary data, and shape it once:
    // the transform's result for the primary slot is the one the document carries.
    const selfReferential = {
      type: "articles",
      id: "1",
      attributes: { title: "Hi" },
      relationships: { related: { data: [{ type: "articles", id: "1" }] } },
    };
    let runs = 0;
    const document = Handlers.data(selfReferential, {
      included: [selfReferential],
      onResource: (resource) => {
        runs += 1;
        return resource;
      },
    });
    expect(runs).toBe(1);
    expect(document.included).toEqual([]);
  });

  it("runs before the full-linkage check — a transform that breaks linkage is caught", () => {
    const stripRelationships = Handlers.transform<Handlers.IdentityLambda>(
      ({ relationships: _relationships, ...rest }) => rest,
    );
    expect(() =>
      Handlers.data(primaryArticle, { included: [relatedArticle], onResource: stripRelationships }),
    ).toThrow(/full linkage/);
    // …and the check is still skippable
    expect(
      Handlers.data(primaryArticle, {
        included: [relatedArticle],
        onResource: stripRelationships,
        checkLinkage: false,
      }).included,
    ).toEqual([{ type: "articles", id: "2", attributes: relatedArticle.attributes }]);
  });

  it("checks reachability from the primary data — a cycle the primary data no longer reaches throws", () => {
    // `people:9` and `articles:2` reference each other, but once the transform
    // strips `articles:1`'s relationships nothing in the primary data reaches
    // either, so neither can be linked to it.
    const stripRelationships = Handlers.transform<Handlers.IdentityLambda>((resource) => {
      if (resource.type !== "articles" || resource.id !== "1") return resource;
      const { relationships: _relationships, ...rest } = resource;
      return rest;
    });
    const primary = {
      type: "articles",
      id: "1",
      attributes: { title: "Hi" },
      relationships: { author: { data: { type: "people", id: "9" } } },
    };
    const person = {
      type: "people",
      id: "9",
      attributes: { name: "Ann" },
      relationships: { articles: { data: [{ type: "articles", id: "2" }] } },
    };
    const other = {
      type: "articles",
      id: "2",
      attributes: { title: "Yo" },
      relationships: { author: { data: { type: "people", id: "9" } } },
    };
    expect(() =>
      Handlers.data(primary, { included: [person, other], onResource: stripRelationships }),
    ).toThrow(/full linkage violation: included resource "people:9"/);
    // A collection walks from its transformed primary data too.
    expect(() =>
      Handlers.collection([primary], { included: [person, other], onResource: stripRelationships }),
    ).toThrow(/full linkage violation: included resource "people:9"/);
    // Untransformed, the primary data reaches both: `people:9` directly,
    // `articles:2` through it.
    expect(Handlers.data(primary, { included: [person, other] }).included).toEqual([person, other]);
  });

  it("rejects a member whose only reference is its own", () => {
    const manager = {
      type: "people",
      id: "9",
      attributes: { name: "Ann" },
      relationships: { manager: { data: { type: "people", id: "9" } } },
    };
    const unlinked = { type: "articles", id: "1", attributes: { title: "Hi" } };
    expect(() => Handlers.data(unlinked, { included: [manager] })).toThrow(
      /full linkage violation: included resource "people:9"/,
    );
    expect(() => Handlers.buildIncluded([unlinked], [manager])).toThrow(/full linkage/);
  });

  describe("when the primary data is resource linkage", () => {
    // `GET /articles/1/relationships/comments?include=comments.author`'s
    // document: the primary identifiers are where the walk starts.
    const identifiers = [
      { type: "comments", id: "5" },
      { type: "comments", id: "12" },
    ];
    const comment = (id: string, author: string) => ({
      type: "comments",
      id,
      attributes: { body: "First!" },
      relationships: { author: { data: { type: "people", id: author } } },
    });
    const person = (id: string) => ({ type: "people", id, attributes: { name: "Ann" } });

    it("seeds the walk from the identifiers, keeping their included resource objects", () => {
      const included = [comment("5", "2"), comment("12", "9"), person("2"), person("9")];
      // Not deduplicated against the identifiers: they are not resource objects.
      expect(Handlers.buildIncluded(identifiers, included)).toEqual(included);
    });

    it("still rejects a member no identifier reaches", () => {
      expect(() =>
        Handlers.buildIncluded(identifiers, [comment("5", "2"), person("2"), person("7")]),
      ).toThrow(/full linkage violation: included resource "people:7"/);
    });

    it("leaves `data` and `collection` reading their primary data as resource objects", () => {
      // A resource object with no attributes or relationships is still one there:
      // its included copy is dropped as a duplicate, not linked as linkage.
      const bare = { type: "comments", id: "5" };
      expect(Handlers.data(bare, { included: [comment("5", "2")] }).included).toEqual([]);
      expect(Handlers.collection([bare], { included: [comment("5", "2")] }).included).toEqual([]);
    });
  });

  it("rejects every member of a chain the primary data no longer reaches", () => {
    // articles:1 → people:9 → companies:3. Stripping articles:1's
    // relationships orphans people:9, and companies:3 with it, though
    // people:9 still references companies:3.
    const primary = {
      type: "articles",
      id: "1",
      relationships: { author: { data: { type: "people", id: "9" } } },
    };
    const person = {
      type: "people",
      id: "9",
      relationships: { employer: { data: { type: "companies", id: "3" } } },
    };
    const company = { type: "companies", id: "3", attributes: { name: "ACME" } };
    expect(Handlers.buildIncluded([primary], [person, company])).toEqual([person, company]);
    const { relationships: _relationships, ...stripped } = primary;
    expect(() => Handlers.buildIncluded([stripped], [person, company])).toThrow(
      /full linkage violation: included resource "people:9"/,
    );
    expect(() => Handlers.buildIncluded([stripped], [company, person])).toThrow(
      /full linkage violation: included resource "companies:3"/,
    );
    // A collection reaches a member through any of its primary resources.
    const sibling = { ...primary, id: "2" };
    expect(
      Handlers.collection([stripped, sibling], { included: [company, person] }).included,
    ).toEqual([company, person]);
  });

  it("walks a long chain of included members without overflowing the stack", () => {
    // articles:1 → people:0 → people:1 → … → people:29999: one walk level per
    // member, so a walk that recursed per level would exhaust the stack.
    const length = 30_000;
    const primary = {
      type: "articles",
      id: "1",
      relationships: { author: { data: { type: "people", id: "0" } } },
    };
    const chain = Array.makeBy(length, (index) => ({
      type: "people",
      id: String(index),
      relationships: {
        manager: { data: index + 1 < length ? { type: "people", id: String(index + 1) } : null },
      },
    }));
    expect(Handlers.buildIncluded([primary], chain)).toHaveLength(length);
    expect(Handlers.data(primary, { included: chain }).included).toHaveLength(length);
  });

  it("buildIncluded drops members already present as primary data", () => {
    expect(Handlers.buildIncluded([article, author], [author, comment, author])).toEqual([comment]);
  });

  it("buildIncluded applies it to the deduplicated members", () => {
    expect(
      Handlers.buildIncluded([article], [author, author], {
        onResource: Handlers.withMeta((resource) =>
          Option.some({ href: `/${resource.type}/${resource.id}` }),
        ),
      }),
    ).toEqual([{ ...author, meta: { href: "/people/9" } }]);
  });

  it("applies to a linkage document's resource identifiers", () => {
    const document = Handlers.linkage([{ type: "comments", id: "5" }], {
      self: "/articles/1/relationships/comments",
      onResource: Handlers.withMeta((resource) =>
        Option.some({ href: `/${resource.type}/${resource.id}` }),
      ),
    });
    expect(document.data).toEqual([{ type: "comments", id: "5", meta: { href: "/comments/5" } }]);
    // a to-one identifier, and an empty to-one which has nothing to shape
    expect(
      Handlers.linkage(
        { type: "people", id: "9" },
        { onResource: Handlers.withMeta(() => Option.some({ canEdit: true })) },
      ).data,
    ).toEqual({ type: "people", id: "9", meta: { canEdit: true } });
    expect(
      Handlers.linkage(null, {
        onResource: Handlers.withMeta(() => Option.some({ canEdit: true })),
      }).data,
    ).toBeNull();
  });
});

// §Compound Documents: "The only exception to the full linkage requirement is
// when relationship fields that would otherwise contain linkage data are
// excluded due to sparse fieldsets requested by the client".
describe("the sparse-fieldset exemption from full linkage", () => {
  // `?include=author&fields[articles]=title`
  it("passes a member linked only through a relationship the fieldset excludes", () => {
    const single = Handlers.data(article, {
      included: [author],
      onResource: Handlers.project({ articles: ["title"] }),
    });
    expect(single.data).toEqual({ type: "articles", id: "1", attributes: { title: "Hello" } });
    expect(single.included).toEqual([author]);
    const many = Handlers.collection([article], {
      included: [author, comment],
      onResource: Handlers.project({ articles: [] }),
    });
    expect(many.included).toEqual([author, comment]);
  });

  // `?include=comments.author&fields[comments]=body`
  it("follows an excluded relationship of an `included` member, hops on", () => {
    // The article reaches the person only through the comment's `author`.
    const commentOnly = { ...article, relationships: { comments: article.relationships.comments } };
    const document = Handlers.data(commentOnly, {
      included: [comment, author],
      onResource: Handlers.project({ comments: ["body"] }),
    });
    expect(document.included).toEqual([
      { type: "comments", id: "5", attributes: { body: "Nice" } },
      author,
    ]);
    // `people:404` was never linked, by any relationship.
    expect(() =>
      Handlers.data(commentOnly, {
        included: [comment, stranger],
        onResource: Handlers.project({ comments: ["body"] }),
      }),
    ).toThrow(/full linkage violation: included resource "people:404"/);
  });

  it("still fails a member no relationship links", () => {
    expect(() =>
      Handlers.data(article, {
        included: [author, stranger],
        onResource: Handlers.project({ articles: ["title"] }),
      }),
    ).toThrow(/"people:404"/);
  });

  it("is carried through `compose`, on either side", () => {
    const stamp = Handlers.withMeta(() => Option.some({ seen: true }));
    Array.forEach(
      [
        Handlers.compose(stamp, Handlers.project({ articles: ["title"] })),
        Handlers.compose(Handlers.project({ articles: ["title"] }), stamp),
        Handlers.compose(
          Handlers.project({ articles: ["title", "author"] }),
          Handlers.project({ articles: ["title", "comments"] }),
        ),
      ],
      (onResource) => {
        const document = Handlers.data(article, { included: [author, comment], onResource });
        expect(document.included?.map((member) => `${member.type}:${member.id}`)).toEqual([
          "people:9",
          "comments:5",
        ]);
      },
    );
  });

  it("does not cover a relationship a transform drops for any other reason", () => {
    const stripArticles = Handlers.transform<Handlers.IdentityLambda>((resource) => {
      if (resource.type !== "articles") return resource;
      const { relationships: _relationships, ...rest } = resource;
      return rest;
    });
    // A fieldset for another type exempts nothing of `articles`.
    expect(() =>
      Handlers.data(article, {
        included: [author],
        onResource: Handlers.compose(Handlers.project({ people: ["firstName"] }), stripArticles),
      }),
    ).toThrow(/full linkage/);
  });

  it("`buildIncluded` follows `primary` as passed, and the members as given", () => {
    const onResource = Handlers.project({ articles: ["title"], comments: ["body"] });
    // Passed as given, `primary`'s excluded `author` still links the person.
    expect(Handlers.buildIncluded([article], [author, comment], { onResource })).toEqual([
      author,
      { type: "comments", id: "5", attributes: { body: "Nice" } },
    ]);
    // Passed projected, it links nothing, so nothing is reachable.
    expect(() =>
      Handlers.buildIncluded([Handlers.project(article, { articles: ["title"] })], [author], {
        onResource,
      }),
    ).toThrow(/full linkage/);
  });
});

describe("relationship URL helpers", () => {
  it("relationshipLink builds the relationship-endpoint URL", () => {
    expect(Handlers.relationshipLink("articles", "1", "comments")).toBe(
      "/articles/1/relationships/comments",
    );
  });

  it("relatedLink builds the related-resource URL", () => {
    expect(Handlers.relatedLink("articles", "1", "comments")).toBe("/articles/1/comments");
  });

  it("paginatedRelationship builds a links-only relationship object", () => {
    expect(Handlers.paginatedRelationship("people", "9", "articles")).toEqual({
      links: {
        self: "/people/9/relationships/articles",
        related: "/people/9/articles",
      },
    });
  });

  it("paginatedRelationship with self: false omits the self link", () => {
    const value = Handlers.paginatedRelationship("people", "9", "articles", { self: false });
    expect(value).toEqual({ links: { related: "/people/9/articles" } });
    expect(Record.keys(value.links)).toEqual(["related"]);
  });

  it("paginatedRelationship with a self string uses that path verbatim", () => {
    expect(Handlers.paginatedRelationship("people", "9", "articles", { self: "/custom" })).toEqual({
      links: { self: "/custom", related: "/people/9/articles" },
    });
  });
});

describe("pagination links", () => {
  it("offset pagination: first page", () => {
    const links = Handlers.offsetPaginationLinks("/articles", { offset: 0, limit: 10 }, 35);
    expect(links).toEqual({
      self: "/articles?page[offset]=0&page[limit]=10",
      first: "/articles?page[offset]=0&page[limit]=10",
      prev: null,
      next: "/articles?page[offset]=10&page[limit]=10",
      last: "/articles?page[offset]=30&page[limit]=10",
    });
  });

  it("offset pagination: middle page", () => {
    const links = Handlers.offsetPaginationLinks("/articles", { offset: 10, limit: 10 }, 35);
    expect(links.prev).toBe("/articles?page[offset]=0&page[limit]=10");
    expect(links.next).toBe("/articles?page[offset]=20&page[limit]=10");
  });

  it("offset pagination: last page has no next", () => {
    const links = Handlers.offsetPaginationLinks("/articles", { offset: 30, limit: 10 }, 35);
    expect(links.next).toBeNull();
    expect(links.last).toBe("/articles?page[offset]=30&page[limit]=10");
  });

  it("number pagination: pages are 1-based", () => {
    const links = Handlers.numberPaginationLinks("/articles", { number: 2, size: 10 }, 35);
    expect(links).toEqual({
      self: "/articles?page[number]=2&page[size]=10",
      first: "/articles?page[number]=1&page[size]=10",
      prev: "/articles?page[number]=1&page[size]=10",
      next: "/articles?page[number]=3&page[size]=10",
      last: "/articles?page[number]=4&page[size]=10",
    });
  });

  it("preserves existing query strings in the path", () => {
    const links = Handlers.offsetPaginationLinks(
      "/articles?sort=-createdAt",
      { offset: 0, limit: 10 },
      5,
    );
    expect(links.self).toBe("/articles?sort=-createdAt&page[offset]=0&page[limit]=10");
  });

  describe("with the request's canonical query", () => {
    const Article = Resource.make("articles", {
      attributes: {
        title: Schema.NonEmptyString,
        status: Resource.attribute(Schema.Literals(["open", "done"]), { filter: true }),
      },
    });
    const listQuery = Query.schema(Article, {
      fields: true,
      sort: true,
      page: Query.Page.Offset,
      filter: true,
    });
    const numberQuery = Query.schema(Article, {
      fields: true,
      sort: true,
      page: Query.Page.Number,
      filter: true,
    });
    const query: typeof listQuery.Type = {
      page: { offset: 10, limit: 10 },
      sort: [{ field: "title", direction: "desc" }],
      filter: { _tag: "Compare", op: "eq", field: "status", value: "open" },
      fields: { articles: ["title"] },
    };
    const others = "fields[articles]=title&filter[status]=open&sort=-title";

    it("offset: every link carries the full ordered query with its own page cursor slotted in", () => {
      const pairs = Query.canonicalPairs(listQuery)(query);
      const links = Handlers.offsetPaginationLinks("/articles", query.page ?? {}, 35, {
        query: pairs,
      });
      expect(links).toEqual({
        self: `/articles?${others}&page[offset]=10&page[limit]=10`,
        first: `/articles?${others}&page[offset]=0&page[limit]=10`,
        prev: `/articles?${others}&page[offset]=0&page[limit]=10`,
        next: `/articles?${others}&page[offset]=20&page[limit]=10`,
        last: `/articles?${others}&page[offset]=30&page[limit]=10`,
      });
      // `self` is exactly the canonical string of the request
      expect(links.self).toBe(`/articles?${Query.canonical(listQuery)(query)}`);
      // pairs carrying the request's own page cursor are replaced, not duplicated
      expect(
        Handlers.offsetPaginationLinks("/articles", { offset: 0, limit: 10 }, 35, { query: pairs })
          .self,
      ).toBe(`/articles?${others}&page[offset]=0&page[limit]=10`);
    });

    it("number: the same, for page-number pagination", () => {
      const value: typeof numberQuery.Type = { ...query, page: { number: 2, size: 10 } };
      const links = Handlers.numberPaginationLinks("/articles", value.page ?? {}, 35, {
        query: Query.canonicalPairs(numberQuery)(value),
      });
      expect(links).toEqual({
        self: `/articles?${others}&page[number]=2&page[size]=10`,
        first: `/articles?${others}&page[number]=1&page[size]=10`,
        prev: `/articles?${others}&page[number]=1&page[size]=10`,
        next: `/articles?${others}&page[number]=3&page[size]=10`,
        last: `/articles?${others}&page[number]=4&page[size]=10`,
      });
      expect(links.self).toBe(`/articles?${Query.canonical(numberQuery)(value)}`);
    });

    it("slots the page cursor before a consumer's own keys and after the families", () => {
      const pairs: ReadonlyArray<Query.Pair> = [
        ["include", "author"],
        ["sort", "-title"],
        ["zone", "au"],
      ];
      expect(
        Handlers.offsetPaginationLinks("/articles", { offset: 0, limit: 10 }, 5, { query: pairs })
          .self,
      ).toBe("/articles?include=author&sort=-title&page[offset]=0&page[limit]=10&zone=au");
      // values are percent-encoded on the way out
      expect(
        Handlers.numberPaginationLinks("/articles", { number: 1, size: 5 }, 5, {
          query: [["filter[title]", "a, b"]],
        }).self,
      ).toBe("/articles?filter[title]=a%2C%20b&page[number]=1&page[size]=5");
    });

    it("self carries the effective page window: the canonical string plus the defaults the server applied", () => {
      // ?sort=-title — no page keys sent; the builder fills in offset 0 and the total as the limit
      const request: typeof listQuery.Type = { sort: [{ field: "title", direction: "desc" }] };
      const canonical = Query.canonical(listQuery)(request);
      expect(canonical).toBe("sort=-title");
      const links = Handlers.offsetPaginationLinks("/articles", request.page ?? {}, 35, {
        query: Query.canonicalPairs(listQuery)(request),
      });
      expect(links.self).toBe("/articles?sort=-title&page[offset]=0&page[limit]=35");
      expect(links.self).not.toBe(`/articles?${canonical}`);
      expect(links).toEqual({
        self: "/articles?sort=-title&page[offset]=0&page[limit]=35",
        first: "/articles?sort=-title&page[offset]=0&page[limit]=35",
        prev: null,
        next: null,
        last: "/articles?sort=-title&page[offset]=0&page[limit]=35",
      });
    });

    it("keeps the request's pairs, its own page[*] included, on `self` when the window is unpageable", () => {
      // ?sort=-title&page[limit]=0 — `PageInt` admits 0, so the request decodes and nothing can be paged
      const request = Schema.decodeSync(listQuery)({
        sort: "-title",
        "page[limit]": "0",
      });
      expect(request).toEqual({
        sort: [{ field: "title", direction: "desc" }],
        page: { limit: 0 },
      });
      const pairs = Query.canonicalPairs(listQuery)(request);
      expect(
        Handlers.offsetPaginationLinks("/articles", request.page ?? {}, 5, { query: pairs }),
      ).toEqual({
        self: "/articles?sort=-title&page[limit]=0",
        first: null,
        prev: null,
        next: null,
        last: null,
      });
      expect(
        Handlers.numberPaginationLinks("/articles", { size: 0 }, 5, {
          query: [["page[size]", "0"]],
        }).self,
      ).toBe("/articles?page[size]=0");
      expect(Handlers.numberPaginationLinks("/articles", { size: 0 }, 5, { query: [] }).self).toBe(
        "/articles",
      );
      // regression: without the option the bare path, as before
      expect(Handlers.offsetPaginationLinks("/articles", { limit: 0 }, 5).self).toBe("/articles");
    });

    it("an empty query option is byte-identical to no option", () => {
      const page = { offset: 10, limit: 10 };
      expect(Handlers.offsetPaginationLinks("/articles", page, 35, { query: [] })).toEqual(
        Handlers.offsetPaginationLinks("/articles", page, 35),
      );
      expect(
        Handlers.numberPaginationLinks("/articles?x=1", { number: 2, size: 10 }, 35, {}),
      ).toEqual(Handlers.numberPaginationLinks("/articles?x=1", { number: 2, size: 10 }, 35));
    });
  });
});

describe("Handlers.DocumentValue / Document.Value", () => {
  const Article = Resource.make("articles", { attributes: { title: Schema.NonEmptyString } });
  const value = Article.make({ id: Article.Id.make("1"), attributes: { title: "Hi" } });

  it("DocumentValue names the value type Handlers.data returns", () => {
    const named: Handlers.DocumentValue<typeof Article.Type> = Handlers.data(value);
    expect(named.data.id).toBe("1");
  });

  it("DocumentValue carries jsonapi only when parameterized with J", () => {
    const doc: Handlers.DocumentValue<typeof Article.Type, never, never, typeof Document.v1_1> = {
      data: value,
      jsonapi: { version: "1.1" },
    };
    expect(doc.jsonapi.version).toBe("1.1");
    expectTypeOf<Handlers.JsonApiObjectValue>().toEqualTypeOf<Document.JsonApiObject>();
  });

  it("Handlers.data narrows jsonapi into the return type based on the option", () => {
    const withJsonapi = Handlers.data(value, { jsonapi: Document.v1_1 });
    expect(withJsonapi.jsonapi.version).toBe("1.1");

    const withoutJsonapi = Handlers.data(value);
    expectTypeOf(withoutJsonapi).not.toHaveProperty("jsonapi");
  });

  it("Document.Value names a data-document value type", () => {
    const doc: Document.Value<typeof Article> = {
      data: Schema.decodeSync(Article)({
        type: "articles",
        id: "1",
        attributes: { title: "Hi" },
      }),
      jsonapi: { version: "1.1" },
    };
    expect(doc.data.id).toBe("1");
  });

  it("Document.Value carries included and meta when parameterized", () => {
    const item = Schema.decodeSync(Article)({
      type: "articles",
      id: "1",
      attributes: { title: "Hi" },
    });
    const doc: Document.Value<typeof Article, typeof Article> = {
      data: item,
      included: [item],
      meta: { note: "x" },
    };
    expect(doc.included?.[0]?.id).toBe("1");
    expect(doc.meta?.note).toBe("x");
  });
});
