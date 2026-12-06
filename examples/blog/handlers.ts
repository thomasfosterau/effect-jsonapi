/**
 * The blog's handlers, backed by an in-memory store.
 *
 * The articles group has no hand-written handlers: `articles` implements a
 * `ResourceService` over the store, and `ResourceService.layer` serves every
 * endpoint of the group from it, resolving `?include=` through the store's
 * loaders, projecting `?fields[TYPE]=`, paging through the `Pages` strategy
 * and stamping `jsonapi: Document.v1_1` on each document. The search and
 * atomic operations groups are vanilla `HttpApiBuilder.group`
 * implementations: they receive fully-decoded, typed requests and return
 * document values (`Handlers.collection`, `Atomic.results`), which are
 * validated against the endpoint's schema on the way out.
 */
import * as R from "effect/Record";
import * as MutableHashSet from "effect/MutableHashSet";
import * as MutableHashMap from "effect/MutableHashMap";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as P from "effect/Predicate";
import * as Schema from "effect/Schema";
import { HttpApiBuilder } from "effect/http-api";
import {
  Atomic,
  Document,
  Handlers,
  Lid,
  Middleware,
  Query,
  ResourceService,
} from "@thomasfosterau/effect-jsonapi";
import { Api, SearchQuery } from "./api.js";
import {
  ArticleNotFound,
  CommentNotFound,
  OperationFailed,
  PersonNotFound,
  TagNotFound,
  TitleTaken,
} from "./errors.js";
import { Article, Comment, Person, Tag } from "./resources.js";

const at = (input: string | number): Date => DateTime.toDateUtc(DateTime.makeUnsafe(input));

/**
 * Drops every `undefined` member of a payload's `attributes`. In-process — and
 * over codec transports that preserve it — an explicit `undefined` is accepted
 * for an optional attribute, but the resource's own schema takes the key
 * absent, and under `exactOptionalPropertyTypes` the two spell differently.
 */
const definedAttributes = <A extends Record<string, unknown>>(
  attributes: A,
): { readonly [K in keyof A]: Exclude<A[K], undefined> } =>
  R.fromEntries(R.toEntries(attributes).filter(([, value]) => value !== undefined)) as {
    readonly [K in keyof A]: Exclude<A[K], undefined>;
  };

/**
 * Applies a PATCH's `attributes` over the current ones. An absent member —
 * or, in-process, an explicit `undefined` — leaves the current value; a plain
 * spread would type the result as possibly-`undefined`.
 */
const patchAttributes = <A extends Record<string, unknown>>(
  current: A,
  patch?: Schema.Struct<{ readonly [K in keyof A]: Schema.optional<Schema.Schema<A[K]>> }>["Type"],
): A => ({ ...current, ...definedAttributes(patch ?? {}) });

// ---------------------------------------------------------------------------
// In-memory store
// ---------------------------------------------------------------------------

export const sampleAuthor: Person = Person.make({
  id: Person.Id.make("9"),
  attributes: { firstName: "Dan", lastName: "Gebhardt", twitter: "dgeb" },
});

export const sampleTag: Tag = Tag.make({
  id: Tag.Id.make("1"),
  attributes: { name: "API design", slug: "api-design" },
});

export const sampleComments: ReadonlyArray<Comment> = [
  Comment.make({
    id: Comment.Id.make("5"),
    attributes: { body: "First!" },
    relationships: {
      author: { data: Person.ref(sampleAuthor.id) },
    },
  }),
  Comment.make({
    id: Comment.Id.make("12"),
    attributes: { body: "I like XML better" },
    relationships: {
      author: { data: Person.ref(sampleAuthor.id) },
    },
  }),
];

