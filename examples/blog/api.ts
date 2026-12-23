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
  ExportJobNotFound,
  ExportNotFound,
  PersonNotFound,
  TagNotFound,
  TitleTaken,
} from "./errors.js";
import { Article, Comment, Export, ExportJob, Person } from "./resources.js";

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
    error: [ArticleNotFound],
  }),
  // GET /articles?sort=-createdAt&page[offset]=0&page[limit]=10&filter[author]=9
  Endpoint.list(Article, {
    include: true,
    sort: ["createdAt", "title"],
    page: Pages,
    filter: { author: Schema.optionalKey(Schema.String) },
    meta: PageMeta,
  }),
  // POST /articles (author is required)
  Endpoint.create(Article, {
    error: [TitleTaken, PersonNotFound, TagNotFound],
  }),
  // PATCH /articles/:id (partial attributes)
  Endpoint.update(Article, {
    error: [ArticleNotFound, PersonNotFound, TagNotFound],
  }),
  // DELETE /articles/:id → 204
  Endpoint.delete(Article, {
    error: [ArticleNotFound],
  }),
  // --- Related resource endpoints --------------------------------------------
  // GET /articles/:id/author — the article's author, as a full resource
  Endpoint.related(Article, "author", {
    error: [ArticleNotFound],
  }),
  // GET /articles/:id/comments?page[offset]=0&page[limit]=10&include=author —
  // the paginated comment collection that `relationships.comments.links.related`
  // points at
  Endpoint.related(Article, "comments", {
    include: true,
    page: Pages,
    meta: PageMeta,
    error: [ArticleNotFound],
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
    error: [ArticleNotFound],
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
    error: [ArticleNotFound],
  }),
  // PATCH /articles/:id/relationships/author — replace the author (never null: `one`)
  Endpoint.updateRelationship(Article, "author", {
    error: [ArticleNotFound, PersonNotFound],
  }),
  // PATCH / POST / DELETE /articles/:id/relationships/tags — replace, add to
  // and remove from the tags
  Endpoint.updateRelationship(Article, "tags", {
    error: [ArticleNotFound, TagNotFound],
  }),
  Endpoint.addRelationship(Article, "tags", {
    error: [ArticleNotFound, TagNotFound],
  }),
  Endpoint.removeRelationship(Article, "tags", {
    error: [ArticleNotFound],
  }),
  // POST /articles/:id/relationships/comments — attach existing comments
  Endpoint.addRelationship(Article, "comments", {
    error: [ArticleNotFound, CommentNotFound],
  }),
  // DELETE /articles/:id/relationships/comments — detach comments → 204
  Endpoint.removeRelationship(Article, "comments", {
    error: [ArticleNotFound],
  }),
);

export const comments = Group.make(
  Comment,
  // GET /comments/:id
  Endpoint.get(Comment, { error: [CommentNotFound] }),
  // POST /comments, PATCH /comments/:id, DELETE /comments/:id
  Endpoint.create(Comment, { error: [PersonNotFound] }),
  Endpoint.update(Comment, { error: [CommentNotFound, PersonNotFound] }),
  Endpoint.delete(Comment, { error: [CommentNotFound] }),
  // PATCH /comments/:id/relationships/author
  Endpoint.updateRelationship(Comment, "author", {
    error: [CommentNotFound, PersonNotFound],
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
    identifier: "search",
    path: "/search",
    meta: PageMeta,
  }),
);

/**
 * Exports, which are created asynchronously
 * (https://jsonapi.org/recommendations/#asynchronous-processing): the `POST`
 * answers 202 with a job, and the job's own endpoint answers 303 to the
 * finished export.
 */
export const exports = Group.make(
  Export,
  // POST /exports → 202, Content-Location: /export-jobs/:id
  Endpoint.create(Export, { async: ExportJob }),
  // GET /exports/:id
  Endpoint.get(Export, { error: [ExportNotFound] }),
);

export const exportJobs = Group.make(
  ExportJob,
  // GET /export-jobs/:id → 200 while it runs, then 303 to /exports/:id
  Endpoint.get(ExportJob, { completion: Export, error: [ExportJobNotFound] }),
);

/**
 * The atomic operations endpoint (https://jsonapi.org/ext/atomic/): one
 * request carrying an ordered list of operations on articles and comments,
 * including lid-based references between them, processed all-or-nothing.
 * `Group.operations` derives it from the write endpoints above, one
 * operation for each, with their errors: a new write endpoint is an
 * operation too, unless it says `atomic: false`.
 */
export const operations = Group.operations([articles, comments]);

export const Api = HttpApi.make("blog")
  .add(articles)
  .add(comments)
  .add(search)
  .add(exports)
  .add(exportJobs)
  .add(operations);
