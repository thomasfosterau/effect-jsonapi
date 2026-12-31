/**
 * Reading back a response the router has already encoded.
 *
 * Three middlewares look at the bytes an endpoint produced rather than at the
 * value its handler returned: `Idempotency.layer` records them for replay,
 * `Middleware.layerCreatedLocation` derives a 201's `Location` from the
 * document's `self` link, and `Middleware.SchemaErrors` applies sparse
 * fieldsets to and re-checks full linkage on the document as encoded. All need the same answer to
 * "what text is this body", and all must treat a body they cannot read as
 * "leave it alone".
 */
import * as Formatter from "effect/Formatter";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { render } from "./json.js";
import { MEDIA_TYPE } from "./media.js";
import { isJsonObject, unlinkedIncluded } from "./linkage.js";

/**
 * The response text of a body whose bytes are already settled — everything the
 * package's own endpoints emit. `None` means "this response cannot be
 * reproduced byte for byte" (a stream, a form, a raw value the platform will
 * serialise later).
 */
export const bodyText = (
  response: HttpServerResponse.HttpServerResponse,
): Option.Option<string> => {
  const body = response.body;
  return Match.value(body).pipe(
    Match.tag("Empty", () => Option.some("")),
    Match.tag("Uint8Array", (body) => Option.some(new TextDecoder().decode(body.body))),
    Match.tag("Raw", (body) => Option.liftPredicate(body.body, Predicate.isString)),
    Match.orElse(() => Option.none<string>()),
  );
};

/** A link member, spelled as a URL string or as a link object. */
const Link = Schema.Union([Schema.String, Schema.Struct({ href: Schema.String })]);

/** Anything carrying `links.self`: a resource object, or the top-level document. */
const SelfLinked = Schema.Struct({ links: Schema.Struct({ self: Link }) });

/** The body text, parsed once; both lookups below read the parsed value. */
const parseJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

/** The created resource's own `data.links.self`. */
const decodeResourceSelf = Schema.decodeUnknownOption(Schema.Struct({ data: SelfLinked }));

/** The document's top-level `links.self`. */
const decodeDocumentSelf = Schema.decodeUnknownOption(SelfLinked);

/** The URL of a link, whichever way it is spelled. */
const href = (link: typeof Link.Type): string => (Predicate.isString(link) ? link : link.href);

// `Location` is a URI-reference (RFC 9110 §10.2.2), and RFC 3986 spells one in
// visible US-ASCII only: no space, no tab, no CR or LF (which the platform
// would throw writing), no byte above 0x7E. A link outside that is not a
// `Location`, so the header is omitted rather than sent malformed.
const URI_REFERENCE = /^[\x21-\x7e]+$/;

/**
 * The `Location` a JSON:API document names for the resource it carries: the
 * primary resource's `data.links.self`, else the document's own `links.self`,
 * copied verbatim. `None` when the text is not JSON, neither link is present
 * as a string or a link object with a string `href`, or the link is not a
 * URI-reference.
 */
const documentLocation = (text: string): Option.Option<string> =>
  Option.flatMap(parseJson(text), (document) =>
    decodeResourceSelf(document).pipe(
      Option.map(({ data }) => data.links.self),
      Option.orElse(() => Option.map(decodeDocumentSelf(document), ({ links }) => links.self)),
      Option.map(href),
      Option.filter((location) => URI_REFERENCE.test(location)),
    ),
  );

/**
 * A 201 with its `Location` derived from its body's `self` link (see
 * {@link documentLocation}). Any other status, a response that already
 * carries `Location`, an unreadable body, and a body naming no usable link
 * all pass through unchanged.
 */
export const withCreatedLocation = (
  response: HttpServerResponse.HttpServerResponse,
): HttpServerResponse.HttpServerResponse => {
  if (response.status !== 201 || response.headers["location"] !== undefined) return response;
  return bodyText(response).pipe(
    Option.flatMap(documentLocation),
    Option.match({
      onNone: () => response,
      onSome: (location) => HttpServerResponse.setHeader(response, "location", location),
    }),
  );
};

// One member of a label: a string as itself, anything else through
// `Formatter.format`, since parsed JSON can put an object with its own
// `toString` member there and `String` would throw on it. A member the object
// lacks reads as `undefined` at runtime (the index signature does not say so),
// which `Formatter.format` shows as such.
const part = (value?: Schema.Json): string =>
  Predicate.isString(value) ? value : Formatter.format(value);

// The body text as a JSON value, for the fieldset and linkage checks. Stricter than
// `parseJson` (a non-finite number is not JSON), which costs nothing here: the
// router writes these bodies with `JSON.stringify`, which never emits one.
const parseJsonValue = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json));

// A member as `type:id` (or `type:lid`) for the violation message, as the
// document builders name one.
const label = (member: Schema.JsonObject): string =>
  `${part(member["type"])}:${part(member["id"] ?? member["lid"])}`;

/**
 * A 2xx response's encoded document, parsed once for the checks that read it
 * back. `None` for any other status, a body that cannot be read or is not a
 * JSON object, and a body text `wanted` passes over, which is never parsed.
 */
export const encodedDocument = (
  response: HttpServerResponse.HttpServerResponse,
  wanted: (text: string) => boolean,
): Option.Option<Schema.JsonObject> => {
  if (response.status < 200 || response.status >= 300) return Option.none();
  return bodyText(response).pipe(
    Option.filter(wanted),
    Option.flatMap(parseJsonValue),
    Option.filter(isJsonObject),
  );
};

/**
 * The `included` members of an encoded document that its primary data cannot
 * reach through resource linkage (`Linkage.unlinkedIncluded`, the walk the
 * conformance kit's `spec/document/full-linkage` rule makes), as `type:id`
 * labels in document order.
 *
 * It reads what the wire carries: encoding through the endpoint's schema drops
 * a relationship the resource does not declare, so a member linked only
 * through one is reported here although the builders' check passed it.
 * `fields` is the request's sparse fieldsets, which carry the spec's
 * exemption (`Linkage.unlinkedIncluded`).
 */
export const unlinkedLabels = (
  document: Schema.JsonObject,
  fields?: Parameters<typeof unlinkedIncluded>[1],
): ReadonlyArray<string> => unlinkedIncluded(document, fields).map(label);

/**
 * The content type a body carries, which a response built by the router keeps
 * there rather than in its headers.
 */
export const bodyContentType = (body: HttpBody.HttpBody): Option.Option<string> =>
  Predicate.hasProperty(body, "contentType") && Predicate.isString(body.contentType)
    ? Option.some(body.contentType)
    : Option.none();

/** `response` with `document` as its body, under the content type it had. */
export const withDocument = (
  response: HttpServerResponse.HttpServerResponse,
  document: Schema.JsonObject,
): HttpServerResponse.HttpServerResponse =>
  HttpServerResponse.setBody(
    response,
    HttpBody.text(
      render(document),
      Option.fromUndefinedOr(response.headers["content-type"]).pipe(
        Option.orElse(() => bodyContentType(response.body)),
        Option.getOrElse(() => MEDIA_TYPE),
      ),
    ),
  );