export const sampleArticle: Article = Article.make({
  id: Article.Id.make("1"),
  attributes: {
    title: "JSON:API paints my bikeshed!",
    body: "The shortest article. Ever.",
    createdAt: at("2024-01-01T00:00:00.000Z"),
  },
  relationships: {
    // `one`: inline identifier, never null
    author: { data: Person.ref(sampleAuthor.id) },
    // `many`: inline identifier array
    tags: { data: [Tag.ref(sampleTag.id)] },
    // `paginated`: no inline data — just the links clients follow
    comments: Handlers.paginatedRelationship("articles", "1", "comments"),
  },
});

const store = {
  articles: MutableHashMap.fromIterable<string, Article>([[sampleArticle.id, sampleArticle]]),
  people: MutableHashMap.fromIterable<string, Person>([[sampleAuthor.id, sampleAuthor]]),
  tags: MutableHashMap.fromIterable<string, Tag>([[sampleTag.id, sampleTag]]),
  comments: MutableHashMap.fromIterable<string, Comment>(
    sampleComments.map((comment) => [comment.id, comment]),
  ),
  // The paginated comments relationship is backed by its own index, not by
  // inline linkage on the article.
  articleComments: MutableHashMap.fromIterable<string, Array<string>>([
    [sampleArticle.id, sampleComments.map((c) => c.id)],
  ]),
};

/**
 * Removes an article outright, bypassing the API — the cleanup a conformance
 * run's write fixture hands back (`test/conformance.test.ts`), so the articles
 * the kit creates do not outlive the rules that created them.
 */
export const discardArticle = (id: string): Effect.Effect<void> =>
  Effect.sync(() => {
    MutableHashMap.remove(store.articles, id);
    MutableHashMap.remove(store.articleComments, id);
  });

/**
 * A stored resource's relationships. Every record in the store is built with
 * them, so an absent member is a defect, and reading it fails right here
 * rather than at a later `undefined` access.
 */
const relationshipsOf = <T extends { readonly relationships?: object }>(
  resource: T,
): NonNullable<T["relationships"]> =>
  Option.getOrThrowWith(
    Option.fromNullishOr(resource.relationships),
    () => new Cause.NoSuchElementError(),
  );

const loadArticle = (id: string): Effect.Effect<Article, ArticleNotFound> => {
  const article = Option.getOrUndefined(MutableHashMap.get(store.articles, id));
  return article === undefined ? Effect.fail(new ArticleNotFound({ id })) : Effect.succeed(article);
};

// A relationship write naming a resource the store does not hold answers 404
// (JSON:API §Updating Relationships) rather than linking it.
const requirePerson = (id: string): Effect.Effect<void, PersonNotFound> =>
  MutableHashMap.has(store.people, id) ? Effect.void : Effect.fail(new PersonNotFound({ id }));

const requireComments = (
  identifiers: ReadonlyArray<{ readonly id: string }>,
): Effect.Effect<void, CommentNotFound> => {
  const missing = identifiers.find(
    (identifier) => !MutableHashMap.has(store.comments, identifier.id),
  );
  return missing === undefined ? Effect.void : Effect.fail(new CommentNotFound({ id: missing.id }));
};

// `{ [key]: value }` when `value` is defined, and no member at all when it is
// `undefined`: spread it to leave an absent option out, as
// `exactOptionalPropertyTypes` requires (the helper the migration guide
// gives the apps to copy).
type DefinedMember<K extends string, A> = { readonly [Prop in K]?: Exclude<A, undefined> };
const definedMember = <const K extends string, A>(key: K, value: A): DefinedMember<K, A> => {
  const member: { [Prop in K]?: Exclude<A, undefined> } = {};
  if (P.isNotUndefined(value)) member[key] = value;
  return member;
};

