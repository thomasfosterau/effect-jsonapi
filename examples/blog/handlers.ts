/**
 * The blog's handlers, backed by an in-memory store.
 *
 * The articles and comments groups have no hand-written handlers: each
 * implements a `ResourceService` over the store, and `ResourceService.layer`
 * serves every endpoint of the group from it, resolving `?include=` through
 * the store's loaders, projecting `?fields[TYPE]=`, paging through the
 * `Pages` strategy and stamping `jsonapi: Document.v1_1` on each document.
 * The atomic operations endpoint is served from the same two services by
 * `ResourceService.operationsLayer`: every write is implemented once, and
 * each REST write endpoint is the single-operation case of it. The search
 * group is a vanilla `HttpApiBuilder.group` implementation: it receives
 * fully-decoded, typed requests and returns document values
 * (`Handlers.collection`), validated against the endpoint's schema on the
 * way out.
 */
import * as Record from "effect/Record";
import * as MutableHashSet from "effect/MutableHashSet";
import * as MutableHashMap from "effect/MutableHashMap";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Array from "effect/Array";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { HttpApiBuilder } from "effect/http-api";
import {
  Atomic,
  Document,
  Handlers,
  Middleware,
  Query,
  ResourceService,
} from "@thomasfosterau/effect-jsonapi";
import { Api, SearchQuery } from "./api.js";
import {
  ArticleNotFound,
  CommentNotFound,
  ExportJobNotFound,
  ExportNotFound,
  PersonNotFound,
  TagNotFound,
  TitleTaken,
} from "./errors.js";
import { Article, Comment, Export, ExportJob, Person, Tag } from "./resources.js";

const at = (input: string | number): Date => DateTime.toDateUtc(DateTime.makeUnsafe(input));

/**
 * Drops every `undefined` member of a payload's `attributes`. In-process — and
 * over codec transports that preserve it — an explicit `undefined` is accepted
 * for an optional attribute, but the resource's own schema takes the key
 * absent, and under `exactOptionalPropertyTypes` the two spell differently.
 */
function definedAttributes<A extends Record<string, unknown>>(
  attributes: A,
): { readonly [K in keyof A]: Exclude<A[K], undefined> };
// Erased: the overload names the members the filter keeps.
function definedAttributes<V>(
  attributes: Record.ReadonlyRecord<string, V>,
): Record.ReadonlyRecord<string, Exclude<V, undefined>> {
  return Record.filter(attributes, Predicate.isNotUndefined);
}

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

export const sampleExport: Export = Export.make({
  id: Export.Id.make("1"),
  attributes: { format: "json", content: "[]" },
});

/** A job that is done: its export has the same id. */
export const sampleExportJob: ExportJob = ExportJob.make({
  id: ExportJob.Id.make("1"),
  attributes: {
    status: "succeeded",
    createdAt: DateTime.makeUnsafe(0),
    finishedAt: DateTime.makeUnsafe(1000),
  },
});

