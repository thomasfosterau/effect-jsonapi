/**
 * Applying an endpoint's own extensions (`Extension.make`) to one request:
 * which it supports, which the request negotiated, the 400 for a member of
 * one it didn't, and the response with only the negotiated members.
 *
 * @internal
 */
import * as Arr from "effect/Array";
import * as JsonPointer from "effect/JsonPointer";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as R from "effect/Record";
import type * as Schema from "effect/Schema";
import * as Headers from "effect/http/Headers";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import type * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import type { Declared } from "./extensionMembers.js";
import { extensionsIn } from "./extensionMembers.js";
import { isJsonObject } from "./linkage.js";
import { MEDIA_TYPE, mediaTypeWith, parametersAreAcceptable, parseMediaType } from "./media.js";
import { bodyContentType, bodyText, encodedDocument, withDocument } from "./responseBody.js";

const declaredByEndpoint = new WeakMap<object, ReadonlyArray<Declared>>();

/**
 * The extensions an endpoint supports because its success, payload or query
 * schemas carry their members. Endpoints are built once and served many
 * times, so each is walked once.
 */
export const declaredExtensions = (endpoint: HttpApiEndpoint.Top): ReadonlyArray<Declared> => {
  const cached = declaredByEndpoint.get(endpoint);
  if (cached !== undefined) return cached;
  const found = extensionsIn(
    [
      ...Arr.fromIterable(endpoint.success),
      ...Arr.flatMap(Arr.fromIterable(endpoint.payload.values()), ({ schemas }) => schemas),
      ...Option.toArray(Option.fromUndefinedOr(endpoint.query)),
    ].map(({ ast }) => ast),
  );
  declaredByEndpoint.set(endpoint, found);
  return found;
};

type MediaRange = ReturnType<typeof parseMediaType>;

const uris = ({ parameters }: MediaRange, parameter: string): ReadonlyArray<string> =>
  Arr.flatMap(parameters, ([name, value]) =>
    name === parameter ? value.split(" ").filter((uri) => uri !== "") : [],
  );

const jsonApiRanges = (header?: string): ReadonlyArray<MediaRange> =>
  (header ?? "")
    .split(",")
    .map((entry) => parseMediaType(entry.trim()))
    .filter(({ base }) => base === MEDIA_TYPE);

const weight = (range: MediaRange): number => Option.getOrElse(range.weight, () => 1);

const byWeight = Order.flip(Order.mapInput(Order.Number, weight));

// The `ext` URIs of the `Accept` instance the response answers: the one
// weighted highest that negotiation accepts. An extension only the
// negotiation layer was told of isn't in `supported`, so with no such
// instance the highest answers.
const accepted = (
  header: Option.Option<string>,
  supported: ReadonlyArray<string>,
): ReadonlyArray<string> => {
  const ranges = Arr.sort(
    jsonApiRanges(Option.getOrUndefined(header)).filter((range) => weight(range) > 0),
    byWeight,
  );
  return Arr.findFirst(ranges, ({ parameters }) =>
    parametersAreAcceptable(parameters, supported),
  ).pipe(
    Option.orElse(() => Arr.head(ranges)),
    Option.match({ onNone: () => [], onSome: (range) => uris(range, "ext") }),
  );
};

/** What one request negotiated of an endpoint's own extensions. */
export interface Negotiated {
  readonly declared: ReadonlyArray<Declared>;
  /** Those the request document applies: named in `Content-Type`. */
  readonly sent: ReadonlyArray<string>;
  /** Those the response document applies: named in `Accept`. */
  readonly requested: ReadonlyArray<string>;
}

export const negotiatedExtensions = (
  declared: ReadonlyArray<Declared>,
  headers: Headers.Headers,
  others: ReadonlyArray<string>,
): Negotiated => {
  const header = (name: string) => Headers.get(headers, name);
  return {
    declared,
    sent: jsonApiRanges(Option.getOrUndefined(header("content-type"))).flatMap((range) =>
      uris(range, "ext"),
    ),
    requested: accepted(header("accept"), [...declared.map(({ uri }) => uri), ...others]),
  };
};

// The extension of `extensions` whose namespace `name` is in.
const extensionOf = (extensions: ReadonlyArray<Declared>, name: string): Option.Option<Declared> =>
  Arr.findFirst(extensions, ({ namespace }) => name.startsWith(`${namespace}:`));

type Path = ReadonlyArray<string | number>;

type Visit = (object: Schema.JsonObject, path: Path) => Schema.JsonObject;

// `object` with the member `key`, when it has one, replaced by `f`'s.
const mapMember = (
  object: R.ReadonlyRecord<string, Schema.Json>,
  key: string,
  f: (value: Schema.Json) => Schema.Json,
): Schema.JsonObject =>
  Option.match(Option.fromUndefinedOr(object[key]), {
    onNone: () => object,
    onSome: (value) => R.set(object, key, f(value)),
  });