// Resolve the resources referenced by the requested include paths.
// Only `one` / `optional` / `many` relationships are includable; the paginated
// `comments` relationship never appears here.
const resolveIncluded = (article: Article, include?: ReadonlyArray<string>) => {
  const included: Array<Person | Tag> = [];
  if (include?.includes("author")) {
    const author = article.relationships?.author.data;
    const person =
      author === undefined
        ? undefined
        : Option.getOrUndefined(MutableHashMap.get(store.people, author.id));
    if (person !== undefined) included.push(person);
  }
  if (include?.includes("tags")) {
    Arr.forEach(article.relationships?.tags.data ?? [], (identifier) => {
      const tag = Option.getOrUndefined(MutableHashMap.get(store.tags, identifier.id));
      if (tag !== undefined) included.push(tag);
    });
  }
  return included;
};

// The comments attached to an article, via the relationship index.
const articleComments = (articleId: string): Array<Comment> =>
  (Option.getOrUndefined(MutableHashMap.get(store.articleComments, articleId)) ?? []).flatMap(
    (commentId) => {
      const comment = Option.getOrUndefined(MutableHashMap.get(store.comments, commentId));
      return comment === undefined ? [] : [comment];
    },
  );

// A loader over one of the store's maps, for `?include=`: the ids it holds.
const loader =
  <A extends Handlers.ResourceValue>(map: () => MutableHashMap.MutableHashMap<string, A>) =>
  (ids: ReadonlyArray<string>) =>
    Effect.sync(() => Arr.getSomes(ids.map((id) => MutableHashMap.get(map(), id))));

// The window of the offset page the `Pages` strategy resolved, over `total`
// items: from `offset`, `limit` items, or every remaining one.
const windowOf = (query: ResourceService.ListQuery, total: number) => {
  const page = query.pagination;
  const offset = P.hasProperty(page, "offset") && P.isNumber(page.offset) ? page.offset : 0;
  const limit =
    P.hasProperty(page, "limit") && Option.isOption(page.limit)
      ? Option.filter(page.limit, P.isNumber)
      : Option.none<number>();
  return { offset, end: offset + Option.getOrElse(limit, () => total) };
};

// ---------------------------------------------------------------------------
// The articles service
// ---------------------------------------------------------------------------
//
// What the articles group needs from the store, as a `ResourceService`. The
// layer below implements every endpoint of the group over it: it resolves
// `?include=` through the loaders, projects `?fields[TYPE]=`, writes `self`
// and pagination links and the `meta` the `Pages` strategy builds, and
// answers each endpoint's status.

const articles: ResourceService.Service<
  typeof Article,
  ArticleNotFound | TitleTaken | PersonNotFound | CommentNotFound
