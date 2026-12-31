/**
 * MCP tools and resource templates derived from a JSON:API `HttpApi`. A tool
 * call runs as a request through the api's own router, in process, so its
 * middleware, policies, validation and idempotency apply as they do over HTTP.
 *
 * @since 0.34.0
 */
import * as Array from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as JsonPatch from "effect/JsonPatch";
import * as Layer from "effect/Layer";
import * as MutableHashSet from "effect/MutableHashSet";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as SchemaAST from "effect/SchemaAST";
import { McpSchema, McpServer, Prompt, Tool, Toolkit } from "effect/ai";
import { SecureRandom } from "effect/crypto";
import { HttpRouter } from "effect/http";
import type { HttpApi, HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { HttpApiSchema, OpenApi } from "effect/http-api";
import * as Idempotency from "./Idempotency.js";
import type { EndpointNames } from "./Registry.js";
import * as Resource from "./Resource.js";
import { Annotation as Conditional } from "./internal/conditional.js";
import { declarationError } from "./internal/errors.js";
import { stringify } from "./internal/json.js";
import {
  type Answer,
  type App,
  type Arguments,
  type Call,
  FilterValue,
  firstPage,
  isReplay,
  pageOf,
  queryKeys,
  readCursor,
  readQuery,
  send,
  sizeKey,
} from "./internal/mcp/calls.js";
import { MEDIA_TYPE } from "./internal/media.js";
import { definedMember } from "./internal/members.js";
import { AtomicOperation, type Kind, Operation } from "./internal/operation.js";
import { serviceFree } from "./internal/schemaExt.js";
import { filterVocabulary, includeValues, sortValues } from "./internal/vocabulary.js";
import { strategyOf } from "./internal/strategy.js";
import { spaced } from "./internal/words.js";

// ---------------------------------------------------------------------------
// What a tool answers
// ---------------------------------------------------------------------------

/**
 * The failure a derived tool returns: the error objects of the api's own
 * JSON:API error document.
 *
 * @since 0.34.0
 * @category schemas
 */
export const Failure = Schema.Struct({
  errors: Schema.Array(
    Schema.Struct({
      status: Schema.optionalKey(Schema.String),
      code: Schema.optionalKey(Schema.String),
      title: Schema.optionalKey(Schema.String),
      detail: Schema.optionalKey(Schema.String),
      source: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
      meta: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
    }),
  ),
}).annotate({ description: "A JSON:API error document." });

/**
 * The decoded type of {@link Failure}.
 *
 * @since 0.34.0
 * @category models
 */
export type Failure = typeof Failure.Type;

/**
 * What a derived tool answers. A tool's output schema declares only the
 * members it can carry.
 *
 * @since 0.34.0
 * @category models
 */
export interface Success {
  /** The JSON:API document the api answered with, if it sent one. */
  readonly document?: unknown;
  /** Pass it back as `cursor` for the next page; absent on the last one. */
  readonly nextCursor?: string;
  /** The resource's version, for a write's `ifMatch`. */
  readonly etag?: string;
  /** The write ran earlier under the same key; this is its first result. */
  readonly replayed?: true;
  /** Nothing was saved. */
  readonly dryRun?: true;
  /** What a dry run would change in the resource, as a JSON Patch. */
  readonly changes?: JsonPatch.JsonPatch;
}

/**
 * The scope a tool needs, as an annotation on it: any one of them for a tool
 * that reads several resource types. A server reads it to hide the tools a
 * caller can't use, or to answer 403 `insufficient_scope`.
 *
 * @since 0.34.0
 * @category annotations
 */
export class Scopes extends Context.Service<Scopes, ReadonlyArray<string>>()(
  "effect-jsonapi/McpTools/Scopes",
) {}

/**
 * A derived tool. `R` is what the api needs from each request.
 *
 * @since 0.34.0
 * @category models
 */
export type DerivedTool<R = never> = Tool.Tool<
  string,
  {
    readonly parameters: Schema.Codec<object, unknown>;
    readonly success: Schema.Codec<Success, unknown>;
    readonly failure: typeof Failure;
    readonly failureMode: "return";
  },
  R
>;

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

/**
 * Runs a write and undoes it, answering what it answered.
 *
 * @since 0.34.0
 * @category models
 */
export type Rollback = <A, E, R>(write: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;

/**
 * Options of {@link fromApi}.
 *
 * @since 0.34.0
 * @category models
 */
export interface Options<
  Groups extends HttpApiGroup.Constraint,
  HeaderServices = never,
  E = never,
  RollbackServices = never,
> {
  /** The groups to derive read tools from. Defaults to all of them. */
  readonly groups?: ReadonlyArray<HttpApiGroup.Identifier<Groups>>;
  /**
   * `"byType"` (the default) gives each collection its own tool,
   * `list_articles`, whose filters and sort fields are spelled out;
   * `"combined"` gives one `list_resources` that takes the `type`.
   */
  readonly list?: "byType" | "combined";
  /** The most resources one call returns, whatever it asks for. Defaults to 25. */
  readonly maxPageSize?: number;
  /**
   * Lets the read tools include related resources, along the include paths of
   * at most `maxDepth` relationships the endpoint admits. Off by default.
   */
  readonly include?: { readonly maxDepth: number };
  /**
   * The endpoints to derive write tools from, by group: `{ articles:
   * ["create", "update", "publish"] }`. None by default. Each must declare
   * `idempotency`, since its tool requires a key.
   */
  readonly writes?: {
    readonly [Id in HttpApiGroup.Identifier<Groups>]?: ReadonlyArray<
      EndpointNames<HttpApiGroup.WithIdentifier<Groups, Id>>
    >;
  };
  /**
   * The headers every request carries, such as the caller's `authorization`.
   * Required with `writes`: `Idempotency.layer` keeps one caller's keys apart
   * from another's by the credentials it finds here, unless given a `scope`.
   */
  readonly headers?: Effect.Effect<Record.ReadonlyRecord<string, string>, never, HeaderServices>;
  /**
   * Gives every write tool a `dryRun` argument, which runs the write inside
   * this and reports its result and changes. `SqlService.rollback` is one for a
   * SQL database. It undoes only what the rollback covers: a write that also
   * sends mail still sends it, and an id minted at random differs in the
   * real call.
   */
  readonly rollback?: Effect.Effect<Rollback, E, RollbackServices>;
  /**
   * The scope a tool over `type` needs, for {@link Scopes}. Defaults to
   * `articles:read` and `articles:write`.
   */
  readonly scope?: (access: { readonly type: string; readonly access: "read" | "write" }) => string;
  /**
   * The canonical URL of each resource type to publish as an MCP resource
   * template, with `{id}` where the id goes: `{ articles:
   * "https://example.com/articles/{id}" }`.
   */
  readonly templates?: Record.ReadonlyRecord<string, string>;
}

/**
 * What {@link fromApi} derives.
 *
 * @since 0.34.0
 * @category models
 */
export interface McpTools<E, R, RequestServices> {
  /** The tools alone, for `LanguageModel` or a server of your own. */
  readonly toolkit: Toolkit.Toolkit<Record.ReadonlyRecord<string, DerivedTool<RequestServices>>>;
  /** The handlers of {@link McpTools.toolkit}. */
  readonly handlers: Layer.Layer<Tool.Handler<string>, E, R>;
  /** The tools and resource templates, registered with an `McpServer`. */
  readonly layer: Layer.Layer<
    never,
    E,
    R | McpServer.McpServer | McpServer.McpRequest.From<"Requires", RequestServices>
  >;
}

// ---------------------------------------------------------------------------
// The api, read
// ---------------------------------------------------------------------------

type Headers = Record.ReadonlyRecord<string, string>;

// The options with their group names erased.
interface Choices {
  readonly groups?: ReadonlyArray<string>;
  readonly list?: "byType" | "combined";
  readonly maxPageSize?: number;
  readonly include?: { readonly maxDepth: number };
  readonly writes?: Partial<Record.ReadonlyRecord<string, ReadonlyArray<string>>>;
  readonly scope?: Options<HttpApiGroup.Top>["scope"];
  readonly templates?: Record.ReadonlyRecord<string, string>;
}

interface ErasedOptions<HeaderServices, E, RollbackServices> extends Choices {
  readonly headers?: Effect.Effect<Headers, never, HeaderServices>;
  readonly rollback?: Effect.Effect<Rollback, E, RollbackServices>;
}

const DEFAULT_PAGE_SIZE = 25;

const fail = (message: string): never => {
  throw declarationError(`McpTools.fromApi: ${message}`);
};

// An endpoint an `Endpoint.*` constructor built, with what it does.
interface Served {
  readonly endpoint: HttpApiEndpoint.Top;
  readonly operation: Kind;
}

const servedIn = (group: HttpApiGroup.Top): ReadonlyArray<Served> =>
  Array.filterMap(Record.values(group.endpoints), (endpoint) =>
    Result.fromOption(
      Option.map(Context.getOption(endpoint.annotations, Operation), (operation) => ({
        endpoint,
        operation,
      })),
      () => undefined,
    ),
  );

const pathParameters = (endpoint: HttpApiEndpoint.Top): ReadonlyArray<string> =>
  Array.fromIterable(endpoint.path.matchAll(/:(\w+)/g)).map(([, name]) => name ?? "");

// The read tools take an `id` alone, so they leave out a resource nested
// under another path parameter.
const readableBy = (endpoint: HttpApiEndpoint.Top, parameters: ReadonlyArray<string>): boolean =>
  pathParameters(endpoint).join() === parameters.join();

const queryOf = (endpoint: HttpApiEndpoint.Top): Option.Option<SchemaAST.AST> =>
  Option.map(Option.fromUndefinedOr(endpoint.query), ({ ast }) => ast);

const isEmptyBody = (schema: Schema.Top): boolean => {
  const encoded = SchemaAST.toEncoded(schema.ast);
  return SchemaAST.isVoid(encoded) || SchemaAST.isUndefined(encoded) || SchemaAST.isNever(encoded);
};

// One JSON codec for several bodies; none when they are all empty.
const jsonCodec = (
  schemas: ReadonlyArray<Schema.Top>,
): Option.Option<Schema.Codec<unknown, unknown>> => {
  // A response with declared headers is read by its body.
  const bodies = Array.map(schemas, (schema) =>
    HttpApiSchema.isWithHeaders(schema) ? schema.schema : schema,
  );
  const [first, ...rest] = Array.dedupe(Array.filter(bodies, (schema) => !isEmptyBody(schema)));
  return first === undefined
    ? Option.none()
    : Option.some(
        serviceFree(Array.isReadonlyArrayEmpty(rest) ? first : Schema.Union([first, ...rest])),
      );
};

const successCodec = (endpoint: HttpApiEndpoint.Top) =>
  jsonCodec(Array.fromIterable(endpoint.success));

const payloadCodec = (endpoint: HttpApiEndpoint.Top) =>
  jsonCodec(
    Array.flatMap(Array.fromIterable(endpoint.payload.values()), ({ schemas }) => [...schemas]),
  );

// ---------------------------------------------------------------------------
// Descriptions
// ---------------------------------------------------------------------------

const sentenceOf = (text: string): string => (/[.!?]$/.test(text) ? text : `${text}.`);

// The resource an endpoint serves, where one of its annotations carries it.
const resourceOf = ({ annotations }: HttpApiEndpoint.Top): Option.Option<Resource.Any> =>
  Option.firstSomeOf([
    Option.map(Context.getOption(annotations, Conditional), ({ resource }) => resource),
    Option.flatMap(Context.getOption(annotations, Operation), (operation) =>
      "resource" in operation ? Option.fromUndefinedOr(operation.resource) : Option.none(),
    ),
    Option.map(Context.getOption(annotations, AtomicOperation), ({ resource }) => resource),
  ]);

const descriptionOf = (resource: Resource.Any): Option.Option<string> =>
  Option.filter(
    Option.fromNullishOr(Resource.annotations(resource)["description"]),
    Predicate.isString,
  );

const describe = (...parts: ReadonlyArray<string>): string => parts.map(sentenceOf).join(" ");

const endpointDescription = (endpoint: HttpApiEndpoint.Top): string =>
  describe(
    ...Option.toArray(Context.getOption(endpoint.annotations, OpenApi.Summary)),
    ...Option.toArray(Context.getOption(endpoint.annotations, OpenApi.Description)),
    ...Option.toArray(Option.flatMap(resourceOf(endpoint), descriptionOf)),
  );

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

// What a call runs with: the api, the caller's headers and the rollback.
interface Runtime<E, R> {
  readonly app: App<E, R>;
  readonly headers: Effect.Effect<Headers, never, R>;
  readonly rollback: Option.Option<Rollback>;
}

// A tool is derived before its runtime is built, so it runs with any.
type Run = <E, R>(runtime: Runtime<E, R>, args: Arguments) => Effect.Effect<Success, Failure, R>;

interface Definition {
  readonly tool: DerivedTool;
  readonly run: Run;
}

const refusal = (status: number, title: string, detail: string): Failure => ({
  errors: [{ status: String(status), title, detail }],
});

const failureOf = (answer: Answer): Failure =>
  Option.getOrElse(Option.flatMap(answer.document, Schema.decodeUnknownOption(Failure)), () =>
    refusal(answer.status, "Request Failed", `The api answered ${answer.status}`),
  );

const request = <E, R>(
  { app, headers }: Runtime<E, R>,
  call: Call,
): Effect.Effect<Answer, Failure, R> =>
  Effect.filterOrFail(
    Effect.flatMap(headers, (own) => send(app, own, call)),
    ({ status }) => status < 300,
    failureOf,
  );

// The answer's document, decoded: the tool encodes it again through the same
// schema, which is the one its output schema is written from.
const decoded = (
  codec: Option.Option<Schema.Codec<unknown, unknown>>,
  document: Option.Option<Schema.JsonObject>,
): Effect.Effect<Pick<Success, "document">> =>
  Option.match(Option.all({ codec, document }), {
    onNone: () => Effect.succeed({}),
    onSome: ({ codec, document }) =>
      Effect.map(
        Effect.orDie(Schema.decodeEffect(Schema.toCodecJson(codec))(document)),
        (value) => ({ document: value }),
      ),
  });

const etagOf = (answer: Answer) => definedMember("etag", answer.headers["etag"]);

// The short text a client shows beside the structured result: identifiers
// only, so nothing stored reaches it.
const Identified = Schema.Struct({ type: Schema.String, id: Schema.String });
const Primary = Schema.Struct({
  data: Schema.Union([Schema.Array(Identified), Identified, Schema.Null]),
});
const primaryOf = Schema.decodeUnknownOption(Primary);

const summarise = ({ dryRun, document, nextCursor, replayed }: Success): string =>
  [
    Option.match(primaryOf(document), {
      onNone: () => "Done.",
      onSome: ({ data }) => {
        const rows = data === null ? [] : Array.ensure(data);
        return Array.isReadonlyArrayEmpty(rows)
          ? "Nothing found."
          : `${rows.map(({ id, type }) => `${type}/${id}`).join(", ")}.`;
      },
    }),
    ...(dryRun ? ["Dry run: nothing was saved."] : []),
    ...(replayed ? ["Already done under this idempotency key; this is the first result."] : []),
    ...(nextCursor === undefined ? [] : [`More follow: pass cursor "${nextCursor}".`]),
  ].join(" ");

interface Spec {
  readonly name: string;
  readonly description: string;
  readonly parameters: Schema.Codec<object, unknown>;
  readonly success: Schema.Codec<Success, unknown>;
  readonly scopes: ReadonlyArray<string>;
  readonly readOnly: boolean;
  readonly destructive: boolean;
}

function makeTool(spec: Spec): DerivedTool;
// Erased: the services a call needs come from the api, not from the tool.
function makeTool(spec: Spec): Tool.Any {
  return (
    Tool.make(toolName(spec.name), {
      description: spec.description,
      parameters: spec.parameters,
      success: spec.success,
      failure: Failure,
      failureMode: "return",
      toModelOutput: (success: Success) => [Prompt.textPart({ text: summarise(success) })],
    })
      .annotate(Tool.Readonly, spec.readOnly)
      .annotate(Tool.Destructive, spec.destructive)
      // A write's key makes a repeated call the same write.
      .annotate(Tool.Idempotent, true)
      .annotate(Tool.OpenWorld, false)
      .annotate(Scopes, spec.scopes)
  );
}

// MCP and the model providers share this alphabet and length.
const toolName = (name: string): string => {
  const safe = name.replace(/[^\w-]+/g, "_");
  return safe.length > 64 ? fail(`the tool name "${safe}" is longer than 64 characters`) : safe;
};

const literals = (values: ReadonlyArray<string>) => Schema.Literals(values);

const Id = Schema.String.annotate({ description: "The resource's id." });

// The include paths of at most `maxDepth` hops, for the reads that admit any.
const includeField = (
  endpoints: ReadonlyArray<HttpApiEndpoint.Top>,
  { include }: Choices,
): Schema.Struct.Fields => {
  const maxDepth = include?.maxDepth ?? 0;
  const paths = Array.dedupe(
    Array.flatMap(endpoints, (endpoint) =>
      Option.getOrElse(Option.flatMap(queryOf(endpoint), includeValues), () => []),
    ).filter((path) => path.split(".").length <= maxDepth),
  );
  return Array.isReadonlyArrayEmpty(paths)
    ? {}
    : {
        include: Schema.optionalKey(
          Schema.Array(literals(paths)).annotate({
            description: "Related resources to return as well, by relationship path.",
          }),
        ),
      };
};

const pageFields = (maxPageSize: number): Schema.Struct.Fields => ({
  pageSize: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: maxPageSize })).annotate({
      description: `How many resources to return. Defaults to at most ${maxPageSize}.`,
    }),
  ),
  cursor: Schema.optionalKey(
    Schema.String.annotate({
      description:
        "The `nextCursor` of the previous page. Pass the other arguments again unchanged.",
    }),
  ),
});

