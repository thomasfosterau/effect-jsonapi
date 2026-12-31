/**
 * The requests MCP tool calls make of the api they are derived from, and what
 * the tools read back from the responses.
 *
 * @internal
 */
import * as Array from "effect/Array";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import { HttpServerError, HttpServerRequest } from "effect/http";
import type { HttpServerResponse } from "effect/http";
import type { HttpApiEndpoint } from "effect/http-api";
import { HEADER as IDEMPOTENCY_KEY, REPLAY_HEADER } from "../../Idempotency.js";
import { declaredKeys } from "../canonical.js";
import { escape } from "../filter.js";
import { stringify } from "../json.js";
import { isJsonArray, isJsonObject, unlinkedIncluded } from "../linkage.js";
import { declaredExtensions } from "../appliedExtensions.js";
import { acceptPreferring, mediaTypeWith } from "../media.js";
import { definedMember } from "../members.js";
import { bodyText } from "../responseBody.js";
import { filterVocabulary } from "../vocabulary.js";

/** The api's router, as one effect per request. */
export type App<E, R> = Effect.Effect<
  HttpServerResponse.HttpServerResponse,
  E,
  HttpServerRequest.HttpServerRequest | Scope.Scope | R
>;

const Scalar = Schema.Union([Schema.String, Schema.Finite, Schema.Boolean]);
type Scalar = typeof Scalar.Type;

/** One filter condition's value: several where the operator takes a list. */
export const FilterValue = Schema.Union([Scalar, Schema.Array(Scalar)]);
export type FilterValue = typeof FilterValue.Type;

/** The value of a tool's `filter` argument. */
export type Filters = Record.ReadonlyRecord<
  string,
  Scalar | Record.ReadonlyRecord<string, FilterValue>
>;

/** Every argument a derived tool may declare; each declares a subset. */
export interface Arguments {
  readonly type?: string;
  readonly id?: string;
  readonly relationship?: string;
  readonly path?: Record.ReadonlyRecord<string, string>;
  readonly include?: ReadonlyArray<string>;
  readonly filter?: string | Filters;
  readonly sort?: ReadonlyArray<string>;
  readonly pageSize?: number;
  readonly cursor?: string;
  readonly document?: unknown;
  readonly ifMatch?: string;
  readonly idempotencyKey?: string;
  readonly dryRun?: boolean;
}

/** A response as the tools read it: its status, headers and JSON body. */
export interface Answer {
  readonly status: number;
  readonly headers: Record.ReadonlyRecord<string, string>;
  readonly document: Option.Option<Schema.JsonObject>;
}

// Error bodies and success bodies alike are JSON:API documents.
const parseDocument = (response: HttpServerResponse.HttpServerResponse) =>
  bodyText(response).pipe(
    Option.filter((text) => text !== ""),
    Option.flatMap(Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))),
    Option.filter(isJsonObject),
  );

/** The request a call sends, before the caller's own headers. */
export interface Call {
  readonly endpoint: HttpApiEndpoint.Top;
  readonly args: Arguments;
  readonly query?: Record.ReadonlyRecord<string, string>;
  readonly body?: unknown;
  readonly idempotencyKey?: string;
}

const pathOf = ({ endpoint, args }: Call): string =>
  endpoint.path.replace(/:(\w+)/g, (_, name: string) =>
    encodeURIComponent((name === "id" ? args.id : args.path?.[name]) ?? ""),
  );

// The api's own address of a location it named, whatever origin it gave.
const localUrl = (location: string, from: string): string => {
  const { pathname, search } = new URL(location, from);
  return new URL(`${pathname}${search}`, "http://localhost").href;
};

// One request through the router.
const answered = <E, R>(app: App<E, R>, request: Request): Effect.Effect<Answer, never, R> =>
  app.pipe(
    Effect.provideService(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(request)),
    Effect.scoped,
    Effect.catchCause((cause) =>
      Cause.hasInterrupts(cause)
        ? Effect.interrupt
        : Effect.andThen(
            Effect.logError("McpTools: the api failed to answer a tool call", cause),
            Effect.map(HttpServerError.causeResponse(cause), ([response]) => response),
          ),
    ),
    Effect.map((response) => ({
      status: response.status,
      headers: { ...response.headers },
      document: parseDocument(response),
    })),
  );

/**
 * Sends one request through the api's router, in process. A failure or defect
 * the api doesn't answer itself becomes the response effect's server gives it.
 */
export const send = <E, R>(
  app: App<E, R>,
  headers: Record.ReadonlyRecord<string, string>,
  call: Call,
): Effect.Effect<Answer, never, R> => {
  const search = new URLSearchParams(call.query).toString();
  const path = pathOf(call);
  const extensions = declaredExtensions(call.endpoint).map(({ uri }) => uri);
  const request = new Request(`http://localhost${path}${search === "" ? "" : `?${search}`}`, {
    method: call.endpoint.method,
    headers: {
      ...headers,
      accept: acceptPreferring(extensions),
      ...definedMember(
        "content-type",
        call.body === undefined ? undefined : mediaTypeWith(extensions),
      ),
      ...definedMember("if-match", call.args.ifMatch),
      ...definedMember(IDEMPOTENCY_KEY, call.idempotencyKey),
    },
    ...definedMember("body", call.body === undefined ? undefined : stringify(call.body)),
  });
  return Effect.flatMap(answered(app, request), (answer) => {
    // A finished job answers a read with a 303 to what it produced.
    const location = answer.headers["location"];
    return answer.status === 303 && location !== undefined && URL.canParse(location, request.url)
      ? answered(app, new Request(localUrl(location, request.url), { headers: request.headers }))
      : Effect.succeed(answer);
  });
};