> = {
  find: (id) => loadArticle(id),
  findMany: (ids) => loader(() => store.articles)(ids),
  // filter[author]=<person id>, sort=-createdAt,title, page[offset]/page[limit]
  list: (query) =>
    Effect.sync(() => {
      const author = query.filter?.["author"];
      const filtered = Arr.fromIterable(MutableHashMap.values(store.articles)).filter(
        (article) => P.isUndefined(author) || article.relationships?.author.data.id === author,
      );
      const sorted = Arr.reduce((query.sort ?? []).toReversed(), filtered, (rows, term) => {
        const field = term.field as keyof Article["attributes"];
        const ascending = Order.make<Article>((a, b) => {
          const left = a.attributes[field] ?? "";
          const right = b.attributes[field] ?? "";
          return left < right ? -1 : left > right ? 1 : 0;
        });
        return Arr.sort(rows, term.direction === "desc" ? Order.flip(ascending) : ascending);
      });
      const { offset, end } = windowOf(query, sorted.length);
      return { items: sorted.slice(offset, end), total: sorted.length };
    }),
  create: (data) => {
    const title = data.attributes.title;
    if (
      Arr.some(
        Arr.fromIterable(MutableHashMap.values(store.articles)),
        (existing) => existing.attributes.title === title,
      )
    ) {
      return Effect.fail(new TitleTaken({ title }));
    }
    const id = Article.Id.make(`${MutableHashMap.size(store.articles) + 1}`);
    const article = Article.make({
      id,
      attributes: data.attributes,
      relationships: {
        // `author` is a required relationship — the payload always carries it.
        author: data.relationships.author,
        tags: data.relationships.tags ?? { data: [] },
        // `comments` can't be supplied at create time; new articles start
        // with an empty, paginated comment collection.
        comments: Handlers.paginatedRelationship("articles", id, "comments"),
      },
    });
    return Effect.sync(() => {
      MutableHashMap.set(store.articles, article.id, article);
      MutableHashMap.set(store.articleComments, article.id, []);
      return article;
    });
  },
  update: (id, data) =>
    Effect.map(loadArticle(id), (article) => {
      const relationships = relationshipsOf(article);
      const updated = Article.make({
        ...article,
        attributes: patchAttributes(article.attributes, data.attributes),
        relationships: {
          author: data.relationships?.author ?? relationships.author,
          tags: data.relationships?.tags ?? relationships.tags,
          comments: relationships.comments,
        },
      });
      MutableHashMap.set(store.articles, updated.id, updated);
      return updated;
    }),
  delete: (id) =>
    Effect.map(loadArticle(id), (article) => {
      MutableHashMap.remove(store.articles, article.id);
      MutableHashMap.remove(store.articleComments, article.id);
    }),
  // One page of an article's comments, for `GET /articles/:id/comments` and
  // its relationship endpoint: the paginated relationship has no inline
  // linkage, so the layer asks the service.
  related: (id, _, query) =>
    Effect.map(loadArticle(id), (article) => {
      const all = articleComments(article.id);
      const { offset, end } = windowOf(query, all.length);
      return { items: all.slice(offset, end), total: all.length };
    }),
  // PATCH /articles/:id/relationships/author: a person the store does not
  // hold answers 404 (JSON:API §Updating Relationships) rather than linking it.
  // The endpoint's payload is the author's identifier: `author` is `one`.
  setRelationship: (id, _, data) =>
    Effect.flatMap(loadArticle(id), (article) => {
      const author = Person.Id.make(P.isNotNull(data) && "id" in data ? data.id : "");
      return Effect.map(requirePerson(author), () => {
        MutableHashMap.set(
          store.articles,
          article.id,
          Article.make({
            ...article,
            relationships: { ...relationshipsOf(article), author: { data: Person.ref(author) } },
          }),
        );
      });
    }),
  addToRelationship: (id, _, data) =>
    Effect.flatMap(loadArticle(id), (article) =>
      Effect.map(requireComments(data), () => {
        const linked =
          Option.getOrUndefined(MutableHashMap.get(store.articleComments, article.id)) ?? [];
        Arr.forEach(data, (identifier) => {
          if (!linked.includes(identifier.id)) linked.push(identifier.id);
        });
        MutableHashMap.set(store.articleComments, article.id, linked);
      }),
    ),
  removeFromRelationship: (id, _, data) =>
    Effect.map(loadArticle(id), (article) => {
      const remove = MutableHashSet.fromIterable<string>(data.map((identifier) => identifier.id));
      MutableHashMap.set(
        store.articleComments,
        article.id,
        (Option.getOrUndefined(MutableHashMap.get(store.articleComments, article.id)) ?? []).filter(
          (commentId) => !MutableHashSet.has(remove, commentId),
        ),
      );
    }),
};

export const ArticlesLive = ResourceService.layer(Api, "articles", Article, articles, {
  include: {
    people: loader(() => store.people),
    tags: loader(() => store.tags),
    comments: loader(() => store.comments),
  },
  jsonapi: Document.v1_1,
});

// ---------------------------------------------------------------------------
// Search handlers — a heterogeneous collection of articles and people
// ---------------------------------------------------------------------------

const matches = (haystack: ReadonlyArray<string>, needle: string): boolean =>
  haystack.some((value) => value.toLowerCase().includes(needle.toLowerCase()));