const FILTER_KEY = /^filter\[([^[\]]+)\]$/;

const filterFields = (endpoint: HttpApiEndpoint.Top): Schema.Struct.Fields => {
  const keys = queryKeys(endpoint);
  const vocabulary = Option.flatMap(queryOf(endpoint), filterVocabulary);
  const field = (schema: Schema.Top, description: string) => ({
    filter: Schema.optionalKey(schema.annotate({ description })),
  });
  if (Option.isSome(vocabulary)) {
    const { operators, values } = vocabulary.value;
    return operators === undefined
      ? field(Schema.String, `An expression over ${values.join(", ")} in the api's own syntax.`)
      : field(
          Schema.Struct(
            Record.map(operators, (names) =>
              Schema.optionalKey(
                Schema.Struct(
                  Record.fromIterableWith(names, (name) => [name, Schema.optionalKey(FilterValue)]),
                ),
              ),
            ),
          ),
          "Conditions that must all hold, by field and operator.",
        );
  }
  const declared = Array.flatMap(keys, (key) => {
    const name = FILTER_KEY.exec(key)?.[1];
    return name === undefined ? [] : [name];
  });
  return Array.isReadonlyArrayEmpty(declared)
    ? {}
    : field(
        Schema.Struct(
          Record.fromIterableWith(declared, (name) => [name, Schema.optionalKey(Schema.String)]),
        ),
        "Conditions that must all hold.",
      );
};