// One object, or each object of an array, through `visit`.
const mapObjects =
  (path: Path, visit: Visit) =>
  (value: Schema.Json): Schema.Json =>
    Array.isArray(value)
      ? Arr.map(value, (item, index) => (isJsonObject(item) ? visit(item, [...path, index]) : item))
      : isJsonObject(value)
        ? visit(value, path)
        : value;

const mapResource =
  (visit: Visit): Visit =>
  (resource, path) =>
    mapMember(visit(resource, path), "relationships", (relationships) =>
      isJsonObject(relationships)
        ? R.map(relationships, (value, name) =>
            mapObjects([...path, "relationships", name], visit)(value),
          )
        : relationships,
    );

// Every object an extension can put a member on, rewritten by `visit`: the
// document, its resource objects and their relationship objects. An atomic
// request or response carries its resource objects one level down.
const mapDocument = (document: Schema.JsonObject, visit: Visit): Schema.JsonObject => {
  const resources = (key: string, path: Path, holder: Schema.JsonObject) =>
    mapMember(holder, key, mapObjects([...path, key], mapResource(visit)));
  const top = resources("included", [], resources("data", [], visit(document, [])));
  return Arr.reduce(["atomic:operations", "atomic:results"], top, (whole, key) =>
    mapMember(
      whole,
      key,
      mapObjects([key], (entry, path) => resources("data", path, entry)),
    ),
  );
};

/** A member or parameter of an extension its request didn't negotiate. */
export interface Unnegotiated {
  readonly name: string;
  readonly uri: string;
}

/** The members of `document` whose extension `Content-Type` doesn't name, by pointer. */
export const unnegotiatedMembers = (
  document: Schema.JsonObject,
  { declared, sent }: Negotiated,
): ReadonlyArray<Unnegotiated & { readonly pointer: string }> => {
  const withheld = declared.filter(({ uri }) => !sent.includes(uri));
  const found: Array<Unnegotiated & { readonly pointer: string }> = [];
  mapDocument(document, (object, path) => {
    found.push(
      ...Arr.flatMap(R.toEntries(object), ([name]) =>
        Option.toArray(
          Option.map(extensionOf(withheld, name), ({ uri }) => ({
            name,
            uri,
            pointer: [...path, name]
              .map((token) => `/${JsonPointer.escapeToken(String(token))}`)
              .join(""),
          })),
        ),
      ),
    );
    return object;
  });
  return found;
};

/** The query parameters whose extension neither header names. */
export const unnegotiatedParameters = (
  names: ReadonlyArray<string>,
  { declared, requested, sent }: Negotiated,
): ReadonlyArray<Unnegotiated> => {
  const withheld = declared.filter(({ uri }) => !sent.includes(uri) && !requested.includes(uri));
  return Arr.flatMap(names, (name) =>
    Option.toArray(Option.map(extensionOf(withheld, name), ({ uri }) => ({ name, uri }))),
  );
};

// A 2xx document without the members of `withheld`.
const withoutMembers = (
  response: HttpServerResponse.HttpServerResponse,
  withheld: ReadonlyArray<Declared>,
): HttpServerResponse.HttpServerResponse =>
  Option.match(
    // A body naming none of the namespaces is never parsed.
    encodedDocument(response, (text) =>
      Arr.some(withheld, ({ namespace }) => text.includes(`"${namespace}:`)),
    ),
    {
      onNone: () => response,
      onSome: (document) =>
        withDocument(
          response,
          mapDocument(document, (object) =>
            R.filter(object, (_, name) => Option.isNone(extensionOf(withheld, name))),
          ),
        ),
    },
  );

// A JSON:API body under a content type that also names `applied`.
const labelled = (
  response: HttpServerResponse.HttpServerResponse,
  applied: ReadonlyArray<string>,
): HttpServerResponse.HttpServerResponse =>
  Option.fromUndefinedOr(response.headers["content-type"]).pipe(
    Option.orElse(() => bodyContentType(response.body)),
    Option.map(parseMediaType),
    Option.filter(({ base }) => base === MEDIA_TYPE),
    Option.flatMap((range) =>
      Option.map(bodyText(response), (text) =>
        HttpServerResponse.setBody(
          response,
          HttpBody.text(
            text,
            mediaTypeWith([...uris(range, "ext"), ...applied], uris(range, "profile")),
          ),
        ),
      ),
    ),
    Option.getOrElse(() => response),
  );

/**
 * A 2xx response as its request negotiated it: the members of the extensions
 * `Accept` asks for, named in the content type, and no other extension's.
 */
export const applyExtensions = (
  response: HttpServerResponse.HttpServerResponse,
  { declared, requested }: Negotiated,
): HttpServerResponse.HttpServerResponse => {
  if (response.status < 200 || response.status >= 300) return response;
  const applied = declared.map(({ uri }) => uri).filter((uri) => requested.includes(uri));
  const withheld = declared.filter(({ uri }) => !applied.includes(uri));
  const stripped = Arr.isReadonlyArrayEmpty(withheld)
    ? response
    : withoutMembers(response, withheld);
  return Arr.isReadonlyArrayEmpty(applied) ? stripped : labelled(stripped, applied);
};
