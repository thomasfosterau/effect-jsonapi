/**
 * The blog's HTTP API: JSON:API endpoints with conventional paths, typed
 * query parameters and JSON:API error documents — composed into a vanilla
 * `HttpApi`.
 */
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpApi } from "effect/http-api";
import { Endpoint, Group, Pagination, Query } from "@thomasfosterau/effect-jsonapi";
import {
  ArticleNotFound,
  CommentNotFound,
  OperationFailed,
  PersonNotFound,
  TagNotFound,
  TitleTaken,
} from "./errors.js";
import { Article, Comment, Person } from "./resources.js";

/**
 * Typed collection meta carried by list responses.
 */
export const PageMeta = Schema.Struct({
  total: Schema.Int,
});

/**
 * The decoded type of the typed collection {@link PageMeta}.
 */
export type PageMeta = typeof PageMeta.Type;

/**
 * Offset/limit pagination capped at 100 rows — a shared DoS guard — as a
 * `Pagination` strategy. Defined once and reused, it keeps the cap and the
 * `page[offset]` / `page[limit]` keys consistent across every paginated
 * article endpoint. `ResourceService.layer` resolves each request's page
 * through it for the service, and writes the pagination links and
 * `meta.total` from what the service served.
 */
export const Pages = Pagination.make({
  ...Pagination.offset({ maxLimit: 100 }),
  meta: (_, served) => Option.some({ total: served.total }),
});

const searchResources = [Article, Person] as const;
const searchQueryOptions = {
  filter: { q: Schema.String },
  include: true,
  fields: true,
  page: Query.Page.offset({ maxLimit: 100 }),
} as const;
/**
 * The query `GET /search` decodes, shared with its hand-written handler,
 * which spells the pagination links from it: `next` is then the same
 * `filter` / `include` / `fields` on the next page.
 */
export const SearchQuery = Query.schema(searchResources, searchQueryOptions);

export const articles = Group.make(
  Article,
  // GET /articles/:id?include=author,tags&fields[articles]=title
  Endpoint.get(Article, {
    include: true,
    fields: true,
    errors: [ArticleNotFound],
  }),
  // GET /articles?sort=-createdAt&page[offset]=0&page[limit]=10&filter[author]=9
  Endpoint.list(Article, {
    include: true,
    sort: ["createdAt", "title"],
    page: Pages,
    filter: { author: Schema.optionalKey(Schema.String) },
    meta: PageMeta,
  }),
  // POST /articles (payload may carry a client-generated lid; author is required)
  Endpoint.create(Article, {
    errors: [TitleTaken],
  }),
  // PATCH /articles/:id (partial attributes)
  Endpoint.update(Article, {
    errors: [ArticleNotFound],
  }),
  // DELETE /articles/:id → 204
  Endpoint.delete(Article, {
    errors: [ArticleNotFound],
  }),
  // --- Related resource endpoints --------------------------------------------
  // GET /articles/:id/author — the article's author, as a full resource
  Endpoint.related(Article, "author", {
    errors: [ArticleNotFound],
  }),
  // GET /articles/:id/comments?page[offset]=0&page[limit]=10&include=author —
  // the paginated comment collection that `relationships.comments.links.related`
  // points at
  Endpoint.related(Article, "comments", {
    include: true,
    page: Pages,
    meta: PageMeta,
    errors: [ArticleNotFound],
  }),
  // --- Relationship (linkage) endpoints ---------------------------------------
  // GET /articles/:id/relationships/comments?include=comments.author — comment
  // identifiers, paginated, and (with `?include=`) the comments on the page and
  // their authors: the spec's own example. `comments` is paginated, so it is
  // no include path of the article, but on its own relationship endpoint its
  // name and the paths rooted at it are legal.
  Endpoint.getRelationship(Article, "comments", {
    page: Pages,
    include: true,
    errors: [ArticleNotFound],
  }),
  // GET /articles/:id/relationships/tags?include=tags&fields[tags]=name — a
  // compound relationship document: the tag identifiers as `data`, the tags
  // themselves in `included`. Include paths are the article's, rooted at
  // `tags`. `fields` declares `fields[tags]` alone — the one type
  // those paths reach — and narrows only the `included` tags: the
  // identifiers have no fields to project.
  Endpoint.getRelationship(Article, "tags", {
    include: true,
    fields: true,
    errors: [ArticleNotFound],
  }),
  // PATCH /articles/:id/relationships/author — replace the author (never null: `one`)
  Endpoint.updateRelationship(Article, "author", {
    errors: [ArticleNotFound, PersonNotFound],
  }),
  // POST /articles/:id/relationships/comments — attach existing comments
  Endpoint.addRelationship(Article, "comments", {
    errors: [ArticleNotFound, CommentNotFound],
  }),
  // DELETE /articles/:id/relationships/comments — detach comments → 204
  Endpoint.removeRelationship(Article, "comments", {
    errors: [ArticleNotFound],
  }),
);

/**
 * A heterogeneous search endpoint: results are a mixed collection of articles
 * and people, discriminated by their `type` tags.
 */
export const search = Group.make(
  "search",
  // GET /search?filter[q]=bikeshed&include=author&page[offset]=0&page[limit]=10
  Endpoint.collection(searchResources, {
    ...searchQueryOptions,
    name: "search",
    path: "/search",
    meta: PageMeta,
  }),
);

/**
 * An atomic operations endpoint (https://jsonapi.org/ext/atomic/): one request
 * carrying an ordered list of operations on articles and comments — including
 * lid-based references between them — processed all-or-nothing.
 */
export const operations = Group.make(
  "operations",
  // POST /operations with an atomic:operations document
  Endpoint.operations([Article, Comment], {
    errors: [OperationFailed, PersonNotFound, CommentNotFound, TagNotFound],
  }),
);

export const Api = HttpApi.make("blog").add(articles).add(search).add(operations);
