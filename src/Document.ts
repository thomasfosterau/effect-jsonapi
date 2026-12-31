/**
 * JSON:API (v1.1) document-level schemas.
 *
 * Models the spec's primitive members (links, meta, the `jsonapi` object,
 * error objects) and the mutually-exclusive top-level document shapes:
 * data documents, collection documents, error documents and meta documents.
 *
 * Spec invariants enforced here, by construction:
 *   - A document holds exactly one of `data` / `errors` / `meta` — the
 *     document constructors each produce only one of those shapes, so mixing
 *     is unrepresentable, and {@link Document} refuses a mixed one on decode.
 *   - `errors` is a non-empty array.
 *   - Per-context link member sets (resource / relationship / top-level) are
 *     closed to their spec-defined members.
 *
 * `meta` is free-form by spec, so it is *parameterized* (permissive default,
 * override per site) rather than hard-closed.
 *
 * @since 0.1.0
 */
import * as Array from "effect/Array";
import * as Record from "effect/Record";
import * as JsonPointer from "effect/JsonPointer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import type * as Types from "effect/Types";
import type * as Extension from "./Extension.js";
import { document, linkageDocument, named } from "./internal/components.js";

/**
 * An object type with no members: what a type parameter defaults to when the
 * fields or options it holds are left out. You'll see it in inferred types and
 * rarely need to write it.
 *
 * @since 0.34.0
 * @category type-level
 */
// A mapped type, not an interface: `Schema.Struct.Fields` has an index
// signature, which an interface is never assignable to.
export type NoMembers = { readonly [K in never]: K };

// ---------------------------------------------------------------------------
// Meta
// ---------------------------------------------------------------------------

/**
 * Free-form metadata: the one member set the spec genuinely leaves open.
 *
 * Used as the default wherever `meta` appears; pass a typed schema to any
 * constructor that accepts a `meta` option to tighten it.
 *
 * @since 0.1.0
 * @category schemas
 */
export const AnyMeta = Schema.Record(Schema.String, Schema.Unknown);

/**
 * The decoded type of an {@link AnyMeta} free-form metadata object.
 *
 * @since 0.18.0
 * @category models
 */
export type AnyMeta = typeof AnyMeta.Type;

// ---------------------------------------------------------------------------
// Links (JSON:API 1.1 link object + per-context member sets)
// ---------------------------------------------------------------------------

/**
 * A URI-reference, decoded to a richer type where possible.
 *
 * JSON:API links are URI-*references*: they may be absolute (`https://…`) or
 * relative (`/articles/1`). The WHATWG `URL` type can only represent an
 * absolute URL, so this codec decodes an *absolute* reference to a real `URL`
 * and leaves a *relative* reference as a `string` — its decoded type is
 * `URL | string`. Both encode back to the original string, so the wire format
 * is unchanged and relative links keep working.
 *
 * Use this anywhere the spec calls for a URI: link targets, `describedby`, and
 * the `jsonapi` object's `ext` / `profile` members.
 *
 * @since 0.6.0
 * @category schemas
 */
export const Url = Schema.Union([Schema.URLFromString, Schema.String]);

/**
 * The decoded type of a {@link Url}: an absolute `URL`, or a relative URI-reference `string`.
 *
 * @since 0.18.0
 * @category models
 */
export type Url = typeof Url.Type;

/**
 * A link object, per https://jsonapi.org/format/1.1/#document-links
 *
 * @since 0.1.0
 * @category schemas
 */