const sortField = (endpoint: HttpApiEndpoint.Top): Schema.Struct.Fields => {
  const fields = Option.getOrElse(Option.flatMap(queryOf(endpoint), sortValues), () => []);
  return Array.isReadonlyArrayEmpty(fields)
    ? {}
    : {
        sort: Schema.optionalKey(
          Schema.Array(literals(Array.flatMap(fields, (field) => [field, `-${field}`]))).annotate({
            description: "Fields to sort by, most significant first; `-` sorts descending.",
          }),
        ),
      };
};

const documentField = (
  codec: Option.Option<Schema.Codec<unknown, unknown>>,
  optional: boolean,
): Schema.Struct.Fields =>
  Option.match(codec, {
    onNone: () => ({}),
    onSome: (schema) => ({ document: optional ? Schema.optionalKey(schema) : schema }),
  });

const fieldsWhen = (declared: boolean, fields: Schema.Struct.Fields): Schema.Struct.Fields =>
  declared ? fields : {};

function successOf(fields: Schema.Struct.Fields): Schema.Codec<Success, unknown>;
// Erased: every caller names members of `Success`, with their schemas.
function successOf(fields: Schema.Struct.Fields): Schema.Top {
  return Schema.Struct(fields);
}

function parametersOf(fields: Schema.Struct.Fields): Schema.Codec<object, unknown>;
// Erased: the tools' parameters need no services.
function parametersOf(fields: Schema.Struct.Fields): Schema.Top {
  return Schema.Struct(fields);
}

