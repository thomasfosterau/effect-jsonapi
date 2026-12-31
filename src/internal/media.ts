/**
 * JSON:API media type constants.
 *
 * Deliberately imports nothing but the `effect` barrel: these constants are
 * reachable from the schema-only entry point, so binding them to
 * `effect/http-api` here would put the HTTP surface back into that entry
 * point's graph. The annotation helpers that *do* need `HttpApiSchema` live in
 * the public {@link MediaType} module, re-exported for internal use from
 * `./httpMedia.js`.
 *
 * @since 0.1.0
 * @internal
 */
import * as Array from "effect/Array";
import * as Option from "effect/Option";

/**
 * The JSON:API media type, per
 * {@link https://jsonapi.org/format/1.1/#content-negotiation-all the spec}.
 *
 * Re-exported from the package root as `MEDIA_TYPE`.
 *
 * @example
 * ```ts
 * import { MEDIA_TYPE } from "@thomasfosterau/effect-jsonapi"
 *
 * MEDIA_TYPE // "application/vnd.api+json"
 * ```
 *
 * @since 0.1.0
 * @category constants
 */
export const MEDIA_TYPE = "application/vnd.api+json";

/**
 * The atomic operations extension URI, per https://jsonapi.org/ext/atomic/
 *
 * @since 0.1.0
 * @category constants
 * @internal
 */
export const ATOMIC_EXTENSION_URI = "https://jsonapi.org/ext/atomic";

/**
 * The base media type of one `Content-Type` / `Accept` entry: everything
 * before the first `;`, trimmed and lowercased.
 *
 * The single definition of "which media type is this?", shared by the server's
 * §5 negotiation (which then inspects the parameters and the `q` weight) and
 * the client's header stamping (which only needs the base type).
 *
 * @since 0.15.0
 * @category utils
 * @internal
 */
export const baseMediaType = (entry: string): string =>
  (entry.split(";", 1)[0] ?? "").trim().toLowerCase();

/**
 * The JSON:API media type carrying an `ext` parameter for the given extension
 * URIs and a `profile` parameter for the given profile URIs — the exact
 * string the spec calls for, and the one the package's own §5 parser
 * accepts: each a single space-separated, double-quoted URI list.
 *
 * The single definition of "the media type this api speaks", shared by the
 * server (response body annotations) and the client (`Accept` /
 * `Content-Type` stamping), so the two cannot drift.
 *
 * @since 0.15.0
 * @category constructors
 * @internal
 */
export const mediaTypeWith = (
  extensions?: ReadonlyArray<string>,
  profiles?: ReadonlyArray<string>,
): string => [MEDIA_TYPE, ...uriList("ext", extensions), ...uriList("profile", profiles)].join(";");

/**
 * The `Accept` value that asks for `extensions` where the endpoint answering
 * supports them all, and for the plain document from one that doesn't: a
 * redirect can lead to an endpoint that supports fewer than the one called.
 *
 * @internal
 */
export const acceptPreferring = (
  extensions: ReadonlyArray<string>,
  always: ReadonlyArray<string> = [],
): string =>
  Array.isReadonlyArrayEmpty(extensions)
    ? mediaTypeWith(always)
    : `${mediaTypeWith([...always, ...extensions])}, ${mediaTypeWith(always)};q=0.9`;

// One media type parameter carrying a space-separated, double-quoted URI
// list, or none for an absent or empty list.
const uriList = (name: string, uris?: ReadonlyArray<string>): ReadonlyArray<string> =>
  uris === undefined || Array.isReadonlyArrayEmpty(uris)
    ? []
    : [`${name}="${Array.dedupe(uris).join(" ")}"`];

/**
 * The JSON:API media type carrying the atomic operations `ext` parameter.
 *
 * @since 0.1.0
 * @category constants
 * @internal
 */
export const ATOMIC_MEDIA_TYPE = mediaTypeWith([ATOMIC_EXTENSION_URI]);

/** One `;`-separated part of a media type entry, split at its first `=`. */
const parseParameter = (part: string): readonly [name: string, value: string] => {
  const eq = part.indexOf("=");
  const name = (eq === -1 ? part : part.slice(0, eq)).trim().toLowerCase();
  const value = eq === -1 ? "" : part.slice(eq + 1).trim();
  return [name, value];
};

/** A parameter value with its surrounding double quotes removed (ext / profile URI lists are quoted). */
const unquote = (value: string): string =>
  value.startsWith('"') && value.endsWith('"') && value.length >= 2 ? value.slice(1, -1) : value;