export const SearchLive = HttpApiBuilder.group(Api, "search", (handlers) =>
  handlers.handle("search", ({ query }) => {
    // no filter[q] → match everything
    const q = query.filter?.q ?? "";

    // search across both resource types; results stay discriminated by `type`
    const articles = Arr.fromIterable(MutableHashMap.values(store.articles)).filter((article) =>
      matches([article.attributes.title, article.attributes.body], q),
    );
    const people = Arr.fromIterable(MutableHashMap.values(store.people)).filter((person) =>
      matches([person.attributes.firstName, person.attributes.lastName], q),
    );
    const results = [...articles, ...people];

    const total = results.length;
    const offset = query.page?.offset ?? 0;
    const limit = query.page?.limit ?? total;
    const page = results.slice(offset, offset + limit);

    return Effect.succeed(
      Handlers.collection(page, {
        ...definedMember(
          "included",
          query.include === undefined
            ? undefined
            : page.flatMap((result) =>
                result.type === "articles" ? resolveIncluded(result, query.include) : [],
              ),
        ),
        meta: { total },
        links: Handlers.offsetPaginationLinks("/search", { offset, limit }, total, {
          query: Query.canonicalPairs(SearchQuery)(query),
        }),
        onResource: Handlers.project(query.fields),
        jsonapi: Document.v1_1,
      }),
    );
  }),
);

// ---------------------------------------------------------------------------
// Atomic operations handlers — all-or-nothing processing with lid support
// ---------------------------------------------------------------------------

/** The operation union the operations endpoint accepts. */
type AtomicOperation = Atomic.Operation<typeof Article | typeof Comment>["Type"];

/** One result entry per operation; removals and relationship updates return no data. */
type ResultEntry = Atomic.Result<typeof Article | typeof Comment>["Type"];

/**
 * A draft of the store: operations apply here, and the draft is committed only
 * if every operation succeeds — all-or-nothing, per the extension.
 */
interface Draft {
  readonly articles: MutableHashMap.MutableHashMap<string, Article>;
  readonly comments: MutableHashMap.MutableHashMap<string, Comment>;
  /** The paginated comments relationship index (article id → comment ids). */
  readonly articleComments: MutableHashMap.MutableHashMap<string, Array<string>>;
}

/** A malformed or dangling atomic operation, thrown inside the draft and converted to `OperationFailed`. */
class InvalidOperation extends Schema.TaggedError<
  InvalidOperation,
  { readonly brand: unique symbol }
>()("InvalidOperation", { message: Schema.String }) {}

let atomicIdCounter = 0;
const freshId = (): string => `atomic-${++atomicIdCounter}`;

/**
 * The id a ref (or update `data`) targets, resolving lids assigned by earlier
 * operations in the same request.
 */
const targetId = (
  lids: Lid.LidMap,
  target: { readonly id?: string; readonly lid?: string },
): string => {
  if (target.id !== undefined) return target.id;
  if (target.lid !== undefined) {
    const lid = target.lid;
    return Option.getOrThrowWith(lids.id(lid), () => new Lid.UnknownLidError(lid));
  }
  throw new InvalidOperation({ message: "operation does not identify a target resource" });
};

const getArticle = (
  draft: Draft,
  lids: Lid.LidMap,
  target: { readonly id?: string; readonly lid?: string },
): Article => {
  const id = targetId(lids, target);
  const article = Option.getOrUndefined(MutableHashMap.get(draft.articles, id));
  if (article === undefined) throw new InvalidOperation({ message: `article "${id}" not found` });
  return article;
};

const getComment = (
  draft: Draft,
  lids: Lid.LidMap,
  target: { readonly id?: string; readonly lid?: string },
): Comment => {
  const id = targetId(lids, target);
  const comment = Option.getOrUndefined(MutableHashMap.get(draft.comments, id));
  if (comment === undefined) throw new InvalidOperation({ message: `comment "${id}" not found` });
  return comment;
};

/** The 404s an operation fails with when its linkage names an absent resource. */
type LinkageNotFound = PersonNotFound | TagNotFound | CommentNotFound;