const NextCursor = {
  nextCursor: Schema.optionalKey(
    Schema.String.annotate({ description: "Pass as `cursor` for the next page." }),
  ),
};

const Etag = {
  etag: Schema.optionalKey(
    Schema.String.annotate({ description: "The resource's version, for a write's `ifMatch`." }),
  ),
};

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

const Paged = Schema.Struct({
  page: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
});

// The page size to ask the endpoint for: `limit` where both its query and its
// pagination strategy take one that large, and its own default otherwise,
// which `pageOf` then cuts.
const sizeQuery = (
  endpoint: HttpApiEndpoint.Top,
  limit: number,
): Effect.Effect<Record.ReadonlyRecord<string, string>> =>
  Effect.gen(function* () {
    const key = yield* Effect.fromOption(sizeKey(endpoint));
    const query = yield* Effect.fromOption(Option.fromUndefinedOr(endpoint.query));
    const size = { [key]: String(limit) };
    const decoded = yield* Schema.decodeEffect(serviceFree(query))(size);
    const { page } = yield* Schema.decodeUnknownEffect(Paged)(decoded);
    const strategy = strategyOf(endpoint);
    if (Option.isSome(strategy)) yield* strategy.value.resolve({ ...definedMember("page", page) });

    return size;
  }).pipe(Effect.orElseSucceed(() => ({})));

const invalidCursor = refusal(
  400,
  "Invalid Cursor",
  "Pass the `nextCursor` of an earlier result, unchanged",
);

const readPage =
  (endpoint: HttpApiEndpoint.Top, maxPageSize: number): Run =>
  (runtime, args) =>
    Effect.gen(function* () {
      const limit = Math.min(args.pageSize ?? maxPageSize, maxPageSize);
      const from = yield* Effect.fromOption(
        args.cursor === undefined ? Option.some(firstPage) : readCursor(args.cursor),
      ).pipe(Effect.mapError(() => invalidCursor));
      const query = { ...(yield* sizeQuery(endpoint, limit)), ...from.page };
      const answer = yield* request(runtime, {
        endpoint,
        args,
        query: { ...readQuery(endpoint, args), ...query },
      });
      const page = Option.map(answer.document, (document) =>
        pageOf(document, { page: query, skip: from.skip }, limit),
      );
      const document = yield* decoded(
        successCodec(endpoint),
        Option.map(page, (cut) => cut.document),
      );

      return {
        ...document,
        ...definedMember("nextCursor", Option.getOrUndefined(page)?.nextCursor),
      };
    });

const readOne =
  (endpoint: HttpApiEndpoint.Top): Run =>
  (runtime, args) =>
    Effect.flatMap(
      request(runtime, { endpoint, args, query: readQuery(endpoint, args) }),
      (answer) =>
        Effect.map(decoded(successCodec(endpoint), answer.document), (document) => ({
          ...document,
          ...etagOf(answer),
        })),
    );