/**
 * RFC 9110 §12.4.2: `qvalue = ( "0" [ "." 0*3DIGIT ] ) / ( "1" [ "." 0*3("0") ] )`.
 * The `weight` rule is `OWS ";" OWS "q=" qvalue`, so a quoted value is not a
 * `qvalue` either. `Number()` alone would read `""` and `"0x0"` as `0` (a
 * refusal), `"-1"` and `"1e-9"` as weights at or below zero, and `"2"` as a
 * weight above the `1` ceiling.
 */
const QVALUE = /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/;

// One media range of an `Accept` / `Content-Type` value: its lowercased base,
// its parameters in order, and its `q` weight (`None` when malformed).
interface MediaRange {
  readonly base: string;
  readonly parameters: ReadonlyArray<readonly [name: string, value: string]>;
  readonly weight: Option.Option<number>;
}

/**
 * Splits one media type entry into its (lowercased) base type, its media type
 * parameters, and its weight.
 *
 * Per RFC 9110 §12.4.2, `q` is not a media type parameter: it is the weight
 * of an `Accept` entry, and it terminates the media type's parameter list.
 * Everything before `q` is a media type parameter (subject to the ext/profile
 * whitelist); `q` itself and everything after it are accept-extension
 * parameters that belong to the header field, not the media type, and are
 * never checked against that whitelist. Splitting is therefore positional,
 * not a name-based filter: `;profile="…";q=0.8` has one media type parameter;
 * `;q=0.8;foo=bar` has none.
 *
 * `weight` defaults to `1` (RFC 9110 §12.4.2) when the entry carries no `q`,
 * and is `None` when the entry carries a malformed `q` — one outside the
 * `qvalue` grammar (`0` to `1`, at most three decimals). Both callers (the
 * §5 middleware and a host's representation negotiation) read a malformed
 * weight as the default `1` — never a refusal — but the parser reports it
 * rather than deciding, so a `q=0` refusal stays distinguishable from it.
 *
 * @internal
 */
export const parseMediaType = (entry: string): MediaRange => {
  const [first, ...rest] = entry.split(";");
  const parameters: Array<readonly [name: string, value: string]> = [];
  // `q` terminates the media type's parameter list; it and everything after
  // it are accept-extension parameters of the header field.
  const quality = Array.findFirst(rest, (part) => {
    const [name, value] = parseParameter(part);
    if (name === "q") return Option.some(value);
    parameters.push([name, unquote(value)] as const);
    return Option.none();
  });
  const weight = Option.match(quality, {
    onNone: () => Option.some(1),
    onSome: (value) => (QVALUE.test(value) ? Option.some(Number(value)) : Option.none()),
  });
  return { base: baseMediaType(first ?? ""), parameters, weight };
};

/**
 * JSON:API §5: a JSON:API media type instance is acceptable when its only
 * parameters are `ext` and `profile`, and every `ext` URI is supported.
 * Unsupported profiles are ignored (never rejected), per the spec.
 *
 * @internal
 */
export const parametersAreAcceptable = (
  parameters: ReadonlyArray<readonly [name: string, value: string]>,
  extensions: ReadonlyArray<string>,
): boolean => {
  return Array.every(parameters, ([name, value]) => {
    if (name === "profile") return true;
    if (name === "ext") {
      const uris = value.split(" ").filter((uri) => uri !== "");
      return uris.every((uri) => extensions.includes(uri));
    }
    // Any parameter other than ext / profile is unacceptable.
    return false;
  });
};

/**
 * Whether a `Vary` header value names `Accept`, or is `*`, which varies on
 * every request header.
 *
 * @internal
 */
export const variesOnAccept = (vary?: string): boolean =>
  vary !== undefined &&
  Array.some(vary.split(","), (field) => {
    const name = field.trim().toLowerCase();
    return name === "accept" || name === "*";
  });

/**
 * `existing` (a `Vary` header value, possibly absent) with `Accept` added
 * unless {@link variesOnAccept} already holds. JSON:API 1.1 §6.3: a server
 * that supports `ext` or `profile` SHOULD send `Vary: Accept` on every response.
 *
 * @internal
 */
export const varyAccept = (existing?: string): string => {
  if (existing === undefined || existing.trim() === "") return "Accept";
  return variesOnAccept(existing) ? existing : `${existing}, Accept`;
};
