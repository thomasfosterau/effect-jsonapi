/**
 * How a client waits for an accepted creation: what it keeps of a 202, and
 * the request that asks the job how it is doing.
 *
 * @internal
 */
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Headers from "effect/http/Headers";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import type { Asynchronous } from "./jobs.js";
import { definedMember } from "./members.js";
import { serviceFree } from "./schemaExt.js";

/** A job that is not finished: its document, and how long the server asked to wait. */
export class Unfinished extends Schema.TaggedError<Unfinished, { readonly brand: unique symbol }>()(
  "Client.Unfinished",
  {
    job: Schema.Unknown,
    failed: Schema.Boolean,
    retryAfter: Schema.Duration,
  },
) {}

/** An accepted creation, whose client fails with `E` and needs `R`. */
export interface Waiting<E, R> {
  readonly location: string;
  /** What the 202 itself said. */
  readonly accepted: Effect.Effect<never, Unfinished>;
  /** Asks the job once: the finished work's document, or `Unfinished`. */
  readonly ask: Effect.Effect<
    unknown,
    E | Unfinished | HttpClientError.HttpClientError | Schema.SchemaError,
    R
  >;
}

// `Retry-After` is a number of seconds or an HTTP date (RFC 9110 §10.2.3);
// anything else asks for no wait.
const retryAfterOf = (headers: Headers.Headers): Effect.Effect<Duration.Duration> => {
  const value = headers["retry-after"]?.trim() ?? "";
  if (/^\d+$/.test(value)) return Effect.succeed(Duration.seconds(Number(value)));
  return Option.match(DateTime.make(value), {
    onNone: () => Effect.succeed(Duration.zero),
    onSome: (at) =>
      Effect.map(Clock.currentTimeMillis, (now) =>
        Duration.millis(Math.max(0, DateTime.toEpochMillis(at) - now)),
      ),
  });
};

const hasFailed = Schema.is(
  Schema.Struct({
    data: Schema.Struct({ attributes: Schema.Struct({ status: Schema.Literal("failed") }) }),
  }),
);

const unfinished = (
  { body: job }: { readonly body: unknown },
  response: HttpClientResponse.HttpClientResponse,
): Effect.Effect<never, Unfinished> =>
  Effect.flatMap(retryAfterOf(response.headers), (retryAfter) =>
    Effect.fail(new Unfinished({ job, failed: hasFailed(job), retryAfter })),
  );

// Headers that describe the creation, not who is asking.
const OF_THE_CREATION = [
  "content-type",
  "content-length",
  "idempotency-key",
  "if-match",
  "if-none-match",
];

type Ask<E, R> = (location: string) => Effect.Effect<HttpClientResponse.HttpClientResponse, E, R>;

// Asks for `location` through `client`, as `sent`, the creation, was sent. The
// URL is resolved already, so whatever base the client prepends is put aside;
// its other request transforms run again, for a token that is still fresh.
// Another origin is told only what to answer with.
const asking =
  <E, R>(
    client: HttpClient.HttpClient.With<E, R>,
    sent: HttpClientRequest.HttpClientRequest,
  ): Ask<E, R> =>
  (location) => {
    const url = URL.canParse(location, sent.url) ? new URL(location, sent.url).href : location;
    const sameOrigin =
      !URL.canParse(url) ||
      (URL.canParse(sent.url) && new URL(url).origin === new URL(sent.url).origin);
    const request = sameOrigin
      ? client
          .preprocess(
            HttpClientRequest.get(url, {
              headers: Headers.removeMany(sent.headers, OF_THE_CREATION),
            }),
          )
          .pipe(Effect.map(HttpClientRequest.setUrl(url)))
      : Effect.succeed(
          HttpClientRequest.get(url, { headers: definedMember("accept", sent.headers["accept"]) }),
        );
    return client.postprocess(request);
  };

// Keyed by response, so what a client fails with and needs is no longer known
// here: `Client.awaitCompletion` takes it from the creation's own effect.
const accepted = new WeakMap<HttpClientResponse.HttpClientResponse, Ask<unknown, unknown>>();

/**
 * Notes, for each 202 a client receives, how to ask for the job it accepted
 * through the same client, for {@link waitingFor}.
 */
export const noting = <E, R>(
  client: HttpClient.HttpClient.With<E, R>,
): HttpClient.HttpClient.With<E, R> =>
  HttpClient.transform(client, (effect, request) =>
    Effect.tap(effect, (response) =>
      Effect.sync(() => {
        if (response.status === 202) accepted.set(response, asking(client, request));
      }),
    ),
  );

const PrimaryType = Schema.Struct({ data: Schema.Struct({ type: Schema.String }) });

// How to wait for the job at `location`, through `ask`.
const waiting = <E, R>(
  { document, job, jobDocument }: Asynchronous,
  location: string,
  ask: Ask<E, R>,
  accepted: Effect.Effect<never, Unfinished>,
): Waiting<E, R> => ({
  location,
  accepted,
  ask: Effect.gen(function* () {
    const answer = yield* Effect.flatMap(ask(location), HttpClientResponse.filterStatusOk);
    const body = yield* answer.json;
    const { data } = yield* Schema.decodeUnknownEffect(PrimaryType)(body);

    const decode = (schema: Schema.Top) =>
      Schema.decodeEffect(serviceFree(Schema.toCodecJson(schema)))(body);
    return data.type === job
      ? yield* unfinished({ body: yield* decode(jobDocument) }, answer)
      : yield* decode(document);
  }),
});

/** How to wait for the work a 202 accepted, or none for any other answer. */
export const waitingFor = (
  asynchronous: Asynchronous,
  value: { readonly body: unknown },
  response: HttpClientResponse.HttpClientResponse,
): Option.Option<Waiting<unknown, unknown>> =>
  Option.map(
    Option.all({
      ask: Option.fromUndefinedOr(accepted.get(response)),
      location: Option.fromUndefinedOr(response.headers["content-location"]),
    }),
    ({ ask, location }) => waiting(asynchronous, location, ask, unfinished(value, response)),
  );