interface Reading {
  readonly options: Choices;
  // Whether a write tool can tell callers apart, and can undo a write.
  readonly identified: boolean;
  readonly undoable: boolean;
  readonly maxPageSize: number;
  readonly scope: (type: string, access: "read" | "write") => string;
}

const readTool = (
  spec: Pick<Spec, "name" | "description" | "scopes"> & {
    readonly parameters: Schema.Struct.Fields;
    readonly success: Schema.Struct.Fields;
  },
): DerivedTool =>
  makeTool({
    ...spec,
    parameters: parametersOf(spec.parameters),
    success: successOf(spec.success),
    readOnly: true,
    destructive: false,
  });

const listTool = ({ endpoint, operation }: Served, reading: Reading): Definition => ({
  tool: readTool({
    name: `${snake(endpoint.identifier)}_${operation.type}`,
    description: endpointDescription(endpoint),
    parameters: {
      ...filterFields(endpoint),
      ...sortField(endpoint),
      ...includeField([endpoint], reading.options),
      ...pageFields(reading.maxPageSize),
    },
    success: { ...documentField(successCodec(endpoint), false), ...NextCursor },
    scopes: [reading.scope(operation.type, "read")],
  }),
  run: readPage(endpoint, reading.maxPageSize),
});

// Dispatches on the `type` argument, whose literals are the tool's own.
const byType =
  <A extends Served>(served: ReadonlyArray<A>, run: (entry: A) => Run): Run =>
  (runtime, args) =>
    Option.match(
      Array.findFirst(served, ({ operation }) => operation.type === args.type),
      {
        onNone: () => Effect.fail(refusal(404, "Not Found", "No such type")),
        onSome: (entry) => run(entry)(runtime, args),
      },
    );

const typesDescription = (served: ReadonlyArray<Served>): string =>
  `Types: ${Array.dedupe(
    served.map(({ endpoint, operation }) =>
      Option.match(Option.flatMap(resourceOf(endpoint), descriptionOf), {
        onNone: () => `\`${operation.type}\``,
        onSome: (description) => `\`${operation.type}\` (${description.replace(/\.$/, "")})`,
      }),
    ),
  ).join(", ")}`;

// A tool over every type in `served`, which its caller names by `type`.
const sharedTool = (
  served: ReadonlyArray<Served>,
  reading: Reading,
  spec: Pick<Spec, "name" | "description"> & {
    readonly parameters: Schema.Struct.Fields;
    readonly success: Schema.Struct.Fields;
  },
): DerivedTool => {
  const types = Array.dedupe(served.map(({ operation }) => operation.type));
  return readTool({
    name: spec.name,
    description: describe(spec.description, typesDescription(served)),
    parameters: { type: literals(types), ...spec.parameters },
    success: {
      ...documentField(
        jsonCodec(served.flatMap(({ endpoint }) => Array.fromIterable(endpoint.success))),
        false,
      ),
      ...spec.success,
    },
    scopes: types.map((type) => reading.scope(type, "read")),
  });
};

const combinedList = (served: ReadonlyArray<Served>, reading: Reading): Definition => ({
  tool: sharedTool(served, reading, {
    name: "list_resources",
    description: "List the resources of one type",
    parameters: {
      filter: Schema.optionalKey(
        Schema.Union([
          Schema.Record(
            Schema.String,
            Schema.Union([Schema.String, Schema.Record(Schema.String, FilterValue)]),
          ),
          Schema.String,
        ]).annotate({
          description:
            "Conditions that must all hold, by field, and by operator where the type takes them.",
        }),
      ),
      sort: Schema.optionalKey(
        Schema.Array(Schema.String).annotate({
          description: "Fields to sort by, most significant first; `-` sorts descending.",
        }),
      ),
      ...includeField(
        served.map(({ endpoint }) => endpoint),
        reading.options,
      ),
      ...pageFields(reading.maxPageSize),
    },
    success: NextCursor,
  }),
  run: byType(served, ({ endpoint }) => readPage(endpoint, reading.maxPageSize)),
});

const getTool = (served: ReadonlyArray<Served>, reading: Reading): Definition => ({
  tool: sharedTool(served, reading, {
    name: "get_resource",
    description: "Fetch one resource by its type and id",
    parameters: {
      id: Id,
      ...includeField(
        served.map(({ endpoint }) => endpoint),
        reading.options,
      ),
    },
    success: Etag,
  }),
  run: byType(served, ({ endpoint }) => readOne(endpoint)),
});

const relationshipOf = ({ operation }: Served): string =>
  "relationship" in operation ? operation.relationship : "";

const followTool = (served: ReadonlyArray<Served>, reading: Reading): Definition => {
  const relationships = Array.groupBy(served, ({ operation }) => operation.type);
  return {
    tool: sharedTool(served, reading, {
      name: "follow_relationship",
      description: describe(
        "Fetch the resources one relationship of a resource links to",
        `Relationships: ${Record.toEntries(relationships)
          .map(([type, entries]) => `\`${type}\` has ${entries.map(relationshipOf).join(", ")}`)
          .join("; ")}`,
      ),
      parameters: {
        id: Id,
        relationship: literals(Array.dedupe(served.map(relationshipOf))),
        ...includeField(
          served.map(({ endpoint }) => endpoint),
          reading.options,
        ),
        ...pageFields(reading.maxPageSize),
      },
      success: NextCursor,
    }),
    run: (runtime, args) =>
      Option.match(
        Array.findFirst(
          served,
          (entry) =>
            entry.operation.type === args.type && relationshipOf(entry) === args.relationship,
        ),
        {
          onNone: () =>
            Effect.fail(
              refusal(
                404,
                "Not Found",
                `\`${args.type}\` has no relationship \`${args.relationship}\``,
              ),
            ),
          onSome: ({ endpoint }) => readPage(endpoint, reading.maxPageSize)(runtime, args),
        },
      ),
  };
};