const isLinkageNotFound = (error: unknown): error is LinkageNotFound =>
  error instanceof PersonNotFound ||
  error instanceof TagNotFound ||
  error instanceof CommentNotFound;

/**
 * Returns `identifier` when `held` has a resource with its id, and otherwise
 * throws the 404 `notFound` builds: an operation linking a resource that does
 * not exist answers 404 (JSON:API §Creating Resources, §Updating
 * Relationships) rather than linking it. `pointer` locates the identifier
 * inside `atomic:operations`. The handler fails the whole request with the
 * error, so nothing is committed.
 */
const requireHeld = <I extends { readonly id: string }>(
  held: MutableHashMap.MutableHashMap<string, unknown>,
  notFound: (fields: { readonly id: string; readonly pointer: string }) => LinkageNotFound,
  identifier: I,
  pointer: string,
): I => {
  if (!MutableHashMap.has(held, identifier.id)) throw notFound({ id: identifier.id, pointer });
  return identifier;
};

// People and tags are never written by operations, so the store is the
// reference; comments are, so an operation checks them against the draft
// (which holds comments added, and lacks comments removed, earlier in the request).
const requireAuthor = <I extends { readonly id: string }>(identifier: I, pointer: string): I =>
  requireHeld(store.people, (fields) => new PersonNotFound(fields), identifier, pointer);

const requireTags = <I extends { readonly id: string }>(
  identifiers: ReadonlyArray<I>,
  pointer: string,
): Array<I> =>
  identifiers.map((identifier, index) =>
    requireHeld(store.tags, (fields) => new TagNotFound(fields), identifier, `${pointer}/${index}`),
  );

/**
 * Applies one operation to the draft, returning its result entry.
 *
 * Pattern-matches over the operation union with Effect's `Match` module: the
 * curried `Atomic.targetsRelationship` / `Atomic.targetsResource` guards
 * narrow each case to fully typed `data` / `ref`.
 *
 * Failures throw; the handler converts them into typed `OperationFailed`
 * errors carrying the index of the operation that failed, except the
 * `LinkageNotFound` 404s, which it passes through. `at` is the operation's
 * pointer (`Atomic.operationPointer`), for locating linkage inside it.
 */