/** Whether the answer was replayed for a reused idempotency key. */
export const isReplay = (answer: Answer): boolean => answer.headers[REPLAY_HEADER] === "true";

// ---------------------------------------------------------------------------
// The query
// ---------------------------------------------------------------------------

/** The wire keys an endpoint's query declares. */
export const queryKeys = (endpoint: HttpApiEndpoint.Top): ReadonlyArray<string> =>
  Option.match(Option.fromUndefinedOr(endpoint.query), {
    onNone: () => [],
    onSome: (query) => declaredKeys(query.ast),
  });

/** The parameter that sets an endpoint's page size, if it has one. */
export const sizeKey = (endpoint: HttpApiEndpoint.Top): Option.Option<string> =>
  Array.findFirst(queryKeys(endpoint), (key) => key === "page[size]" || key === "page[limit]");

/** Whether an endpoint's `filter` is spelled in the bracket grammar. */
const speaksGrammar = (endpoint: HttpApiEndpoint.Top): boolean =>
  Option.exists(
    Option.flatMap(Option.fromUndefinedOr(endpoint.query), ({ ast }) => filterVocabulary(ast)),
    ({ operators }) => operators !== undefined,
  );

const filterPairs = (
  filter: string | Filters,
  literal: (value: Scalar) => string,
): Record.ReadonlyRecord<string, string> =>
  Predicate.isString(filter)
    ? { filter }
    : Record.fromEntries(
        Array.flatMap(Record.toEntries(filter), ([field, condition]) =>
          Predicate.isObject(condition)
            ? Array.map(
                Record.toEntries(condition),
                ([operator, value]) =>
                  [
                    `filter[${field}][${operator}]`,
                    Array.ensure(value).map(literal).join(","),
                  ] as const,
              )
            : [[`filter[${field}]`, literal(condition)] as const],
        ),
      );

/** The query a read's arguments ask for, without its page. */
export const readQuery = (
  endpoint: HttpApiEndpoint.Top,
  args: Arguments,
): Record.ReadonlyRecord<string, string> => ({
  ...definedMember("include", args.include?.join(",")),
  ...definedMember("sort", args.sort?.join(",")),
  ...filterPairs(
    args.filter ?? {},
    speaksGrammar(endpoint) ? (value) => escape(String(value)) : String,
  ),
});

// ---------------------------------------------------------------------------
// Pages
// ---------------------------------------------------------------------------

// Where the next call resumes: the api's own page parameters, and how many of
// that page's rows earlier calls already returned.
const Cursor = Schema.fromJsonString(
  Schema.Struct({
    page: Schema.Record(Schema.String, Schema.String),
    skip: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  }),
);
type Cursor = typeof Cursor.Type;

const CursorText = Schema.StringFromBase64Url.pipe(Schema.decodeTo(Cursor));
const encodeCursor = Schema.encodeSync(CursorText);

/** The cursor a client sent back, or `None` when no tool made it. */
export const readCursor = (text: string): Option.Option<Cursor> =>
  Option.filter(Schema.decodeOption(CursorText)(text), ({ page }) =>
    Record.keys(page).every((key) => key.startsWith("page[")),
  );

/** Where a listing starts without a cursor. */
export const firstPage: Cursor = { page: {}, skip: 0 };

const nextHref = (document: Schema.JsonObject): Option.Option<string> => {
  const { links } = document;
  if (!isJsonObject(links)) return Option.none();
  const { next } = links;
  return Option.liftPredicate(Predicate.isString)(isJsonObject(next) ? next["href"] : next);
};

const nextPage = (document: Schema.JsonObject): Option.Option<Cursor> =>
  Option.map(nextHref(document), (href) => ({
    page: Record.filter(
      Record.fromEntries(new URL(href, "http://localhost").searchParams),
      (_, key) => key.startsWith("page["),
    ),
    skip: 0,
  }));

const withMember = (
  document: Schema.JsonObject,
  name: string,
  value: Schema.Json,
): Schema.JsonObject => Record.fromEntries([...Record.toEntries(document), [name, value] as const]);

/** The `include`d resources the primary data still links to. */
const linkedOnly = (document: Schema.JsonObject): Schema.JsonObject => {
  const unlinked = unlinkedIncluded(document);
  const { included } = document;
  return isJsonArray(included)
    ? withMember(
        document,
        "included",
        included.filter((member) => !unlinked.some((other) => other === member)),
      )
    : document;
};

/** A page of a collection document, and where the next one starts. */
export interface Cut {
  readonly document: Schema.JsonObject;
  readonly nextCursor?: string;
}

/**
 * At most `limit` rows of a collection document, and the cursor of what
 * follows. An endpoint that pages in larger steps, or not at all, is cut here.
 */
export const pageOf = (document: Schema.JsonObject, cursor: Cursor, limit: number): Cut => {
  const { data } = document;
  if (!isJsonArray(data)) return { document };
  const end = cursor.skip + limit;
  const next =
    data.length > end ? Option.some<Cursor>({ page: cursor.page, skip: end }) : nextPage(document);
  const whole = cursor.skip === 0 && data.length <= end;
  return {
    document: whole
      ? document
      : linkedOnly(withMember(document, "data", data.slice(cursor.skip, end))),
    ...definedMember("nextCursor", Option.getOrUndefined(Option.map(next, encodeCursor))),
  };
};