// The first endpoint of each `tag` operation, by what tells them apart.
const reads = (
  served: ReadonlyArray<Served>,
  tag: Kind["_tag"],
  parameters: ReadonlyArray<string>,
): ReadonlyArray<Served> =>
  Array.dedupeWith(
    served.filter(
      ({ endpoint, operation }) => operation._tag === tag && readableBy(endpoint, parameters),
    ),
    (self, that) =>
      self.operation.type === that.operation.type && relationshipOf(self) === relationshipOf(that),
  );

const snake = (name: string): string => spaced(name).replaceAll(" ", "_");

const readDefinitions = (
  served: ReadonlyArray<Served>,
  reading: Reading,
): ReadonlyArray<Definition> => {
  const lists = served.filter(
    ({ endpoint, operation }) => Predicate.isTagged(operation, "list") && readableBy(endpoint, []),
  );
  const gets = reads(served, "get", ["id"]);
  const related = reads(served, "related", ["id"]);
  return [
    ...(reading.options.list === "combined"
      ? Array.match(reads(served, "list", []), {
          onEmpty: () => [],
          onNonEmpty: (all) => [combinedList(all, reading)],
        })
      : lists.map((entry) => listTool(entry, reading))),
    ...(Array.isReadonlyArrayEmpty(gets) ? [] : [getTool(gets, reading)]),
    ...(Array.isReadonlyArrayEmpty(related) ? [] : [followTool(related, reading)]),
  ];
};

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

const KeyArgument = Schema.toType(Idempotency.Key).annotate({
  description:
    "A new UUID for each distinct write. Send the same one to retry a call whose result was lost: the write then runs once.",
});

const DryRunArgument = Schema.optionalKey(
  Schema.Boolean.annotate({
    description:
      "Check the write and see its result and `changes`, saving nothing and leaving the idempotency key unused.",
  }),
);

const Changes = Schema.Array(
  Schema.Struct({
    op: Schema.Literals(["add", "remove", "replace"]),
    path: Schema.String,
    value: Schema.optionalKey(Schema.Json),
  }),
).annotate({ description: "What would change in the resource, as a JSON Patch." });

const Flag = Schema.optionalKey(Schema.Literal(true));

const dataOf = (answer: Answer): Schema.Json =>
  answer.status < 300
    ? (Option.getOrUndefined(Option.map(answer.document, ({ data }) => data)) ?? null)
    : null;

// A write inside the rollback, and the resource before and after it.
const dryRun = <E, R>(
  runtime: Runtime<E, R>,
  rollback: Rollback,
  call: Call,
  get: Option.Option<HttpApiEndpoint.Top>,
): Effect.Effect<
  { readonly answer: Answer; readonly changes: JsonPatch.JsonPatch },
  Failure,
  R
> => {
  const { args } = call;
  const stored: Effect.Effect<Option.Option<Schema.Json>, never, R> = args.id === undefined
    ? Effect.succeedNone
    : Option.match(get, {
        onNone: () => Effect.succeedNone,
        onSome: (endpoint) =>
          Effect.flatMap(runtime.headers, (headers) =>
            Effect.map(
              send(runtime.app, headers, { endpoint, args: { id: args.id ?? "" } }),
              (answer) => Option.some(dataOf(answer)),
            ),
          ),
      });
  return rollback(
    Effect.gen(function* () {
      const before = yield* stored;
      const answer = yield* request(runtime, {
        ...call,
        // A key of its own: a store outside the rollback would otherwise
        // replay this result for the real write.
        idempotencyKey: SecureRandom.uuidV4Unsafe(),
      });
      const after = yield* stored;

      return {
        answer,
        changes: JsonPatch.get(
          Option.getOrElse(before, () => null),
          Option.getOrElse(after, () => dataOf(answer)),
        ),
      };
    }),
  );
};

const writeTool = (
  endpoint: HttpApiEndpoint.Top,
  type: string,
  get: Option.Option<HttpApiEndpoint.Top>,
  reading: Reading,
): Definition => {
  const operation = Context.getOption(endpoint.annotations, Operation);
  const readOnly = endpoint.method === "GET";
  if (!readOnly && !endpoint.middlewares.has(Idempotency.Middleware)) {
    return fail(
      `the write "${endpoint.identifier}" of "${type}" must declare \`idempotency\`, since its tool takes a key`,
    );
  }
  const payload = readOnly ? Option.none() : payloadCodec(endpoint);
  const codec = successCodec(endpoint);
  const others = pathParameters(endpoint).filter((name) => name !== "id");
  const preconditions = Option.match(Context.getOption(endpoint.annotations, Conditional), {
    onNone: () => false as const,
    onSome: (declared) => declared.preconditions,
  });
  // What a header can carry.
  const IfMatch = Schema.String.check(Schema.isPattern(/^[\x20-\x7e]+$/)).annotate({
    description: "The `etag` the change is based on; the write is refused if it is out of date.",
  });
  const rehearsable = !readOnly && reading.undoable;
  const parameters = {
    ...fieldsWhen(pathParameters(endpoint).includes("id"), { id: Id }),
    ...fieldsWhen(Array.isReadonlyArrayNonEmpty(others), {
      path: Schema.Struct(Record.fromIterableWith(others, (name) => [name, Schema.String])),
    }),
    ...documentField(payload, false),
    ...fieldsWhen(preconditions !== false, {
      ifMatch: preconditions === "required" ? IfMatch : Schema.optionalKey(IfMatch),
    }),
    ...fieldsWhen(!readOnly, { idempotencyKey: KeyArgument }),
    ...fieldsWhen(rehearsable, { dryRun: DryRunArgument }),
  };
  const adds = Option.exists(
    operation,
    ({ _tag }) => _tag === "create" || _tag === "addRelationship",
  );
  return {
    tool: makeTool({
      name: `${snake(endpoint.identifier)}_${type}`,
      description: endpointDescription(endpoint),
      parameters: parametersOf(parameters),
      success: successOf({
        ...documentField(codec, true),
        ...Etag,
        ...fieldsWhen(!readOnly, { replayed: Flag }),
        ...fieldsWhen(rehearsable, { dryRun: Flag, changes: Schema.optionalKey(Changes) }),
      }),
      scopes: [reading.scope(type, readOnly ? "read" : "write")],
      readOnly,
      destructive: !readOnly && !adds,
    }),
    run: (runtime, args) =>
      Effect.gen(function* () {
        const body = yield* Option.match(payload, {
          onNone: () => Effect.undefined,
          onSome: (schema) =>
            Effect.orDie(Schema.encodeUnknownEffect(Schema.toCodecJson(schema))(args.document)),
        });
        const call: Call = { endpoint, args, ...definedMember("body", body) };
        const rollback = Option.filter(runtime.rollback, () => args.dryRun === true);
        if (Option.isSome(rollback)) {
          const { answer, changes } = yield* dryRun(runtime, rollback.value, call, get);
          const document = yield* decoded(codec, answer.document);
          return { ...document, dryRun: true as const, changes };
        }
        const answer = yield* request(runtime, {
          ...call,
          ...definedMember("idempotencyKey", args.idempotencyKey),
        });
        const document = yield* decoded(codec, answer.document);

        return {
          ...document,
          ...etagOf(answer),
          ...definedMember("replayed", isReplay(answer) ? (true as const) : undefined),
        };
      }),
  };
};