const applyOperation = (
  draft: Draft,
  lids: Lid.LidMap,
  operation: AtomicOperation,
  at: string,
): ResultEntry =>
  Match.value(operation).pipe(
    // --- relationship operations (refs carrying a `relationship` member) ----
    // replace an article's author (`one`: the new linkage is never null)
    Match.when(Atomic.targetsRelationship(Article, "author"), (op) => {
      const article = getArticle(draft, lids, op.ref);
      MutableHashMap.set(
        draft.articles,
        article.id,
        Article.make({
          ...article,
          relationships: {
            ...relationshipsOf(article),
            author: {
              data: requireAuthor(lids.identifier(Person, op.data), `${at}/data`),
            },
          },
        }),
      );
      return Atomic.emptyResult;
    }),
    // add to / replace / remove from an article's tags (`many`: inline linkage).
    // A `remove` naming a tag that does not exist succeeds: that tag is
    // already missing from the relationship (JSON:API §Updating To-Many
    // Relationships), so only `add` and `update` check their targets.
    Match.when(Atomic.targetsRelationship(Article, "tags"), (op) => {
      const article = getArticle(draft, lids, op.ref);
      const named = op.data.map((ref) => lids.identifier(Tag, ref));
      const refs = op.op === "remove" ? named : requireTags(named, `${at}/data`);
      const current = article.relationships?.tags.data ?? [];
      const next =
        op.op === "add"
          ? [...current, ...refs]
          : op.op === "remove"
            ? current.filter((existing) => !refs.some((removed) => removed.id === existing.id))
            : refs;
      MutableHashMap.set(
        draft.articles,
        article.id,
        Article.make({
          ...article,
          relationships: { ...relationshipsOf(article), tags: { data: next } },
        }),
      );
      return Atomic.emptyResult;
    }),
    // add to / replace / remove from an article's comments (`paginated`: the
    // linkage lives in the relationship index, not inline on the article).
    // As for tags, a `remove` naming a comment that does not exist succeeds.
    Match.when(Atomic.targetsRelationship(Article, "comments"), (op) => {
      const article = getArticle(draft, lids, op.ref);
      const ids: ReadonlyArray<string> = op.data.map((ref, index) => {
        const identifier = lids.identifier(Comment, ref);
        return op.op === "remove"
          ? identifier.id
          : requireHeld(
              draft.comments,
              (fields) => new CommentNotFound(fields),
              identifier,
              `${at}/data/${index}`,
            ).id;
      });
      const current =
        Option.getOrUndefined(MutableHashMap.get(draft.articleComments, article.id)) ?? [];
      const next =
        op.op === "add"
          ? [...current, ...ids.filter((id) => !current.includes(id))]
          : op.op === "remove"
            ? current.filter((id) => !ids.includes(id))
            : [...ids];
      MutableHashMap.set(draft.articleComments, article.id, next);
      return Atomic.emptyResult;
    }),
    // replace a comment's author (`one`)
    Match.when(Atomic.targetsRelationship(Comment, "author"), (op) => {
      const comment = getComment(draft, lids, op.ref);
      MutableHashMap.set(
        draft.comments,
        comment.id,
        Comment.make({
          ...comment,
          relationships: {
            author: {
              data: requireAuthor(lids.identifier(Person, op.data), `${at}/data`),
            },
          },
        }),
      );
      return Atomic.emptyResult;
    }),
    // --- resource operations -------------------------------------------------
    Match.when(Atomic.targetsResource(Article), (op) =>
      Match.value(op).pipe(
        Match.when({ op: "add" }, (add) => {
          const id = Article.Id.make(freshId());
          const resolved = lids.resolveLinkage(Article, add.data.relationships);
          const article = Article.make({
            id,
            attributes: add.data.attributes,
            relationships: {
              // `author` is required (`one`), so the operation always carries it
              author: {
                data: requireAuthor(
                  lids.identifier(Person, add.data.relationships.author.data),
                  `${at}${Document.pointer.relationship("author")}/data`,
                ),
              },
              tags: {
                data: requireTags(
                  resolved.tags?.data ?? [],
                  `${at}${Document.pointer.relationship("tags")}/data`,
                ),
              },
              // `comments` is paginated: new articles start with an empty collection
              comments: Handlers.paginatedRelationship("articles", id, "comments"),
            },
          });
          MutableHashMap.set(draft.articles, article.id, article);
          MutableHashMap.set(draft.articleComments, article.id, []);
          if (add.data.lid !== undefined) lids.assign(add.data.lid, article.id);
          return { data: article };
        }),
        Match.when({ op: "update" }, (update) => {
          const article = getArticle(draft, lids, update.ref ?? update.data);
          const resolved = lids.resolveLinkage(Article, update.data.relationships);
          if (resolved.author !== undefined) {
            requireAuthor(
              resolved.author.data,
              `${at}${Document.pointer.relationship("author")}/data`,
            );
          }
          if (resolved.tags !== undefined) {
            requireTags(resolved.tags.data, `${at}${Document.pointer.relationship("tags")}/data`);
          }
          const updated = Article.make({
            ...article,
            attributes: patchAttributes(article.attributes, update.data.attributes),
            relationships: { ...relationshipsOf(article), ...resolved },
          });
          MutableHashMap.set(draft.articles, updated.id, updated);
          return { data: updated };
        }),
        Match.when({ op: "remove" }, (remove) => {
          const article = getArticle(draft, lids, remove.ref);
          MutableHashMap.remove(draft.articles, article.id);
          MutableHashMap.remove(draft.articleComments, article.id);
          return Atomic.emptyResult;
        }),
        Match.exhaustive,
      ),
    ),
    Match.when(Atomic.targetsResource(Comment), (op) =>
      Match.value(op).pipe(
        Match.when({ op: "add" }, (add) => {
          const comment = Comment.make({
            id: Comment.Id.make(freshId()),
            attributes: add.data.attributes,
            relationships: {
              // `author` is required (`one`)
              author: {
                data: requireAuthor(
                  lids.identifier(Person, add.data.relationships.author.data),
                  `${at}${Document.pointer.relationship("author")}/data`,
                ),
              },
            },
          });
          MutableHashMap.set(draft.comments, comment.id, comment);
          if (add.data.lid !== undefined) lids.assign(add.data.lid, comment.id);
          return { data: comment };
        }),
        Match.when({ op: "update" }, (update) => {
          const comment = getComment(draft, lids, update.ref ?? update.data);
          const resolved = lids.resolveLinkage(Comment, update.data.relationships);
          if (resolved.author !== undefined) {
            requireAuthor(
              resolved.author.data,
              `${at}${Document.pointer.relationship("author")}/data`,
            );
          }
          const updated = Comment.make({
            ...comment,
            attributes: patchAttributes(comment.attributes, update.data.attributes),
            relationships: { ...relationshipsOf(comment), ...resolved },
          });
          MutableHashMap.set(draft.comments, updated.id, updated);
          return { data: updated };
        }),
        Match.when({ op: "remove" }, (remove) => {
          const comment = getComment(draft, lids, remove.ref);
          MutableHashMap.remove(draft.comments, comment.id);
          // unlink it from any article's paginated comments relationship
          Arr.forEach(draft.articleComments, ([articleId, ids]) => {
            MutableHashMap.set(
              draft.articleComments,
              articleId,
              ids.filter((id) => id !== comment.id),
            );
          });
          return Atomic.emptyResult;
        }),
        Match.exhaustive,
      ),
    ),
    Match.exhaustive,
  );

