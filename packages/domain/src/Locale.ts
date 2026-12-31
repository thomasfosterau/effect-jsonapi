/**
 * Locale negotiation: a request's `Accept-Language` as its reads' preference
 * list, its `Content-Language` as the locale its write is in, and the
 * locales served as the response's `Content-Language` (effect-domain
 * ADR-0012).
 *
 * @since 0.1.0
 */
import * as Array from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import { Headers, HttpEffect, HttpServerRequest, HttpServerResponse } from "effect/http";
import { HttpApiMiddleware } from "effect/http-api";
import { AcceptLanguage } from "@thomasfosterau/effect-ext/Langtag";
import { Locale } from "@thomasfosterau/effect-domain";
import { ApiError } from "@thomasfosterau/effect-jsonapi";

/**
 * The locales one request asks for.
 *
 * @category models
 * @since 0.1.0
 */
export interface Request {
  /** The locales its reads prefer, best first; none serves each instance's base locale. */
  readonly preferences: ReadonlyArray<string>;
  /** The locale its write is in, when it names one. */
  readonly target: Option.Option<Locale.Tag>;
  /** Told the locale of each resource served. */
  readonly served: (locale: Locale.Tag) => Effect.Effect<void>;
}

/**
 * The current request's locales, which `Service` and `Commands` read. Without
 * {@link Negotiation} it asks for none.
 *
 * @category services
 * @since 0.1.0
 */
export const Request: Context.Reference<Request> = Context.Reference<Request>(
  "effect-jsonapi-domain/Locale/Request",
  {
    defaultValue: () => ({
      preferences: [],
      target: Option.none(),
      served: () => Effect.void,
    }),
  },
);

/**
 * The locales an `Accept-Language` value prefers, best first. They end at
 * `*`, after which every locale is as good as an instance's base, and leave
 * out a range refused with `q=0`.
 *
 * @example
 * ```ts
 * import { Locale } from "@thomasfosterau/effect-jsonapi-domain"
 * import { deepStrictEqual } from "node:assert"
 *
 * deepStrictEqual(Locale.preferences("en;q=0.8, fr-CA, *;q=0.5, de;q=0.1"), ["fr-CA", "en"])
 * ```
 *
 * @category parsing
 * @since 0.1.0
 */
export const preferences = (header: string): ReadonlyArray<string> =>
  Array.takeWhile(
    Array.map(
      Array.filter(AcceptLanguage.parse(header), ({ quality }) => quality > 0),
      ({ range }) => range,
    ),
    (range) => range !== "*",
  );

/**
 * Negotiates the locale of every endpoint it is attached to
 * (`HttpApi.middleware`, once every group is added), served by {@link layer}:
 *
 * - `Accept-Language` is the preference list of the request's reads, so each
 *   resource is served, filtered and sorted in the first locale its instance
 *   carries, or else in its base locale.
 * - A write's `Content-Language` is the locale it is in, which
 *   `Commands.service` hands to the command. The resource it answers is
 *   served in that locale. A value that isn't one language tag is a `400`.
 * - A successful response names the locales of its resources in
 *   `Content-Language`, and every response has `Vary: Accept-Language`.
 *
 * @category services
 * @since 0.1.0
 */
export class Negotiation extends HttpApiMiddleware.Service<Negotiation>()(
  "effect-jsonapi-domain/Locale/Negotiation",
  { error: ApiError.BadRequest.wire },
) {}

const isRead = (method: string): boolean => method === "GET" || method === "HEAD";

const varyLanguage = (existing: Option.Option<string>): string =>
  Option.match(
    Option.filter(existing, (value) => value.trim() !== ""),
    {
      onNone: () => "Accept-Language",
      onSome: (value) =>
        Array.some(value.split(","), (field) =>
          Array.contains(["*", "accept-language"], field.trim().toLowerCase()),
        )
          ? value
          : `${value}, Accept-Language`,
    },
  );

const respond = (
  response: HttpServerResponse.HttpServerResponse,
  locales: ReadonlyArray<Locale.Tag>,
): HttpServerResponse.HttpServerResponse => {
  const varied = HttpServerResponse.setHeader(
    response,
    "vary",
    varyLanguage(Headers.get(response.headers, "vary")),
  );
  return response.status < 300 && Array.isReadonlyArrayNonEmpty(locales)
    ? HttpServerResponse.setHeader(varied, "content-language", locales.join(", "))
    : varied;
};

// The locale a write's `Content-Language` names, if it sends one.
const targetOf = (
  request: HttpServerRequest.HttpServerRequest,
): Effect.Effect<Option.Option<Locale.Tag>, ApiError.BadRequest> =>
  Option.match(
    Option.filter(Headers.get(request.headers, "content-language"), () => !isRead(request.method)),
    {
      onNone: () => Effect.succeedNone,
      onSome: (value) =>
        Effect.fromOption(Locale.parse(value.trim())).pipe(
          Effect.mapBoth({
            onSuccess: Option.some,
            onFailure: () =>
              new ApiError.BadRequest({
                detail: "Content-Language must be the one language tag the document is written in",
              }),
          }),
        ),
    },
  );

/**
 * Serves {@link Negotiation}.
 *
 * @category layers
 * @since 0.1.0
 */
export const layer: Layer.Layer<Negotiation> = Layer.succeed(
  Negotiation,
  Effect.fnUntraced(function* (httpEffect) {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const locales = yield* Ref.make<ReadonlyArray<Locale.Tag>>([]);
    // Registered before anything can fail, so an error varies too.
    yield* HttpEffect.appendPreResponseHandler((_, response) =>
      Effect.map(Ref.get(locales), (served) => respond(response, served)),
    );
    const target = yield* targetOf(request);
    const accepted = Option.match(Headers.get(request.headers, "accept-language"), {
      onNone: () => [],
      onSome: preferences,
    });
    return yield* Effect.provideService(httpEffect, Request, {
      preferences: [...Option.toArray(target), ...accepted],
      target,
      served: (locale) => Ref.update(locales, (seen) => Array.dedupe([...seen, locale])),
    });
  }),
);