const writeDefinitions = (
  groups: ReadonlyArray<HttpApiGroup.Top>,
  gets: ReadonlyArray<Served>,
  reading: Reading,
): ReadonlyArray<Definition> => {
  const { writes = {} } = reading.options;
  if (
    !reading.identified &&
    Record.values(writes)
      .flatMap((names) => names ?? [])
      .some(() => true)
  ) {
    fail(
      "`writes` needs `headers`, which tell one caller's idempotency keys from another's; pass `Effect.succeed({})` if `Idempotency.layer` has a `scope` that doesn't read them",
    );
  }
  const unknown = Array.findFirst(
    Record.keys(writes),
    (id) => !groups.some((group) => group.identifier === id),
  );
  if (Option.isSome(unknown)) fail(`\`writes\` names no group of the api: "${unknown.value}"`);
  return Array.flatMap(groups, (group) =>
    (writes[group.identifier] ?? []).map((name) => {
      const endpoint = Option.getOrElse(Record.get(group.endpoints, name), () =>
        fail(`group "${group.identifier}" has no endpoint "${name}"`),
      );
      const type = Option.match(Context.getOption(endpoint.annotations, Operation), {
        onNone: () => group.identifier,
        onSome: (operation) => operation.type,
      });
      const get = Array.findFirst(gets, ({ operation }) => operation.type === type);
      return writeTool(
        endpoint,
        type,
        Option.map(get, (served) => served.endpoint),
        reading,
      );
    }),
  );
};

// ---------------------------------------------------------------------------
// Resource templates
// ---------------------------------------------------------------------------

const templateSegments = (uri: string): ReadonlyArray<string> => {
  const segments = uri.split("{id}");
  return segments.length === 2
    ? segments
    : fail(`the template "${uri}" must contain \`{id}\` once`);
};

const templateLayer = <E, R>(
  runtime: Runtime<E, R>,
  { endpoint, operation }: Served,
  segments: ReadonlyArray<string>,
) => {
  const id = McpSchema.param("id", Schema.String);
  return McpServer.resource(
    Object.assign([...segments], { raw: segments }),
    id,
  )({
    name: operation.type,
    description: endpointDescription(endpoint),
    mimeType: MEDIA_TYPE,
    content: (_uri, value) =>
      request(runtime, { endpoint, args: { id: value } }).pipe(
        Effect.map(({ document }) => stringify(Option.getOrElse(document, () => ({})))),
        Effect.mapError(
          ({ errors: [error] }) =>
            new McpSchema.InvalidParams({
              message: error?.detail ?? error?.title ?? "The resource could not be read",
            }),
        ),
      ),
  });
};

// ---------------------------------------------------------------------------
// The derivation
// ---------------------------------------------------------------------------

// Identifies the runtime of one derivation, built once for its tools and its
// templates together.
interface Live {
  readonly _: unique symbol;
}

/**
 * Derives MCP tools from a JSON:API `HttpApi` and the layer that serves it
 * (`HttpApiBuilder.layer(Api)` or `Registry.layer(Api, families)`, with
 * everything it needs provided).
 *
 * The read tools are `list_<type>`, `get_resource` and
 * `follow_relationship`, one for each operation the `Endpoint.*` constructors
 * built. Write tools are opt-in, endpoint by endpoint ({@link
 * Options.writes}). Descriptions come from the endpoints' `openApi` text and
 * the resources' `description`, never from stored data.
 *
 * A tool call is a request through the api's own router, so what it hides,
 * refuses or validates over HTTP it does here too. What the api needs from
 * each request stays a request-level requirement of {@link McpTools.layer};
 * provide it with `McpServer.middleware`.
 *
 * @example
 * ```ts
 * import { deepStrictEqual } from "node:assert"
 * import { Effect, Layer, Schema } from "effect"
 * import { McpProtocol, McpTest } from "effect/ai"
 * import { HttpApi, HttpApiBuilder } from "effect/http-api"
 * import { ApiError, Group, Middleware, Query, Resource, ResourceService } from "@thomasfosterau/effect-jsonapi"
 * import * as McpTools from "@thomasfosterau/effect-jsonapi/McpTools"
 * import { layerPlatform } from "@thomasfosterau/effect-jsonapi/Registry"
 *
 * const Article = Resource.make("articles", { attributes: { title: Schema.String } })
 * class ArticleNotFound extends ApiError.make<ArticleNotFound>()("ArticleNotFound", {
 *   status: 404,
 *   fields: { id: Schema.String }
 * }) {}
 * const Api = HttpApi.make("blog").add(
 *   Group.resource(Article, {
 *     page: Query.Page.Offset,
 *     error: [ArticleNotFound, ApiError.DuplicateId]
 *   })
 * )
 *
 * const articles = ResourceService.memory<typeof Article, ArticleNotFound | ApiError.DuplicateId>(Article, {
 *   notFound: (id) => new ArticleNotFound({ id }),
 *   conflict: (id) => new ApiError.DuplicateId({ id }),
 *   initial: [Article.make({ id: Article.Id.make("1"), attributes: { title: "Hello" } })]
 * })
 * const ApiLive = HttpApiBuilder.layer(Api).pipe(
 *   Layer.provide(ResourceService.layer(Api, "articles", Article, articles)),
 *   Layer.provide(Middleware.layer),
 *   Layer.provide(layerPlatform)
 * )
 *
 * const tools = McpTools.fromApi(Api, ApiLive)
 *
 * const program = Effect.gen(function* () {
 *   const client = yield* McpTest.makeClient(tools.layer, { protocols: [McpProtocol.v2025_11_25] })
 *   const { content } = yield* client.callTool({ name: "list_articles", arguments: {} })
 *   deepStrictEqual(content, [{ type: "text", text: "articles/1." }])
 * })
 * Effect.runPromise(Effect.scoped(program))
 * ```
 *
 * @since 0.34.0
 * @category constructors
 */