export const LinkObject = named(
  Schema.Struct({
    href: Url,
    rel: Schema.optionalKey(Schema.String),
    describedby: Schema.optionalKey(Url),
    title: Schema.optionalKey(Schema.String),
    type: Schema.optionalKey(Schema.String),
    hreflang: Schema.optionalKey(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
    meta: Schema.optionalKey(AnyMeta),
  }),
  Option.some("LinkObject"),
);

/**
 * The decoded type of a {@link LinkObject}.
 *
 * @since 0.18.0
 * @category models
 */
export type LinkObject = typeof LinkObject.Type;

/**
 * A link: either a {@link Url} (an absolute `URL` or a relative URI-reference
 * string) or a {@link LinkObject}.
 *
 * @since 0.1.0
 * @category schemas
 */
export const Link = Schema.Union([Url, LinkObject]).annotate({
  // Without it, the text would name the component: "Expected string | LinkObject".
  message: "Expected string | object",
});

/**
 * The decoded type of a {@link Link}.
 *
 * @since 0.15.0
 * @category models
 */
export type Link = typeof Link.Type;

/**
 * Extracts the wire string from a {@link Link}: a `string` passes through, a
 * `URL` becomes its `.href`, and a {@link LinkObject} recurses on its own
 * `href` member. An optional link (`resource.links?.self`) composes through
 * `Option`: `Option.map(Option.fromUndefinedOr(link), Document.href)`.
 *
 * The decoded type of any link is `string | URL | LinkObject` — every
 * resource derived from `Resource.make` inherits it — so code that only wants
 * the URI a link points at otherwise has to re-derive this narrowing itself.
 * `href` is that narrowing, done once.
 *
 * @example
 * ```ts
 * import { Document } from "@thomasfosterau/effect-jsonapi"
 * import * as Option from "effect/Option"
 *
 * Document.href("/articles/1") // "/articles/1"
 * Document.href(new URL("https://example.com/articles/1")) // "https://example.com/articles/1"
 * Document.href({ href: "https://example.com/articles/1" }) // "https://example.com/articles/1"
 * Option.map(Option.fromUndefinedOr(undefined), Document.href) // Option.none()
 * ```
 *
 * @since 0.15.0
 * @category accessors
 */
export function href(link: Link): string {
  if (Predicate.isString(link)) return link;
  if (link instanceof URL) return link.href;
  return href(link.href);
}

/**
 * A resource object's `links`: the spec standardises `self`. Other members
 * are stripped on decode; {@link ResourceLinksOpen} keeps them.
 *
 * @since 0.1.0
 * @category schemas
 */
export const ResourceLinks = Schema.Struct({
  self: Schema.optionalKey(Link),
});

/**
 * The decoded type of a resource object's {@link ResourceLinks}.
 *
 * @since 0.18.0
 * @category models
 */
export type ResourceLinks = typeof ResourceLinks.Type;

// Every member of a links object is a link or `null`: profiles and servers
// may add names beyond the ones the spec standardises.
const otherLinks = [Schema.Record(Schema.String, Schema.NullOr(Link))] as const;

/**
 * {@link ResourceLinks} that keeps every other member (each a link or
 * `null`), for reading a server that adds its own, such as a `describedby`.
 *
 * @since 0.23.0
 * @category schemas
 */
export const ResourceLinksOpen = Schema.StructWithRest(ResourceLinks, otherLinks);

/**
 * The decoded type of {@link ResourceLinksOpen}.
 *
 * @since 0.23.0
 * @category models
 */
export type ResourceLinksOpen = typeof ResourceLinksOpen.Type;

/**
 * A relationship object's `links`: the spec standardises `self` and `related`.
 * Other members are not admitted here; {@link RelationshipLinksOpen} keeps them.
 *
 * @since 0.1.0
 * @category schemas
 */
export const RelationshipLinks = Schema.Struct({
  self: Schema.optionalKey(Link),
  related: Schema.optionalKey(Link),
});

/**
 * The decoded type of a relationship object's {@link RelationshipLinks}.
 *
 * @since 0.18.0
 * @category models
 */
export type RelationshipLinks = typeof RelationshipLinks.Type;

/**
 * {@link RelationshipLinks} that also admits profile-defined members.
 *
 * @since 0.1.0
 * @category schemas
 */
export const RelationshipLinksOpen = Schema.StructWithRest(RelationshipLinks, otherLinks);

/**
 * The decoded type of {@link RelationshipLinksOpen}: relationship links plus profile-defined members.
 *
 * @since 0.18.0
 * @category models
 */
export type RelationshipLinksOpen = typeof RelationshipLinksOpen.Type;

/**
 * The `links` of a paginated relationship: `related` is *required* — it is the
 * only way to reach the relationship's data — and `self` (the relationship
 * endpoint) is optional.
 *
 * Used by `Relationship.paginated`, whose relationship objects carry no inline
 * `data`; the required `related` link satisfies the spec's "a relationship
 * object holds at least one of data / links / meta" invariant by construction.
 *
 * @since 0.1.0
 * @category schemas
 */
export const PaginatedRelationshipLinks = Schema.Struct({
  self: Schema.optionalKey(Link),
  related: Link,
});

/**
 * The decoded type of a paginated relationship's {@link PaginatedRelationshipLinks}.
 *
 * @since 0.18.0
 * @category models
 */
export type PaginatedRelationshipLinks = typeof PaginatedRelationshipLinks.Type;

/**
 * The `links` of a to-many relationship whose linkage is paged
 * (`Relationship.toMany(..., { paginationLinks: true })`): `self` and
 * `related`, plus the pagination members (each nullable, as at the top level),
 * which page the relationship's `data`.
 *
 * @see {@link https://jsonapi.org/format/1.1/#document-resource-object-relationships}
 *
 * @since 0.23.0
 * @category schemas
 */
export const RelationshipPaginationLinks = Schema.Struct({
  self: Schema.optionalKey(Link),
  related: Schema.optionalKey(Link),
  first: Schema.optionalKey(Schema.NullOr(Link)),
  last: Schema.optionalKey(Schema.NullOr(Link)),
  prev: Schema.optionalKey(Schema.NullOr(Link)),
  next: Schema.optionalKey(Schema.NullOr(Link)),
});

/**
 * The decoded type of {@link RelationshipPaginationLinks}.
 *
 * @since 0.23.0
 * @category models
 */
export type RelationshipPaginationLinks = typeof RelationshipPaginationLinks.Type;

/**
 * Top-level `links`: `self`/`related`/`describedby` plus the pagination
 * members (each nullable, per the spec). Other members are stripped on
 * decode; {@link TopLevelLinksOpen} keeps them.
 *
 * @since 0.1.0
 * @category schemas
 */
export const TopLevelLinks = Schema.Struct({
  self: Schema.optionalKey(Link),
  related: Schema.optionalKey(Link),
  describedby: Schema.optionalKey(Link),
  first: Schema.optionalKey(Schema.NullOr(Link)),
  last: Schema.optionalKey(Schema.NullOr(Link)),
  prev: Schema.optionalKey(Schema.NullOr(Link)),
  next: Schema.optionalKey(Schema.NullOr(Link)),
});

/**
 * The decoded type of a document's {@link TopLevelLinks}.
 *
 * @since 0.18.0
 * @category models
 */
export type TopLevelLinks = typeof TopLevelLinks.Type;

/**
 * {@link TopLevelLinks} that keeps every other member (each a link or
 * `null`), for reading a server that adds its own.
 *
 * @since 0.23.0
 * @category schemas
 */
export const TopLevelLinksOpen = Schema.StructWithRest(TopLevelLinks, otherLinks);

/**
 * The decoded type of {@link TopLevelLinksOpen}.
 *
 * @since 0.23.0
 * @category models
 */
export type TopLevelLinksOpen = typeof TopLevelLinksOpen.Type;

// ---------------------------------------------------------------------------
// jsonapi object
// ---------------------------------------------------------------------------

/**
 * The top-level `jsonapi` object: version, extensions, profiles. `version` is
 * any string, so a client keeps reading a server that has moved to a later
 * minor version; {@link v1_1} is the value a server emits.
 *
 * @since 0.1.0
 * @category schemas
 */
export const JsonApiObject = Schema.Struct({
  version: Schema.optionalKey(Schema.String),
  ext: Schema.optionalKey(Schema.Array(Url)),
  profile: Schema.optionalKey(Schema.Array(Url)),
  meta: Schema.optionalKey(AnyMeta),
});

/**
 * The decoded type of the top-level {@link JsonApiObject}.
 *
 * @since 0.18.0
 * @category models
 */
export type JsonApiObject = typeof JsonApiObject.Type;

/**
 * A ready-made `jsonapi` member value advertising JSON:API v1.1.
 *
 * @since 0.1.0
 * @category constants
 */
export const v1_1: JsonApiObject = { version: "1.1" };

// ---------------------------------------------------------------------------
// Error objects
// ---------------------------------------------------------------------------

/**
 * An error's `source`. The spec says it SHOULD carry one of `pointer`,
 * `parameter` or `header`, so each is optional and an empty or extended
 * `source` still decodes (other members are kept). Build one with
 * {@link pointer}, or as `{ parameter }` / `{ header }`.
 *
 * @since 0.1.0
 * @category schemas
 */
export const ErrorSource = Schema.StructWithRest(
  Schema.Struct({
    pointer: Schema.optionalKey(Schema.String),
    parameter: Schema.optionalKey(Schema.String),
    header: Schema.optionalKey(Schema.String),
  }),
  [Schema.Record(Schema.String, Schema.Unknown)],
);

/**
 * The decoded type of an error's {@link ErrorSource}.
 *
 * @since 0.18.0
 * @category models
 */
export type ErrorSource = typeof ErrorSource.Type;

const memberPointer =
  (kind: "attributes" | "relationships") =>
  (name: string, options?: { readonly index?: number }): string =>
    options?.index !== undefined
      ? `/data/${options.index}/${kind}/${JsonPointer.escapeToken(name)}`
      : `/data/${kind}/${JsonPointer.escapeToken(name)}`;

/**
 * JSON Pointer (RFC 6901) constructors for the `source.pointer` a JSON:API
 * error carries — build one here rather than string-concatenating
 * `/data/attributes/<name>` at each call site declaring an `ApiError` (see
 * its `source` option).
 *
 * `attribute` / `relationship` point at a resource's own member;
 * `{ index }` gives the equivalent pointer inside a collection payload's
 * `data` array. `escape` is `effect`'s own {@link JsonPointer.escapeToken} —
 * the constructors already apply it to `name` — reach for it only when a
 * pointer segment is built by hand.
 *
 * @example
 * ```ts
 * import { Document } from "@thomasfosterau/effect-jsonapi"
 *
 * Document.pointer.attribute("title")
 * Document.pointer.relationship("author")
 * Document.pointer.attribute("title", { index: 2 })
 * Document.pointer.escape("a/b")
 * ```
 *
 * @since 0.15.0
 * @category constructors
 */
export const pointer = {
  /**
   * A JSON Pointer to a resource's attribute member:
   * `/data/attributes/<name>`, or `/data/<index>/attributes/<name>` inside a
   * collection payload's `data` array.
   *
   * @example
   * ```ts
   * import { Document } from "@thomasfosterau/effect-jsonapi"
   *
   * Document.pointer.attribute("title") // "/data/attributes/title"
   * Document.pointer.attribute("title", { index: 2 }) // "/data/2/attributes/title"
   * ```
   *
   * @since 0.15.0
   * @category constructors
   */
  attribute: memberPointer("attributes"),
  /**
   * A JSON Pointer to a resource's relationship member:
   * `/data/relationships/<name>`, or `/data/<index>/relationships/<name>`
   * inside a collection payload's `data` array.
   *
   * @example
   * ```ts
   * import { Document } from "@thomasfosterau/effect-jsonapi"
   *
   * Document.pointer.relationship("author") // "/data/relationships/author"
   * Document.pointer.relationship("author", { index: 2 }) // "/data/2/relationships/author"
   * ```
   *
   * @since 0.15.0
   * @category constructors
   */
  relationship: memberPointer("relationships"),
  /**
   * RFC 6901-escapes one JSON Pointer segment: `~` → `~0`, `/` → `~1`. A thin
   * re-export of `effect`'s own {@link JsonPointer.escapeToken}. The
   * {@link pointer.attribute} / {@link pointer.relationship} constructors
   * already apply this to `name` — reach for it directly only when building
   * a pointer segment that isn't a plain member name.
   *
   * @example
   * ```ts
   * import { Document } from "@thomasfosterau/effect-jsonapi"
   *
   * Document.pointer.escape("a/b") // "a~1b"
   * Document.pointer.escape("a~b") // "a~0b"
   * ```
   *
   * @since 0.15.0
   * @category constructors
   */
  escape: JsonPointer.escapeToken,
} as const;

/**
 * The member a JSON Pointer built by {@link pointer} — or parsed by
 * {@link parsePointer} — names: a resource's attribute or relationship,
 * optionally scoped to a collection payload's `data` array element (`index`).
 *
 * @since 0.15.0
 * @category models
 */
export interface PointerMember {
  readonly _tag: "attribute" | "relationship";
  readonly name: string;
  readonly index?: number;
}

/**
 * Parses a JSON Pointer back into the resource member it names — the inverse
 * of {@link pointer}, with RFC 6901 unescaping (`effect`'s own
 * {@link JsonPointer.unescapeToken}) applied to the member name.
 *
 * Returns `None` for anything that isn't an attribute or relationship
 * pointer under `/data` (or `/data/<index>`) — including a pointer whose
 * final segment is empty (`/data/attributes/`), which real servers emit and
 * which a hand-rolled parser has to special-case.
 *
 * @example
 * ```ts
 * import { Option } from "effect"
 * import { Document } from "@thomasfosterau/effect-jsonapi"
 *
 * Document.parsePointer("/data/attributes/title")
 * // → Option.some({ _tag: "attribute", name: "title" })
 *
 * Document.parsePointer("/data/2/relationships/author")
 * // → Option.some({ _tag: "relationship", name: "author", index: 2 })
 *
 * Document.parsePointer("/data/id") // → Option.none() — not a member pointer
 * Document.parsePointer("/data/attributes/") // → Option.none() — empty name
 *
 * console.log(Option.isSome(Document.parsePointer("/data/attributes/title")))
 * ```
 *
 * @since 0.15.0
 * @category utils
 */
export const parsePointer = (value: string): Option.Option<PointerMember> => {
  if (!value.startsWith("/")) return Option.none();
  const segments = value.split("/").slice(1).map(JsonPointer.unescapeToken);
  if (segments[0] !== "data") return Option.none();
  const after = segments.slice(1);
  const indexed = after.length === 3 && /^\d+$/.test(after[0] ?? "");
  const index = indexed ? Option.some(Number(after[0])) : Option.none<number>();
  const rest = indexed ? after.slice(1) : after;
  if (!Predicate.isTupleOf(rest, 2)) return Option.none();
  const [kind, name] = rest;
  if (name === "") return Option.none();
  const member = (_tag: PointerMember["_tag"]): PointerMember =>
    Option.match(index, {
      onNone: () => ({ _tag, name }),
      onSome: (index) => ({ _tag, name, index }),
    });
  if (kind === "attributes") return Option.some(member("attribute"));
  if (kind === "relationships") return Option.some(member("relationship"));
  return Option.none();
};

/**
 * An error object's `links`: `about`, a link to details of this occurrence,
 * and `type` (new in JSON:API 1.1), a link identifying the type of error this
 * one is an instance of.
 *
 * @since 0.23.0
 * @category schemas
 */
export const ErrorLinks = Schema.Struct({
  about: Schema.optionalKey(Link),
  type: Schema.optionalKey(Link),
});

/**
 * The decoded type of {@link ErrorLinks}.
 *
 * @since 0.23.0
 * @category models
 */
export type ErrorLinks = typeof ErrorLinks.Type;

/**
 * A JSON:API error object with an open `code`.
 *
 * @see {@link https://jsonapi.org/format/1.1/#error-objects}
 *
 * @since 0.1.0
 * @category schemas
 */
export const ErrorObject = Schema.Struct({
  id: Schema.optionalKey(Schema.String),
  links: Schema.optionalKey(ErrorLinks),
  status: Schema.optionalKey(Schema.String),
  code: Schema.optionalKey(Schema.String),
  title: Schema.optionalKey(Schema.String),
  detail: Schema.optionalKey(Schema.String),
  source: Schema.optionalKey(ErrorSource),
  meta: Schema.optionalKey(AnyMeta),
});

/**
 * The decoded type of a JSON:API {@link ErrorObject}.
 *
 * @since 0.18.0
 * @category models
 */
export type ErrorObject = typeof ErrorObject.Type;

/**
 * A tightened error object with a closed `code` union.
 *
 * `code` stays optional (the spec permits omission); drop the `optionalKey`
 * wrapper in a custom schema to force presence.
 *
 * @example
 * ```ts
 * import { Document } from "@thomasfosterau/effect-jsonapi"
 *
 * const AppError = Document.ErrorObjectWithCodes(["not_found", "forbidden"])
 * ```
 *
 * @since 0.1.0
 * @category constructors
 */
export const ErrorObjectWithCodes = <const Codes extends ReadonlyArray<string>>(codes: Codes) =>
  Schema.Struct({
    ...ErrorObject.fields,
    code: Schema.optionalKey(Schema.Literals(codes)),
  });

// ---------------------------------------------------------------------------
// Top-level documents (exactly one of data / errors / meta)
// ---------------------------------------------------------------------------

// The top-level members every data and linkage document carries beside
// `data` and `included`: `links`, `meta` (at the caller's schema, `AnyMeta`
// by default) and `jsonapi`.
const topLevelMembers = (meta: Schema.Top = AnyMeta) => ({
  links: Schema.optionalKey(TopLevelLinks),
  meta: Schema.optionalKey(meta),
  jsonapi: Schema.optionalKey(JsonApiObject),
});

// The `included` member of a data document: an optional array of `Included`,
// `Schema.Never` admitting no member.
const includedMember = (included: Schema.Top) => ({
  included: Schema.optionalKey(Schema.Array(included)),
});

/**
 * A single-resource data document: a pure envelope whose `data` member is
 * *exactly* the schema you pass — no implicit nullability.
 *
 * Nullability is compositional, decided by the caller:
 *
 *   - `DataDocument(Article)` → `data: Article`
 *   - `DataDocument(Schema.NullOr(Article))` → `data: Article | null`
 *   - `DataDocument(Schema.OptionFromNullOr(Article))` → `data: Option<Article>`
 *
 * @since 0.1.0
 * @category models
 */
export interface DataDocument<
  Res extends Schema.Top,
  Included extends Schema.Top = typeof Schema.Never,
  M extends Schema.Top = typeof AnyMeta,
> extends Schema.Struct<{
  readonly data: Res;
  readonly included: Schema.optionalKey<Schema.$Array<Included>>;
  readonly links: Schema.optionalKey<typeof TopLevelLinks>;
  readonly meta: Schema.optionalKey<M>;
  readonly jsonapi: Schema.optionalKey<typeof JsonApiObject>;
}> {}

/**
 * Creates a single-resource data document schema. The document is a *pure
 * envelope*: its `data` member is exactly the schema you pass, so nullability
 * is the caller's compositional decision rather than something baked in.
 *
 *   - `DataDocument(Article)` → `data: Article` — the resource is guaranteed
 *     present (fetch-existing, create, update). A missing resource is a `404`,
 *     never `200 { data: null }`.
 *   - `DataDocument(Schema.NullOr(Article))` → `data: Article | null` — the
 *     spec's nullable primary data, for a single-resource URL that *might*
 *     correspond to a resource but currently doesn't.
 *   - `DataDocument(Article.nullable())` → `data: Option<Article>`, decoding and
 *     encoding `None ⇆ null` on the wire (`Article.nullable()` is
 *     `Schema.OptionFromNullOr(Article)`).
 *
 * It generalises to linkage with no special case, e.g.
 * `DataDocument(Schema.NullOr(Comment.identifier))`.
 *
 * **Nullable data:** use `Schema.NullOr(R)` for `Res | null`, or the spec-clean
 * `R.nullable()` / `Schema.OptionFromNullOr(R)` for `Option<Res>`. Do *not* reach
 * for effect's *structural* `Schema.Option` (`{ _tag, value }`): it serialises a
 * non-conformant body, and `DataDocument` cannot tell the two codecs apart.
 *
 * `included` defaults to `Schema.Never` (no compound members permitted) so
 * compound documents are an explicit, typed decision; pass the `included` union
 * for the underlying resource's relationship graph (the `Resource.document()`
 * convenience derives it for you).
 *
 * @example
 * ```ts
 * import { Document, Resource } from "@thomasfosterau/effect-jsonapi"
 * import { Schema } from "effect"
 *
 * const Article = Resource.make("articles", {
 *   attributes: { title: Schema.NonEmptyString }
 * })
 *
 * const ArticleDocument = Document.DataDocument(Article) // data: Article
 * const MaybeArticle = Document.DataDocument(Schema.NullOr(Article)) // data: Article | null
 * ```
 *
 * @since 0.1.0
 * @category constructors
 */
export function DataDocument<
  Res extends Schema.Top,
  Included extends Schema.Top = typeof Schema.Never,
  M extends Schema.Top = typeof AnyMeta,
>(
  data: Res,
  options?: {
    readonly included?: Included;
    readonly meta?: M;
  },
): DataDocument<Res, Included, M>;
// Erased: the struct is the one `DataDocument` spells, its `included` and
// `meta` defaulting to `Schema.Never` and `AnyMeta` as the type parameters do.
export function DataDocument(
  data: Schema.Top,
  options?: { readonly included?: Schema.Top; readonly meta?: Schema.Top },
): Schema.Top {
  const { included = Schema.Never, meta = AnyMeta } = options ?? {};
  return document(Schema.Struct({ data, ...includedMember(included), ...topLevelMembers(meta) }), {
    data: data.ast,
    suffix: "Document",
    parts: [included, meta],
  });
}

/**
 * The top-level members {@link extend} can set on a document schema: the
 * document's `meta` and `links`, and its extensions' own members, each
 * optional on the wire.
 *
 * @since 0.23.0
 * @category models
 */
export interface TopLevelMembers {
  readonly meta?: Schema.Top;
  readonly links?: Schema.Top;
  /**
   * The JSON:API extensions (`Extension.make`) whose document members the
   * document carries, each optional and sent only when negotiated.
   *
   * @since 0.34.0
   */
  readonly extensions?: ReadonlyArray<Extension.Any>;
}

// The fields of a document `extend` set members on; the conditional
// re-asserts `Struct.Fields`, which TypeScript can't prove while generic.
type ExtendedFields<Fields extends Schema.Struct.Fields, Members> =
  Types.Simplify<
    Omit<Fields, keyof Members> & {
      readonly [K in Exclude<keyof Members, "extensions">]: Schema.optionalKey<
        Members[K] & Schema.Top
      >;
    } & (Members extends { readonly extensions: ReadonlyArray<infer E extends Extension.Any> }
        ? Extension.MembersOf<E, "document">
        : unknown)
  > extends infer T extends Schema.Struct.Fields
    ? T
    : never;

/**
 * Sets a document schema's top-level `meta` and / or `links`, and adds the
 * document members of its `extensions`, keeping every other member as derived (`data`, `included` and its partial fieldsets) —
 * what an endpoint's `success: (derived) => Document.extend(derived, { meta })`
 * does to step one member off its default document. Each member stays
 * optional, as the specification has it.
 *
 * @example
 * ```ts
 * import { strictEqual } from "node:assert"
 * import { Schema } from "effect"
 * import { Document, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Article = Resource.make("articles", { attributes: { title: Schema.String } })
 *
 * const Paged = Document.extend(Article.collection(), {
 *   meta: Schema.Struct({ total: Schema.Int })
 * })
 * const decoded = Schema.decodeUnknownSync(Paged)({ data: [], meta: { total: 0 } })
 * strictEqual(decoded.meta?.total, 0)
 * ```
 *
 * @since 0.23.0
 * @category constructors
 */
export function extend<Fields extends Schema.Struct.Fields, const Members extends TopLevelMembers>(
  document: Schema.Struct<Fields>,
  members: Members,
): Schema.Struct<ExtendedFields<Fields, Members>>;
// Erased: the struct is `document`'s fields with the given members replaced,
// as `ExtendedFields` spells.
export function extend(
  document: Schema.Struct<Schema.Struct.Fields>,
  members: TopLevelMembers,
): Schema.Struct<Schema.Struct.Fields> {
  return document.mapFields((fields) => {
    const set: Types.Mutable<Schema.Struct.Fields> = {};
    if (members.meta !== undefined) set.meta = Schema.optionalKey(members.meta);
    if (members.links !== undefined) set.links = Schema.optionalKey(members.links);
    return Array.reduce(members.extensions ?? [], { ...fields, ...set }, (extended, extension) => ({
      ...extended,
      ...extension.members.document,
    }));
  });
}

/**
 * The decoded *value* type of a single-resource data document for `Res` — the
 * value side of {@link DataDocument}, including the optional top-level
 * `jsonapi` member.
 *
 * Lets consumers name a document-assembling function's return type
 * (`assemble(...): Document.Value<typeof Article>`) instead of hand-rolling the
 * `{ data, included?, links?, meta?, jsonapi? }` envelope. The runtime
 * counterpart `Handlers.DocumentValue` describes the looser shape the
 * `Handlers.data` / `Handlers.collection` builders return.
 *
 * @since 0.3.0
 * @category models
 */
export type Value<
  Res extends Schema.Top,
  Included extends Schema.Top = typeof Schema.Never,
  M extends Schema.Top = typeof AnyMeta,
> = DataDocument<Res, Included, M>["Type"];

/**
 * A collection document: `data` is an array of resources (possibly empty).
 *
 * @since 0.1.0
 * @category models
 */
export interface CollectionDocument<
  Res extends Schema.Top,
  Included extends Schema.Top = typeof Schema.Never,
  M extends Schema.Top = typeof AnyMeta,
> extends Schema.Struct<{
  readonly data: Schema.$Array<Res>;
  readonly included: Schema.optionalKey<Schema.$Array<Included>>;
  readonly links: Schema.optionalKey<typeof TopLevelLinks>;
  readonly meta: Schema.optionalKey<M>;
  readonly jsonapi: Schema.optionalKey<typeof JsonApiObject>;
}> {}

/**
 * Creates a collection document schema: `data` is an array of resources
 * (possibly empty).
 *
 * @example
 * ```ts
 * import { Document, Resource } from "@thomasfosterau/effect-jsonapi"
 * import { Schema } from "effect"
 *
 * const Article = Resource.make("articles", {
 *   attributes: { title: Schema.NonEmptyString }
 * })
 *
 * const ArticleCollection = Document.CollectionDocument(Article)
 * ```
 *
 * @since 0.1.0
 * @category constructors
 */
export function CollectionDocument<
  Res extends Schema.Top,
  Included extends Schema.Top = typeof Schema.Never,
  M extends Schema.Top = typeof AnyMeta,
>(
  resource: Res,
  options?: {
    readonly included?: Included;
    readonly meta?: M;
  },
): CollectionDocument<Res, Included, M>;
// Erased: the struct is the one `CollectionDocument` spells, its `included`
// and `meta` defaulting as the type parameters do.
export function CollectionDocument(
  resource: Schema.Top,
  options?: { readonly included?: Schema.Top; readonly meta?: Schema.Top },
): Schema.Top {
  const { included = Schema.Never, meta = AnyMeta } = options ?? {};
  return document(
    Schema.Struct({
      data: Schema.Array(resource),
      ...includedMember(included),
      ...topLevelMembers(meta),
    }),
    { data: resource.ast, suffix: "CollectionDocument", parts: [included, meta] },
  );
}

/**
 * A relationship-linkage document: the top-level document served by
 * relationship endpoints (`GET /articles/1/relationships/comments`).
 *
 * `data` is resource linkage — one identifier, `identifier | null`, or an
 * identifier array, depending on the relationship kind — never full resource
 * objects.
 *
 * A relationship document may also be a compound document (JSON:API 1.1
 * §Inclusion of Related Resources: `GET /articles/1/relationships/comments?include=comments.author`):
 * pass an `Included` union and the document gains an optional `included`
 * member carrying the resources its identifiers name, and the resources
 * reached from those. Left at its default (`Schema.Never`), the document has
 * no `included` member at all, as before.
 *
 * @see {@link https://jsonapi.org/format/1.1/#fetching-relationships}
 *
 * @since 0.1.0 (`Included` since 0.18.0)
 * @category models
 */
export interface LinkageDocument<
  D extends Schema.Top,
  M extends Schema.Top = typeof AnyMeta,
  Included extends Schema.Top = typeof Schema.Never,
> extends Schema.Struct<LinkageDocumentFields<D, M, Included>> {}

/**
 * The struct fields of a {@link LinkageDocument}: `data`, `links`, `meta` and
 * `jsonapi`, plus an optional `included` member unless `Included` is
 * `Schema.Never`.
 *
 * @since 0.18.0
 * @category type-level
 */
export type LinkageDocumentFields<
  D extends Schema.Top,
  M extends Schema.Top,
  Included extends Schema.Top,
> = {
  readonly data: D;
  readonly links: Schema.optionalKey<typeof TopLevelLinks>;
  readonly meta: Schema.optionalKey<M>;
  readonly jsonapi: Schema.optionalKey<typeof JsonApiObject>;
} & ([Included] extends [typeof Schema.Never]
  ? unknown
  : { readonly included: Schema.optionalKey<Schema.$Array<Included>> });

/**
 * Creates a relationship-linkage document schema. Pass the linkage shape as
 * `data`: an identifier schema, `Schema.NullOr(identifier)` or
 * `Schema.Array(identifier)`.
 *
 * Pass `included` — the union of the resources the document may carry — to
 * make it a compound relationship document, with an optional `included`
 * member. Without it the document has no `included` member.
 *
 * @example
 * ```ts
 * import { Document, Relationship, Resource } from "@thomasfosterau/effect-jsonapi"
 * import { Schema } from "effect"
 *
 * const Person = Resource.make("people", {
 *   attributes: { name: Schema.NonEmptyString }
 * })
 * const Comment = Resource.make("comments", {
 *   attributes: { body: Schema.NonEmptyString },
 *   relationships: { author: Relationship.one(() => Person) }
 * })
 *
 * // Linkage document for a to-one relationship endpoint.
 * const AuthorLinkage = Document.LinkageDocument(Schema.NullOr(Person.identifier))
 *
 * // A compound one: `GET /articles/1/relationships/comments?include=comments.author`
 * const CommentsLinkage = Document.LinkageDocument(Schema.Array(Comment.identifier), {
 *   included: Schema.Union([Comment, Person])
 * })
 * Schema.decodeUnknownSync(CommentsLinkage)({
 *   data: [{ type: "comments", id: "5" }],
 *   included: [
 *     {
 *       type: "comments",
 *       id: "5",
 *       attributes: { body: "First!" },
 *       relationships: { author: { data: { type: "people", id: "9" } } }
 *     },
 *     { type: "people", id: "9", attributes: { name: "Dan" } }
 *   ]
 * })
 * ```
 *
 * @since 0.1.0 (`included` since 0.18.0)
 * @category constructors
 */
export function LinkageDocument<
  D extends Schema.Top,
  M extends Schema.Top = typeof AnyMeta,
  Included extends Schema.Top = typeof Schema.Never,
>(
  data: D,
  options?: {
    readonly meta?: M;
    readonly included?: Included;
  },
): LinkageDocument<D, M, Included>;
// The struct's fields are `LinkageDocumentFields<D, M, Included>`: `included`
// only when an `Included` union was passed.
export function LinkageDocument(
  data: Schema.Top,
  options?: { readonly [K in "meta" | "included"]?: Schema.Top },
): Schema.Top {
  const { included, meta = AnyMeta } = options ?? {};
  return linkageDocument(
    Schema.Struct({
      data,
      ...Option.match(Option.fromUndefinedOr(included), {
        onNone: () => ({}),
        onSome: includedMember,
      }),
      ...topLevelMembers(meta),
    }),
    data,
    Option.fromUndefinedOr(included),
    meta,
  );
}

/**
 * An error document: a non-empty `errors` array, never `data`.
 *
 * @since 0.1.0
 * @category models
 */
export interface ErrorDocument<E extends Schema.Top = typeof ErrorObject> extends Schema.Struct<{
  readonly errors: Schema.$Array<E>;
  readonly links: Schema.optionalKey<typeof TopLevelLinks>;
  readonly meta: Schema.optionalKey<typeof AnyMeta>;
  readonly jsonapi: Schema.optionalKey<typeof JsonApiObject>;
}> {}

/**
 * Creates an error document schema: a non-empty `errors` array, never `data`.
 *
 * @since 0.1.0
 * @category constructors
 */
export function ErrorDocument<E extends Schema.Top = typeof ErrorObject>(
  error?: E,
): ErrorDocument<E>;
// Erased: the struct is the one `ErrorDocument` spells, its error object
// defaulting to `ErrorObject` as `E` does.
export function ErrorDocument(error: Schema.Top = ErrorObject): Schema.Top {
  return error === ErrorObject ? AnyErrorDocument : errorDocument(error);
}

const errorDocument = (error: Schema.Top) =>
  Schema.Struct({
    errors: Schema.Array(error).check(Schema.isMinLength(1)),
    links: Schema.optionalKey(TopLevelLinks),
    meta: Schema.optionalKey(AnyMeta),
    jsonapi: Schema.optionalKey(JsonApiObject),
  });

// One schema, so every error response of an api refers to one component.
const AnyErrorDocument = named(errorDocument(ErrorObject), Option.some("ErrorDocument"));

/**
 * A meta-only document.
 *
 * @since 0.1.0
 * @category models
 */
export interface MetaDocument<M extends Schema.Top = typeof AnyMeta> extends Schema.Struct<{
  readonly meta: M;
  readonly links: Schema.optionalKey<typeof TopLevelLinks>;
  readonly jsonapi: Schema.optionalKey<typeof JsonApiObject>;
}> {}

/**
 * Creates a meta-only document schema.
 *
 * @since 0.1.0
 * @category constructors
 */
export function MetaDocument<M extends Schema.Top = typeof AnyMeta>(meta?: M): MetaDocument<M>;
// Erased: the struct is the one `MetaDocument` spells, its `meta` defaulting
// to `AnyMeta` as `M` does.
export function MetaDocument(meta: Schema.Top = AnyMeta): Schema.Top {
  return Schema.Struct({
    meta,
    links: Schema.optionalKey(TopLevelLinks),
    jsonapi: Schema.optionalKey(JsonApiObject),
  });
}

/**
 * The full top-level document union: exactly one of data / errors / meta.
 *
 * @since 0.1.0
 * @category models
 */
export interface Document<
  Res extends Schema.Top,
  Included extends Schema.Top = typeof Schema.Never,
  M extends Schema.Top = typeof AnyMeta,
  E extends Schema.Top = typeof ErrorObject,
> extends Schema.Union<
  readonly [
    Schema.Struct<DataDocument<Res, Included, M>["fields"] & { readonly errors: Absent }>,
    Schema.Struct<
      ErrorDocument<E>["fields"] & { readonly data: Absent; readonly included: Absent }
    >,
    Schema.Struct<
      MetaDocument<M>["fields"] & {
        readonly data: Absent;
        readonly errors: Absent;
        readonly included: Absent;
      }
    >,
  ]
> {}

// A member another document shape carries, refused here: §Top Level's `data`
// and `errors` MUST NOT coexist, and `included` needs `data`. A plain struct
// drops an unknown key, so the union would otherwise decode a mixed document
// as whichever arm it tries first.
const Absent = Schema.optionalKey(Schema.Never);
type Absent = typeof Absent;

/**
 * Creates the full top-level document union schema: exactly one of data /
 * errors / meta. Decoding rejects a document that mixes them (`data` beside
 * `errors`, `included` without `data`), as JSON:API 1.1 §Top Level requires.
 *
 * @example
 * ```ts
 * import { Document, Resource } from "@thomasfosterau/effect-jsonapi"
 * import { Schema } from "effect"
 *
 * const Article = Resource.make("articles", {
 *   attributes: { title: Schema.NonEmptyString }
 * })
 *
 * // A schema accepting a data, error, or meta document for `Article`.
 * const ArticleResponse = Document.Document(Article)
 * ```
 *
 * @since 0.1.0
 * @category constructors
 */
export const Document = <
  Res extends Schema.Top,
  Included extends Schema.Top = typeof Schema.Never,
  M extends Schema.Top = typeof AnyMeta,
  E extends Schema.Top = typeof ErrorObject,
>(
  resource: Res,
  options?: {
    readonly included?: Included;
    readonly meta?: M;
    readonly error?: E;
  },
): Document<Res, Included, M, E> =>
  Schema.Union([
    DataDocument(resource, options).mapFields(Struct.assign({ errors: Absent })),
    ErrorDocument(options?.error).mapFields(Struct.assign({ data: Absent, included: Absent })),
    MetaDocument(options?.meta).mapFields(
      Struct.assign({ data: Absent, errors: Absent, included: Absent }),
    ),
  ]);

// ---------------------------------------------------------------------------
// Wire form — string links
// ---------------------------------------------------------------------------

/**
 * `T` with every `URL`-typed link value replaced by a plain `string`,
 * recursively — the *wire* form of a resource whose links a server builds as
 * `URL`s internally ("URL internal, string on the wire").
 *
 * `Date` values, branded ids (`string & Brand<…>` — an object-flavoured
 * intersection that must not fall into the mapped-object branch) and
 * `Option` values (an `OptionFromNullOr` attribute's decoded type) and
 * array / object mutability and optionality are all preserved, so wire types
 * stay assignable wherever the model types were.
 *
 * @since 0.16.0
 * @category type-level
 */
export type Wire<T> = T extends URL
  ? string
  : T extends Date
    ? T
    : T extends string
      ? T
      : T extends Option.Option<infer A>
        ? Option.Option<Wire<A>>
        : T extends Array<infer E>
          ? Array<Wire<E>>
          : T extends ReadonlyArray<infer E>
            ? ReadonlyArray<Wire<E>>
            : T extends object
              ? { [K in keyof T]: Wire<T[K]> }
              : T;

/**
 * `T` (a resource object type, or a union of them) with every **to-many**
 * relationship object's `meta` member typed `Meta` — what {@link wire}'s
 * `toManyMeta` option does to the schema. A relationship object is to-many
 * when its `data` is an array (`Relationship.many`) or it has no `data` at
 * all (`Relationship.paginated`); to-one relationships, and every member's
 * optionality, are untouched.
 *
 * @since 0.20.0
 * @category type-level
 */
export type WithToManyMeta<T, Meta> = T extends object
  ? { [K in keyof T]: K extends "relationships" ? ToManyMetaRelationships<T[K], Meta> : T[K] }
  : T;

type ToManyMetaRelationships<Rs, Meta> = Rs extends object
  ? { [K in keyof Rs]: ToManyMetaRelationship<Rs[K], Meta> }
  : Rs;

type ToManyMetaRelationship<R, Meta> = R extends object
  ? "data" extends keyof R
    ? R["data" & keyof R] extends ReadonlyArray<unknown>
      ? { [K in keyof R]: K extends "meta" ? Meta : R[K] }
      : R
    : { [K in keyof R]: K extends "meta" ? Meta : R[K] }
  : R;

/**
 * The schema {@link wire} returns: `S` with its links as strings, on both
 * sides — a plain codec whose `Type` is `Wire<S["Type"]>` — and, given a
 * `toManyMeta` schema `TM` (`never` when none is), every to-many
 * relationship's `meta` typed by it ({@link WithToManyMeta}).
 *
 * @since 0.16.0
 * @category models
 */
export interface WireSchema<
  S extends Schema.Top,
  TM extends Schema.Top = never,
> extends Schema.Codec<
  [TM] extends [never] ? Wire<S["Type"]> : WithToManyMeta<Wire<S["Type"]>, TM["Type"]>,
  [TM] extends [never] ? Wire<S["Encoded"]> : WithToManyMeta<Wire<S["Encoded"]>, TM["Encoded"]>,
  S["DecodingServices"] | TM["DecodingServices"],
  S["EncodingServices"] | TM["EncodingServices"]
> {}

/**
 * The options {@link wire} takes.
 *
 * @since 0.20.0
 * @category models
 */
export interface WireOptions<TM extends Schema.Top = never> {
  /**
   * The schema every **to-many** relationship object's `meta` member is
   * narrowed to, overriding what each relationship declared (`Relationship.many`
   * / `paginated`'s `meta` option, or the open `AnyMeta` record) — for a
   * family whose every to-many arm carries the same meta, such as
   * `{ totalCount }`. To-one relationships keep their own.
   */
  readonly toManyMeta?: TM;
}

const isStructLike = (
  schema: Schema.Top,
): schema is Schema.Top & { readonly fields: { readonly [key: string]: Schema.Top } } =>
  Predicate.hasProperty(schema, "fields") && Predicate.isObjectOrArray(schema.fields);

const isUnionLike = (
  schema: Schema.Top,
): schema is Schema.Top & { readonly members: ReadonlyArray<Schema.Top> } =>
  Predicate.hasProperty(schema, "members") && globalThis.Array.isArray(schema.members);

/** The `_tag` of a schema's AST node. */
const astTag = (schema: Schema.Top): string => schema.ast._tag;

/**
 * Whether a struct field is declared optional — `Schema.optionalKey(S)` or
 * `Schema.optional(S)`; both stamp `isOptional` on the field's AST context,
 * the only marker that distinguishes `optionalKey(Link)` from the `Link`
 * union it wraps (both report `_tag: "Union"`).
 */
const isOptionalField = (schema: Schema.Top): boolean => schema.ast.context?.isOptional === true;

/**
 * Splits a struct field into its inner schema and the re-wrapper that
 * restores its optionality. `Schema.optionalKey(S)` exposes `S` as
 * `.schema`; `Schema.optional(S)` is `optionalKey(UndefinedOr(S))` and
 * exposes the union — hence the explicit `Undefined`-member check rather
 * than blindly taking `members[0]`, which would mistake a genuine union (the
 * package's `Link`) for that wrapper.
 */
const splitOptionality = (
  schema: Schema.Top,
): readonly [Schema.Top, (rebuilt: Schema.Top) => Schema.Top] => {
  const identity = (rebuilt: Schema.Top): Schema.Top => rebuilt;
  if (!isOptionalField(schema)) return [schema, identity];
  const inner = Predicate.hasProperty(schema, "schema") ? schema.schema : undefined;
  if (!Schema.isSchema(inner)) return [schema, identity];
  if (isUnionLike(inner) && inner.members.some((member) => astTag(member) === "Undefined")) {
    const concrete = inner.members.find((member) => astTag(member) !== "Undefined");
    if (concrete !== undefined) return [concrete, (rebuilt) => Schema.optional(rebuilt)];
  }
  return [inner, (rebuilt) => Schema.optionalKey(rebuilt)];
};

/** One link member forced to a wire string, preserving its optionality. */
const wireLinkField = (field: Schema.Top): Schema.Top => {
  const [inner, rewrap] = splitOptionality(field);
  return astTag(inner) === "String" ? field : rewrap(Schema.String);
};

/**
 * A `links` block rebuilt member by member (so `self` *and* `related` both
 * survive, each keeping its own optionality) with every member a wire string.
 */
const wireLinkBlock = (links: Schema.Top): Schema.Top => {
  const [inner, rewrap] = splitOptionality(links);
  if (!isStructLike(inner)) return links;
  return rewrap(
    Schema.Struct(
      Record.fromEntries(
        Record.toEntries(inner.fields).map(([key, field]) => [key, wireLinkField(field)]),
      ),
    ),
  );
};

/**
 * Whether a relationship object's schema is to-many: its `data` is an array
 * (`many`), or it has none (`paginated`).
 */
const isToManyRelationship = (fields: { readonly [key: string]: Schema.Top }): boolean => {
  const data = fields["data"];
  return data === undefined || astTag(splitOptionality(data)[0]) === "Arrays";
};

/**
 * A relationship object (`{ data, links, meta }`) with its `links` block
 * wired and, when `toManyMeta` is given and the relationship is to-many, its
 * `meta` narrowed to it.
 */
const wireRelationship = (
  relationship: Schema.Top,
  toManyMeta: Option.Option<Schema.Top>,
): Schema.Top => {
  const [inner, rewrap] = splitOptionality(relationship);
  if (!isStructLike(inner)) return relationship;
  const links = Option.fromUndefinedOr(inner.fields["links"]);
  const narrowing = Option.filter(toManyMeta, () => isToManyRelationship(inner.fields));
  if (Option.isNone(links) && Option.isNone(narrowing)) return relationship;
  return rewrap(
    Schema.Struct({
      ...inner.fields,
      ...Option.match(links, {
        onNone: () => ({}),
        onSome: (block) => ({ links: wireLinkBlock(block) }),
      }),
      ...Option.match(narrowing, {
        onNone: () => ({}),
        onSome: (meta) => ({ meta: Schema.optionalKey(meta) }),
      }),
    }),
  );
};

/**
 * The wire variant of a resource schema: `links.self` and every
 * relationship's `links.related` (and `self`) become plain strings — the
 * shape a server emits once it has stringified the `URL`s it built
 * internally, and therefore the shape its endpoints' `success:` documents
 * must declare, or the response encoder rejects every document carrying a
 * link.
 *
 * Only the link fields change: attributes, ids, `Date` codecs and the
 * optionality of every member are untouched, and a union (a polymorphic
 * `included` whitelist) wires each member. A schema that is not a struct
 * passes through unchanged.
 *
 * Pass `toManyMeta` to narrow every **to-many** relationship object's `meta`
 * at the call site (the second example), overriding what each relationship
 * declared — the per-relationship spelling is
 * `Relationship.many(ref, { meta })`. To-one relationships keep their own.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Document, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Article = Resource.make("articles", {
 *   attributes: { title: Schema.NonEmptyString }
 * })
 *
 * // `Resource.make` declares `links.self` as `URL | string`; on the wire it is a string
 * const Wire = Document.wire(Article)
 * const decoded = Schema.decodeUnknownSync(Wire)({
 *   type: "articles",
 *   id: "1",
 *   attributes: { title: "Hi" },
 *   links: { self: "https://example.test/articles/1" }
 * })
 * console.log(typeof decoded.links?.self)
 * // → string
 * ```
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Document, Relationship, Resource } from "@thomasfosterau/effect-jsonapi"
 * import { strictEqual, throws } from "node:assert"
 *
 * const Ballot = Resource.make("ballots", { attributes: { label: Schema.String } })
 * const Contest = Resource.make("contests", {
 *   attributes: { name: Schema.String },
 *   relationships: { ballots: Relationship.many(() => Ballot) }
 * })
 *
 * const Wire = Document.wire(Contest, {
 *   toManyMeta: Schema.Struct({ totalCount: Schema.Finite })
 * })
 * const contest = {
 *   type: "contests",
 *   id: "1",
 *   attributes: { name: "Senate" },
 *   relationships: { ballots: { data: [], meta: { totalCount: 42 } } }
 * }
 * strictEqual(Schema.decodeUnknownSync(Wire)(contest).relationships?.ballots.meta?.totalCount, 42)
 * throws(() =>
 *   Schema.decodeUnknownSync(Wire)({
 *     ...contest,
 *     relationships: { ballots: { data: [], meta: { totalCount: "many" } } }
 *   })
 * )
 * ```
 *
 * @since 0.16.0
 * @category constructors
 */
export function wire<S extends Schema.Top, TM extends Schema.Top = never>(
  schema: S,
  options?: WireOptions<TM>,
): WireSchema<S, TM>;
// The rebuilt schema differs from `S` only in its link fields (and, with
// `toManyMeta`, its to-many relationships' `meta`), which `Wire` /
// `WithToManyMeta` mirror at the type level.
export function wire(schema: Schema.Top, options?: WireOptions<Schema.Top>): Schema.Top {
  const toManyMeta = Option.fromUndefinedOr(options?.toManyMeta);
  if (isUnionLike(schema)) {
    return Schema.Union(schema.members.map((member) => wire(member, options)));
  }
  if (!isStructLike(schema)) return schema;
  const fields = { ...schema.fields };
  // `Resource.make` declares both blocks with `Schema.optionalKey`, so each is
  // unwrapped before its members are reachable and re-wrapped after.
  const links = fields["links"];
  if (links !== undefined) fields["links"] = wireLinkBlock(links);
  const relationships = fields["relationships"];
  if (relationships !== undefined) {
    const [inner, rewrap] = splitOptionality(relationships);
    if (isStructLike(inner)) {
      fields["relationships"] = rewrap(
        Schema.Struct(
          Record.fromEntries(
            Record.toEntries(inner.fields).map(([key, field]) => [
              key,
              wireRelationship(field, toManyMeta),
            ]),
          ),
        ),
      );
    }
  }
  return Schema.Struct(fields);
}