const store = {
  exports: MutableHashMap.fromIterable<string, Export>([[sampleExport.id, sampleExport]]),
  exportJobs: MutableHashMap.fromIterable<string, ExportJob>([
    [sampleExportJob.id, sampleExportJob],
  ]),
  articles: MutableHashMap.fromIterable<string, Article>([[sampleArticle.id, sampleArticle]]),
  people: MutableHashMap.fromIterable<string, Person>([[sampleAuthor.id, sampleAuthor]]),
  tags: MutableHashMap.fromIterable<string, Tag>([[sampleTag.id, sampleTag]]),
  comments: MutableHashMap.fromIterable<string, Comment>(
    sampleComments.map((comment) => [comment.id, comment]),
  ),
  // The paginated comments relationship is backed by its own index, not by
  // inline linkage on the article.
  articleComments: MutableHashMap.fromIterable<string, Array<string>>([
    [sampleArticle.id, sampleComments.map((sampleComment) => sampleComment.id)],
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

const loadComment = (id: string): Effect.Effect<Comment, CommentNotFound> => {
  const comment = Option.getOrUndefined(MutableHashMap.get(store.comments, id));
  return comment === undefined ? Effect.fail(new CommentNotFound({ id })) : Effect.succeed(comment);
};

// Ids the store assigns to created articles and comments.
let lastId = 100;
const freshId = (): string => `${++lastId}`;

/**
 * Runs `effect` as one unit: the store is restored if it fails, so a failed
 * atomic operations request leaves nothing applied, per the extension. An
 * SQL store passes `sql.withTransaction` instead.
 */
const transaction = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.suspend(() => {
    const articles = MutableHashMap.fromIterable(store.articles);
    const comments = MutableHashMap.fromIterable(store.comments);
    const articleComments = MutableHashMap.fromIterable<string, Array<string>>(
      Array.map(Array.fromIterable(store.articleComments), ([id, ids]) => [id, [...ids]]),
    );
    return Effect.onError(effect, () =>
      Effect.sync(() => {
        store.articles = articles;
        store.comments = comments;
        store.articleComments = articleComments;
      }),
    );
  });

/**
 * The 404 for a write whose linkage names a resource the store does not hold
 * (JSON:API §Creating Resources, §Updating Relationships), rather than
 * linking it. `pointer` locates the identifier in the request document, inside
 * `atomic:operations` for an operation. Articles are never linked, so only
 * people, tags and comments reach it.
 */
const missingTarget = (
  identifier: { readonly type: string; readonly id: string },
  pointer: string,
): PersonNotFound | TagNotFound | CommentNotFound =>
  Match.value(identifier.type).pipe(
    Match.when("tags", () => new TagNotFound({ id: identifier.id, pointer })),
    Match.when("comments", () => new CommentNotFound({ id: identifier.id, pointer })),
    Match.orElse(() => new PersonNotFound({ id: identifier.id, pointer })),
  );

// `{ [key]: value }` when `value` is defined, and no member at all when it is
// `undefined`: spread it to leave an absent option out, as
// `exactOptionalPropertyTypes` requires (the helper the migration guide
// gives the apps to copy).
type DefinedMember<K extends string, A> = { readonly [Prop in K]?: Exclude<A, undefined> };
const definedMember = <const K extends string, A>(key: K, value: A): DefinedMember<K, A> => {
  const member: { [Prop in K]?: Exclude<A, undefined> } = {};
  if (Predicate.isNotUndefined(value)) member[key] = value;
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
    Array.forEach(article.relationships?.tags.data ?? [], (identifier) => {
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
    Effect.sync(() => Array.getSomes(ids.map((id) => MutableHashMap.get(map(), id))));

// The window of the offset page the `Pages` strategy resolved, over `total`
// items: from `offset`, `limit` items, or every remaining one.
const windowOf = (query: ResourceService.ListQuery, total: number) => {
  const page = query.pagination;
  const offset =
    Predicate.hasProperty(page, "offset") && Predicate.isNumber(page.offset) ? page.offset : 0;
  const limit =
    Predicate.hasProperty(page, "limit") && Option.isOption(page.limit)
      ? Option.filter(page.limit, Predicate.isNumber)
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

// The list endpoint declares only article attributes sortable.
const isArticleAttribute = (field: string): field is keyof Article["attributes"] =>
  Array.some(Record.keys(Article.fields.attributes.fields), (key) => key === field);

const articles: ResourceService.Service<typeof Article, ArticleNotFound | TitleTaken> = {
  find: (id) => loadArticle(id),
  findMany: (ids) => loader(() => store.articles)(ids),
  // filter[author]=<person id>, sort=-createdAt,title, page[offset]/page[limit]
  list: (query) =>
    Effect.sync(() => {
      const author = query.filter?.["author"];
      const filtered = Array.fromIterable(MutableHashMap.values(store.articles)).filter(
        (article) =>
          Predicate.isUndefined(author) || article.relationships?.author.data.id === author,
      );
      const sorted = Array.reduce((query.sort ?? []).toReversed(), filtered, (rows, term) => {
        const field = term.field;
        if (!isArticleAttribute(field)) return rows;
        const ascending = Order.make<Article>((first, second) => {
          const left = first.attributes[field] ?? "";
          const right = second.attributes[field] ?? "";
          return left < right ? -1 : left > right ? 1 : 0;
        });
        return Array.sort(rows, term.direction === "desc" ? Order.flip(ascending) : ascending);
      });
      const { offset, end } = windowOf(query, sorted.length);
      return { items: sorted.slice(offset, end), total: sorted.length };
    }),
  create: (data) => {
    const title = data.attributes.title;
    if (
      Array.some(
        Array.fromIterable(MutableHashMap.values(store.articles)),
        (existing) => existing.attributes.title === title,
      )
    ) {
      return Effect.fail(new TitleTaken({ title }));
    }
    const id = Article.Id.make(freshId());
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
  // PATCH /articles/:id/relationships/author and …/tags. The layer has
  // already answered 404 for a person or tag the store does not hold.
  setRelationship: (id, name, data) =>
    Effect.map(loadArticle(id), (article) => {
      const relationships = relationshipsOf(article);
      MutableHashMap.set(
        store.articles,
        article.id,
        Article.make({
          ...article,
          relationships:
            name === "author" && Predicate.isNotNull(data) && "id" in data
              ? { ...relationships, author: { data: Person.ref(Person.Id.make(data.id)) } }
              : {
                  ...relationships,
                  tags: {
                    data: Array.map(Array.ensure(data ?? []), (tag) =>
                      Tag.ref(Tag.Id.make(tag.id)),
                    ),
                  },
                },
        }),
      );
    }),
  // POST /articles/:id/relationships/tags and …/comments: an identifier
  // already present stays once.
  addToRelationship: (id, name, data) =>
    Effect.map(loadArticle(id), (article) =>
      linkTo(article, name, (current) =>
        Array.union(
          current,
          data.map((identifier) => identifier.id),
        ),
      ),
    ),
  // DELETE /articles/:id/relationships/tags and …/comments: an identifier not
  // present is already removed (JSON:API §Updating To-Many Relationships).
  removeFromRelationship: (id, name, data) =>
    Effect.map(loadArticle(id), (article) => {
      const remove = MutableHashSet.fromIterable<string>(data.map((identifier) => identifier.id));
      linkTo(article, name, (current) =>
        current.filter((linked) => !MutableHashSet.has(remove, linked)),
      );
    }),
};

// Rewrites an article's tags or comments, as ids: the tags inline on the
// article, the paginated comments in their own index.
const linkTo = (
  article: Article,
  name: string,
  next: (current: ReadonlyArray<string>) => ReadonlyArray<string>,
): void => {
  if (name === "comments") {
    const current = Option.getOrElse(
      MutableHashMap.get(store.articleComments, article.id),
      () => [],
    );
    MutableHashMap.set(store.articleComments, article.id, [...next(current)]);
    return;
  }
  const relationships = relationshipsOf(article);
  const tags = next(relationships.tags.data.map((tag) => tag.id));
  MutableHashMap.set(
    store.articles,
    article.id,
    Article.make({
      ...article,
      relationships: {
        ...relationships,
        tags: { data: tags.map((tag) => Tag.ref(Tag.Id.make(tag))) },
      },
    }),
  );
};

export const ArticlesLive = ResourceService.layer(Api, "articles", Article, articles, {
  include: {
    people: loader(() => store.people),
    tags: loader(() => store.tags),
    comments: loader(() => store.comments),
  },
  missingTarget,
  jsonapi: Document.v1_1,
});

// ---------------------------------------------------------------------------
// The comments service
// ---------------------------------------------------------------------------

const comments: ResourceService.Service<typeof Comment, CommentNotFound> = {
  find: (id) => loadComment(id),
  findMany: (ids) => loader(() => store.comments)(ids),
  create: (data) =>
    Effect.sync(() => {
      const comment = Comment.make({
        id: Comment.Id.make(freshId()),
        attributes: data.attributes,
        relationships: { author: data.relationships.author },
      });
      MutableHashMap.set(store.comments, comment.id, comment);
      return comment;
    }),
  update: (id, data) =>
    Effect.map(loadComment(id), (comment) => {
      const updated = Comment.make({
        ...comment,
        attributes: patchAttributes(comment.attributes, data.attributes),
        relationships: { author: data.relationships?.author ?? relationshipsOf(comment).author },
      });
      MutableHashMap.set(store.comments, updated.id, updated);
      return updated;
    }),
  // A removed comment leaves every article's comments too.
  delete: (id) =>
    Effect.map(loadComment(id), (comment) => {
      MutableHashMap.remove(store.comments, comment.id);
      Array.forEach(Array.fromIterable(store.articleComments), ([articleId, ids]) => {
        MutableHashMap.set(
          store.articleComments,
          articleId,
          ids.filter((linked) => linked !== comment.id),
        );
      });
    }),
  // PATCH /comments/:id/relationships/author (`one`: never null)
  setRelationship: (id, _, data) =>
    Effect.map(loadComment(id), (comment) => {
      if (Predicate.isNull(data) || !("id" in data)) return;
      MutableHashMap.set(
        store.comments,
        comment.id,
        Comment.make({
          ...comment,
          relationships: { author: { data: Person.ref(Person.Id.make(data.id)) } },
        }),
      );
    }),
};

export const CommentsLive = ResourceService.layer(Api, "comments", Comment, comments, {
  include: { people: loader(() => store.people) },
  // A comment links only its author.
  missingTarget: (identifier, pointer) => new PersonNotFound({ id: identifier.id, pointer }),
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
    const filterQ = query.filter?.q ?? "";

    // search across both resource types; results stay discriminated by `type`
    const articles = Array.fromIterable(MutableHashMap.values(store.articles)).filter((article) =>
      matches([article.attributes.title, article.attributes.body], filterQ),
    );
    const people = Array.fromIterable(MutableHashMap.values(store.people)).filter((person) =>
      matches([person.attributes.firstName, person.attributes.lastName], filterQ),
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
// Exports: work that outlives the request
// ---------------------------------------------------------------------------

/** How long an export takes to write here. */
const EXPORT_TIME = Duration.seconds(3);

const setStatus = (job: ExportJob, attributes: Partial<ExportJob["attributes"]>) =>
  Effect.sync(() => {
    const updated = ExportJob.make({
      ...job,
      attributes: { ...job.attributes, ...definedAttributes(attributes) },
    });
    MutableHashMap.set(store.exportJobs, job.id, updated);
  });

const csvField = (field: string) => `"${field.replaceAll('"', '""')}"`;

const written = (format: Export["attributes"]["format"]) => {
  const titles = Array.map(
    Array.fromIterable(MutableHashMap.values(store.articles)),
    ({ attributes }) => attributes.title,
  );
  return format === "csv"
    ? Effect.succeed(["title", ...titles.map(csvField)].join("\r\n"))
    : Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)))(titles);
};

// The work itself. An app would give it to a queue or a workflow engine: this
// fiber, and the job it is writing, are lost with the process.
const runExport = Effect.fnUntraced(function* (
  job: ExportJob,
  format: Export["attributes"]["format"],
) {
  yield* setStatus(job, { status: "running" });
  yield* Effect.sleep(EXPORT_TIME);
  const content = yield* written(format);
  const id = Export.Id.make(job.id);
  MutableHashMap.set(store.exports, id, Export.make({ id, attributes: { format, content } }));
  yield* setStatus(job, { status: "succeeded", finishedAt: yield* DateTime.now });
});

export const ExportsLive = HttpApiBuilder.group(
  Api,
  "exports",
  Effect.fnUntraced(function* (handlers) {
    // The layer's scope, so the work outlives the request that asked for it.
    const scope = yield* Effect.scope;

    return handlers
      .handle(
        "create",
        Effect.fnUntraced(function* ({ payload }) {
          const job = ExportJob.make({
            id: ExportJob.Id.make(freshId()),
            attributes: { status: "pending", createdAt: yield* DateTime.now },
          });
          MutableHashMap.set(store.exportJobs, job.id, job);
          yield* runExport(job, payload.data.attributes.format).pipe(
            Effect.onError(() => setStatus(job, { status: "failed" })),
            Effect.forkIn(scope),
          );

          return Handlers.accepted(job, { retryAfter: EXPORT_TIME, jsonapi: Document.v1_1 });
        }),
      )
      .handle("get", ({ params: { id } }) =>
        Option.match(MutableHashMap.get(store.exports, id), {
          onNone: () => Effect.fail(new ExportNotFound({ id })),
          onSome: (found) => Effect.succeed(Handlers.data(found, { jsonapi: Document.v1_1 })),
        }),
      );
  }),
);

export const ExportJobsLive = HttpApiBuilder.group(Api, "export-jobs", (handlers) =>
  handlers.handle("get", ({ params: { id } }) =>
    Option.match(MutableHashMap.get(store.exportJobs, id), {
      onNone: () => Effect.fail(new ExportJobNotFound({ id })),
      onSome: (job) =>
        Effect.succeed(
          job.attributes.status === "succeeded"
            ? Handlers.completed(Export, job.id)
            : Handlers.pending(job, { retryAfter: "1 second", jsonapi: Document.v1_1 }),
        ),
    }),
  ),
);

// ---------------------------------------------------------------------------
// Atomic operations: the same services, all-or-nothing
// ---------------------------------------------------------------------------
//
// Each operation runs through the service member its REST endpoint calls,
// resolving lids assigned by earlier operations; `transaction` restores the
// store when one fails, and `missingTarget` answers 404 at the identifier's
// pointer inside `atomic:operations`.

export const OperationsLive = ResourceService.operationsLayer(
  Api,
  "operations",
  [ResourceService.writes(Article, articles), ResourceService.writes(Comment, comments)],
  {
    include: { people: loader(() => store.people), tags: loader(() => store.tags) },
    missingTarget,
    transaction,
  },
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
export const BlogLive = Layer.mergeAll(
  ArticlesLive,
  CommentsLive,
  SearchLive,
  ExportsLive,
  ExportJobsLive,
  OperationsLive,
).pipe(Layer.provideMerge(Middleware.layerWith({ extensions: [Atomic.EXTENSION_URI] })));
