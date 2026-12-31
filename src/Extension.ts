/**
 * Your own JSON:API extensions: the namespaced members and query parameters
 * they define, declared once and used by resources, documents and queries.
 *
 * @see {@link https://jsonapi.org/format/1.1/#extensions}
 * @since 0.34.0
 */
import * as Array from "effect/Array";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import type * as Schema from "effect/Schema";
import { declarationError } from "./internal/errors.js";
import { namespaced } from "./internal/extensionMembers.js";
import { isMemberName } from "./internal/memberName.js";
import type { NoMembers } from "./Document.js";

/**
 * Where an extension can define members: the top level of a document, a
 * resource object, or a relationship object.
 *
 * @since 0.34.0
 * @category models
 */
export type Level = "document" | "resource" | "relationship";

/**
 * An extension's fields under their names on the wire: `id` in the `version`
 * namespace is `version:id`. Every one is an optional key, since a request or
 * response the extension isn't applied to carries none.
 *
 * @since 0.34.0
 * @category type-level
 */
export type Namespaced<Namespace extends string, Fields extends Schema.Struct.Fields> = {
  readonly [K in keyof Fields & string as `${Namespace}:${K}`]: Schema.optionalKey<Fields[K]>;
};

/**
 * A JSON:API extension built by {@link make}.
 *
 * @since 0.34.0
 * @category models
 */
export interface Extension<
  Uri extends string,
  Namespace extends string,
  Document extends Schema.Struct.Fields,
  Resource extends Schema.Struct.Fields,
  Relationship extends Schema.Struct.Fields,
  Query extends Schema.Struct.Fields,
> {
  /** The URI the `ext` media type parameter names the extension by. */
  readonly uri: Uri;
  /** What prefixes each of the extension's members and query parameters. */
  readonly namespace: Namespace;
  /** The members the extension defines at each {@link Level}, by wire name. */
  readonly members: {
    readonly document: Namespaced<Namespace, Document>;
    readonly resource: Namespaced<Namespace, Resource>;
    readonly relationship: Namespaced<Namespace, Relationship>;
  };
  /**
   * The query parameters the extension defines, by wire name. Add them to an
   * endpoint with `query: (derived) => Query.extend(derived, extension.query)`.
   */
  readonly query: Namespaced<Namespace, Query>;
}

/**
 * Any {@link Extension}: the constraint for code that accepts one.
 *
 * @since 0.34.0
 * @category models
 */
export interface Any {
  readonly uri: string;
  readonly namespace: string;
  readonly members: { readonly [L in Level]: Schema.Struct.Fields };
  readonly query: Schema.Struct.Fields;
}

/**
 * The members a union of extensions defines at one {@link Level}, all
 * together: `unknown`, which adds nothing to an object type, for `never`.
 *
 * @since 0.34.0
 * @category type-level
 */
export type MembersOf<E extends Any, L extends Level> = [E] extends [never]
  ? unknown
  : (E extends Any ? (members: E["members"][L]) => void : never) extends (
        members: infer Members,
      ) => void
    ? Members
    : unknown;

// JSON:API 1.1 §Extensions: a namespace is at least one of a-z, A-Z and 0-9.
const NAMESPACE = /^[A-Za-z0-9]+$/;

// JSON:API 1.1 §Extension-Specific Query Parameters: what follows the
// namespace and its colon is made only of a-z.
const PARAMETER = /^[a-z]+$/;

// The `ext` parameter is a quoted, space-separated list of URIs.
const isListable = (uri: string): boolean => URL.canParse(uri) && !/[\s",;\\]/.test(uri);

const checkNames = (
  where: string,
  what: string,
  fields: Schema.Struct.Fields,
  legal: (name: string) => boolean,
  rule: string,
): void => {
  const illegal = Array.findFirst(Record.keys(fields), (name) => !legal(name));
  if (Option.isSome(illegal)) {
    throw declarationError(`${where}: ${what} "${illegal.value}" ${rule}`);
  }
};

/**
 * Declares a JSON:API extension. Name fields without the namespace: `id`
 * becomes `version:id` on the wire and in decoded values.
 *
 * Give it to `Resource.make`'s `extensions` for its resource and relationship
 * members, to `Document.extend`'s for its document members, and pass its
 * `query` to `Query.extend`. An endpoint whose schemas carry its members
 * supports it: `Middleware` accepts its URI in `ext`, sends its members only
 * to a request whose `Accept` asks for it, and answers 400 to a request that
 * uses one without naming it. A client from `Client.make` names it for you.
 *
 * Throws for a namespace that isn't alphanumeric, a URI that can't be listed
 * in `ext`, an illegal member name, or a query parameter not made only of a-z.
 *
 * @example
 * ```ts
 * import { deepStrictEqual } from "node:assert"
 * import { Schema } from "effect"
 * import { Extension, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Versioning = Extension.make({
 *   uri: "https://example.com/ext/version",
 *   namespace: "version",
 *   members: { resource: { id: Schema.String } },
 *   query: { at: Schema.String }
 * })
 *
 * const Article = Resource.make("articles", {
 *   attributes: { title: Schema.String },
 *   extensions: [Versioning]
 * })
 *
 * const article = Schema.decodeUnknownSync(Article)({
 *   type: "articles",
 *   id: "1",
 *   attributes: { title: "Hello" },
 *   "version:id": "42"
 * })
 * deepStrictEqual(article["version:id"], "42")
 * ```
 *
 * @since 0.34.0
 * @category constructors
 */
export function make<
  const Uri extends string,
  const Namespace extends string,
  const Document extends Schema.Struct.Fields = NoMembers,
  const Resource extends Schema.Struct.Fields = NoMembers,
  const Relationship extends Schema.Struct.Fields = NoMembers,
  const Query extends Schema.Struct.Fields = NoMembers,
>(options: {
  /** An absolute URI identifying the extension, ideally of its documentation. */
  readonly uri: Uri;
  readonly namespace: Namespace;
  readonly members?: {
    readonly document?: Document;
    readonly resource?: Resource;
    readonly relationship?: Relationship;
  };
  /** Query parameters, each a schema encoding to a string. */
  readonly query?: Query;
}): Extension<Uri, Namespace, Document, Resource, Relationship, Query>;
// Erased: `namespaced` renames and wraps each field as `Namespaced` spells.
export function make(options: {
  readonly uri: string;
  readonly namespace: string;
  readonly members?: { readonly [L in Level]?: Schema.Struct.Fields };
  readonly query?: Schema.Struct.Fields;
}): Any {
  const { uri, namespace, members, query = {} } = options;
  const where = `Extension.make("${uri}")`;
  if (!isListable(uri)) {
    throw declarationError(
      `${where}: the uri must be an absolute URI without spaces, quotes, commas or semicolons`,
    );
  }
  if (!NAMESPACE.test(namespace)) {
    throw declarationError(
      `${where}: the namespace "${namespace}" must be one or more of a-z, A-Z and 0-9`,
    );
  }
  const level = (name: Level): Schema.Struct.Fields => {
    const fields = members?.[name] ?? {};
    checkNames(where, `the ${name} member`, fields, isMemberName, "is not a legal member name");
    return namespaced({ uri, namespace }, fields);
  };
  checkNames(
    where,
    "the query parameter",
    query,
    (name) => PARAMETER.test(name),
    "must be made only of a-z",
  );
  return {
    uri,
    namespace,
    members: {
      document: level("document"),
      resource: level("resource"),
      relationship: level("relationship"),
    },
    query: namespaced({ uri, namespace }, query),
  };
}