export const OperationsLive = HttpApiBuilder.group(Api, "operations", (handlers) =>
  handlers.handle("operations", ({ payload }) =>
    Effect.gen(function* () {
      const draft: Draft = {
        articles: MutableHashMap.fromIterable(store.articles),
        comments: MutableHashMap.fromIterable(store.comments),
        articleComments: MutableHashMap.fromIterable(
          [...store.articleComments].map(([articleId, ids]) => [articleId, [...ids]]),
        ),
      };
      const lids = Lid.make();

      const entries: ReadonlyArray<ResultEntry> = yield* Effect.forEach(
        payload["atomic:operations"],
        (operation, index) =>
          Effect.try({
            try: () => applyOperation(draft, lids, operation, Atomic.operationPointer(index)),
            catch: (error) =>
              isLinkageNotFound(error)
                ? error
                : new OperationFailed({
                    operation: index,
                    reason: P.isError(error) ? error.message : String(error),
                  }),
          }),
        { concurrency: 1 },
      );

      // every operation succeeded — commit the draft
      store.articles = draft.articles;
      store.comments = draft.comments;
      store.articleComments = draft.articleComments;
      return Atomic.results(entries);
    }),
  ),
);

/**
 * Everything needed to serve the blog: the handlers plus the JSON:API
 * protocol middleware (content negotiation + spec-compliant 400s).
 *
 * The api supports the atomic operations extension, so the middleware is
 * configured to accept its media type
 * (`application/vnd.api+json;ext="https://jsonapi.org/ext/atomic"`).
 *
 * The middleware is provided *into* the handler groups (not merged alongside
 * them) so that every endpoint's middleware requirement is satisfied.
 */
export const BlogLive = Layer.mergeAll(ArticlesLive, SearchLive, OperationsLive).pipe(
  Layer.provideMerge(Middleware.layerWith({ extensions: [Atomic.EXTENSION_URI] })),
);