export function fromApi<
  ApiId extends string,
  Groups extends HttpApiGroup.Constraint,
  A,
  E,
  ApiServices,
  HeaderServices = never,
  RollbackError = never,
  RollbackServices = never,
>(
  api: HttpApi.HttpApi<ApiId, Groups>,
  layer: Layer.Layer<A, E, ApiServices>,
  options?: Options<Groups, HeaderServices, RollbackError, RollbackServices>,
): McpTools<
  HttpRouter.Request.Without<E> | RollbackError,
  | Exclude<HttpRouter.Request.Without<ApiServices>, HttpRouter.HttpRouter | Scope.Scope>
  | Exclude<RollbackServices, Scope.Scope>,
  | HttpRouter.Request.Only<"Requires", ApiServices>
  | HttpRouter.Request.Only<"GlobalRequires", ApiServices>
  | HeaderServices
>;
// Erased: the api's groups are folded dynamically, and the services its
// requests need are only ever passed through.
export function fromApi<A, E, R, HeaderServices, RollbackError, RollbackServices>(
  api: HttpApi.Top,
  layer: Layer.Layer<A, E, R>,
  options: ErasedOptions<HeaderServices, RollbackError, RollbackServices> = {},
) {
  const maxPageSize = options.maxPageSize ?? DEFAULT_PAGE_SIZE;
  if (!Number.isInteger(maxPageSize) || maxPageSize < 1) {
    fail(`\`maxPageSize\` must be a positive integer, got ${String(maxPageSize)}`);
  }
  const groups = Record.values(api.groups);
  const unknown = Array.findFirst(
    options.groups ?? [],
    (id) => !groups.some((group) => group.identifier === id),
  );
  if (Option.isSome(unknown)) fail(`the api has no group "${unknown.value}"`);
  const reading: Reading = {
    options,
    identified: options.headers !== undefined,
    undoable: options.rollback !== undefined,
    maxPageSize,
    scope: (type, access) => options.scope?.({ type, access }) ?? `${type}:${access}`,
  };
  const served = groups.flatMap(servedIn);
  const gets = reads(served, "get", ["id"]);
  const readable = groups
    .filter((group) => options.groups?.includes(group.identifier) ?? true)
    .flatMap(servedIn);
  const definitions = [
    ...readDefinitions(readable, reading),
    ...writeDefinitions(groups, gets, reading),
  ];
  const names = MutableHashSet.empty<string>();
  Array.forEach(definitions, ({ tool }) => {
    if (MutableHashSet.has(names, tool.name)) {
      fail(`two endpoints give the tool "${tool.name}"; rename one with its \`identifier\``);
    }
    MutableHashSet.add(names, tool.name);
  });
  const templates = Record.toEntries(options.templates ?? {}).map(([type, uri]) => ({
    segments: templateSegments(uri),
    entry: Option.getOrElse(
      Array.findFirst(gets, ({ operation }) => operation.type === type),
      () => fail(`no endpoint gets "${type}" by its id alone, for its template`),
    ),
  }));

  const app = HttpRouter.toHttpEffect(layer);
  type App = Effect.Success<typeof app>;
  type RequestServices =
    | HttpRouter.Request.Only<"Requires", R>
    | HttpRouter.Request.Only<"GlobalRequires", R>
    | HeaderServices;
  /**
   * What each request needs is the caller's to provide, per request.
   *
   * @effect-expect-leaking HeaderServices | Only<"GlobalRequires", R> | Only<"Requires", R>
   */
  const Live = Context.Service<Live, Runtime<Effect.Error<App>, RequestServices>>(
    "effect-jsonapi/McpTools/Live",
  );
  const live = Layer.effect(
    Live,
    Effect.gen(function* () {
      const rollback = options.rollback === undefined ? undefined : yield* options.rollback;

      return {
        app: yield* app,
        headers: options.headers ?? Effect.succeed({}),
        rollback: Option.fromUndefinedOr(rollback),
      };
    }),
  );
  const toolkit = Toolkit.make(
    ...definitions.map(({ tool }): DerivedTool<RequestServices> => tool),
  );
  const handlers = toolkit.toLayer(
    Effect.map(Live, (runtime) =>
      Record.fromIterableWith(definitions, ({ run, tool }) => [
        tool.name,
        (args: Arguments) => run(runtime, args),
      ]),
    ),
  );
  const resources = Layer.unwrap(
    Effect.map(Live, (runtime) => {
      const template = ({ entry, segments }: (typeof templates)[number]) =>
        templateLayer(runtime, entry, segments);
      return templates.reduce<ReturnType<typeof template>>(
        (merged, next) => Layer.merge(merged, template(next)),
        Layer.empty,
      );
    }),
  );
  return {
    toolkit,
    handlers: Layer.provide(handlers, live),
    layer: Layer.merge(Layer.provide(McpServer.toolkit(toolkit), handlers), resources).pipe(
      Layer.provide(live),
    ),
  };
}
