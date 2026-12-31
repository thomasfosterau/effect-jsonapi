/**
 * JSON:API endpoint constructors.
 *
 * Thin, convention-baking constructors over `HttpApiEndpoint`, one per
 * JSON:API operation:
 *
 * | Constructor          | Method & path                             | Payload                  | Success                              |
 * | -------------------- | ----------------------------------------- | ------------------------ | ------------------------------------ |
 * | `get`                | `GET /<type>/:id`                         | —                        | 200, single-resource doc (`success`) |
 * | `list`               | `GET /<type>`                             | —                        | 200, collection doc (`success`)      |
 * | `create`             | `POST /<type>`                            | `createPayload` (lid ok) | 201, single-resource doc (`success`) |
 * | `update`             | `PATCH /<type>/:id`                       | `updatePayload`          | 200, single-resource doc (`success`) |
 * | `delete`             | `DELETE /<type>/:id`                      | —                        | 204, no content (`success`)          |
 * | `collection`         | `GET <path>`                              | —                        | 200, heterogeneous doc               |
 * | `related`            | `GET /<type>/:id/<name>`                  | —                        | 200, related resource(s)             |
 * | `getRelationship`    | `GET /<type>/:id/relationships/<name>`    | —                        | 200, linkage doc                     |
 * | `updateRelationship` | `PATCH /<type>/:id/relationships/<name>`  | linkage                  | 200, linkage doc                     |
 * | `addRelationship`    | `POST /<type>/:id/relationships/<name>`   | linkage (to-many only)   | 200, linkage doc                     |
 * | `removeRelationship` | `DELETE /<type>/:id/relationships/<name>` | linkage (to-many only)   | 204, no content                      |
 *
 * Every endpoint automatically:
 *   - serves and accepts `application/vnd.api+json`
 *   - carries the {@link Middleware} content-negotiation and schema-error
 *     middlewares, so 400/406/415 are spec-compliant JSON:API error documents
 *     and the api cannot be built without providing them
 *   - declares its errors through `error`, as `HttpApiEndpoint` does;
 *     `ApiError` classes answer with JSON:API error documents
 *   - exposes typed query parameters (`include`, `fields`, `sort`, `page`,
 *     `filter`) when enabled
 *
 * Names and paths follow the conventions above but can be overridden, as can
 * the write payloads: `create` / `update` default to the enveloped
 * `createPayload` / `updatePayload`, and take a `payload` option for apis whose
 * write contract is a flat command input (e.g. the resource's own
 * `createInput` / `updateInput`) rather than a JSON:API document. `delete`
 * likewise takes a `success` option for apis whose deletion answers with a
 * body — a soft delete returning the tombstone resource — instead of 204, and
 * `get` / `list` a `query` option replacing the composed query schema
 * wholesale, for apis whose read contract is a struct of their own.
 *
 * The write endpoints take a `status` option alongside, for apis whose
 * creations answer with a status other than the spec's recommended 201 — the
 * counterpart to the one `delete` already carries — and a `payloadMediaType`,
 * for hosts that negotiate §6 themselves and dispatch writes to the router
 * under a different content type than the one the api advertises.
 *
 * They also take an `idempotency` option (`create` / `update` / `delete` /
 * `operations`, and the whole set `resource` generates): `true` declares the
 * `Idempotency-Key` request header and honours it, `"required"` insists on one.
 * It attaches `Idempotency.Middleware`, so an api carrying an idempotent
 * endpoint cannot be built without a store — see {@link Idempotency}.
 *
 * The primary-data endpoints take the same `success` option: `get` / `create` /
 * `update` default to the resource's `document()` and `list` to its
 * `collection()`, and any schema can replace that — most usefully a *wire*
 * variant of the resource, for an api whose assembler emits a narrower shape
 * than the resource's own decoded types (plain-string link members rather than
 * `URL`, say) and whose clients must consume that shape.
 *
 * A resource carrying an injected id — `Resource.make`'s `id` option, for an
 * api whose ids are its own branded vocabulary rather than the derived
 * `Id<Type>` — is taken by every constructor as it stands, with no cast: the id
 * schema is a type parameter of each, inferred from the resource it is given
 * and threaded into the `:id` path parameter and the documents the endpoint
 * declares.
 *
 * For the common case, {@link resource} derives an entire endpoint set — the
 * CRUD surface plus every relationship's endpoints, with query parameters
 * derived from the resource graph — from a single resource definition (and
 * `Group.resource` wraps it into a whole `HttpApiGroup`).
 *
 * The constructors return plain `HttpApiEndpoint` values: everything composes
 * with vanilla `HttpApiGroup` / `HttpApi` / `HttpApiBuilder` / `HttpApiClient`
 * / `HttpApiTest` / `OpenApi`.
 *
 * @since 0.1.0
 */
import * as Record from "effect/Record";
import * as Array from "effect/Array";
import { dual } from "effect/Function";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { HttpApiEndpoint, HttpApiSchema } from "effect/http-api";
import * as Atomic from "./Atomic.js";
import { PreconditionFailed, PreconditionRequired } from "./ApiError.js";
import {
  AnyMeta,
  CollectionDocument,
  DataDocument,
  LinkageDocument,
  wire,
  type NoMembers,
} from "./Document.js";
import type { WireSchema } from "./Document.js";
import * as FlatQuery from "./FlatQuery.js";
import * as Idempotency from "./Idempotency.js";
import { isSurface } from "./Include.js";
import type { AnySurface, SurfaceFor } from "./Include.js";
import {
  asJsonApi,
  asJsonApiAtomic,
  asJsonApiProfiled,
  asMediaType,
} from "./internal/httpMedia.js";
import { closedStruct, defaultMaxUndeclaredMemberErrors } from "./internal/schemaExt.js";
import { MEDIA_TYPE } from "./internal/media.js";
import {
  LinkRoutes,
  relationshipRelated,
  relationshipSelf,
  resourceSelf,
} from "./internal/linkRoutes.js";
import { documented } from "./internal/openApi.js";
import { AtomicOperation, Operation } from "./internal/operation.js";
import { identifierOf as identifierOfSchema, lazy, linkagePayload } from "./internal/components.js";
import { indefinite, sentence, singular, spaced } from "./internal/words.js";
import { PathIdentified, ServedTypes } from "./internal/servedTypes.js";
import { ContentNegotiation, CreatedLocation, SchemaErrors } from "./Middleware.js";
import * as Query from "./Query.js";
import * as Relationship from "./Relationship.js";
import type { Relationships } from "./Relationship.js";
import type {
  DeclaresSurface,
  ExpandFamilies,
  IncludedResources,
  IncludeEnabled,
} from "./internal/includeGraph.js";
import { expandFamilies, includedResources, includePathsFor } from "./internal/includeGraph.js";
import type {
  IncludeArgument,
  ResourceStruct,
  SparseMember,
  SparseResource,
  SparseUnion,
} from "./internal/sparse.js";
import { fieldsetTypes, sparseMember, sparseResource, sparseUnion } from "./internal/sparse.js";
import type {
  Any,
  AnyJob,
  SortKeys,
  ClientIdPayload,
  ClientIdPresence,
  CreatePayload,
  DefaultIncluded,
  Family,
  FamilyDefaultIncluded,
  Id,
  IncludeDepth,
  IncludePathsTo,
  Parameter,
  RelationshipName,
  ResolveIncludePath,
  Resource,
  Target,
  ToManyName,
  WireNameOf,
} from "./Resource.js";
import { clientIdPayload, directTargets, isFamily, memberNames } from "./Resource.js";
import { refusingClientId } from "./internal/refusedClientId.js";
import { definedMember, someMember } from "./internal/members.js";
import type {
  AcceptedResponse,
  Documented,
  JobSource,
  PendingResponse,
  SeeOtherResponse,
} from "./internal/jobs.js";
import {
  Accepts,
  acceptedResponse,
  Completes,
  pendingResponse,
  seeOther,
} from "./internal/jobs.js";
import { declarationError } from "./internal/errors.js";
import type { ErrorsOf as PageErrorsOf, PageOption } from "./internal/pagination.js";
import { make as endpoint } from "./internal/endpoint.js";
import type {
  ToJsonCodec,
  ToPayloadCodec,
  ToSchema,
  ToStringTreeCodec,
  ToSuccessCodec,
} from "./internal/endpoint.js";
import { EndpointExtensions } from "./internal/extensions.js";
import {
  Annotation as ConditionalAnnotation,
  ifMatchField,
  ifNoneMatchField,
  NotModified,
  type PreconditionOption as ConditionalPreconditionOption,
} from "./internal/conditional.js";
import {
  EndpointPaging,
  errorsOf as pageErrors,
  pagingOf,
  profilesOf as pageProfiles,
} from "./internal/pagination.js";

// The name relationship `name` of `resource` carries on the wire, and so in
// its routes: `Resource.make`'s `memberNames`, or the key itself.
const wireMember = (resource: Any, name: string): string =>
  Option.getOrElse(Record.get(memberNames(resource), name), () => name);

// One `resource`, in a sentence: "an article". Its OpenAPI name says what it is
// where its type doesn't, so `pulls` named `PullRequest` is "a pull request".
const oneOf = (resource: Schema.Top & { readonly type: string }): string =>
  indefinite(
    Option.match(identifierOfSchema(resource), {
      onNone: () => singular(resource.type),
      onSome: spaced,
    }),
  );

// Relationship `name` of one `resource`, in a sentence: "the tags of an article".
const relationshipOf = (resource: Any, name: string): string =>
  `the ${spaced(name)} of ${oneOf(resource)}`;

// ---------------------------------------------------------------------------
// Error classes
// ---------------------------------------------------------------------------

/**
 * An error an endpoint declares: any error schema `HttpApiEndpoint` takes as
 * its `error`. An `ApiError.make` class answers with a JSON:API error
 * document; an `HttpApiError` class or another schema answers as it declares.
 *
 * @since 0.1.0
 * @category models
 */
export type ErrorClass = Schema.Top;

/**
 * The `error` option of the endpoint constructors: one error schema, or a
 * list of them, as `HttpApiEndpoint` takes it.
 *
 * @since 0.27.0
 * @category models
 */
export type ErrorOption = ErrorClass | ReadonlyArray<ErrorClass>;

/**
 * The error schemas an {@link ErrorOption} names, as a union.
 *
 * @since 0.1.0
 * @category type-level
 */
export type Wires<Errors extends ErrorOption> = Errors extends ReadonlyArray<infer E> ? E : Errors;

/**
 * An endpoint override: a schema replacing the derived default whole, or a
 * function of the default that extends it (`(derived) => …`).
 *
 * @since 0.23.0
 * @category models
 */
export type Override<Derived, S> = S | ((derived: Derived) => S);

// ---------------------------------------------------------------------------
// Atomic correspondence
// ---------------------------------------------------------------------------

/**
 * The atomic operation a write endpoint corresponds to: what
 * `Group.operations` accepts in `atomic:operations` for it. `create` is an
 * `add` (with its `clientId`), `update` an `update`, `delete` a `remove`, and
 * a relationship write the relationship's `update`, `add` or `remove`.
 *
 * @since 0.27.0
 * @category models
 */
export type AtomicCorrespondence =
  | {
      readonly op: "add";
      readonly resource: Any;
      readonly clientId: false | ClientIdPresence;
    }
  | { readonly op: "update" | "remove"; readonly resource: Any }
  | {
      readonly op: "update" | "add" | "remove";
      readonly resource: Any;
      readonly relationship: string;
    };

/**
 * The type-only member that marks a write endpoint with the atomic operation
 * it corresponds to, which `Group.operations` derives its payload from. It is
 * never present at runtime.
 *
 * @since 0.27.0
 * @category type-level
 */
export interface Corresponds<C extends AtomicCorrespondence> {
  readonly "~effect-jsonapi/atomic"?: C;
}

/**
 * A write endpoint's type, marked with its atomic operation unless it was
 * built with `atomic: false`.
 *
 * @since 0.27.0
 * @category type-level
 */
export type Corresponding<E, Atomic extends boolean, C extends AtomicCorrespondence> = [
  Atomic,
] extends [false]
  ? E
  : E & Corresponds<C>;

/**
 * The `atomic` option of the write constructors.
 *
 * @since 0.27.0
 * @category models
 */
export interface AtomicOption<Atomic extends boolean = boolean> {
  /**
   * Whether `Group.operations` accepts this write as an atomic operation.
   * Defaults to `true`, so the atomic endpoint corresponds 1:1 with the
   * api's writes; pass `false` for a write served over REST alone. Pass a
   * literal: a `boolean` the compiler can't narrow counts as `true` in the
   * operations endpoint's type.
   *
   * @since 0.27.0
   */
  readonly atomic?: Atomic;
}

// Marks an endpoint with its atomic operation: the annotation
// `Group.operations` reads, and the type-only member its type reads.
// The marker is type-only: each constructor's overload names it.
const corresponding = (
  built: HttpApiEndpoint.Top,
  options: AtomicOption & {
    readonly error?: ErrorOption;
    readonly errors?: ErrorOption;
  } = {},
  correspondence: AtomicCorrespondence,
): HttpApiEndpoint.Top =>
  options.atomic === false
    ? built
    : built.annotate(AtomicOperation, {
        ...correspondence,
        errors: Array.ensure(options.error ?? options.errors ?? []),
      });

// Resolves an `Override`: the default when absent, a function of it, or the
// replacement. A schema class is a function too, so a schema is checked first.
const override = <Derived, S>(
  option: Option.Option<Override<Derived, S>>,
  derive: () => Derived,
): Derived | S =>
  Option.match(option, {
    onNone: derive,
    onSome: (value) =>
      !Schema.isSchema(value) && Predicate.isFunction(value) ? value(derive()) : value,
  });

/**
 * A write endpoint's `success` option: one schema, served as
 * `application/vnd.api+json` at the endpoint's `status`, or a list of
 * responses served exactly as given, for an endpoint that answers with more
 * than one status: a create's 201 or 204, an update's 200 or 204, a 202 for
 * work accepted for later. Build each entry of a list with
 * `MediaType.asJsonApi(schema, status)`, or use `HttpApiSchema.NoContent`
 * for a 204. `HttpApi` encodes a handler's value with the first entry it
 * matches, so the handler picks a response by its shape: `undefined` for the
 * 204, a document for the 200.
 *
 * @since 0.23.0
 * @category models
 */
export type Responses = Schema.Top | ReadonlyArray<Schema.Top>;

const served = (
  success: Responses,
  profiles: ReadonlyArray<string>,
  status?: number,
  serve: (
    schema: Schema.Top,
    profiles: ReadonlyArray<string>,
    status?: number,
  ) => Schema.Top = asJsonApiProfiled,
): Responses =>
  // Annotating a schema with its media type and status keeps its type.
  Schema.isSchema(success) ? serve(success, profiles, status) : success;

/**
 * The response and request options of the relationship write endpoints
 * ({@link updateRelationship}, {@link addRelationship},
 * {@link removeRelationship}), as {@link create} and {@link update} take
 * them. §Updating Relationships lets a server answer 200 with the updated
 * linkage or with a top-level `meta` alone, 202, or 204.
 *
 * @since 0.23.0
 * @category models
 */
export interface RelationshipWriteOptions<
  Success extends Responses,
  Idem extends Idempotency.Option,
> {
  /**
   * Override the success response. Defaults to the linkage document (200)
   * for `PATCH` and `POST`, and `HttpApiSchema.NoContent` (204) for
   * `DELETE`. Pass `HttpApiSchema.NoContent` to answer 204, a meta-only
   * document (`Document.MetaDocument`) to answer without the linkage — a
   * large to-many relationship then never has to be read back — or a list
   * of {@link Responses}.
   */
  readonly success?: Success;
  /** The success status of a single `success` schema. */
  readonly status?: number;
  /**
   * The media type the request payload is registered under. Defaults to
   * `application/vnd.api+json`; see {@link create}'s.
   */
  readonly payloadMediaType?: string;
  /**
   * Declare the `Idempotency-Key` request header and honour it: `true` to
   * accept a key, `"required"` to insist on one. Off by default; opting in
   * needs an `Idempotency.layer()` over an `Idempotency.Store`.
   */
  readonly idempotency?: Idem;
  /** The operation's OpenAPI text, as the constructors' `openApi` option (since 0.34.0). */
  readonly openApi?: OpenApiOptions;
}

/**
 * The `include` / `fields` options of the relationship writes that answer
 * with the linkage ({@link updateRelationship}, {@link addRelationship}), as
 * {@link getRelationship} takes them: `?include=` makes the success document
 * a compound linkage document, and `?fields[TYPE]=` sparse-fieldsets its
 * `included` members. Neither declares a query until it is on.
 *
 * @since 0.25.0
 * @category models
 */
export interface RelationshipWriteReadOptions<Include, Fields extends boolean> {
  /**
   * Enable `?include=` on the response: `true` for the parent's include
   * paths rooted at the relationship, a {@link RelationshipIncludeOptions}
   * object to constrain them, or a declared `Include.Surface` over the parent
   * rooted at the relationship.
   */
  readonly include?: Include;
  /**
   * Enable `?fields[TYPE]=` for the `included` members: every type a legal
   * `include` path reaches. Without `include` no type is declared.
   */
  readonly fields?: Fields;
}

// The query a linkage-answering relationship write declares: the parent's,
// with the rooted include paths and fieldsets, once `include` is on; none
// otherwise.
type RelationshipWriteQuery<Res extends Any, Name extends string, Include, Fields> =
  IncludeEnabled<Include> extends true
    ? Query.QuerySchema<
        RelationshipIncludeBase<Res, Name>,
        RelationshipQueryOptions<Res, Name, Include, Fields, never>
      >
    : never;

const relationshipWriteQuery = (
  reading: {
    readonly base: Any;
    readonly includable: Option.Option<ReadonlyArray<string>>;
    readonly surface: Option.Option<IncludeArgument>;
    readonly fieldsetNames: ReadonlyArray<string>;
  },
  fields = false,
): Option.Option<Schema.Top> =>
  Option.map(reading.includable, (paths) =>
    // The options `getRelationship` builds its query with.
    Query.schema(reading.base, {
      include: Option.getOrElse(reading.surface, (): IncludeArgument => ({ paths })),
      fields: fields ? reading.fieldsetNames : false,
      sort: false,
    }),
  );

/**
 * An endpoint's path parameters: the ones its operation derives, with the
 * `params` option's beside them.
 *
 * @since 0.27.0
 * @category type-level
 */
export type ParamsWith<
  Derived extends Schema.Struct.Fields,
  Params extends Schema.Struct.Fields,
> = Schema.Struct<[keyof Params] extends [never] ? Derived : Params & Derived>;

/**
 * The path parameters of an endpoint that derives none: the `params`
 * option's, if any.
 *
 * @since 0.27.0
 * @category type-level
 */
export type ExtraParams<Params extends Schema.Struct.Fields> = [keyof Params] extends [never]
  ? never
  : Schema.Struct<Params>;

/**
 * An endpoint's request headers: the `headers` option's, with
 * `Idempotency-Key` where `idempotency` is on.
 *
 * @since 0.27.0
 * @category type-level
 */
export type HeadersWith<Idem extends Idempotency.Option, Headers extends Schema.Struct.Fields> = [
  keyof Headers,
] extends [never]
  ? Idempotency.HeadersFor<Idem>
  : Schema.Struct<
      Headers & ([Idem] extends [false] ? NoMembers : Idempotency.HeadersFor<Idem>["fields"])
    >;

/**
 * The write precondition an endpoint declares: no precondition, check a
 * supplied `If-Match`, or require the header.
 *
 * @since 0.33.0
 * @category models
 */
export type PreconditionOption = ConditionalPreconditionOption;

/**
 * A value with an addition only when a conditional option is not `false`.
 *
 * @since 0.33.0
 * @category type-level
 */
export type ConditionalValue<Value, Option, Addition> = [Option] extends [false]
  ? Value
  : Value | Addition;

/**
 * Request header fields with a conditional addition only when enabled.
 *
 * @since 0.33.0
 * @category type-level
 */
export type ConditionalFields<
  Headers extends Schema.Struct.Fields,
  Option,
  Fields extends Schema.Struct.Fields,
> = Headers & ([Option] extends [false] ? NoMembers : Fields);

/**
 * The errors a write precondition option adds.
 *
 * @since 0.33.0
 * @category type-level
 */
export type PreconditionErrors<Option> =
  | typeof PreconditionFailed
  | (Option extends "required" ? typeof PreconditionRequired : never);

// Both field sets in one struct, the derived ones last: what `ParamsWith` names.
const withParams = (
  derived: Schema.Struct.Fields,
  options?: { readonly params?: Schema.Struct.Fields },
): Schema.Top => Schema.Struct({ ...options?.params, ...derived });

// The given fields, when there are any.
const someFields = (fields?: Schema.Struct.Fields): Option.Option<Schema.Struct.Fields> =>
  Option.filter(Option.fromUndefinedOr(fields), (given) => !Record.isEmptyRecord(given));

// No struct where no field is given: the `never` `ExtraParams` names.
const extraParams = (options?: {
  readonly params?: Schema.Struct.Fields;
}): Option.Option<Schema.Top> =>
  Option.map(someFields(options?.params), (given) => Schema.Struct(given));

// The idempotency struct alone, or both field sets in one struct, as
// `HeadersWith` names; no struct where neither is given.
const withHeaders = (options?: {
  readonly idempotency?: Idempotency.Option;
  readonly headers?: Schema.Struct.Fields;
  readonly conditional?: boolean;
  readonly preconditions?: PreconditionOption;
}): Option.Option<Schema.Top> => {
  const idem = Idempotency.headersFor(options?.idempotency);
  const conditional =
    options?.conditional === true
      ? { "if-match": ifMatchField, "if-none-match": ifNoneMatchField }
      : options?.preconditions === "optional" || options?.preconditions === "required"
        ? { "if-match": ifMatchField }
        : {};
  return Option.match(someFields({ ...options?.headers, ...conditional }), {
    onNone: () => idem,
    onSome: (given) =>
      Option.some(
        Schema.Struct({
          ...given,
          ...Option.match(idem, {
            onNone: () => ({}),
            onSome: (schema) => schema.fields,
          }),
        }),
      ),
  });
};

// The declared errors, then the strategy's.
const wires = (
  errors?: ErrorOption,
  page?: PageOption,
  conditional: ReadonlyArray<Schema.Top> = [],
): ReadonlyArray<Schema.Top> => {
  const declared: ReadonlyArray<ErrorClass> = Array.ensure(errors ?? []);
  const paged = Option.match(Option.fromUndefinedOr(page), {
    onNone: () => [],
    onSome: pageErrors,
  });
  return Array.appendAll(
    declared,
    [...paged, ...conditional].filter((error) => !declared.includes(error)),
  );
};

const conditionalErrors = (options?: {
  readonly conditional?: boolean;
}): ReadonlyArray<Schema.Top> => (options?.conditional === true ? [PreconditionFailed] : []);

const preconditionErrors = (options?: {
  readonly preconditions?: PreconditionOption;
}): ReadonlyArray<Schema.Top> =>
  options?.preconditions === "optional" || options?.preconditions === "required"
    ? [PreconditionFailed, ...(options.preconditions === "required" ? [PreconditionRequired] : [])]
    : [];

const conditionalSuccess = (
  success: ReadonlyArray<Schema.Top>,
  options?: { readonly conditional?: boolean },
): Responses => (options?.conditional === true ? [...success, NotModified] : success);

// ---------------------------------------------------------------------------
// Shared option types
// ---------------------------------------------------------------------------

/**
 * The required identifier of an endpoint with no conventional one
 * ({@link collection}): `identifier`, or the deprecated `name`.
 *
 * @since 0.27.0
 * @category models
 */
export type IdentifiedBy<Name extends string> =
  | {
      /** The endpoint's identifier within its group, as `HttpApiEndpoint` names it. */
      readonly identifier: Name;
      readonly name?: never;
    }
  | {
      /** @deprecated Use `identifier`. */
      readonly name: Name;
      readonly identifier?: never;
    };

// An endpoint's identifier: `identifier`, else the deprecated `name`, else
// the operation's conventional one.
const identifierOr = (
  fallback: string,
  options?: { readonly identifier?: string; readonly name?: string },
): string => options?.identifier ?? options?.name ?? fallback;

const identifierOf = (options: IdentifiedBy<string>): string => {
  const identifier = options.identifier ?? options.name;
  // The union requires one of the two; a call from untyped code may give neither.
  if (identifier === undefined)
    throw declarationError("Endpoint.collection: `identifier` is required");
  return identifier;
};

/**
 * What a generated OpenAPI document says about an operation: every endpoint
 * constructor's `openApi` option. The `summary` is derived where none is
 * given, from the operation and the resource type.
 *
 * @since 0.34.0
 * @category models
 */
export interface OpenApiOptions {
  /** A short label, such as "Fetch an article". */
  readonly summary?: string;
  /** A longer explanation; CommonMark is allowed. */
  readonly description?: string;
  /** Marks the operation as one new clients shouldn't use. */
  readonly deprecated?: boolean;
}

/**
 * Options common to all endpoint constructors.
 *
 * @since 0.1.0
 * @category models
 */
export interface CommonOptions<
  Name extends string,
  Path extends `/${string}`,
  Errors,
  Params extends Schema.Struct.Fields = NoMembers,
  Headers extends Schema.Struct.Fields = NoMembers,
> {
  /**
   * The endpoint's identifier within its group, as `HttpApiEndpoint` names
   * it. Defaults to the operation name (`"get"`, `"list"`, …).
   *
   * @since 0.27.0
   */
  readonly identifier?: Name;
  /** @deprecated Use `identifier`. */
  readonly name?: Name;
  /** Route path. Defaults to the conventional JSON:API path for the operation. */
  readonly path?: Path;
  /**
   * Path parameters beyond the ones the operation derives (`:id`), for a
   * custom `path` such as `/tenants/:tenant/articles/:id`: fields, as
   * `HttpApiEndpoint`'s `params` takes them. The derived ones win a clash.
   *
   * @since 0.27.0
   */
  readonly params?: Params;
  /**
   * Request headers the endpoint decodes (`if-match`, a tenant or locale
   * header): fields, as `HttpApiEndpoint`'s `headers` takes them, named in
   * lower case. Merged with `Idempotency-Key` where `idempotency` is on.
   *
   * @since 0.27.0
   */
  readonly headers?: Headers;
  /**
   * The errors this endpoint can fail with: one error schema or a list, as
   * `HttpApiEndpoint`'s `error` takes them. `ApiError.make` classes answer
   * with JSON:API error documents.
   *
   * @since 0.27.0
   */
  readonly error?: Errors;
  /**
   * @deprecated Use `error`, which takes the same list (or one error).
   */
  readonly errors?: Errors;
  /**
   * The URIs of the profiles this endpoint applies to its documents, named
   * in the `profile` parameter of its success media type (JSON:API 1.1 §6.1:
   * a server MUST name the profiles it applied in `Content-Type`), and so in
   * the OpenAPI document and the typed client. Declare only the profiles the
   * handler really implements, such as `Filter.PROFILE_URI` for an endpoint
   * whose handler implements the filter grammar's semantics. An endpoint
   * declared with `idempotency` names `Idempotency.PROFILE_URI` as well,
   * since the package implements that profile itself. Defaults to none.
   *
   * @since 0.23.0
   */
  readonly profiles?: ReadonlyArray<string>;
  /**
   * What a generated OpenAPI document says about this operation: a `summary`
   * in place of the derived one ("Fetch an article"), a `description`, and
   * whether it is `deprecated`.
   *
   * @since 0.34.0
   */
  readonly openApi?: OpenApiOptions;
}

// The profiles an endpoint's success media type names: its declared ones,
// and the Idempotency-Key profile when it honours the header.
const profilesOf = (options?: {
  readonly profiles?: ReadonlyArray<string>;
  readonly idempotency?: Idempotency.Option;
  readonly page?: PageOption;
}): ReadonlyArray<string> => [
  ...(options?.profiles ?? []),
  ...Option.match(Option.fromUndefinedOr(options?.page), {
    onNone: () => [],
    onSome: pageProfiles,
  }).filter((uri) => !(options?.profiles ?? []).includes(uri)),
  ...(options?.idempotency === undefined || options.idempotency === false
    ? []
    : [Idempotency.PROFILE_URI]),
];

// A resource read as any resource, so a schema built over it is erased too.
const asAny = (resource: Any): Any => resource;

const queryConfig = (options?: {
  readonly include?: IncludeArgument;
  readonly fields?: boolean;
  readonly sort?: boolean | ReadonlyArray<string>;
  readonly page?: PageOption;
  readonly filter?: Query.FilterOption;
  readonly withCount?: Query.WithCountOption<Any>;
}): Query.Options<Any> => ({
  include: options?.include ?? false,
  fields: options?.fields === true,
  sort: options?.sort ?? false,
  ...definedMember("page", options?.page),
  ...definedMember("filter", options?.filter),
  ...definedMember("withCount", options?.withCount),
});

// The `included` union a read endpoint's default document carries: the union a
// declared `Include.Surface` derives, so the paths the endpoint advertises and
// the resources its document admits come from one declaration; else, when the
// `include` option turns the parameter on, every resource its legal paths
// reach beside the direct targets, so each advertised path can be
// answered; else the relationship graph's own default.
type IncludedOf<Res extends Any, Include> = Include extends {
  readonly included: infer U;
}
  ? U extends Schema.Top
    ? U
    : DefaultIncluded<Res["relationships"]>
  : IncludeEnabled<Include> extends true
    ? ReachableIncluded<Res, Include>
    : DefaultIncluded<Res["relationships"]>;

/**
 * The `included` union of a read endpoint over `Res` whose `include` option is
 * `true` or a `Query.IncludeOptions`: the direct targets and every resource a
 * legal include path reaches. The default success document of `get`,
 * `list` and `related` carries it, so it is part of their inferred types —
 * and exported so a consumer that emits declarations can name it.
 *
 * @since 0.17.0
 * @category schemas
 */
export interface ReachableIncluded<Res extends Any, Include> extends Schema.Union<
  ReadonlyArray<IncludedResources<Res, Include>>
> {}

// What a read endpoint's `include` option is at runtime: a boolean, a
// `Query.IncludeOptions`, or a declared `Include.Surface` (whose `paths` it
// shares).

// The runtime mirror of `ReachableIncluded`: `None` when the `include` option
// is off (the default union stands) or a declared surface (whose own union
// each caller binds).
const reachableIncluded = (
  resources: ReadonlyArray<Any>,
  include?: IncludeArgument,
): Option.Option<Schema.Top> =>
  include === true || (Predicate.isObject(include) && !isSurface(include))
    ? Option.some(
        Schema.Union(
          includedResources(
            resources,
            false,
            include === true ? includePathsFor(resources) : includePathsFor(resources, include),
          ),
        ),
      )
    : Option.none();

// The wire types `?fields[TYPE]=` can name on an endpoint over `Res` with the
// `include` option `Include`: the types its default document makes partial
// when it declares `fields`.
type FieldsetTypes<Res extends Any, Include> = Query.FieldsetResources<Res, Include>["type"];

// The members of a read endpoint's default `included` union (`IncludedOf`): a
// declared surface's own, else `IncludedResources` — the direct targets and,
// when `include` is on, every resource a legal path reaches.
type IncludedMembers<Res extends Any, Include> = Include extends {
  readonly included: { readonly members: ReadonlyArray<infer M> };
}
  ? M
  : IncludedResources<Res, Include>;

// `IncludedOf` with every member whose type a fieldset names made partial.
type SparseIncluded<Res extends Any, Include> = SparseUnion<
  IncludedMembers<Res, Include>,
  FieldsetTypes<Res, Include>
>;

// The success document the single-resource endpoints (`get`, `create`,
// `update`) bind by default — the resource's own `document()` at the effective
// document `meta`. The default their `success` option replaces. When the
// endpoint declares `fields` (only `get` can), its resource objects — primary
// and `included` alike — admit any subset of their fields.
type DefaultDocument<
  Type extends string,
  Attributes extends Schema.Struct.Fields,
  Rels extends Relationships,
  Meta extends Schema.Top,
  IdSchema extends Schema.Codec<unknown, string>,
  DocMeta extends Schema.Top,
  Include = false,
  Fields = false,
> = [Fields] extends [true]
  ? DataDocument<
      SparseResource<Resource<Type, Attributes, Rels, Meta, IdSchema>>,
      SparseIncluded<Resource<Type, Attributes, Rels, Meta, IdSchema>, Include>,
      DocMeta
    >
  : DataDocument<
      Resource<Type, Attributes, Rels, Meta, IdSchema>,
      IncludedOf<Resource<Type, Attributes, Rels, Meta, IdSchema>, Include>,
      DocMeta
    >;

// The collection counterpart, for `list` — the resource's `collection()`.
type DefaultCollection<
  Type extends string,
  Attributes extends Schema.Struct.Fields,
  Rels extends Relationships,
  Meta extends Schema.Top,
  IdSchema extends Schema.Codec<unknown, string>,
  DocMeta extends Schema.Top,
  Include = false,
  Fields = false,
> = [Fields] extends [true]
  ? CollectionDocument<
      SparseResource<Resource<Type, Attributes, Rels, Meta, IdSchema>>,
      SparseIncluded<Resource<Type, Attributes, Rels, Meta, IdSchema>, Include>,
      DocMeta
    >
  : CollectionDocument<
      Resource<Type, Attributes, Rels, Meta, IdSchema>,
      IncludedOf<Resource<Type, Attributes, Rels, Meta, IdSchema>, Include>,
      DocMeta
    >;

// The `meta` and `included` schemas `documentOptions` resolves, each present
// only when the caller declared it.
interface DocumentSchemas {
  meta?: Schema.Top;
  included?: Schema.Top;
}

// The document options a read endpoint's default document is built with: the
// `meta` override, plus the `included` union when the `include` option is a
// declared surface or turns the parameter on (`IncludedOf`). Absent keys stay
// absent so each default stands.
const documentOptions = (
  resource: Any,
  options?: {
    readonly meta?: Schema.Top;
    readonly include?: IncludeArgument;
  },
): DocumentSchemas => {
  const out: DocumentSchemas = {};
  if (options?.meta !== undefined) out.meta = options.meta;
  if (isSurface(options?.include)) out.included = options.include.included;
  const reachable = reachableIncluded([resource], options?.include);
  if (Option.isSome(reachable)) out.included = reachable.value;
  return out;
};

// The default document of `get` (`document()`) or `list` (`collection()`).
// When the endpoint declares `fields`, the resource and every `included`
// member whose type a fieldset names become partial; otherwise it is
// the resource's own document, exactly as before.
const defaultDocument = (
  resource: DocumentSource,
  kind: "document" | "collection",
  options?: {
    readonly meta?: Schema.Top;
    readonly include?: IncludeArgument;
    readonly fields?: boolean;
  },
): Schema.Top => {
  const document = documentOptions(resource, options);
  if (options?.fields !== true) {
    return kind === "document" ? resource.document(document) : resource.collection(document);
  }
  const types = fieldsetTypes([resource], options.include);
  const sparse = {
    included: sparseUnion(document.included ?? Schema.Union(directTargets(resource)), types),
    meta: document.meta ?? resource.fields.meta.schema,
  };
  return kind === "document"
    ? DataDocument(sparseResource(resource), sparse)
    : CollectionDocument(sparseResource(resource), sparse);
};

// The success of a `create` or an `update`: the written resource's document,
// at `status` unless the options name one.
const writtenDocument = (
  resource: DocumentSource,
  options?: ErasedWriteOptions,
  status?: number,
): Responses =>
  served(
    override(Option.fromUndefinedOr(options?.success), () =>
      defaultDocument(resource, "document", options),
    ),
    profilesOf(options),
    options?.status ?? status,
  );

// A create's success once `async` adds the job's 202 to it.
type WithAccepted<Success extends Responses, Async> = [Async] extends [Any]
  ? ReadonlyArray<
      | ((Success extends ReadonlyArray<infer S extends Schema.Top> ? S : Success) & Schema.Top)
      | AcceptedResponse<Async>
    >
  : Success;

// A read's success once `completion` adds the 303 and the headers of a wait.
type WithCompletion<Success extends Schema.Top, Completion> = [Completion] extends [Any]
  ? PendingResponse<Success, Completion> | SeeOtherResponse
  : Success["Rebuild"] | Success["Rebuild"]["Rebuild"];

const readDocument = (resource: DocumentSource, options?: ErasedReadOptions): Schema.Top =>
  override(Option.fromUndefinedOr(options?.success), () =>
    defaultDocument(resource, "document", options),
  );

// What `get` answers with: its document, or with a `completion` that document
// under `Retry-After`, then a 303.
const readSuccess = (resource: DocumentSource, options?: ErasedReadOptions) => {
  const document = readDocument(resource, options);
  const profiles = profilesOf(options);
  const completion = options?.completion ?? false;
  return completion === false
    ? [asJsonApiProfiled(document, profiles)]
    : [
        pendingResponse(
          asJsonApiProfiled(Schema.Union([document, completion.document({})]), profiles),
        ),
        seeOther,
      ];
};

// What `create` answers with: the created resource's document, and with
// `async` the job's 202.
const createSuccess = (resource: DocumentSource, options?: ErasedWriteOptions): Responses => {
  const written = writtenDocument(resource, options, 201);
  const job = options?.async ?? false;
  return job === false
    ? written
    : [
        ...Array.ensure(written),
        acceptedResponse(asJsonApiProfiled(job.document({}), profilesOf(options), 202)),
      ];
};

// The document a create's finished work is decoded with: its own successes
// that carry one.
const createdDocument = (success: Responses): Schema.Top => {
  const documents = Array.filter(
    Array.ensure(success),
    (schema) => !HttpApiSchema.isNoContent(schema.ast) && !HttpApiSchema.isWithHeaders(schema),
  );
  return documents.length === 1 && documents[0] !== undefined
    ? documents[0]
    : Schema.Union(documents);
};

// What `get` / `list` read of their resource at runtime: its document
// constructors, and the `meta` schema those default to.
interface DocumentSource extends ResourceStruct {
  readonly fields: ResourceStruct["fields"] & { readonly meta: Schema.optionalKey<Schema.Top> };
  document(options: { readonly meta?: Schema.Top; readonly included?: Schema.Top }): Schema.Top;
  collection(options: { readonly meta?: Schema.Top; readonly included?: Schema.Top }): Schema.Top;
}

// The options the read constructors' implementations read, with every type
// parameter erased.
interface ErasedReadOptions {
  readonly identifier?: string;
  readonly name?: string;
  readonly path?: `/${string}`;
  readonly params?: Schema.Struct.Fields;
  readonly headers?: Schema.Struct.Fields;
  readonly error?: ErrorOption;
  readonly errors?: ErrorOption;
  readonly profiles?: ReadonlyArray<string>;
  readonly include?: IncludeArgument;
  readonly fields?: boolean;
  readonly sort?: boolean | ReadonlyArray<string>;
  readonly page?: PageOption;
  readonly filter?: Query.FilterOption;
  readonly withCount?: Query.WithCountOption<Any>;
  readonly meta?: Schema.Top;
  readonly query?: Override<Schema.Top, Schema.Top>;
  readonly success?: Override<Schema.Top, Schema.Top>;
  readonly conditional?: boolean;
  readonly completion?: false | Documented;
  readonly openApi?: OpenApiOptions;
}

// The options the write constructors' implementations read, with every type
// parameter erased.
interface ErasedWriteOptions extends Omit<ErasedReadOptions, "query" | "success">, AtomicOption {
  readonly query?: Override<Schema.Top, Schema.Top>;
  readonly success?: Override<Schema.Top, Responses>;
  readonly payload?: Override<Schema.Top, Schema.Top>;
  readonly payloadMediaType?: string;
  readonly status?: number;
  readonly idempotency?: Idempotency.Option;
  readonly clientId?: false | ClientIdPresence;
  readonly preconditions?: PreconditionOption;
  readonly async?: false | JobSource;
}

// What `create` reads of its resource at runtime.
interface CreateSource extends DocumentSource {
  readonly clientId?: false | ClientIdPresence;
  readonly createPayload: Schema.Struct<{ readonly data: Schema.Struct<Schema.Struct.Fields> }>;
}

// The options `collection` reads, with every type parameter erased.
type ErasedCollectionOptions = IdentifiedBy<string> &
  Omit<ErasedReadOptions, "identifier" | "name" | "path"> & { readonly path: `/${string}` };

// The options the relationship endpoints' implementations read, with every
// type parameter erased.
interface ErasedRelationshipOptions extends Omit<ErasedWriteOptions, "success"> {
  readonly success?: Responses;
}

// The options the action constructors' implementations read, with every type
// parameter erased.
interface ErasedActionOptions extends Omit<ErasedRelationshipOptions, "query" | "payload"> {
  readonly method?: ActionMethod;
  readonly query?: Schema.Top;
  readonly payload?: Schema.Top;
}

// The options `operations` reads, with every type parameter erased.
interface ErasedOperationsOptions extends Omit<ErasedRelationshipOptions, "payload"> {
  readonly payload?: Schema.Top;
}

// ---------------------------------------------------------------------------
// get — GET /<type>/:id
// ---------------------------------------------------------------------------

// The query schema `get` composes from its own feature options — the default
// its `query` option overrides. A single-resource fetch carries no `sort` /
// `page` / `filter`, so only `include` and `fields` vary.
type DefaultGetQuery<
  Type extends string,
  Attributes extends Schema.Struct.Fields,
  Rels extends Relationships,
  Meta extends Schema.Top,
  IdSchema extends Schema.Codec<unknown, string>,
  Include extends Query.IncludeOption<Resource<Type, Attributes, Rels, Meta, IdSchema>>,
  Fields extends boolean,
  WithCount extends Query.WithCountOption<Resource<Type, Attributes, Rels, Meta, IdSchema>> = false,
> = Query.QuerySchema<
  Resource<Type, Attributes, Rels, Meta, IdSchema>,
  {
    readonly include: Include;
    readonly fields: Fields;
    readonly sort: false;
    readonly page: never;
    readonly filter: never;
    readonly withCount: WithCount;
  }
>;

// The query schema a write declares by default: `get`'s, once its `include`
// or `fields` option turns a family on; else none, as a write that declares
// neither has always had.
type DefaultWriteQuery<
  Type extends string,
  Attributes extends Schema.Struct.Fields,
  Rels extends Relationships,
  Meta extends Schema.Top,
  IdSchema extends Schema.Codec<unknown, string>,
  Include extends Query.IncludeOption<Resource<Type, Attributes, Rels, Meta, IdSchema>>,
  Fields extends boolean,
> = [Include] extends [false]
  ? [Fields] extends [false]
    ? never
    : DefaultGetQuery<Type, Attributes, Rels, Meta, IdSchema, Include, Fields>
  : DefaultGetQuery<Type, Attributes, Rels, Meta, IdSchema, Include, Fields>;

// A write's query schema: the `query` option, or the families its `include` /
// `fields` options declare, or none at all.
interface WriteQueryOptions {
  readonly include?: IncludeArgument;
  readonly fields?: boolean;
  readonly query?: Override<Schema.Top, Schema.Top>;
}

const writeQuery = (resource: Any, options?: WriteQueryOptions): Option.Option<Schema.Top> => {
  const query = Option.fromUndefinedOr(options?.query);
  const declares =
    (options?.include !== undefined && options.include !== false) || options?.fields === true;
  return Option.isNone(query) && !declares
    ? Option.none()
    : Option.some(override(query, () => Query.schema(resource, queryConfig(options))));
};

/**
 * `GET /<type>/:id` — fetch a single resource.
 *
 * Success is a 200 single-resource document whose primary `data` is the
 * resource itself (non-null — a missing resource is a `404`, not
 * `200 { data: null }`); the compound `included` union is derived from the
 * resource's relationships — its non-`paginated` targets and, when `include`
 * is `true` or a `Query.IncludeOptions`, every resource a legal include path
 * reaches (`comments.author` admits the `people` behind each comment), so each
 * advertised path can be answered — or, when `include` is a declared
 * `Include.Surface`, from that same declaration, so the paths this endpoint
 * advertises and the resources its document admits cannot drift apart.
 *
 * Pass `success` to override that document with any schema — most usefully a
 * *wire* variant of the resource, for an api whose assembler emits a narrower
 * shape than the resource's own decoded types. Only the response changes; the
 * `:id` path param, query parameters, errors and middleware are unaffected.
 *
 * Pass `query` to replace the composed `include` / `fields` parameters with any
 * schema, exactly as {@link list} takes one — for an api whose read contract
 * carries parameters JSON:API has no family for, or whose `?include=` grammar
 * is its own. Only the query changes.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { ApiError, Document, Endpoint, Group, Relationship, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Person = Resource.make("people", {
 *   attributes: { firstName: Schema.NonEmptyString, lastName: Schema.NonEmptyString }
 * })
 * const Tag = Resource.make("tags", { attributes: { name: Schema.NonEmptyString } })
 * const Comment = Resource.make("comments", {
 *   attributes: { body: Schema.NonEmptyString },
 *   relationships: { author: Relationship.one(() => Person) }
 * })
 * const Article = Resource.make("articles", {
 *   attributes: { title: Schema.NonEmptyString, body: Schema.String },
 *   relationships: {
 *     author: Relationship.one(() => Person),
 *     editor: Relationship.optional(() => Person),
 *     tags: Relationship.many(() => Tag),
 *     comments: Relationship.paginated(() => Comment)
 *   }
 * })
 *
 * class ArticleNotFound extends ApiError.make<ArticleNotFound>()("ArticleNotFound", {
 *   status: 404,
 *   fields: { id: Schema.String }
 * }) {}
 *
 * const articles = Group.make(
 *   Article,
 *   // GET /articles/:id?include=author&fields[articles]=title
 *   Endpoint.get(Article, {
 *     include: true,
 *     fields: true,
 *     error: [ArticleNotFound]
 *   })
 * )
 *
 * // …or answering with a wire variant of the resource: the shape the assembler
 * // emits and the generated client consumes — `links.self` a plain string
 * const WireArticle = Schema.Struct({
 *   ...Article.fields,
 *   links: Schema.optionalKey(Schema.Struct({ self: Schema.optionalKey(Schema.String) }))
 * })
 * const wireArticles = Group.make(
 *   Article,
 *   Endpoint.get(Article, { success: Document.DataDocument(WireArticle) })
 * )
 *
 * // …or with a read query of your own, replacing the composed parameters
 * const flatArticles = Group.make(
 *   Article,
 *   Endpoint.get(Article, {
 *     query: Schema.Struct({
 *       include: Schema.optionalKey(Schema.String),
 *       includeDeleted: Schema.optionalKey(Schema.Literals(["true", "false"]))
 *     })
 *   })
 * )
 * ```
 *
 * @since 0.1.0
 * @category constructors
 */
export function get<
  Type extends string,
  Attributes extends Schema.Struct.Fields,
  Rels extends Relationships,
  Meta extends Schema.Top,
  IdSchema extends Schema.Codec<unknown, string> = Id<Type>,
  const Errors extends ErrorOption = readonly [],
  const Name extends string = "get",
  const Path extends `/${string}` = `/${Type}/:id`,
  const Include extends Query.IncludeOption<Resource<Type, Attributes, Rels, Meta, IdSchema>> =
    false,
  const Fields extends boolean = false,
  const WithCount extends Query.WithCountOption<Resource<Type, Attributes, Rels, Meta, IdSchema>> =
    false,
  DocMeta extends Schema.Top = Meta,
  QuerySchema extends Schema.Top = DefaultGetQuery<
    Type,
    Attributes,
    Rels,
    Meta,
    IdSchema,
    Include,
    Fields,
    WithCount
  >,
  Success extends Schema.Top = DefaultDocument<
    Type,
    Attributes,
    Rels,
    Meta,
    IdSchema,
    DocMeta,
    Include,
    Fields
  >,
  const Params extends Schema.Struct.Fields = NoMembers,
  const Headers extends Schema.Struct.Fields = NoMembers,
  const Conditional extends boolean = false,
  const Completion extends Any | false = false,
>(
  resource: Parameter<Type, Attributes, Rels, Meta, IdSchema>,
  options?: CommonOptions<Name, Path, Errors, Params, Headers> & {
    /**
     * Declare conditional reads: strong `ETag` from the resource's `version`,
     * `If-None-Match` → 304 and `If-Match` → 412 when the api's validator
     * policy is `"version"`. Also documents the headers and responses.
     *
     * @since 0.33.0
     */
    readonly conditional?: Conditional;
    /**
     * For the `get` of a job (`Resource.job`): the resource its work
     * produces. The endpoint then answers 200 with the job while the work is
     * unfinished (`Handlers.pending`, with an optional `Retry-After`) and
     * 303 See Other, `Location` naming that resource, once it is done
     * (`Handlers.completed`). The handler's 200 is a `{ body, headers }`
     * value, so `ResourceService.layer` leaves this endpoint to its
     * `handlers` option.
     *
     * A client that follows the 303 reads the completed resource's document
     * as the endpoint's 200, so the 200 admits both; `Client.awaitCompletion`
     * tells them apart.
     *
     * @since 0.34.0
     */
    readonly completion?: Completion;
    /**
     * Enable the `?include=` query parameter: `true` for the resource's graph
     * at depth 2, a `Query.IncludeOptions` object to constrain it, or an
     * `Include.Surface` — a declared surface, which also derives this
     * endpoint's `included` union.
     */
    readonly include?: Include;
    /**
     * Enable `?fields[TYPE]=` sparse fieldsets. The default success document
     * then admits any subset of the fields — attributes and relationships
     * — of every resource type a fieldset can name, primary and
     * `included` alike, so a handler can answer with
     * `Handlers.project(query.fields)` (§Sparse Fieldsets) — and a client
     * decodes those fields as optional. Pass `fields: false` to keep
     * strict attributes. A `success` override replaces the whole default
     * document: with `include` on or `meta` overridden, it must admit every
     * reachable type in `included` and carry the `meta` itself
     * (`R.document({ included: Include.included(R, { include }), meta })`).
     */
    readonly fields?: Fields;
    /**
     * Enable `?withCount=`: how many members the named to-many relationships
     * have, each written to its relationship object's `meta` (`meta.count`)
     * on the primary data. `true` admits every relationship declared
     * `countable`, an array those of them it names, and a
     * `Query.WithCountOptions` object can rename the parameter.
     * `ResourceService.layer` answers it through the service's `count`.
     *
     * @since 0.34.0
     */
    readonly withCount?: WithCount;
    /** Override the success document's `meta` schema. */
    readonly meta?: DocMeta;
    /**
     * Override the whole query schema. Defaults to the `Query.schema`
     * composition of the `include` / `fields` options above (which those
     * options are then ignored by); pass any schema for a read contract of your
     * own — the counterpart to `list`'s `query`. A function of the derived
     * query extends it instead (since 0.23.0): `(derived) =>
     * Query.extend(derived, { includeDeleted: … })` adds one parameter and
     * keeps the families the options declare.
     *
     * @since 0.11.0
     */
    readonly query?: Override<
      DefaultGetQuery<Type, Attributes, Rels, Meta, IdSchema, Include, Fields, WithCount>,
      QuerySchema
    >;
    /**
     * Override the success document schema. Defaults to the resource's
     * `document()` (which `meta` then tunes); pass a wire variant of the
     * resource, or any schema of your own — it is served as
     * `application/vnd.api+json`. A function of the derived document
     * extends it instead (since 0.23.0), e.g. with
     * `Document.extend(derived, { meta })`.
     *
     * @since 0.10.0
     */
    readonly success?: Override<
      DefaultDocument<Type, Attributes, Rels, Meta, IdSchema, DocMeta, Include, Fields>,
      Success
    >;
  },
): HttpApiEndpoint.HttpApiEndpoint<
  Name,
  "GET",
  Path,
  Schema.toCodecStringTree<ParamsWith<{ readonly id: IdSchema }, Params>>,
  ToStringTreeCodec<QuerySchema>,
  never,
  ToStringTreeCodec<
    HeadersWith<
      false,
      ConditionalFields<
        Headers,
        Conditional,
        {
          readonly "if-match": typeof ifMatchField;
          readonly "if-none-match": typeof ifNoneMatchField;
        }
      >
    >
  >,
  ToSuccessCodec<ConditionalValue<WithCompletion<Success, Completion>, Conditional, Schema.Void>>,
  ToJsonCodec<ConditionalValue<Wires<Errors>, Conditional, typeof PreconditionFailed>>,
  ContentNegotiation | SchemaErrors
>;
// Erased: the overload names the schemas the defaults build.
export function get(resource: DocumentSource, options?: ErasedReadOptions): HttpApiEndpoint.Top {
  return buildGet(resource, options);
}

// `get` with its type parameters erased, which `resource` builds with too.
function buildGet(resource: DocumentSource, options?: ErasedReadOptions): HttpApiEndpoint.Top {
  const completion = options?.completion ?? false;
  const built = documented(
    endpoint("GET")(identifierOr("get", options), options?.path ?? `/${resource.type}/:id`, {
      ...someMember("headers", withHeaders(options)),
      params: withParams({ id: resource.Id }, options),
      query: override(Option.fromUndefinedOr(options?.query), () =>
        Query.schema(asAny(resource), queryConfig(options)),
      ),
      success: conditionalSuccess(readSuccess(resource, options), options),
      error: wires(options?.error ?? options?.errors, undefined, conditionalErrors(options)),
    })
      .annotate(LinkRoutes, resourceSelf(resource.type))
      .annotate(Operation, { _tag: "get", type: resource.type })
      .annotate(ConditionalAnnotation, {
        resource: asAny(resource),
        conditional: options?.conditional === true,
        preconditions: false,
      })
      .middleware(ContentNegotiation)
      .middleware(SchemaErrors),
    `Fetch ${oneOf(resource)}`,
    options?.openApi,
  );
  return completion === false
    ? built
    : built.annotate(Completes, {
        job: resource.type,
        jobDocument: readDocument(resource, options),
        completion: completion.type,
        document: completion.document({}),
      });
}

// ---------------------------------------------------------------------------
// list — GET /<type>
// ---------------------------------------------------------------------------

// The query schema `list` composes from its own feature options — the default
// its `query` option overrides.
type DefaultListQuery<
  Type extends string,
  Attributes extends Schema.Struct.Fields,
  Rels extends Relationships,
  Meta extends Schema.Top,
  IdSchema extends Schema.Codec<unknown, string>,
  Include extends Query.IncludeOption<Resource<Type, Attributes, Rels, Meta, IdSchema>>,
  Fields extends boolean,
  Sort extends boolean | ReadonlyArray<SortKeys<Resource<Type, Attributes, Rels, Meta, IdSchema>>>,
  PageFields extends PageOption,
  FilterFields extends Query.FilterOption,
  WithCount extends Query.WithCountOption<Resource<Type, Attributes, Rels, Meta, IdSchema>> = false,
> = Query.QuerySchema<
  Resource<Type, Attributes, Rels, Meta, IdSchema>,
  {
    readonly include: Include;
    readonly fields: Fields;
    readonly sort: Sort;
    readonly page: PageFields;
    readonly filter: FilterFields;
    readonly withCount: WithCount;
  }
>;

/**
 * `GET /<type>` — list a collection of resources.
 *
 * Success is a 200 collection document (strict array `data`), whose
 * `included` union is derived as {@link get}'s is. Enable `sort`, `page` and
 * `filter` for the spec's collection query parameters.
 *
 * Those options compose the whole query schema — a flat, bracket-keyed string
 * record on the wire that decodes to the spec's nested shape (`page: { offset,
 * limit }`, `filter: …`). `filter: true` turns on the filter grammar
 * over the resource's declared filterable fields
 * (`Resource.attribute(schema, { filter })`, `Relationship.one(ref, { filter })`):
 * `?filter[status]=open&filter[age][gt]=18` decodes to a `Filter.Ast` root
 * node, and an unknown field, undeclared operator or bad literal is a 400
 * whose `source.parameter` names the key. A field map (`filter: { q:
 * Schema.String }`) is the open per-key escape hatch for flags JSON:API has no
 * family for. Pass `query` to replace the composition with any schema, for apis
 * whose list contract is a flat struct their own operations layer consumes.
 * Only the query changes; the success document, path, errors and middleware
 * are unaffected.
 *
 * Pass `success` to override the collection document itself with any schema —
 * most usefully a *wire* variant of the resource, for an api whose assembler
 * emits a narrower shape than the resource's own decoded types. The document
 * envelope is unchanged, so `Handlers.offsetPaginationLinks` and friends still
 * populate its top-level `links`.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Endpoint, Group, Query, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Article = Resource.make("articles", {
 *   attributes: {
 *     title: Schema.NonEmptyString,
 *     body: Schema.String,
 *     createdAt: Schema.DateFromString
 *   }
 * })
 *
 * const articles = Group.make(
 *   Article,
 *   // GET /articles?sort=-createdAt&page[offset]=0&page[limit]=10&filter[author]=9
 *   Endpoint.list(Article, {
 *     include: true,
 *     sort: ["createdAt", "title"],
 *     page: Query.Page.Offset,
 *     filter: { author: Schema.optionalKey(Schema.String) }
 *   })
 * )
 *
 * // …or the filter grammar over a declared resource
 * const Product = Resource.make("products", {
 *   attributes: {
 *     name: Schema.NonEmptyString,
 *     priceCents: Resource.attribute(Schema.Int, { filter: ["eq", "gt", "lt"], sort: true })
 *   }
 * })
 * const products = Group.make(
 *   Product,
 *   // GET /products?filter[priceCents][lt]=1000 → query.filter is
 *   //   { _tag: "Compare", op: "lt", field: "priceCents", value: 1000 }
 *   Endpoint.list(Product, { filter: true, sort: Resource.sortable(Product), page: Query.Page.Offset })
 * )
 *
 * // …or with a query schema of your own: a flat struct, page cursor bracketed
 * // on the wire but decoded flat, alongside parameters JSON:API has no family for
 * const flatArticles = Group.make(
 *   Article,
 *   Endpoint.list(Article, {
 *     query: Query.bracketPageKeys(
 *       Schema.Struct({
 *         ...Query.Page.offset({ maxLimit: 100 }),
 *         authorId: Schema.optionalKey(Schema.String)
 *       })
 *     )
 *   })
 * )
 * ```
 *
 * @since 0.1.0
 * @category constructors
 */
export function list<
  Type extends string,
  Attributes extends Schema.Struct.Fields,
  Rels extends Relationships,
  Meta extends Schema.Top,
  IdSchema extends Schema.Codec<unknown, string> = Id<Type>,
  const Errors extends ErrorOption = readonly [],
  const Name extends string = "list",
  const Path extends `/${string}` = `/${Type}`,
  const Include extends Query.IncludeOption<Resource<Type, Attributes, Rels, Meta, IdSchema>> =
    false,
  const Fields extends boolean = false,
  const Sort extends
    | boolean
    | ReadonlyArray<SortKeys<Resource<Type, Attributes, Rels, Meta, IdSchema>>> = false,
  const PageFields extends PageOption = never,
  const FilterFields extends Query.FilterOption = never,
  const WithCount extends Query.WithCountOption<Resource<Type, Attributes, Rels, Meta, IdSchema>> =
    false,
  DocMeta extends Schema.Top = Meta,
  QuerySchema extends Schema.Top = DefaultListQuery<
    Type,
    Attributes,
    Rels,
    Meta,
    IdSchema,
    Include,
    Fields,
    Sort,
    PageFields,
    FilterFields,
    WithCount
  >,
  Success extends Schema.Top = DefaultCollection<
    Type,
    Attributes,
    Rels,
    Meta,
    IdSchema,
    DocMeta,
    Include,
    Fields
  >,
  const Params extends Schema.Struct.Fields = NoMembers,
  const Headers extends Schema.Struct.Fields = NoMembers,
>(
  resource: Parameter<Type, Attributes, Rels, Meta, IdSchema>,
  options?: CommonOptions<Name, Path, Errors, Params, Headers> & {
    /**
     * Enable the `?include=` query parameter: `true` for the resource's graph
     * at depth 2, a `Query.IncludeOptions` object to constrain it, or an
     * `Include.Surface` — a declared surface, which also derives this
     * endpoint's `included` union.
     */
    readonly include?: Include;
    /**
     * Enable `?fields[TYPE]=` sparse fieldsets. The default success document
     * then admits any subset of the fields — attributes and relationships
     * — of every resource type a fieldset can name, primary and
     * `included` alike, so a handler can answer with
     * `Handlers.project(query.fields)` (§Sparse Fieldsets) — and a client
     * decodes those fields as optional. Pass `fields: false` to keep
     * strict attributes. A `success` override replaces the whole default
     * document: with `include` on or `meta` overridden, it must admit every
     * reachable type in `included` and carry the `meta` itself
     * (`R.collection({ included: Include.included(R, { include }), meta })`).
     */
    readonly fields?: Fields;
    /** Enable `?sort=`: `true` for all attributes, or an array of sortable attribute names. */
    readonly sort?: Sort;
    /** Enable `?page[*]=` pagination: a `Pagination.Strategy`, or page fields (see `Query.Page`). */
    readonly page?: PageFields;
    /**
     * Enable `?filter[*]=` filtering. `true` turns on the filter grammar
     * over the resource's declared filterable fields, decoding to a `Filter.Ast`; a field map (`{ q: Schema.String }`)
     * is the open per-key escape hatch, each key becoming `filter[<key>]`.
     */
    readonly filter?: FilterFields;
    /**
     * Enable `?withCount=`: how many members the named to-many relationships
     * have, each written to its relationship object's `meta` (`meta.count`)
     * on the primary data. `true` admits every relationship declared
     * `countable`, an array those of them it names, and a
     * `Query.WithCountOptions` object can rename the parameter.
     * `ResourceService.layer` answers it through the service's `count`.
     *
     * @since 0.34.0
     */
    readonly withCount?: WithCount;
    /** Override the collection document's `meta` schema (e.g. pagination totals). */
    readonly meta?: DocMeta;
    /**
     * Override the whole query schema. Defaults to the `Query.schema`
     * composition of the `include` / `fields` / `sort` / `page` / `filter`
     * options above (which those options are then ignored by); pass any schema
     * for a list contract of your own — e.g. a flat struct whose page cursor is
     * bracketed on the wire by `Query.bracketPageKeys` but decoded flat. A
     * function of the derived query extends it instead (since 0.23.0):
     * `(derived) => Query.extend(derived, { includeDeleted: … })`.
     */
    readonly query?: Override<
      DefaultListQuery<
        Type,
        Attributes,
        Rels,
        Meta,
        IdSchema,
        Include,
        Fields,
        Sort,
        PageFields,
        FilterFields,
        WithCount
      >,
      QuerySchema
    >;
    /**
     * Override the success document schema. Defaults to the resource's
     * `collection()` (which `meta` then tunes); pass a collection document over
     * a wire variant of the resource, or any schema of your own — it is served
     * as `application/vnd.api+json`. A function of the derived document
     * extends it instead (since 0.23.0), e.g.
     * `(derived) => Document.extend(derived, { meta })`, keeping `included`
     * and the partial fieldsets.
     *
     * @since 0.10.0
     */
    readonly success?: Override<
      DefaultCollection<Type, Attributes, Rels, Meta, IdSchema, DocMeta, Include, Fields>,
      Success
    >;
  },
): HttpApiEndpoint.HttpApiEndpoint<
  Name,
  "GET",
  Path,
  ToStringTreeCodec<ExtraParams<Params>>,
  ToStringTreeCodec<QuerySchema>,
  never,
  ToStringTreeCodec<HeadersWith<false, Headers>>,
  ToSuccessCodec<Success["Rebuild"] | Success["Rebuild"]["Rebuild"]>,
  ToJsonCodec<Wires<Errors> | Wires<PageErrorsOf<PageFields>>>,
  ContentNegotiation | SchemaErrors
>;
// Erased: the overload names the schemas the defaults build.
export function list(resource: DocumentSource, options?: ErasedReadOptions): HttpApiEndpoint.Top {
  return buildList(resource, options);
}

// `list` with its type parameters erased, which `resource` builds with too.
function buildList(resource: DocumentSource, options?: ErasedReadOptions): HttpApiEndpoint.Top {
  return documented(
    endpoint("GET")(identifierOr("list", options), options?.path ?? `/${resource.type}`, {
      ...someMember("params", extraParams(options)),
      ...someMember("headers", withHeaders(options)),
      query: override(Option.fromUndefinedOr(options?.query), () =>
        Query.schema(asAny(resource), queryConfig(options)),
      ),
      success: asJsonApiProfiled(
        override(Option.fromUndefinedOr(options?.success), () =>
          defaultDocument(resource, "collection", options),
        ),
        profilesOf(options),
      ),
      error: wires(options?.error ?? options?.errors, options?.page),
    })
      .annotate(Operation, { _tag: "list", type: resource.type, resource })
      .annotate(EndpointPaging, pagingOf(options?.page))
      .middleware(ContentNegotiation)
      .middleware(SchemaErrors),
    `List ${spaced(resource.type)}`,
    options?.openApi,
  );
}

// ---------------------------------------------------------------------------
// create — POST /<type>
// ---------------------------------------------------------------------------

// A create's default request payload: the resource's `createPayload`, or the
// variant of it its `clientId` option asks for.
type DefaultCreatePayload<
  Type extends string,
  Attributes extends Schema.Struct.Fields,
  Rels extends Relationships,
  IdSchema extends Schema.Codec<unknown, string>,
  ClientId extends false | ClientIdPresence,
  Meta,
> = [ClientId] extends [ClientIdPresence]
  ? ClientIdPayload<
      CreatePayload<Type, Attributes, Rels, Meta>["fields"]["data"]["fields"],
      ClientId,
      IdSchema
    >
  : CreatePayload<Type, Attributes, Rels, Meta>;

const defaultCreatePayload = (
  resource: {
    readonly Id: Schema.Top;
    readonly clientId?: false | ClientIdPresence;
    readonly createPayload: Schema.Struct<{ readonly data: Schema.Struct<Schema.Struct.Fields> }>;
  },
  clientId: false | ClientIdPresence,
): Schema.Top => {
  if (clientId === (resource.clientId ?? false)) return resource.createPayload;
  if (clientId !== false) return clientIdPayload(resource, { presence: clientId });
  // The resource accepts a client-generated id and this endpoint doesn't: its
  // payload without `data.id`, which refuses one at `/data/id` (403).
  const { id: _id, ...fields } = resource.createPayload.fields.data.fields;
  return Schema.Struct({ data: refusingClientId(Schema.Struct(fields)) });
};

/**
 * `POST /<type>` — create a resource.
 *
 * The request payload defaults to the resource's `createPayload` — the nested
 * JSON:API envelope (`{ data: { type, lid?, attributes, relationships } }`);
 * success is a 201 single-resource document containing the created resource.
 *
 * Pass `payload` to override that envelope with any schema — most usefully the
 * resource's own flat `createInput` projection, for a write contract that is a
 * flat command input rather than a JSON:API document. Only the request body
 * changes; the success document, path, errors and middleware are unaffected.
 *
 * Pass `success` to override the response document the same way — most usefully
 * a *wire* variant of the resource, for an api whose assembler emits a narrower
 * shape than the resource's own decoded types. The two are independent.
 *
 * Pass `status` for a creation that answers with a status other than 201 — an
 * api whose whole write surface answers 200, say. It defaults to the spec's
 * recommended 201, including when `success` is given.
 *
 * Pass `payloadMediaType` to register the request body under a media type other
 * than `application/vnd.api+json`. The router matches a request's
 * `Content-Type` against the registration and answers 415 on a mismatch, so a
 * host that enforces §6 itself and hands the router a relabelled request needs
 * to say which label it dispatches. It changes the registration only — pair it
 * with `Middleware.layerHostNegotiated` so the package's own §6 check doesn't
 * then reject what the host admitted.
 *
 * Pass `idempotency` for the creation a client can safely retry: `true`
 * declares the `Idempotency-Key` header, `"required"` insists on it. A retry
 * carrying the same key replays the original 201 verbatim rather than creating
 * a second resource; the same key with a different body is a 422. It attaches
 * `Idempotency.Middleware`, so the api needs an `Idempotency.layer()` over an `Idempotency.Store`.
 *
 * A 201 answers with a `Location` header (§Creating Resources → 201 Created),
 * copied verbatim from the created resource's `data.links.self` — or, when it
 * has none, the document's top-level `links.self` — by the attached
 * `Middleware.CreatedLocation`, so the two match by construction. Give the
 * created resource a `links.self` (as the example's document does) and both
 * the header and the match follow; with neither link the header is omitted,
 * and a create answering another `status` is left untouched. The middleware
 * sits inside `Idempotency.Middleware`, so a replay keeps the header.
 *
 * A resource object whose `data.type` names a type other than the resource's
 * is answered with 409 Conflict, `source.pointer` `/data/type` (§Creating
 * Resources → 409 Conflict), by the attached `Middleware.SchemaErrors`; a
 * `type` that is missing or not a string is the 400 of any malformed payload.
 *
 * The default payload does not support client-generated ids: a `data.id` is
 * answered with 403 Forbidden, `source.pointer` `/data/id`, and the handler
 * never runs (§Client-Generated IDs). To support them, pass `clientId:
 * "optional"` (or `"required"`): `data.id` is decoded with the resource's `Id`
 * schema and reaches the handler, which answers a taken id with
 * `ApiError.DuplicateId` (409). `Resource.clientIdPayload` builds the same
 * payload with a narrower id schema.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { ApiError, Endpoint, Group, Handlers, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Article = Resource.make("articles", {
 *   attributes: { title: Schema.NonEmptyString, body: Schema.String }
 * })
 *
 * class TitleTaken extends ApiError.make<TitleTaken>()("TitleTaken", {
 *   status: 409,
 *   fields: { title: Schema.String }
 * }) {}
 *
 * const articles = Group.make(
 *   Article,
 *   // POST /articles → 201, body { data: { type, attributes } }
 *   Endpoint.create(Article, { error: [TitleTaken] })
 * )
 *
 * // The handler answers with the created resource carrying its own `self`
 * // link; the 201's `Location` header is copied from it: `/articles/1`.
 * const createdDocument = Handlers.data(
 *   Article.make({
 *     id: Article.Id.make("1"),
 *     attributes: { title: "Hello", body: "World" },
 *     links: { self: "/articles/1" }
 *   }),
 *   { self: "/articles/1" }
 * )
 *
 * // …or with a flat command-input body: { title, body }
 * const flatArticles = Group.make(
 *   Article,
 *   Endpoint.create(Article, { payload: Article.createInput })
 * )
 *
 * // …or answering 200 rather than 201, for an api whose writes are uniform
 * const okArticles = Group.make(
 *   Article,
 *   Endpoint.create(Article, { status: 200 })
 * )
 *
 * // …or accepting an Idempotency-Key, so a retried POST replays rather than
 * // creating a second article (provide `Idempotency.layer()` over an `Idempotency.Store`)
 * const idempotentArticles = Group.make(
 *   Article,
 *   Endpoint.create(Article, { idempotency: true })
 * )
 * ```
 *
 * @since 0.1.0
 * @category constructors
 */
export function create<
  Type extends string,
  Attributes extends Schema.Struct.Fields,
  Rels extends Relationships,
  Meta extends Schema.Top,
  IdSchema extends Schema.Codec<unknown, string> = Id<Type>,
  ResClientId extends false | ClientIdPresence = false,
  const Errors extends ErrorOption = readonly [],
  const Name extends string = "create",
  const Path extends `/${string}` = `/${Type}`,
  const Include extends Query.IncludeOption<Resource<Type, Attributes, Rels, Meta, IdSchema>> =
    false,
  const Fields extends boolean = false,
  QuerySchema extends Schema.Top = DefaultWriteQuery<
    Type,
    Attributes,
    Rels,
    Meta,
    IdSchema,
    Include,
    Fields
  >,
  DocMeta extends Schema.Top = Meta,
  const ClientId extends false | ClientIdPresence = ResClientId,
  Payload extends Schema.Top = DefaultCreatePayload<
    Type,
    Attributes,
    Rels,
    IdSchema,
    ClientId,
    Meta
  >,
  Success extends Responses = DefaultDocument<
    Type,
    Attributes,
    Rels,
    Meta,
    IdSchema,
    DocMeta,
    Include,
    Fields
  >,
  const Idem extends Idempotency.Option = false,
  const Params extends Schema.Struct.Fields = NoMembers,
  const Headers extends Schema.Struct.Fields = NoMembers,
  const Atomic extends boolean = true,
  const Async extends AnyJob | false = false,
>(
  resource: Parameter<Type, Attributes, Rels, Meta, IdSchema, ResClientId>,
  options?: AtomicOption<Atomic> &
    CommonOptions<Name, Path, Errors, Params, Headers> & {
      /** Override the success document's `meta` schema. */
      readonly meta?: DocMeta;
      /**
       * Enable `?include=` on the response, as {@link get} takes it: `POST
       * /articles?include=author` answers with the created resource and its
       * author in one round trip. The default success document's `included`
       * then admits every resource a legal path reaches. Off by default, so
       * `include` is a 400.
       *
       * @since 0.23.0
       */
      readonly include?: Include;
      /**
       * Enable `?fields[TYPE]=` sparse fieldsets on the response, as
       * {@link get} takes it; the handler projects with
       * `Handlers.project(query.fields)`.
       *
       * @since 0.23.0
       */
      readonly fields?: Fields;
      /**
       * Override the query schema the `include` / `fields` options compose, or
       * declare one on a write that has none; a function of the derived query
       * extends it.
       *
       * @since 0.23.0
       */
      readonly query?: Override<
        DefaultGetQuery<Type, Attributes, Rels, Meta, IdSchema, Include, Fields>,
        QuerySchema
      >;
      /**
       * Override the request payload schema. Defaults to the resource's
       * `createPayload` (the JSON:API envelope); pass `resource.createInput` for
       * the flat command-input shape, or any schema of your own. A function of
       * the derived payload extends it instead (since 0.23.0).
       */
      readonly payload?: Override<
        DefaultCreatePayload<Type, Attributes, Rels, IdSchema, ClientId, Meta>,
        Payload
      >;
      /**
       * The media type the request payload is registered under, which the router
       * matches a request's `Content-Type` against. Defaults to
       * `application/vnd.api+json`; pass `"application/json"` for a host that
       * negotiates §6 upstream and relabels dispatched writes.
       *
       * @since 0.11.0
       */
      readonly payloadMediaType?: string;
      /**
       * Accept a client-generated `data.id` (JSON:API 1.1 §Client-Generated
       * IDs): `"optional"` or `"required"`, decoded with the resource's `Id`
       * schema (`Resource.clientIdPayload`), or `false`, which answers a
       * `data.id` with 403. Defaults to the resource's own `clientId`
       * (`Resource.make`'s option), `false` unless it sets one. Ignored when
       * `payload` is given. Answer a taken id with `ApiError.DuplicateId`
       * (409).
       *
       * @since 0.23.0
       */
      readonly clientId?: ClientId;
      /**
       * Override the success document schema. Defaults to the resource's
       * `document()` (which `meta` then tunes); pass a wire variant of the
       * resource, or any schema of your own — it is served as
       * `application/vnd.api+json`, at the same status as the default. A
       * function of the derived document extends it instead (since 0.23.0). A
       * list of {@link Responses} declares several, served as given: a 201
       * document and `HttpApiSchema.NoContent` for a create that answers 204
       * when it accepted a client-generated id unchanged (since 0.23.0).
       *
       * @since 0.10.0
       */
      readonly success?: Override<
        DefaultDocument<Type, Attributes, Rels, Meta, IdSchema, DocMeta, Include, Fields>,
        Success
      >;
      /**
       * The success status. Defaults to 201 — the spec's recommendation for a
       * creation answering with the created resource — whether or not `success`
       * is given. Pass 200 for an api whose creations answer with it.
       *
       * @since 0.11.0
       */
      readonly status?: number;
      /**
       * Declare the `Idempotency-Key` request header and honour it: `true` to
       * accept a key, `"required"` to insist on one. Off by default. Opting in
       * attaches `Idempotency.Middleware`, so the api cannot be built without an
       * `Idempotency.layer()` over an `Idempotency.Store`.
       *
       * @since 0.15.0
       */
      readonly idempotency?: Idem;
      /**
       * Let the handler accept the creation and finish it later: the job
       * (`Resource.job`) that tracks the work. The endpoint then also
       * declares 202 Accepted, carrying the job's document with its URL in
       * `Content-Location`; the handler answers either way, with the created
       * resource's document (201) or `Handlers.accepted(job)` (202). Serve
       * the job with `Endpoint.get(Job, { completion })`, and wait for the
       * result with `Client.awaitCompletion`.
       *
       * An atomic operation has to finish with its request, so an `async`
       * create is left out of `Group.operations`, as with `atomic: false`.
       *
       * @since 0.34.0
       */
      readonly async?: Async;
    },
): Corresponding<
  Idempotency.Applied<
    HttpApiEndpoint.HttpApiEndpoint<
      Name,
      "POST",
      Path,
      ToStringTreeCodec<ExtraParams<Params>>,
      ToStringTreeCodec<QuerySchema>,
      ToPayloadCodec<ToSchema<Payload["Rebuild"]>>,
      ToStringTreeCodec<HeadersWith<Idem, Headers>>,
      ToSuccessCodec<WithAccepted<Success, Async>>,
      ToJsonCodec<Wires<Errors>>,
      ContentNegotiation | CreatedLocation | SchemaErrors
    >,
    Idem
  >,
  [Async] extends [false] ? Atomic : false,
  {
    op: "add";
    resource: Parameter<Type, Attributes, Rels, Meta, IdSchema, ResClientId>;
    clientId: ClientId;
  }
>;
// Erased: the overload names the schemas the defaults build.
export function create(resource: CreateSource, options?: ErasedWriteOptions): HttpApiEndpoint.Top {
  return buildCreate(resource, options);
}

// `create` with its type parameters erased, which `resource` builds with too.
function buildCreate(resource: CreateSource, options?: ErasedWriteOptions): HttpApiEndpoint.Top {
  // The endpoint's own policy, else the resource's.
  const clientId = options?.clientId ?? resource.clientId ?? false;
  const job = options?.async ?? false;
  const built = documented(
    corresponding(
      Idempotency.applied(
        endpoint("POST")(identifierOr("create", options), options?.path ?? `/${resource.type}`, {
          ...someMember("params", extraParams(options)),
          ...someMember("query", writeQuery(resource, options)),
          ...someMember("headers", withHeaders(options)),
          payload: asMediaType(
            override(Option.fromUndefinedOr(options?.payload), () =>
              defaultCreatePayload(resource, clientId),
            ),
            options?.payloadMediaType ?? MEDIA_TYPE,
          ),
          success: createSuccess(resource, options),
          error: wires(options?.error ?? options?.errors),
        })
          .annotate(Operation, {
            _tag: "create",
            type: resource.type,
            // A `payload` override declares no policy.
            ...definedMember("clientId", options?.payload === undefined ? clientId : undefined),
          })
          .middleware(ContentNegotiation)
          .middleware(SchemaErrors)
          // Before `Idempotency.applied`, so inside its middleware: the recorded
          // 201 carries `Location`, and a replay returns it.
          .middleware(CreatedLocation)
          // `SchemaErrors` answers a `data.type` of another type with 409.
          .annotate(ServedTypes, [resource.type]),
        options?.idempotency,
      ),
      job === false ? options : { ...options, atomic: false },
      { op: "add", resource, clientId },
    ),
    `Create ${oneOf(resource)}`,
    options?.openApi,
  );
  return job === false
    ? built
    : built.annotate(Accepts, {
        job: job.type,
        jobDocument: job.document({}),
        completion: resource.type,
        document: createdDocument(writtenDocument(resource, options, 201)),
      });
}

// ---------------------------------------------------------------------------
// update — PATCH /<type>/:id
// ---------------------------------------------------------------------------

/**
 * `PATCH /<type>/:id` — update a resource.
 *
 * The request payload defaults to the resource's `updatePayload` — the nested
 * JSON:API envelope with `id` required and attributes partial; success is a
 * 200 single-resource document containing the updated resource.
 *
 * Pass `payload` to override that envelope with any schema — most usefully the
 * resource's own flat `updateInput` projection, for a write contract that is a
 * flat command input rather than a JSON:API document. Only the request body
 * changes; the `:id` path param, success document, errors and middleware are
 * unaffected.
 *
 * Pass `success` to override the response document the same way — most usefully
 * a *wire* variant of the resource, for an api whose assembler emits a narrower
 * shape than the resource's own decoded types. The two are independent.
 *
 * Pass `status` for an update answering with something other than 200 — `202`
 * for an update accepted but not yet applied, say. It defaults to today's 200.
 *
 * Pass `payloadMediaType` to register the request body under a media type other
 * than `application/vnd.api+json`, for a host that enforces §6 itself and hands
 * the router a relabelled request — see {@link create}.
 *
 * A resource object whose `data.type` names a type other than the resource's
 * is answered with 409 Conflict naming `/data/type` (§Updating Resources → 409
 * Conflict), as {@link create} describes, and so, before the handler runs,
 * is a `data.id` that differs from `:id`, naming `/data/id` (the two compared
 * as the wire strings the id codec encodes to). With a `payload` override
 * (`updateInput`, say) the id is the application's, and refusing a mismatch
 * is the handler's, with `ApiError.Conflict`.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { ApiError, Endpoint, Group, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Article = Resource.make("articles", {
 *   attributes: { title: Schema.NonEmptyString, body: Schema.String }
 * })
 *
 * class ArticleNotFound extends ApiError.make<ArticleNotFound>()("ArticleNotFound", {
 *   status: 404,
 *   fields: { id: Schema.String }
 * }) {}
 *
 * const articles = Group.make(
 *   Article,
 *   // PATCH /articles/:id (partial attributes), body { data: { type, id, attributes } }
 *   Endpoint.update(Article, { error: [ArticleNotFound] })
 * )
 *
 * // …or with a flat command-input body: { id, title?, body? }
 * const flatArticles = Group.make(
 *   Article,
 *   Endpoint.update(Article, { payload: Article.updateInput })
 * )
 * ```
 *
 * @since 0.1.0
 * @category constructors
 */
export function update<
  Type extends string,
  Attributes extends Schema.Struct.Fields,
  Rels extends Relationships,
  Meta extends Schema.Top,
  IdSchema extends Schema.Codec<unknown, string> = Id<Type>,
  const Errors extends ErrorOption = readonly [],
  const Name extends string = "update",
  const Path extends `/${string}` = `/${Type}/:id`,
  const Include extends Query.IncludeOption<Resource<Type, Attributes, Rels, Meta, IdSchema>> =
    false,
  const Fields extends boolean = false,
  QuerySchema extends Schema.Top = DefaultWriteQuery<
    Type,
    Attributes,
    Rels,
    Meta,
    IdSchema,
    Include,
    Fields
  >,
  DocMeta extends Schema.Top = Meta,
  Payload extends Schema.Top = Resource<Type, Attributes, Rels, Meta, IdSchema>["updatePayload"],
  Success extends Responses = DefaultDocument<
    Type,
    Attributes,
    Rels,
    Meta,
    IdSchema,
    DocMeta,
    Include,
    Fields
  >,
  const Idem extends Idempotency.Option = false,
  const Params extends Schema.Struct.Fields = NoMembers,
  const Headers extends Schema.Struct.Fields = NoMembers,
  const Atomic extends boolean = true,
  const Preconditions extends PreconditionOption = false,
>(
  resource: Parameter<Type, Attributes, Rels, Meta, IdSchema>,
  options?: AtomicOption<Atomic> &
    CommonOptions<Name, Path, Errors, Params, Headers> & {
      /** Override the success document's `meta` schema. */
      readonly meta?: DocMeta;
      /**
       * Enable `?include=` on the response, as {@link get} takes it: `POST
       * /articles?include=author` answers with the created resource and its
       * author in one round trip. The default success document's `included`
       * then admits every resource a legal path reaches. Off by default, so
       * `include` is a 400.
       *
       * @since 0.23.0
       */
      readonly include?: Include;
      /**
       * Enable `?fields[TYPE]=` sparse fieldsets on the response, as
       * {@link get} takes it; the handler projects with
       * `Handlers.project(query.fields)`.
       *
       * @since 0.23.0
       */
      readonly fields?: Fields;
      /**
       * Override the query schema the `include` / `fields` options compose, or
       * declare one on a write that has none; a function of the derived query
       * extends it.
       *
       * @since 0.23.0
       */
      readonly query?: Override<
        DefaultGetQuery<Type, Attributes, Rels, Meta, IdSchema, Include, Fields>,
        QuerySchema
      >;
      /**
       * Override the request payload schema. Defaults to the resource's
       * `updatePayload` (the JSON:API envelope); pass `resource.updateInput` for
       * the flat command-input shape, or any schema of your own. A function of
       * the derived payload extends it instead (since 0.23.0).
       */
      readonly payload?: Override<
        Resource<Type, Attributes, Rels, Meta, IdSchema>["updatePayload"],
        Payload
      >;
      /**
       * The media type the request payload is registered under, which the router
       * matches a request's `Content-Type` against. Defaults to
       * `application/vnd.api+json`; pass `"application/json"` for a host that
       * negotiates §6 upstream and relabels dispatched writes.
       *
       * @since 0.11.0
       */
      readonly payloadMediaType?: string;
      /**
       * Override the success document schema. Defaults to the resource's
       * `document()` (which `meta` then tunes); pass a wire variant of the
       * resource, or any schema of your own — it is served as
       * `application/vnd.api+json`. A function of the derived document extends
       * it instead (since 0.23.0). A list of {@link Responses} declares several,
       * served as given: a 200 document and `HttpApiSchema.NoContent` for an
       * update that answers 204 when the server changed nothing else (since
       * 0.23.0).
       *
       * @since 0.10.0
       */
      readonly success?: Override<
        DefaultDocument<Type, Attributes, Rels, Meta, IdSchema, DocMeta, Include, Fields>,
        Success
      >;
      /**
       * The success status. Defaults to 200 — the status `HttpApi` gives a
       * success schema carrying a body — whether or not `success` is given.
       *
       * @since 0.11.0
       */
      readonly status?: number;
      /**
       * Declare the `Idempotency-Key` request header and honour it: `true` to
       * accept a key, `"required"` to insist on one. Off by default. Opting in
       * attaches `Idempotency.Middleware`, so the api cannot be built without an
       * `Idempotency.layer()` over an `Idempotency.Store`.
       *
       * @since 0.15.0
       */
      readonly idempotency?: Idem;
      /**
       * Declare `If-Match` write preconditions. `"optional"` checks a supplied
       * validator; `"required"` also answers 428 when it is missing. Enforcement
       * requires the api's `"version"` validator policy.
       *
       * @since 0.33.0
       */
      readonly preconditions?: Preconditions;
    },
): Corresponding<
  Idempotency.Applied<
    HttpApiEndpoint.HttpApiEndpoint<
      Name,
      "PATCH",
      Path,
      Schema.toCodecStringTree<
        ParamsWith<
          {
            readonly id: IdSchema;
          },
          Params
        >
      >,
      ToStringTreeCodec<QuerySchema>,
      ToPayloadCodec<ToSchema<Payload["Rebuild"]>>,
      ToStringTreeCodec<
        HeadersWith<
          Idem,
          ConditionalFields<Headers, Preconditions, { readonly "if-match": typeof ifMatchField }>
        >
      >,
      ToSuccessCodec<Success>,
      ToJsonCodec<
        ConditionalValue<Wires<Errors>, Preconditions, PreconditionErrors<Preconditions>>
      >,
      ContentNegotiation | SchemaErrors
    >,
    Idem
  >,
  Atomic,
  {
    op: "update";
    resource: Parameter<Type, Attributes, Rels, Meta, IdSchema>;
  }
>;
// Erased: the overload names the schemas the defaults build.
export function update(
  resource: DocumentSource & { readonly updatePayload: Schema.Top },
  options?: ErasedWriteOptions,
): HttpApiEndpoint.Top {
  return buildUpdate(resource, options);
}

// `update` with its type parameters erased, which `resource` builds with too.
function buildUpdate(
  resource: DocumentSource & { readonly updatePayload: Schema.Top },
  options?: ErasedWriteOptions,
): HttpApiEndpoint.Top {
  return documented(
    corresponding(
      Idempotency.applied(
        endpoint("PATCH")(
          identifierOr("update", options),
          options?.path ?? `/${resource.type}/:id`,
          {
            params: withParams({ id: resource.Id }, options),
            ...someMember("query", writeQuery(resource, options)),
            ...someMember("headers", withHeaders(options)),
            payload: asMediaType(
              override(Option.fromUndefinedOr(options?.payload), () => resource.updatePayload),
              options?.payloadMediaType ?? MEDIA_TYPE,
            ),
            success: writtenDocument(resource, options),
            error: wires(options?.error ?? options?.errors, undefined, preconditionErrors(options)),
          },
        )
          .annotate(Operation, { _tag: "update", type: resource.type })
          .annotate(ConditionalAnnotation, {
            resource,
            conditional: false,
            preconditions: options?.preconditions ?? false,
          })
          .middleware(ContentNegotiation)
          .middleware(SchemaErrors)
          // `SchemaErrors` answers a `data.type` of another type with 409, and,
          // for the resource's own payload, a `data.id` other than `:id`; a
          // `payload` override's id is the application's.
          .annotate(ServedTypes, [resource.type])
          .pipe((endpoint) =>
            options?.payload === undefined ? endpoint.annotate(PathIdentified, "id") : endpoint,
          ),
        options?.idempotency,
      ),
      options,
      { op: "update", resource },
    ),
    `Update ${oneOf(resource)}`,
    options?.openApi,
  );
}

// ---------------------------------------------------------------------------
// delete — DELETE /<type>/:id
// ---------------------------------------------------------------------------

// The success response of a `delete` endpoint. Without an override it is the
// spec's 204 no-content default; an override is served as a JSON:API body,
// defaulting to 200 (the status HttpApi gives a success schema that carries
// one).
const noContentSuccess = (
  success: Option.Option<Responses>,
  profiles: ReadonlyArray<string>,
  status?: number,
): Responses =>
  Option.match(success, {
    onNone: () =>
      status === undefined
        ? HttpApiSchema.NoContent
        : HttpApiSchema.NoContent.pipe(HttpApiSchema.status(status)),
    onSome: (responses) => served(responses, profiles, status),
  });

/**
 * `DELETE /<type>/:id` — delete a resource.
 *
 * Success defaults to a 204 No Content response, per the spec's recommendation
 * for deletions with no additional information to return.
 *
 * Pass `success` to answer with a body instead — most usefully the resource's
 * own document, for apis whose delete is a soft delete that returns the
 * tombstone resource. The schema is served as `application/vnd.api+json` like
 * every other body in the package, at 200 unless `status` says otherwise. Only
 * the response changes; the `:id` path param, errors and middleware are
 * unaffected.
 *
 * Exported as `Endpoint.delete`. Because `delete` is a reserved word it cannot
 * be a bare `const` binding, so it is re-exported from the internal
 * `deleteEndpoint` implementation — `Endpoint.delete(...)` is the public name.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { ApiError, Endpoint, Group, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Article = Resource.make("articles", {
 *   attributes: { title: Schema.NonEmptyString, body: Schema.String }
 * })
 *
 * class ArticleNotFound extends ApiError.make<ArticleNotFound>()("ArticleNotFound", {
 *   status: 404,
 *   fields: { id: Schema.String }
 * }) {}
 *
 * const articles = Group.make(
 *   Article,
 *   // DELETE /articles/:id → 204
 *   Endpoint.delete(Article, { error: [ArticleNotFound] })
 * )
 *
 * // …or, for a soft delete answering with the tombstone document (200)
 * const softDeleted = Group.make(
 *   Article,
 *   Endpoint.delete(Article, { success: Article.document(), error: [ArticleNotFound] })
 * )
 * ```
 *
 * @since 0.1.0
 * @category constructors
 */
function deleteEndpoint<
  Type extends string,
  Attributes extends Schema.Struct.Fields,
  Rels extends Relationships,
  Meta extends Schema.Top,
  IdSchema extends Schema.Codec<unknown, string> = Id<Type>,
  const Errors extends ErrorOption = readonly [],
  const Name extends string = "delete",
  const Path extends `/${string}` = `/${Type}/:id`,
  Success extends Responses = HttpApiSchema.NoContent,
  const Idem extends Idempotency.Option = false,
  const Params extends Schema.Struct.Fields = NoMembers,
  const Headers extends Schema.Struct.Fields = NoMembers,
  const Atomic extends boolean = true,
  const Preconditions extends PreconditionOption = false,
>(
  resource: Parameter<Type, Attributes, Rels, Meta, IdSchema>,
  options?: AtomicOption<Atomic> &
    CommonOptions<Name, Path, Errors, Params, Headers> & {
      /**
       * Override the success response schema. Defaults to
       * `HttpApiSchema.NoContent` (204, empty body); pass the resource's
       * `document()` for a soft delete that answers with the tombstone
       * resource, or any schema of your own — it is served as
       * `application/vnd.api+json`.
       */
      readonly success?: Success;
      /**
       * The success status. Defaults to 204 for the no-content default, 200 for
       * a `success` override.
       */
      readonly status?: number;
      /**
       * Declare the `Idempotency-Key` request header and honour it: `true` to
       * accept a key, `"required"` to insist on one. Off by default. Opting in
       * attaches `Idempotency.Middleware`, so the api cannot be built without an
       * `Idempotency.layer()` over an `Idempotency.Store`.
       *
       * @since 0.15.0
       */
      readonly idempotency?: Idem;
      /**
       * Declare `If-Match` write preconditions. `"optional"` checks a supplied
       * validator; `"required"` also answers 428 when it is missing. Enforcement
       * requires the api's `"version"` validator policy.
       *
       * @since 0.33.0
       */
      readonly preconditions?: Preconditions;
    },
): Corresponding<
  Idempotency.Applied<
    HttpApiEndpoint.HttpApiEndpoint<
      Name,
      "DELETE",
      Path,
      Schema.toCodecStringTree<
        ParamsWith<
          {
            readonly id: IdSchema;
          },
          Params
        >
      >,
      never,
      never,
      ToStringTreeCodec<
        HeadersWith<
          Idem,
          ConditionalFields<Headers, Preconditions, { readonly "if-match": typeof ifMatchField }>
        >
      >,
      ToSuccessCodec<Success>,
      ToJsonCodec<
        ConditionalValue<Wires<Errors>, Preconditions, PreconditionErrors<Preconditions>>
      >,
      ContentNegotiation | SchemaErrors
    >,
    Idem
  >,
  Atomic,
  {
    op: "remove";
    resource: Parameter<Type, Attributes, Rels, Meta, IdSchema>;
  }
>;
// Erased: the overload names the schemas the defaults build.
function deleteEndpoint(
  resource: DocumentSource,
  options?: Omit<ErasedWriteOptions, "success"> & { readonly success?: Responses },
): HttpApiEndpoint.Top {
  return buildDelete(resource, options);
}

// `delete` with its type parameters erased, which `resource` builds with too.
function buildDelete(
  resource: DocumentSource,
  options?: Omit<ErasedWriteOptions, "success"> & { readonly success?: Responses },
): HttpApiEndpoint.Top {
  return documented(
    corresponding(
      Idempotency.applied(
        endpoint("DELETE")(
          identifierOr("delete", options),
          options?.path ?? `/${resource.type}/:id`,
          {
            params: withParams({ id: resource.Id }, options),
            ...someMember("headers", withHeaders(options)),
            success: noContentSuccess(
              Option.fromUndefinedOr(options?.success),
              profilesOf(options),
              options?.status,
            ),
            error: wires(options?.error ?? options?.errors, undefined, preconditionErrors(options)),
          },
        )
          .annotate(Operation, { _tag: "delete", type: resource.type })
          .annotate(ConditionalAnnotation, {
            resource,
            conditional: false,
            preconditions: options?.preconditions ?? false,
          })
          .middleware(ContentNegotiation)
          .middleware(SchemaErrors),
        options?.idempotency,
      ),
      options,
      { op: "remove", resource },
    ),
    `Delete ${oneOf(resource)}`,
    options?.openApi,
  );
}

export type {
  /**
   * The resource definitions a response of an endpoint over `Res` with the
   * `include` option `I` can carry in `included`: the non-`paginated` direct
   * targets and, when `I` turns `include` on, every resource a legal include
   * path reaches. The `included` union of a read endpoint that declares
   * `fields` is computed over it, so it is part of that endpoint's inferred
   * type and exported for declaration emit.
   *
   * @since 0.17.0
   * @category type-level
   */
  IncludedResources,
  /**
   * The resource object of `Res` with every attribute and relationship optional:
   * what the default
   * success document of a read endpoint that declares `fields` admits for each
   * resource type a fieldset can name. Part of those endpoints'
   * inferred types, so exported for declaration emit.
   *
   * @since 0.17.0
   * @category schemas
   */
  SparseResource,
  /**
   * A `Schema.Union` of the sparse forms of `Members`: a family's members, or
   * the resources of a heterogeneous endpoint, each a {@link SparseResource}
   * when a fieldset can name its type. Part of the inferred types of
   * endpoints that declare `fields`, so exported for declaration emit.
   *
   * @since 0.17.0
   * @category schemas
   */
  SparseUnion,
  /**
   * The 202 of a create declared `async`: the job's document, its URL in
   * `Content-Location`, and optionally `Retry-After` in seconds.
   *
   * @since 0.34.0
   * @category schemas
   */
  AcceptedResponse,
  /**
   * The 200 of a job's `get` with a `completion`: the job's document while the
   * work is unfinished, optionally with `Retry-After` in seconds. A client that
   * follows the 303 itself (`fetch` does) reads the completed resource's
   * document as this answer, so the body admits both.
   *
   * @since 0.34.0
   * @category schemas
   */
  PendingResponse,
  /**
   * The 303 of a finished job: no body, and the completed resource's URL in
   * `Location`.
   *
   * @since 0.34.0
   * @category schemas
   */
  SeeOtherResponse,
};

export {
  /**
   * `DELETE /<type>/:id` — delete a resource. See {@link deleteEndpoint}.
   *
   * @since 0.1.0
   * @category constructors
   */
  deleteEndpoint as delete,
};

// ---------------------------------------------------------------------------
// collection — GET <path>, heterogeneous collection
// ---------------------------------------------------------------------------

// Resource definitions are deduplicated by identity: `Arr.dedupe` compares
// structurally, which would hash whole schema graphs.
const dedupe = <A>(values: ReadonlyArray<A>): ReadonlyArray<A> =>
  Array.dedupeWith(values, Object.is);

/**
 * The default compound `included` union of a heterogeneous collection
 * endpoint: the non-`paginated` relationship targets of every member
 * resource, as `Resource.FamilyDefaultIncluded` is for a family. A
 * `paginated` relationship's target never appears in `included`.
 *
 * @since 0.1.0
 * @category models
 */
export interface CollectionIncluded<Resources extends ReadonlyArray<Any>> extends Schema.Union<
  ReadonlyArray<IncludedResources<Resources[number], false>>
> {}

// The `included` union of a heterogeneous collection or a polymorphic
// endpoint: a declared surface's own union, exactly as on `get` / `list` /
// `related`; else its `Default` union, whose members are
// `DefaultMembers` — widened, when the `include` option is `true` or a
// `Query.IncludeOptions`, by every resource a legal include path reaches from
// any of `Members`. Distributes over a widened `include`, as
// `IncludedOf` does: under `include: boolean` it admits what either
// value admits, since the endpoint built from that value may have turned
// `include` on.
type MembersIncludedOf<
  Members extends Any,
  Include,
  Default extends Schema.Top,
  DefaultMembers extends Any,
> = Include extends unknown
  ? IncludeEnabled<Include> extends true
    ? DeclaresSurface<Include> extends true
      ? Include extends { readonly included: infer U extends Schema.Top }
        ? U
        : Default
      : MembersReachableIncluded<Members, Include, DefaultMembers>
    : Default
  : never;

/**
 * The `included` union of a heterogeneous endpoint (`collection`,
 * `polymorphic`) whose `include` option is `true` or a `Query.IncludeOptions`:
 * its default members widened by every resource a legal include path reaches
 * from any of `Members`. Exported, like {@link ReachableIncluded}, so a
 * consumer that emits declarations can name it.
 *
 * @since 0.17.0
 * @category schemas
 */
export interface MembersReachableIncluded<
  Members extends Any,
  Include,
  DefaultMembers extends Any,
> extends Schema.Union<ReadonlyArray<DefaultMembers | IncludedResources<Members, Include>>> {}

// The members of `MembersIncludedOf`'s union, distributed as it is.
type MembersIncludedMembers<
  Members extends Any,
  Include,
  DefaultMembers extends Any,
> = Include extends unknown
  ? IncludeEnabled<Include> extends true
    ? DeclaresSurface<Include> extends true
      ? Include extends { readonly included: { readonly members: ReadonlyArray<infer M> } }
        ? M
        : DefaultMembers
      : DefaultMembers | IncludedResources<Members, Include>
    : DefaultMembers
  : never;

// The success document of a heterogeneous endpoint (`collection`,
// `polymorphic`) over `Members`: its `Default` document, or — when the
// endpoint declares `fields` — the same document with every member of `data`
// and `included` whose type a fieldset names made partial.
type MembersDocument<
  Kind extends "document" | "collection",
  Members extends Any,
  Data extends Schema.Top,
  Include,
  Fields,
  Default extends Schema.Top,
  DefaultMembers extends Any,
  DocMeta extends Schema.Top,
> = [Fields] extends [true]
  ? Kind extends "document"
    ? DataDocument<
        SparseUnion<Members, FieldsetTypes<Members, Include>>,
        SparseUnion<
          MembersIncludedMembers<Members, Include, DefaultMembers>,
          FieldsetTypes<Members, Include>
        >,
        DocMeta
      >
    : CollectionDocument<
        SparseUnion<Members, FieldsetTypes<Members, Include>>,
        SparseUnion<
          MembersIncludedMembers<Members, Include, DefaultMembers>,
          FieldsetTypes<Members, Include>
        >,
        DocMeta
      >
  : Kind extends "document"
    ? DataDocument<Data, MembersIncludedOf<Members, Include, Default, DefaultMembers>, DocMeta>
    : CollectionDocument<
        Data,
        MembersIncludedOf<Members, Include, Default, DefaultMembers>,
        DocMeta
      >;

// The `data` and `included` members of a heterogeneous endpoint's document.
interface DocumentParts {
  readonly data: Schema.Top;
  readonly included: Schema.Top;
}

// The runtime `data` and `included` of a heterogeneous endpoint's document:
// as given, or with every member whose type a fieldset names made partial
// when the endpoint declares `fields`.
const membersDocumentParts = (
  members: ReadonlyArray<Any>,
  options: { readonly include?: IncludeArgument; readonly fields?: boolean },
  data: Schema.Top,
  included: Schema.Top,
): DocumentParts => {
  if (options.fields !== true) return { data, included };
  const types = fieldsetTypes(members, options.include);
  return {
    data: isFamily(data)
      ? sparseMember(data, types)
      : Schema.Union(members.map((member) => sparseMember(member, types))),
    included: sparseUnion(included, types),
  };
};

// The runtime document of `collection`, as `collection`'s overload names it: every
// non-`paginated` direct target of every member of `Resources` (what
// `directTargets` returns) is, by construction, a member of
// `IncludedResources<..., false>`, every resource an include path reaches one of
// `IncludedResources`, a declared surface's `included` is the union
// `MembersIncludedOf` names for it, and `membersDocumentParts` makes partial
// exactly the members `MembersDocument` does.
const collectionDocument = (
  resources: ReadonlyArray<Any>,
  options: {
    readonly include?: IncludeArgument;
    readonly fields?: boolean;
    readonly meta?: Schema.Top;
  },
): Schema.Top => {
  const { data, included } = membersDocumentParts(
    resources,
    options,
    Schema.Union(resources),
    isSurface(options.include)
      ? options.include.included
      : Option.getOrElse(reachableIncluded(resources, options.include), () =>
          Schema.Union(dedupe(resources.flatMap((resource) => directTargets(resource)))),
        ),
  );
  return CollectionDocument(data, { included, meta: options.meta ?? AnyMeta });
};

/**
 * A heterogeneous collection endpoint: `data` is a mixed array of several
 * resource types, discriminated by their `type` tags. The natural fit for
 * search results, feeds and timelines.
 *
 * A polymorphic collection has no single owning resource and thus no
 * conventional route, so `name` and `path` are required rather than defaulted.
 *
 * Success is a 200 collection document whose `data` member is the union of
 * the given resources and whose `included` union spans all of their
 * non-`paginated` relationship targets and, when `include` is `true` or a
 * `Query.IncludeOptions`, every resource a legal include path reaches. A
 * declared `Include.Surface` derives the union instead, exactly as it does on
 * `get` / `list`: the `included` admits what the surface names, and nothing
 * else.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Endpoint, Group, Query, Relationship, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Person = Resource.make("people", {
 *   attributes: { firstName: Schema.NonEmptyString, lastName: Schema.NonEmptyString }
 * })
 * const Article = Resource.make("articles", {
 *   attributes: { title: Schema.NonEmptyString, body: Schema.String },
 *   relationships: {
 *     author: Relationship.one(() => Person)
 *   }
 * })
 *
 * const search = Group.make(
 *   "search",
 *   // GET /search?filter[q]=bikeshed&include=author&page[offset]=0&page[limit]=10
 *   Endpoint.collection([Article, Person], {
 *     identifier: "search",
 *     path: "/search",
 *     filter: { q: Schema.String },
 *     include: true,
 *     fields: true,
 *     page: Query.Page.Offset
 *   })
 * )
 * // handler returns { data: ReadonlyArray<Article | Person>, ... }
 * // query.include spans both resources' relationship graphs
 * // ?fields[articles]= and ?fields[people]= are both available
 * ```
 *
 * @since 0.1.0
 * @category constructors
 */
export function collection<
  const Resources extends ReadonlyArray<Any>,
  const Name extends string,
  const Path extends `/${string}`,
  const Errors extends ErrorOption = readonly [],
  const Include extends Query.IncludeOption<Resources[number]> = false,
  const Fields extends boolean = false,
  const Sort extends boolean | ReadonlyArray<SortKeys<Resources[number]>> = false,
  const PageFields extends PageOption = never,
  const FilterFields extends Schema.Struct.Fields = never,
  DocMeta extends Schema.Top = typeof AnyMeta,
>(
  resources: Resources,
  options: IdentifiedBy<Name> & {
    /** Route path, e.g. `/search` or `/feed` (required — a polymorphic collection has no conventional path). */
    readonly path: Path;
    /** The errors this endpoint can fail with: one error schema or a list. */
    readonly error?: Errors;
    /** @deprecated Use `error`. */
    readonly errors?: Errors;
    /**
     * Enable the `?include=` query parameter (paths span all resources'
     * graphs), or an `Include.Surface` over one of them — a declared surface,
     * which also derives this endpoint's `included` union.
     */
    readonly include?: Include;
    /**
     * Enable `?fields[TYPE]=` sparse fieldsets for all resources, their
     * non-`paginated` targets (unless `include` is a declared
     * `Include.Surface`) and every type an `include` path reaches. The
     * document's resource objects of those types then admit any subset of
     * their fields, attributes and relationships alike, so a handler
     * can answer with `Handlers.project(query.fields)` — and a client
     * decodes those attributes and relationships as optional.
     */
    readonly fields?: Fields;
    /** Enable `?sort=`: `true` for every attribute of every resource, or an explicit list. */
    readonly sort?: Sort;
    /** Enable `?page[*]=` pagination: a `Pagination.Strategy`, or page fields (see `Query.Page`). */
    readonly page?: PageFields;
    /** Enable `?filter[*]=` filtering (user-defined fields, e.g. the search term). */
    readonly filter?: FilterFields;
    /** Override the collection document's `meta` schema (e.g. result totals). */
    readonly meta?: DocMeta;
    /**
     * The URIs of the profiles this endpoint applies, named on its success
     * media type (see {@link CommonOptions.profiles}).
     *
     * @since 0.23.0
     */
    readonly profiles?: ReadonlyArray<string>;
    /**
     * What a generated OpenAPI document says about this operation (see
     * {@link CommonOptions.openApi}).
     *
     * @since 0.34.0
     */
    readonly openApi?: OpenApiOptions;
  },
): HttpApiEndpoint.HttpApiEndpoint<
  Name,
  "GET",
  Path,
  never,
  Schema.toCodecStringTree<
    Query.QuerySchema<
      Resources[number],
      {
        readonly include: Include;
        readonly fields: Fields;
        readonly sort: Sort;
        readonly page: PageFields;
        readonly filter: FilterFields;
      }
    >
  >,
  never,
  never,
  ToSuccessCodec<
    | MembersDocument<
        "collection",
        Resources[number],
        Schema.Union<Resources>,
        Include,
        Fields,
        CollectionIncluded<Resources>,
        Resources[number] extends infer T
          ? T extends Resources[number]
            ? T extends Any
              ? import("./Resource.js").IncludableTargets<T["relationships"]>
              : never
            : never
          : never,
        DocMeta
      >["Rebuild"]["Rebuild"]
    | MembersDocument<
        "collection",
        Resources[number],
        Schema.Union<Resources>,
        Include,
        Fields,
        CollectionIncluded<Resources>,
        Resources[number] extends infer T
          ? T extends Resources[number]
            ? T extends Any
              ? import("./Resource.js").IncludableTargets<T["relationships"]>
              : never
            : never
          : never,
        DocMeta
      >["Rebuild"]
  >,
  ToJsonCodec<Wires<Errors> | Wires<PageErrorsOf<PageFields>>>,
  ContentNegotiation | SchemaErrors
>;
// Erased: the overload names the schemas the defaults build.
export function collection(
  resources: ReadonlyArray<Any>,
  options: ErasedCollectionOptions,
): HttpApiEndpoint.Top {
  return documented(
    endpoint("GET")(identifierOf(options), options.path, {
      query: Query.schema(resources, queryConfig(options)),
      success: asJsonApiProfiled(collectionDocument(resources, options), profilesOf(options)),
      error: wires(options.error ?? options.errors, options.page),
    })
      .annotate(EndpointPaging, pagingOf(options.page))
      .middleware(ContentNegotiation)
      .middleware(SchemaErrors),
    sentence(spaced(identifierOf(options))),
    options?.openApi,
  );
}

// ---------------------------------------------------------------------------
// polymorphic — GET /<family>/:id (single resource, any family member)
// ---------------------------------------------------------------------------

// The runtime document of `polymorphic`: the family's own `document()`, its
// default `included` union unless `include` is a declared surface (whose own
// union it binds) or reaches further — with every
// member whose type a fieldset names made partial when the endpoint declares
// `fields`, as `polymorphic`'s overload names it (see `collectionDocument`).
const polymorphicDocument = (
  family: Family<string, ReadonlyArray<Any>, Any> | Family<string, ReadonlyArray<Any>>,
  options?: {
    readonly include?: IncludeArgument;
    readonly fields?: boolean;
    readonly meta?: Schema.Top;
  },
): Schema.Top => {
  // A declared surface's own union, else the walk when `include` is on.
  const reachable = isSurface(options?.include)
    ? Option.some(options.include.included)
    : reachableIncluded(family.members, options?.include);
  if (options?.fields !== true) {
    return family.document({
      ...definedMember("meta", options?.meta),
      // The family's own default union unless `include` declares a surface
      // or reaches further.
      ...Option.match(reachable, {
        onNone: () => ({}),
        onSome: (included) => ({ included }),
      }),
    });
  }
  const { data, included } = membersDocumentParts(
    family.members,
    options,
    family,
    Option.getOrElse(reachable, () => Schema.Union(dedupe(family.members.flatMap(directTargets)))),
  );
  return DataDocument(data, { included, meta: options.meta ?? AnyMeta });
};

/**
 * `GET /<family>/:id` — fetch a single resource that may be any member of a
 * {@link Resource.family} (e.g. `GET /nodes/:id` returning a person or an
 * organisation).
 *
 * Success is a 200 single-resource document whose primary `data` is the family's
 * member union (discriminated by `type`) and whose `included` spans every
 * member's non-`paginated` targets and, when `include` is `true` or a `Query.IncludeOptions`,
 * every resource a legal include path reaches. A declared `Include.Surface`
 * derives the union instead, as on `get`: exactly what the surface names. The `:id` param is the family's
 * shared id, and `?include=` / `?fields[TYPE]=` span all members' graphs.
 *
 * For the collection case (`GET /nodes`) use {@link collection} with
 * `family.members`, and for creation through the family {@link polymorphicCreate}.
 *
 * Each instance keeps one canonical URL, the one its `type` names. A handler
 * whose instance is of another member answers with `Handlers.redirect` (a
 * 308 to the member's address) rather than the document; a client derived by
 * `Client.make` follows it and decodes the member's document as this
 * endpoint's.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Endpoint, Group, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Node = Resource.make("nodes", { attributes: { name: Schema.NonEmptyString } })
 * const Person = Resource.extend(Node, "people", { inheritId: true })
 * const Organisation = Resource.extend(Node, "organisations", { inheritId: true })
 * const AnyNode = Resource.family(Node, [Person, Organisation])
 *
 * const nodes = Group.make(
 *   AnyNode,
 *   Endpoint.polymorphic(AnyNode, { include: true }) // GET /nodes/:id → person | organisation
 * )
 * ```
 *
 * @since 0.4.0
 * @category constructors
 */
export function polymorphic<
  FamilyName extends string,
  Members extends ReadonlyArray<Any>,
  Base extends Any = never,
  const Errors extends ErrorOption = readonly [],
  const Name extends string = "get",
  const Path extends `/${string}` = `/${FamilyName}/:id`,
  const Include extends Query.IncludeOption<Members[number]> = false,
  const Fields extends boolean = false,
  DocMeta extends Schema.Top = typeof AnyMeta,
  const Params extends Schema.Struct.Fields = NoMembers,
  const Headers extends Schema.Struct.Fields = NoMembers,
>(
  family: Family<FamilyName, Members, Base>,
  options?: CommonOptions<Name, Path, Errors, Params, Headers> & {
    /**
     * Enable the `?include=` query parameter (paths span all members'
     * graphs), or an `Include.Surface` over one of them — a declared surface,
     * which also derives this endpoint's `included` union.
     */
    readonly include?: Include;
    /**
     * Enable `?fields[TYPE]=` sparse fieldsets for all members, their
     * non-`paginated` targets (unless `include` is a declared
     * `Include.Surface`) and every type an `include` path reaches. The
     * document's resource objects of those types then admit any subset of
     * their fields, attributes and relationships alike, so a handler
     * can answer with `Handlers.project(query.fields)` — and a client
     * decodes those attributes and relationships as optional.
     */
    readonly fields?: Fields;
    /** Override the success document's `meta` schema. */
    readonly meta?: DocMeta;
  },
): HttpApiEndpoint.HttpApiEndpoint<
  Name,
  "GET",
  Path,
  Schema.toCodecStringTree<
    ParamsWith<
      {
        readonly id: [Base] extends [never]
          ? Schema.Union<{ readonly [K in keyof Members]: Members[K]["Id"] }>
          : Base["Id"];
      },
      Params
    >
  >,
  Schema.toCodecStringTree<
    Query.QuerySchema<
      Members[number],
      {
        readonly include: Include;
        readonly fields: Fields;
        readonly sort: false;
        readonly page: never;
        readonly filter: never;
      }
    >
  >,
  never,
  ToStringTreeCodec<HeadersWith<false, Headers>>,
  ToSuccessCodec<
    | MembersDocument<
        "document",
        Members[number],
        Schema.Union<Members>,
        Include,
        Fields,
        FamilyDefaultIncluded<Members>,
        Members[number] extends infer T
          ? T extends Members[number]
            ? T extends Any
              ? import("./Resource.js").IncludableTargets<T["relationships"]>
              : never
            : never
          : never,
        DocMeta
      >["Rebuild"]["Rebuild"]
    | MembersDocument<
        "document",
        Members[number],
        Schema.Union<Members>,
        Include,
        Fields,
        FamilyDefaultIncluded<Members>,
        Members[number] extends infer T
          ? T extends Members[number]
            ? T extends Any
              ? import("./Resource.js").IncludableTargets<T["relationships"]>
              : never
            : never
          : never,
        DocMeta
      >["Rebuild"]
  >,
  ToJsonCodec<Wires<Errors>>,
  ContentNegotiation | SchemaErrors
>;
// Erased: the overload names the schemas the defaults build.
export function polymorphic(
  family: Family<string, ReadonlyArray<Any>, Any> | Family<string, ReadonlyArray<Any>>,
  options?: ErasedReadOptions,
): HttpApiEndpoint.Top {
  return documented(
    endpoint("GET")(identifierOr("get", options), options?.path ?? `/${family.type}/:id`, {
      ...someMember("headers", withHeaders(options)),
      params: withParams({ id: family.Id }, options),
      query: Query.schema(family.members, queryConfig(options)),
      success: asJsonApiProfiled(polymorphicDocument(family, options), profilesOf(options)),
      error: wires(options?.error ?? options?.errors),
    })
      .middleware(ContentNegotiation)
      .middleware(SchemaErrors),
    `Fetch ${oneOf(family)}`,
    options?.openApi,
  );
}

// ---------------------------------------------------------------------------
// polymorphicCreate — POST /<family> (create any family member)
// ---------------------------------------------------------------------------

/**
 * A family member that can be created: one {@link Resource.make} or
 * `Resource.extend` built, carrying its `createPayload`.
 *
 * @since 0.23.0
 * @category type-level
 */
export type CreatableMember = Any & { readonly createPayload: Schema.Top };

/**
 * The request body {@link polymorphicCreate} accepts: any member's
 * `createPayload`, discriminated by `data.type`.
 *
 * @since 0.23.0
 * @category type-level
 */
export type MemberCreatePayload<Members extends ReadonlyArray<CreatableMember>> = Schema.Union<{
  readonly [K in keyof Members]: Members[K]["createPayload"];
}>;

/**
 * `POST /<family>` — create a resource of any member of a
 * {@link Resource.family} through the family's address (`POST /nodes` with
 * `"type": "people"` creates a person).
 *
 * The request payload is any member's `createPayload`, chosen by `data.type`;
 * a `type` outside the family is answered with 409 Conflict naming
 * `/data/type`, as on {@link create}. Success is a 201 single-resource
 * document whose primary `data` is the member union, and its `Location`
 * header is the created resource's `links.self`, which names the member's own
 * address, not the family's (`Middleware.CreatedLocation`).
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Endpoint, Group, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Node = Resource.make("nodes", { attributes: { name: Schema.NonEmptyString } })
 * const Person = Resource.extend(Node, "people", { inheritId: true })
 * const Organisation = Resource.extend(Node, "organisations", { inheritId: true })
 * const AnyNode = Resource.family(Node, [Person, Organisation])
 *
 * const nodes = Group.make(
 *   AnyNode,
 *   Endpoint.polymorphic(AnyNode), // GET /nodes/:id
 *   Endpoint.polymorphicCreate(AnyNode) // POST /nodes → 201 person | organisation
 * )
 * ```
 *
 * @since 0.23.0
 * @category constructors
 */
export function polymorphicCreate<
  FamilyName extends string,
  Members extends ReadonlyArray<CreatableMember>,
  Base extends Any = never,
  const Errors extends ErrorOption = readonly [],
  const Name extends string = "create",
  const Path extends `/${string}` = `/${FamilyName}`,
  DocMeta extends Schema.Top = typeof AnyMeta,
  const Params extends Schema.Struct.Fields = NoMembers,
  const Headers extends Schema.Struct.Fields = NoMembers,
>(
  family: Family<FamilyName, Members, Base>,
  options?: CommonOptions<Name, Path, Errors, Params, Headers> & {
    /** Override the success document's `meta` schema. */
    readonly meta?: DocMeta;
    /** The success status. Defaults to 201, as on {@link create}. */
    readonly status?: number;
  },
): HttpApiEndpoint.HttpApiEndpoint<
  Name,
  "POST",
  Path,
  ToStringTreeCodec<ExtraParams<Params>>,
  never,
  [Schema.Union<{ readonly [K in keyof Members]: Members[K]["createPayload"] }>] extends [
    Schema.Constraint,
  ]
    ? Schema.toCodecJson<
        Schema.Constraint &
          Schema.Union<{ readonly [K in keyof Members]: Members[K]["createPayload"] }>
      >
    : never,
  ToStringTreeCodec<HeadersWith<false, Headers>>,
  Schema.toCodecJson<
    Schema.Struct<{
      readonly data: Schema.Union<Members>;
      readonly included: Schema.optionalKey<Schema.$Array<FamilyDefaultIncluded<Members>>>;
      readonly links: Schema.optionalKey<typeof import("./Document.js").TopLevelLinks>;
      readonly meta: Schema.optionalKey<DocMeta>;
      readonly jsonapi: Schema.optionalKey<typeof import("./Document.js").JsonApiObject>;
    }>
  >,
  ToJsonCodec<Wires<Errors>>,
  ContentNegotiation | CreatedLocation | SchemaErrors
>;
// Erased: the overload names the schemas the defaults build.
export function polymorphicCreate(
  family:
    | Family<string, ReadonlyArray<CreatableMember>, Any>
    | Family<string, ReadonlyArray<CreatableMember>>,
  options?: ErasedWriteOptions,
): HttpApiEndpoint.Top {
  return documented(
    endpoint("POST")(identifierOr("create", options), options?.path ?? `/${family.type}`, {
      ...someMember("params", extraParams(options)),
      ...someMember("headers", withHeaders(options)),
      payload: asMediaType(
        Schema.Union(family.members.map((member) => member.createPayload)),
        MEDIA_TYPE,
      ),
      success: asJsonApiProfiled(
        family.document(definedMember("meta", options?.meta)),
        profilesOf(options),
        options?.status ?? 201,
      ),
      error: wires(options?.error ?? options?.errors),
    })
      .middleware(ContentNegotiation)
      .middleware(SchemaErrors)
      .middleware(CreatedLocation)
      // `SchemaErrors` answers a `data.type` outside the family with 409.
      .annotate(
        ServedTypes,
        family.members.map((member) => member.type),
      ),
    `Create ${oneOf(family)}`,
    options?.openApi,
  );
}

// ---------------------------------------------------------------------------
// Relationship endpoints — shared type machinery
// ---------------------------------------------------------------------------

// Resolves to `T` for every concrete relationship; needed because conditional
// types over a still-generic resource can't be proven to satisfy `Schema.Top`.
type AsSchema<T> = T extends Schema.Top ? T : never;

/**
 * The descriptor of a named relationship.
 */
type DescriptorOf<Res extends Any, Name extends string> = Res["relationships"][Name &
  keyof Res["relationships"]];

/**
 * The linkage (`data`) schema of a relationship, by kind:
 *
 *   - `one` → the target's identifier (never null)
 *   - `optional` → the target's identifier or null
 *   - `many` / `paginated` → an array of the target's identifiers
 *
 * @since 0.1.0
 * @category type-level
 */
export type LinkageData<Res extends Any, Name extends string> =
  DescriptorOf<Res, Name> extends Relationship.One<infer T extends Any>
    ? T["identifier"]
    : DescriptorOf<Res, Name> extends Relationship.Optional<infer T extends Any>
      ? Schema.NullOr<AsSchema<T["identifier"]>>
      : DescriptorOf<Res, Name> extends Relationship.ToMany<infer T extends Any>
        ? Schema.$Array<AsSchema<T["identifier"]>>
        : never;

/**
 * The success document schema of a relationship endpoint: a linkage document
 * whose `data` member matches the relationship's kind. When `Include` turns
 * `?include=` on ({@link getRelationship}), it is a compound document whose
 * optional `included` admits {@link RelationshipIncludedOf}; otherwise it has
 * no `included` member. When `Fields` is `true` as well (the endpoint
 * declares `fields`), every `included` member whose type a fieldset names
 * admits any subset of its fields, attributes and relationships alike, so a
 * projected answer encodes (§Sparse Fieldsets). The primary data is
 * identifiers, which carry no fields to project, so it is unchanged.
 *
 * @since 0.1.0 (`Include` and `Fields` since 0.18.0)
 * @category type-level
 */
export type RelationshipSuccess<
  Res extends Any,
  Name extends string,
  DocMeta extends Schema.Top,
  Include = false,
  Fields = false,
> = LinkageDocument<
  AsSchema<LinkageData<Res, Name>>,
  DocMeta,
  AsSchema<
    [Fields] extends [true]
      ? IncludeEnabled<Include> extends true
        ? SparseUnion<
            RelationshipIncludedMembers<Res, Name, Include>,
            RelationshipFieldsetTypes<Res, Name, Include>
          >
        : typeof Schema.Never
      : RelationshipIncludedOf<Res, Name, Include>
  >
>;

// The paths of `P` rooted at the relationship `Name`: `Name` itself and every
// dotted path whose first segment it is.
type RootedAt<Paths, Name extends string> = Extract<Paths, Name | `${Name}.${string}`>;

// Resolves to `T` for every concrete resource definition; needed because the
// `Omit`-built view below can't be proven to satisfy `Any` while `Res` is
// still generic.
type AsAny<T> = T extends Any ? T : never;

// The construct signature every schema declares (`Schema.Top`), which a
// mapped type such as `Omit` drops.
type ConstructSignature<R> = R extends new (_: never) => infer I ? new (_: never) => I : never;

/**
 * The resource definition {@link getRelationship} derives its `?include=`
 * paths over: the parent `Res` itself, except that a `paginated` relationship
 * `Name` reads as a `many`. A `paginated` relationship is never an
 * include path of its parent, because its linkage is never inlined; but on
 * its own relationship endpoint the linkage *is* the primary data, so the
 * resources it names — the current page of them — can be included, and so
 * can every resource reached from them (JSON:API 1.1: `GET
 * /articles/1/relationships/comments?include=comments.author`). Only `Name`
 * is read so: a `paginated` relationship further along a path is still never
 * crossed.
 *
 * Exported so a consumer that emits declarations can name it.
 *
 * @since 0.18.0
 * @category type-level
 */
export type RelationshipIncludeBase<Res extends Any, Name extends string> = DescriptorOf<
  Res,
  Name
>["includable"] extends false
  ? AsAny<
      Omit<Res, "relationships"> &
        ConstructSignature<Res> & {
          readonly relationships: Omit<Res["relationships"], Name> & {
            readonly [K in Name]: Relationship.Many<Relationship.TargetOf<DescriptorOf<Res, Name>>>;
          };
        }
    >
  : Res;

/**
 * Constrains the `?include=` paths {@link getRelationship} advertises, as
 * `Query.IncludeOptions` does for the other read endpoints. The paths are the
 * parent resource's, rooted at the relationship (JSON:API 1.1: `GET
 * /articles/1/relationships/comments?include=comments.author`), so each one's
 * first segment is the relationship's name.
 *
 * Pass `paths` for an explicit allow-list — every one rooted at the
 * relationship — or `depth` to bound the derivation, counted from the parent
 * (`1` — the relationship itself, `2` — the default, one hop further, `3`).
 *
 * @since 0.18.0
 * @category models
 */
export interface RelationshipIncludeOptions<Res extends Any, Name extends string> {
  /** The exact set of legal paths, each rooted at the relationship. Anything else fails decoding (→ 400). */
  readonly paths?: ReadonlyArray<
    RootedAt<IncludePathsTo<RelationshipIncludeBase<Res, Name>, 3>, Name>
  >;
  /** How many hops from the parent resource to derive. Defaults to 2. */
  readonly depth?: IncludeDepth;
  /**
   * Declared `never` so that a declared `Include.Surface` never satisfies
   * this arm of {@link RelationshipIncludeOption}, as on `Query.IncludeOptions`.
   *
   * @internal
   */
  readonly "~@thomasfosterau/effect-jsonapi/include"?: never;
}

/**
 * The `include` option of {@link getRelationship}: `false` (the default, no
 * `?include=` parameter), `true` (the parent resource's include paths rooted
 * at the relationship, to a depth of 2 from the parent), a
 * {@link RelationshipIncludeOptions} constraining that derivation, or a
 * declared `Include.Surface` over the parent resource whose every path is
 * rooted at the relationship (`Include.make(Article, { comments: … })`), which
 * also derives the document's `included` union.
 *
 * @since 0.18.0
 * @category models
 */
export type RelationshipIncludeOption<Res extends Any, Name extends string> =
  | boolean
  | RelationshipIncludeOptions<Res, Name>
  | (SurfaceFor<Res> & { readonly paths: ReadonlyArray<Name | `${Name}.${string}`> });

/**
 * The `?include=` paths a {@link getRelationship} over `Res`'s relationship
 * `Name` with the `include` option `Include` legalises: the parent resource's
 * legal include paths (`Query.IncludePathsOf`) rooted at the relationship —
 * `never` while `include` is off. Under `include: true` on a `comments`
 * relationship whose target has an `author`: `"comments" | "comments.author"`.
 *
 * The paths are derived over {@link RelationshipIncludeBase}, so a
 * `paginated` relationship legalises its name and the paths rooted at it as a
 * `many` would, though it is never an include path of the parent's own read.
 *
 * @since 0.18.0
 * @category type-level
 */
export type RelationshipIncludePaths<Res extends Any, Name extends string, Include> =
  IncludeEnabled<Include> extends true
    ? RootedAt<Query.IncludePathsOf<RelationshipIncludeBase<Res, Name>, Include>, Name>
    : never;

/**
 * The `included` union of a compound relationship document: every resource
 * a legal {@link RelationshipIncludePaths} path reaches from the parent — the
 * relationship's target and every resource further along each path.
 * Exported so a consumer that emits declarations can name it.
 *
 * @since 0.18.0
 * @category schemas
 */
export interface RelationshipIncluded<
  Res extends Any,
  Name extends string,
  Include,
> extends Schema.Union<
  ReadonlyArray<
    ResolveIncludePath<
      RelationshipIncludeBase<Res, Name>,
      RelationshipIncludePaths<Res, Name, Include>
    >
  >
> {}

/**
 * The `included` union {@link getRelationship}'s document carries: a declared
 * surface's own union; else, while `include` is on,
 * {@link RelationshipIncluded}; else `Schema.Never`, and the document has no
 * `included` member.
 *
 * @since 0.18.0
 * @category type-level
 */
export type RelationshipIncludedOf<Res extends Any, Name extends string, Include> =
  IncludeEnabled<Include> extends true
    ? Include extends { readonly included: infer U extends Schema.Top }
      ? U
      : RelationshipIncluded<Res, Name, Include>
    : typeof Schema.Never;

// The members of a compound relationship document's `included` union
// (`RelationshipIncludedOf`): a declared surface's own, else every resource a
// legal path reaches from the parent.
type RelationshipIncludedMembers<Res extends Any, Name extends string, Include> = Include extends {
  readonly included: { readonly members: ReadonlyArray<infer M> };
}
  ? M
  : ResolveIncludePath<
      RelationshipIncludeBase<Res, Name>,
      RelationshipIncludePaths<Res, Name, Include>
    >;

/**
 * The wire types `?fields[TYPE]=` can name on a {@link getRelationship} over
 * `Res`'s relationship `Name` that declares `fields`: every type a legal
 * {@link RelationshipIncludePaths} path reaches — the relationship's target
 * and every resource further along each path, a `Resource.family` replaced
 * by its members — and no other. The primary data is resource identifiers,
 * to which a sparse fieldset does not apply, so the parent's own type is not
 * among them unless a path reaches it; `never` while `include` is off. Under
 * `include: true` on a `comments` relationship whose target has an `author`:
 * `"comments" | "people"`.
 *
 * @since 0.18.0
 * @category type-level
 */
export type RelationshipFieldsetTypes<
  Res extends Any,
  Name extends string,
  Include,
> = ExpandFamilies<
  ResolveIncludePath<
    RelationshipIncludeBase<Res, Name>,
    RelationshipIncludePaths<Res, Name, Include>
  >
>["type"];

// The query options `getRelationship` builds over the parent: its include
// and fieldset vocabulary, no sort, the caller's pagination and no filter.
type RelationshipQueryOptions<Res extends Any, Name extends string, Include, Fields, PageFields> = {
  readonly include: RelationshipQueryInclude<Res, Name, Include>;
  readonly fields: RelationshipQueryFields<Res, Name, Include, Fields>;
  readonly sort: false;
  readonly page: PageFields;
  readonly filter: never;
};

// The `fields` option `getRelationship` hands `Query.schema` over the parent
// resource: the types the rooted paths reach as an allow-list, else off.
type RelationshipQueryFields<Res extends Any, Name extends string, Include, Fields> = [
  Fields,
] extends [true]
  ? ReadonlyArray<RelationshipFieldsetTypes<Res, Name, Include>>
  : false;

// The `include` option `getRelationship` hands `Query.schema` over the
// parent's `RelationshipIncludeBase`: a declared surface as it stands (its
// paths are all rooted at the relationship; the intersection restates that
// it is a surface over the base, which is the parent itself wherever a
// surface can name the relationship), else the rooted paths as an explicit
// allow-list, else off.
type RelationshipQueryInclude<Res extends Any, Name extends string, Include> = [Include] extends [
  AnySurface,
]
  ? Include & { readonly resource: RelationshipIncludeBase<Res, Name> }
  : IncludeEnabled<Include> extends true
    ? {
        readonly paths: ReadonlyArray<
          Extract<
            RelationshipIncludePaths<Res, Name, Include>,
            IncludePathsTo<RelationshipIncludeBase<Res, Name>, 3>
          >
        >;
      }
    : false;

// Whether an include path is rooted at the relationship `name`.
const rootedAt =
  (name: string) =>
  (path: string): boolean =>
    path === name || path.startsWith(`${name}.`);

// The runtime `RelationshipIncludeBase`: the parent, or — when the
// relationship `name` is `paginated` — a view of it whose `name` is a `many`
// over the same target, so the include walk crosses it from the parent. The
// view inherits everything else from the parent through its prototype.
const relationshipIncludeBase = (resource: Any, name: string): Any => {
  const descriptor = descriptorFor(resource, name);
  if (descriptor.includable) return resource;
  const relationships: Relationships = {
    ...resource.relationships,
    [name]: Relationship.many(descriptor.ref),
  };
  // An object whose prototype is `resource` is everything `resource` is, its
  // own `relationships` aside — `RelationshipIncludeBase` at runtime.
  const view: Any = Object.create(resource, {
    relationships: { value: relationships, enumerable: true },
  });
  return view;
};

// The runtime `RelationshipIncludePaths`, over the relationship's
// `RelationshipIncludeBase`: `None` while `include` is off, else the base's
// legal paths rooted at the relationship. An explicit allow-list or a
// surface naming a path outside the relationship is a programmer error
// (also a compile error at the call site), so it throws.
const relationshipIncludePaths = (
  base: Any,
  name: string,
  include: IncludeArgument,
): Option.Option<ReadonlyArray<string>> => {
  if (include === false) return Option.none();
  if (include !== true && include.paths !== undefined) {
    const outside = include.paths.filter((path) => !rootedAt(name)(path));
    if (Array.isReadonlyArrayNonEmpty(outside)) {
      throw declarationError(
        `Endpoint.getRelationship: include path(s) ${outside.map((path) => `"${path}"`).join(", ")} ` +
          `are not rooted at the relationship "${name}" of "${base.type}"`,
      );
    }
    return Option.some(includePathsFor([base], include));
  }
  return Option.some(
    includePathsFor([base], include === true ? undefined : include).filter(rootedAt(name)),
  );
};

/**
 * The request payload schema of a relationship mutation: `{ data: linkage }`.
 *
 * @since 0.1.0
 * @category models
 */
export interface LinkagePayload<Res extends Any, Name extends string> extends Schema.Struct<{
  readonly data: AsSchema<LinkageData<Res, Name>>;
}> {}

/**
 * The success document schema of a related-resource endpoint:
 *
 *   - to-one relationships → a single-resource document of the target with
 *     *nullable* primary `data` (`data: target | null`) — the spec permits an
 *     empty-linkage `data: null` for a to-one related URL
 *   - to-many relationships → a collection document of the target
 *
 * When `Fields` is `true` (the endpoint declares `fields`), the target and
 * every `included` member whose type a fieldset names admit any subset of
 * their fields, so a projected answer encodes (§Sparse Fieldsets).
 *
 * @since 0.1.0 (`Fields` since 0.17.0)
 * @category type-level
 */
export type RelatedSuccess<
  Res extends Any,
  Name extends string,
  DocMeta extends Schema.Top,
  Include = false,
  Fields = false,
> =
  DescriptorOf<Res, Name> extends Relationship.ToOne<infer T extends Any>
    ? [Fields] extends [true]
      ? DataDocument<
          Schema.NullOr<AsSchema<SparseMember<T, FieldsetTypes<T, Include>>>>,
          SparseIncluded<T, Include>,
          DocMeta
        >
      : DataDocument<Schema.NullOr<T>, IncludedOf<T, Include>, DocMeta>
    : DescriptorOf<Res, Name> extends Relationship.ToMany<infer T extends Any>
      ? [Fields] extends [true]
        ? CollectionDocument<
            AsSchema<SparseMember<T, FieldsetTypes<T, Include>>>,
            SparseIncluded<T, Include>,
            DocMeta
          >
        : CollectionDocument<T, IncludedOf<T, Include>, DocMeta>
      : never;

const capitalize = (value: string): string => value.charAt(0).toUpperCase() + value.slice(1);

// Looks up a relationship descriptor by name; an unknown name is a programmer
// error (it is also a compile error at the constructor's call site).
const descriptorFor = (resource: Any, name: string): Relationship.Descriptor => {
  const descriptors: Record.ReadonlyRecord<string, Relationship.Descriptor> =
    resource.relationships;
  const descriptor = descriptors[name];
  if (descriptor === undefined) {
    throw declarationError(`Unknown relationship "${name}" on resource "${resource.type}"`);
  }
  return descriptor;
};

// The runtime linkage (`data`) schema for a relationship descriptor.
const linkageData = (descriptor: Relationship.Descriptor, target: Any): Schema.Top =>
  descriptor.kind === "one"
    ? target.identifier
    : descriptor.kind === "optional"
      ? Schema.NullOr(target.identifier)
      : Schema.Array(target.identifier);

// ---------------------------------------------------------------------------
// related — GET /<type>/:id/<name>
// ---------------------------------------------------------------------------

/**
 * `GET /<type>/:id/<name>` — fetch the resource(s) a relationship points at.
 *
 * This is the endpoint a relationship's `related` link refers to. For to-one
 * relationships success is a single-resource document of the target; for
 * to-many relationships it is a collection document, with the full set of
 * collection query parameters (`include`, `fields`, `sort`, `page`, `filter`)
 * available. The `included` union is derived from the *target's* graph as
 * {@link get} derives it from the resource's.
 *
 * For `paginated` relationships this *is* the collection their required
 * `links.related` member points at — enable `page` here.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { ApiError, Endpoint, Group, Query, Relationship, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Person = Resource.make("people", {
 *   attributes: { firstName: Schema.NonEmptyString, lastName: Schema.NonEmptyString }
 * })
 * const Tag = Resource.make("tags", { attributes: { name: Schema.NonEmptyString } })
 * const Comment = Resource.make("comments", {
 *   attributes: { body: Schema.NonEmptyString },
 *   relationships: { author: Relationship.one(() => Person) }
 * })
 * const Article = Resource.make("articles", {
 *   attributes: { title: Schema.NonEmptyString, body: Schema.String },
 *   relationships: {
 *     author: Relationship.one(() => Person),
 *     editor: Relationship.optional(() => Person),
 *     tags: Relationship.many(() => Tag),
 *     comments: Relationship.paginated(() => Comment)
 *   }
 * })
 *
 * class ArticleNotFound extends ApiError.make<ArticleNotFound>()("ArticleNotFound", {
 *   status: 404,
 *   fields: { id: Schema.String }
 * }) {}
 *
 * const articles = Group.make(
 *   Article,
 *   // GET /articles/:id/author — the author, as a full resource
 *   Endpoint.related(Article, "author", { error: [ArticleNotFound] }),
 *   // GET /articles/:id/comments?page[offset]=0&page[limit]=10&include=author
 *   Endpoint.related(Article, "comments", {
 *     include: true,
 *     page: Query.Page.Offset,
 *     error: [ArticleNotFound]
 *   })
 * )
 * ```
 *
 * @since 0.1.0
 * @category constructors
 */
export function related<
  Type extends string,
  Attributes extends Schema.Struct.Fields,
  Rels extends Relationships,
  Meta extends Schema.Top,
  IdSchema extends Schema.Codec<unknown, string>,
  const Name extends keyof Rels & string,
  const Errors extends ErrorOption = readonly [],
  const EndpointName extends string = Name,
  const Path extends `/${string}` = `/${Type}/:id/${WireNameOf<Rels[Name], Name>}`,
  const Include extends Query.IncludeOption<
    Target<Resource<Type, Attributes, Rels, Meta, IdSchema>, Name>
  > = false,
  const Fields extends boolean = false,
  const Sort extends
    | boolean
    | ReadonlyArray<SortKeys<Target<Resource<Type, Attributes, Rels, Meta, IdSchema>, Name>>> =
    false,
  const PageFields extends PageOption = never,
  const FilterFields extends Query.FilterOption = never,
  DocMeta extends Schema.Top = typeof AnyMeta,
  const Params extends Schema.Struct.Fields = NoMembers,
  const Headers extends Schema.Struct.Fields = NoMembers,
>(
  resource: Parameter<Type, Attributes, Rels, Meta, IdSchema>,
  name: Name,
  options?: CommonOptions<EndpointName, Path, Errors, Params, Headers> & {
    /**
     * Enable the `?include=` query parameter (paths span the *target's*
     * graph). A declared `Include.Surface` over the target also derives this
     * endpoint's `included` union.
     */
    readonly include?: Include;
    /**
     * Enable `?fields[TYPE]=` sparse fieldsets for the target, its
     * non-`paginated` targets (unless `include` is a declared
     * `Include.Surface`) and every type an `include` path reaches. The
     * document's resource objects of those types then admit any subset of
     * their fields, attributes and relationships alike, so a handler
     * can answer with `Handlers.project(query.fields)` — and a client
     * decodes those attributes and relationships as optional.
     */
    readonly fields?: Fields;
    /** Enable `?sort=` over the target's attributes (to-many relationships). */
    readonly sort?: Sort;
    /** Enable `?page[*]=` pagination (to-many relationships; see `Query.Page`). */
    readonly page?: PageFields;
    /** Enable `?filter[*]=` filtering: `true` for the grammar over the *target's* declaration, or a field map. */
    readonly filter?: FilterFields;
    /** Override the success document's `meta` schema. */
    readonly meta?: DocMeta;
  },
): HttpApiEndpoint.HttpApiEndpoint<
  EndpointName,
  "GET",
  Path,
  Schema.toCodecStringTree<
    ParamsWith<
      {
        readonly id: IdSchema;
      },
      Params
    >
  >,
  Schema.toCodecStringTree<
    Query.QuerySchema<
      Target<Resource<Type, Attributes, Rels, Meta, IdSchema>, Name>,
      {
        readonly include: Include;
        readonly fields: Fields;
        readonly sort: Sort;
        readonly page: PageFields;
        readonly filter: FilterFields;
      }
    >
  >,
  never,
  ToStringTreeCodec<HeadersWith<false, Headers>>,
  ToSuccessCodec<
    | AsSchema<
        RelatedSuccess<
          Resource<Type, Attributes, Rels, Meta, IdSchema>,
          Name,
          DocMeta,
          Include,
          Fields
        >
      >["Rebuild"]["Rebuild"]
    | AsSchema<
        RelatedSuccess<
          Resource<Type, Attributes, Rels, Meta, IdSchema>,
          Name,
          DocMeta,
          Include,
          Fields
        >
      >["Rebuild"]
  >,
  ToJsonCodec<Wires<Errors> | Wires<PageErrorsOf<PageFields>>>,
  ContentNegotiation | SchemaErrors
>;
// Erased: the overload names the schemas the defaults build.
export function related(
  resource: Any,
  name: string,
  options?: ErasedReadOptions,
): HttpApiEndpoint.Top {
  return buildRelated(resource, name, options);
}

// `related` with its type parameters erased, which `resource` builds with too.
function buildRelated(
  resource: Any,
  name: string,
  options?: ErasedReadOptions,
): HttpApiEndpoint.Top {
  const descriptor = descriptorFor(resource, name);
  const target = descriptor.ref();
  // A declared surface over the *target* derives the union its document
  // carries, exactly as it does for `get` / `list`; otherwise the target's own
  // relationship graph does — every resource its legal include paths reach
  // when `include` is on.
  const included = isSurface(options?.include)
    ? options.include.included
    : Option.getOrElse(reachableIncluded([target], options?.include), () =>
        Schema.Union(directTargets(target)),
      );
  const docMeta = options?.meta ?? AnyMeta;
  // Declaring `fields` makes the target and every `included` member whose type
  // a fieldset names partial.
  const types = options?.fields === true ? fieldsetTypes([target], options.include) : undefined;
  const data = types === undefined ? target : sparseMember(target, types);
  const includedUnion = types === undefined ? included : sparseUnion(included, types);
  // What `RelatedSuccess` names: a nullable single-resource document for
  // to-one descriptors (`data: null` is the empty-linkage case), a collection
  // document otherwise. `included` keys off the target's relationship graph,
  // independent of the `data` wrapper.
  const success = Relationship.isToOne(descriptor)
    ? DataDocument(Schema.NullOr(data), { included: includedUnion, meta: docMeta })
    : CollectionDocument(data, { included: includedUnion, meta: docMeta });

  return documented(
    endpoint("GET")(
      identifierOr(name, options),
      options?.path ?? `/${resource.type}/:id/${wireMember(resource, name)}`,
      {
        ...someMember("headers", withHeaders(options)),
        params: withParams({ id: resource.Id }, options),
        query: Query.schema(target, queryConfig(options)),
        success: asJsonApiProfiled(success, profilesOf(options)),
        error: wires(options?.error ?? options?.errors, options?.page),
      },
    )
      .annotate(LinkRoutes, relationshipRelated(resource.type, name))
      .annotate(Operation, { _tag: "related", type: resource.type, relationship: name })
      .annotate(EndpointPaging, pagingOf(options?.page))
      .middleware(ContentNegotiation)
      .middleware(SchemaErrors),
    `${Relationship.isToOne(descriptor) ? "Fetch" : "List"} ${relationshipOf(resource, name)}`,
    options?.openApi,
  );
}

// ---------------------------------------------------------------------------
// getRelationship — GET /<type>/:id/relationships/<name>
// ---------------------------------------------------------------------------

/**
 * `GET /<type>/:id/relationships/<name>` — get a relationship's linkage.
 *
 * Success is a 200 linkage document: `data` is a single identifier (`one`),
 * an identifier or null (`optional`), or an identifier array (`many` /
 * `paginated`) — never full resource objects.
 *
 * For `paginated` relationships the identifier collection itself can be
 * paginated — enable `page`.
 *
 * Enable `include` to serve a compound relationship document (JSON:API 1.1
 * §Inclusion of Related Resources): `GET
 * /articles/1/relationships/comments?include=comments.author` answers the
 * comment identifiers as `data`, and the comments and their authors in
 * `included`. Include paths are the *parent* resource's, rooted at the
 * relationship, so each one's first segment is the relationship's name; the
 * legal set is the parent's include paths that start with it (see
 * {@link RelationshipIncludeOption}), and any other path is a 400. The
 * document's `included` union is every resource those paths reach. Full
 * linkage applies: each `included` member must be reachable from the
 * identifiers (`Handlers.linkage`'s `included` option checks it).
 *
 * A `paginated` relationship is never an include path of its parent, but on
 * its own relationship endpoint its linkage is the primary data, so its paths
 * are derived as if it were a `many` ({@link RelationshipIncludeBase}): its
 * name and the paths rooted at it, under `true`, `{ depth }` and `{ paths }`
 * alike. With `page`, the identifiers are one page of the relationship, and
 * `?include=comments` means the comments *on that page* — full linkage is
 * checked from the identifiers, so a comment from another page fails it. A
 * declared `Include.Surface` cannot name a `paginated` relationship
 * (`Include.make` refuses one), so it is the one option that does not apply.
 *
 * Enable `fields` beside `include` for sparse fieldsets on the `included`
 * members (§Sparse Fieldsets applies to "any endpoint that responds with
 * resources as primary or included data"): `?fields[TYPE]=` is declared for
 * every type a legal include path reaches ({@link RelationshipFieldsetTypes}),
 * and those members admit any subset of their fields, so a handler can
 * answer with `Handlers.linkage(ids, { included, onResource:
 * Handlers.project(query.fields) })`. The primary data is identifiers, which
 * have no fields, so `fields[<target type>]` narrows only the `included`
 * members of that type, and the parent's own type has no fieldset unless a
 * path reaches it. Without `include` nothing can be included, so `fields`
 * declares none.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { ApiError, Endpoint, Group, Query, Relationship, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Person = Resource.make("people", {
 *   attributes: { firstName: Schema.NonEmptyString, lastName: Schema.NonEmptyString }
 * })
 * const Tag = Resource.make("tags", { attributes: { name: Schema.NonEmptyString } })
 * const Comment = Resource.make("comments", {
 *   attributes: { body: Schema.NonEmptyString },
 *   relationships: { author: Relationship.one(() => Person) }
 * })
 * const Article = Resource.make("articles", {
 *   attributes: { title: Schema.NonEmptyString, body: Schema.String },
 *   relationships: {
 *     author: Relationship.one(() => Person),
 *     editor: Relationship.optional(() => Person),
 *     tags: Relationship.many(() => Tag),
 *     comments: Relationship.paginated(() => Comment),
 *     replies: Relationship.many(() => Comment)
 *   }
 * })
 *
 * class ArticleNotFound extends ApiError.make<ArticleNotFound>()("ArticleNotFound", {
 *   status: 404,
 *   fields: { id: Schema.String }
 * }) {}
 *
 * const articles = Group.make(
 *   Article,
 *   // GET /articles/:id/relationships/comments?page[offset]=0&page[limit]=10&include=comments.author
 *   // — `comments` is paginated: the identifiers are one page of it, and
 *   // `included` the comments on that page and their authors
 *   Endpoint.getRelationship(Article, "comments", {
 *     page: Query.Page.Offset,
 *     include: true,
 *     error: [ArticleNotFound]
 *   }),
 *   // GET /articles/:id/relationships/replies?include=replies.author&fields[people]=firstName
 *   // — a compound relationship document: `replies` and `replies.author` are
 *   // legal, and `fields[comments]` / `fields[people]` narrow its `included`
 *   Endpoint.getRelationship(Article, "replies", {
 *     include: true,
 *     fields: true,
 *     error: [ArticleNotFound]
 *   })
 * )
 * ```
 *
 * @see {@link https://jsonapi.org/format/1.1/#fetching-relationships}
 * @see {@link https://jsonapi.org/format/1.1/#fetching-includes}
 * @see {@link https://jsonapi.org/format/1.1/#fetching-sparse-fieldsets}
 * @since 0.1.0 (`include` and `fields` since 0.18.0)
 * @category constructors
 */
export function getRelationship<
  Type extends string,
  Attributes extends Schema.Struct.Fields,
  Rels extends Relationships,
  Meta extends Schema.Top,
  IdSchema extends Schema.Codec<unknown, string>,
  const Name extends keyof Rels & string,
  const Errors extends ErrorOption = readonly [],
  const EndpointName extends string = `${Name}Relationship`,
  const Path extends `/${string}` = `/${Type}/:id/relationships/${WireNameOf<Rels[Name], Name>}`,
  const PageFields extends PageOption = never,
  DocMeta extends Schema.Top = typeof AnyMeta,
  const Include extends RelationshipIncludeOption<
    Resource<Type, Attributes, Rels, Meta, IdSchema>,
    Name
  > = false,
  const Fields extends boolean = false,
  const Params extends Schema.Struct.Fields = NoMembers,
  const Headers extends Schema.Struct.Fields = NoMembers,
>(
  resource: Parameter<Type, Attributes, Rels, Meta, IdSchema>,
  name: Name,
  options?: CommonOptions<EndpointName, Path, Errors, Params, Headers> & {
    /** Enable `?page[*]=` pagination of the identifier collection (to-many linkage). */
    readonly page?: PageFields;
    /** Override the linkage document's `meta` schema. */
    readonly meta?: DocMeta;
    /**
     * Enable the `?include=` query parameter, making the success document a
     * compound relationship document: `true` for the parent's include paths
     * rooted at the relationship (depth 2 from the parent), a
     * {@link RelationshipIncludeOptions} object to constrain them, or a
     * declared `Include.Surface` over the parent whose paths are all rooted
     * at the relationship, which also derives the `included` union.
     *
     * @since 0.18.0
     */
    readonly include?: Include;
    /**
     * Enable `?fields[TYPE]=` sparse fieldsets for the `included` members:
     * every type a legal `include` path reaches. Those members then admit
     * any subset of their fields, so a handler can answer with
     * `Handlers.project(query.fields)` — and a client decodes those
     * attributes and relationships as optional. The primary identifiers are unaffected, and
     * without `include` no type is declared.
     *
     * @since 0.18.0
     */
    readonly fields?: Fields;
  },
): HttpApiEndpoint.HttpApiEndpoint<
  EndpointName,
  "GET",
  Path,
  Schema.toCodecStringTree<
    ParamsWith<
      {
        readonly id: IdSchema;
      },
      Params
    >
  >,
  Schema.toCodecStringTree<
    Query.QuerySchema<
      RelationshipIncludeBase<Resource<Type, Attributes, Rels, Meta, IdSchema>, Name>,
      RelationshipQueryOptions<
        Resource<Type, Attributes, Rels, Meta, IdSchema>,
        Name,
        Include,
        Fields,
        PageFields
      >
    >
  >,
  never,
  ToStringTreeCodec<HeadersWith<false, Headers>>,
  Schema.toCodecJson<
    Schema.Struct<
      import("./Document.js").LinkageDocumentFields<
        AsSchema<LinkageData<Resource<Type, Attributes, Rels, Meta, IdSchema>, Name>>,
        DocMeta,
        AsSchema<
          [Fields] extends [true]
            ? IncludeEnabled<Include> extends true
              ? SparseUnion<
                  RelationshipIncludedMembers<
                    Resource<Type, Attributes, Rels, Meta, IdSchema>,
                    Name,
                    Include
                  >,
                  RelationshipFieldsetTypes<
                    Resource<Type, Attributes, Rels, Meta, IdSchema>,
                    Name,
                    Include
                  >
                >
              : Schema.Never
            : RelationshipIncludedOf<
                Resource<Type, Attributes, Rels, Meta, IdSchema>,
                Name,
                Include
              >
        >
      >
    >
  >,
  ToJsonCodec<Wires<Errors> | Wires<PageErrorsOf<PageFields>>>,
  ContentNegotiation | SchemaErrors
>;
// Erased: the overload names the schemas the defaults build.
export function getRelationship(
  resource: Any,
  name: string,
  options?: ErasedRelationshipOptions,
): HttpApiEndpoint.Top {
  return buildGetRelationship(resource, name, options);
}

// `getRelationship` with its type parameters erased, which `resource` builds with too.
function buildGetRelationship(
  resource: Any,
  name: string,
  options?: ErasedRelationshipOptions,
): HttpApiEndpoint.Top {
  const { base, includable, surface, fieldsetNames, success } = relationshipReading(
    resource,
    name,
    options,
  );

  return documented(
    endpoint("GET")(
      identifierOr(`${name}Relationship`, options),
      options?.path ?? `/${resource.type}/:id/relationships/${wireMember(resource, name)}`,
      {
        ...someMember("headers", withHeaders(options)),
        params: withParams({ id: resource.Id }, options),
        query: Query.schema(
          // The parent's query: its include paths are rooted at the
          // relationship, and nothing else it declares depends on the resource
          // it is built over.
          base,
          {
            include: Option.match(includable, {
              onNone: () => false,
              onSome: (paths) => Option.getOrElse(surface, (): IncludeArgument => ({ paths })),
            }),
            // An allow-list: the query is the parent's, whose own fieldset
            // types (the parent, its direct targets) the document never carries.
            fields: options?.fields === true ? fieldsetNames : false,
            sort: false,
            ...definedMember("page", options?.page),
          },
        ),
        success: asJsonApiProfiled(success, profilesOf(options)),
        error: wires(options?.error ?? options?.errors, options?.page),
      },
    )
      .annotate(LinkRoutes, relationshipSelf(resource.type, name))
      .annotate(Operation, { _tag: "relationship", type: resource.type, relationship: name })
      .annotate(EndpointPaging, pagingOf(options?.page))
      .middleware(ContentNegotiation)
      .middleware(SchemaErrors),
    `Fetch the linkage of ${relationshipOf(resource, name)}`,
    options?.openApi,
  );
}

// What a relationship endpoint that answers with its linkage derives from its
// `include` / `fields` options: the parent the query is built over, the
// include paths rooted at the relationship, a declared surface, the
// fieldset types, and the linkage document, compound when `include` is on.
// `getRelationship` and the linkage-answering writes share it.
const relationshipReading = (
  resource: Any,
  name: string,
  options?: {
    readonly include?: IncludeArgument;
    readonly fields?: boolean;
    readonly meta?: Schema.Top;
  },
) => {
  const descriptor = descriptorFor(resource, name);
  const target = descriptor.ref();
  const include = Option.fromUndefinedOr(options?.include);
  const surface = Option.filter(include, isSurface);
  // The parent, a `paginated` `name` read as a `many`: the paths and
  // the query derive over it.
  const base = relationshipIncludeBase(resource, name);
  const includable = Option.flatMap(include, (include) =>
    relationshipIncludePaths(base, name, include),
  );
  // Every resource the rooted paths reach from the parent — the target first.
  const reached = Option.map(includable, (paths) => includedResources([base], true, paths));
  // The wire types `fields` declares: those the reached resources carry, a
  // family's members in its place (`RelationshipFieldsetTypes`). None while
  // `include` or `fields` is off.
  const fieldsetNames =
    options?.fields === true
      ? Option.match(reached, {
          onNone: () => [],
          onSome: (resources) =>
            Array.dedupe(expandFamilies(resources).map((expandFamily) => expandFamily.type)),
        })
      : [];
  // A declared surface's own union, else the reached resources'. Absent while
  // `include` is off, so the document has no `included` member; with `fields`,
  // every member a fieldset names is partial.
  const included = Option.map(reached, (resources) => {
    const union = Option.match(surface, {
      onNone: () => Schema.Union(resources),
      onSome: (surface) => surface.included,
    });
    return options?.fields === true ? sparseUnion(union, fieldsetNames) : union;
  });
  // `RelationshipSuccess`: the linkage `LinkageData` names, kind by kind,
  // and the `included` union above.
  const success = LinkageDocument(linkageData(descriptor, target), {
    meta: options?.meta ?? AnyMeta,
    ...someMember("included", included),
  });
  return { base, includable, surface, fieldsetNames, success };
};

// ---------------------------------------------------------------------------
// updateRelationship — PATCH /<type>/:id/relationships/<name>
// ---------------------------------------------------------------------------

/**
 * `PATCH /<type>/:id/relationships/<name>` — replace a relationship's linkage.
 *
 * The payload is the full replacement linkage:
 *
 *   - `one` → `{ data: identifier }` (a required relationship can't be cleared)
 *   - `optional` → `{ data: identifier | null }`
 *   - `many` / `paginated` → `{ data: identifier[] }` (full replacement)
 *
 * Success is a 200 linkage document with the updated linkage, unless
 * `success` declares another of the spec's answers (a 204, a 202, a
 * meta-only 200; see {@link RelationshipWriteOptions}).
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { ApiError, Endpoint, Group, Relationship, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Person = Resource.make("people", {
 *   attributes: { firstName: Schema.NonEmptyString, lastName: Schema.NonEmptyString }
 * })
 * const Tag = Resource.make("tags", { attributes: { name: Schema.NonEmptyString } })
 * const Comment = Resource.make("comments", {
 *   attributes: { body: Schema.NonEmptyString },
 *   relationships: { author: Relationship.one(() => Person) }
 * })
 * const Article = Resource.make("articles", {
 *   attributes: { title: Schema.NonEmptyString, body: Schema.String },
 *   relationships: {
 *     author: Relationship.one(() => Person),
 *     editor: Relationship.optional(() => Person),
 *     tags: Relationship.many(() => Tag),
 *     comments: Relationship.paginated(() => Comment)
 *   }
 * })
 *
 * class ArticleNotFound extends ApiError.make<ArticleNotFound>()("ArticleNotFound", {
 *   status: 404,
 *   fields: { id: Schema.String }
 * }) {}
 *
 * const articles = Group.make(
 *   Article,
 *   // PATCH /articles/:id/relationships/author — replace the author
 *   Endpoint.updateRelationship(Article, "author", {
 *     error: [ArticleNotFound]
 *   })
 * )
 * ```
 *
 * @see {@link https://jsonapi.org/format/1.1/#crud-updating-relationships}
 * @since 0.1.0
 * @category constructors
 */
export function updateRelationship<
  Type extends string,
  Attributes extends Schema.Struct.Fields,
  Rels extends Relationships,
  Meta extends Schema.Top,
  IdSchema extends Schema.Codec<unknown, string>,
  const Name extends keyof Rels & string,
  const Errors extends ErrorOption = readonly [],
  const EndpointName extends string = `update${Capitalize<Name>}Relationship`,
  const Path extends `/${string}` = `/${Type}/:id/relationships/${WireNameOf<Rels[Name], Name>}`,
  DocMeta extends Schema.Top = typeof AnyMeta,
  const Include extends RelationshipIncludeOption<
    Resource<Type, Attributes, Rels, Meta, IdSchema>,
    Name
  > = false,
  const Fields extends boolean = false,
  Success extends Responses = RelationshipSuccess<
    Resource<Type, Attributes, Rels, Meta, IdSchema>,
    Name,
    DocMeta,
    Include,
    Fields
  >,
  const Idem extends Idempotency.Option = false,
  const Params extends Schema.Struct.Fields = NoMembers,
  const Headers extends Schema.Struct.Fields = NoMembers,
  const Atomic extends boolean = true,
>(
  resource: Parameter<Type, Attributes, Rels, Meta, IdSchema>,
  name: Name,
  options?: AtomicOption<Atomic> &
    CommonOptions<EndpointName, Path, Errors, Params, Headers> &
    RelationshipWriteOptions<Success, Idem> &
    RelationshipWriteReadOptions<Include, Fields> & {
      /** Override the linkage document's `meta` schema. */
      readonly meta?: DocMeta;
    },
): Corresponding<
  Idempotency.Applied<
    HttpApiEndpoint.HttpApiEndpoint<
      EndpointName,
      "PATCH",
      Path,
      Schema.toCodecStringTree<
        ParamsWith<
          {
            readonly id: IdSchema;
          },
          Params
        >
      >,
      ToStringTreeCodec<
        RelationshipWriteQuery<
          Resource<Type, Attributes, Rels, Meta, IdSchema>,
          Name,
          Include,
          Fields
        >
      >,
      Schema.toCodecJson<
        Schema.Struct<{
          readonly data: AsSchema<
            LinkageData<Resource<Type, Attributes, Rels, Meta, IdSchema>, Name>
          >;
        }>
      >,
      ToStringTreeCodec<HeadersWith<Idem, Headers>>,
      ToSuccessCodec<Success>,
      ToJsonCodec<Wires<Errors>>,
      ContentNegotiation | SchemaErrors
    >,
    Idem
  >,
  Atomic,
  {
    op: "update";
    resource: Parameter<Type, Attributes, Rels, Meta, IdSchema>;
    relationship: Name;
  }
>;
// Erased: the overload names the schemas the defaults build.
export function updateRelationship(
  resource: Any,
  name: string,
  options?: ErasedRelationshipOptions,
): HttpApiEndpoint.Top {
  return buildUpdateRelationship(resource, name, options);
}

// `updateRelationship` with its type parameters erased, which `resource` builds with too.
function buildUpdateRelationship(
  resource: Any,
  name: string,
  options?: ErasedRelationshipOptions,
): HttpApiEndpoint.Top {
  const descriptor = descriptorFor(resource, name);
  const target = descriptor.ref();
  const data = linkageData(descriptor, target);
  const payload = linkagePayload(data);
  const reading = relationshipReading(resource, name, options);
  const success = reading.success;

  return documented(
    corresponding(
      Idempotency.applied(
        endpoint("PATCH")(
          options?.identifier ?? options?.name ?? `update${capitalize(name)}Relationship`,
          options?.path ?? `/${resource.type}/:id/relationships/${wireMember(resource, name)}`,
          {
            params: withParams({ id: resource.Id }, options),
            ...someMember("query", relationshipWriteQuery(reading, options?.fields)),
            ...someMember("headers", withHeaders(options)),
            payload: asMediaType(payload, options?.payloadMediaType ?? MEDIA_TYPE),
            success: served(options?.success ?? success, profilesOf(options), options?.status),
            error: wires(options?.error ?? options?.errors),
          },
        )
          .annotate(Operation, {
            _tag: "updateRelationship",
            type: resource.type,
            relationship: name,
          })
          .middleware(ContentNegotiation)
          .middleware(SchemaErrors),
        options?.idempotency,
      ),
      options,
      { op: "update", resource, relationship: name },
    ),
    `Replace ${relationshipOf(resource, name)}`,
    options?.openApi,
  );
}

// ---------------------------------------------------------------------------
// addRelationship — POST /<type>/:id/relationships/<name> (to-many only)
// ---------------------------------------------------------------------------

/**
 * `POST /<type>/:id/relationships/<name>` — add members to a to-many
 * relationship.
 *
 * Only `many` / `paginated` relationships have this endpoint (the spec defines
 * POST only for to-many relationship URLs). The payload is the identifiers to
 * add; members already present are ignored. Success is a 200 linkage document
 * with the resulting linkage, unless `success` declares another of the
 * spec's answers ({@link RelationshipWriteOptions}).
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { ApiError, Endpoint, Group, Relationship, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Person = Resource.make("people", {
 *   attributes: { firstName: Schema.NonEmptyString, lastName: Schema.NonEmptyString }
 * })
 * const Tag = Resource.make("tags", { attributes: { name: Schema.NonEmptyString } })
 * const Comment = Resource.make("comments", {
 *   attributes: { body: Schema.NonEmptyString },
 *   relationships: { author: Relationship.one(() => Person) }
 * })
 * const Article = Resource.make("articles", {
 *   attributes: { title: Schema.NonEmptyString, body: Schema.String },
 *   relationships: {
 *     author: Relationship.one(() => Person),
 *     editor: Relationship.optional(() => Person),
 *     tags: Relationship.many(() => Tag),
 *     comments: Relationship.paginated(() => Comment)
 *   }
 * })
 *
 * class ArticleNotFound extends ApiError.make<ArticleNotFound>()("ArticleNotFound", {
 *   status: 404,
 *   fields: { id: Schema.String }
 * }) {}
 *
 * const articles = Group.make(
 *   Article,
 *   // POST /articles/:id/relationships/comments — attach existing comments
 *   Endpoint.addRelationship(Article, "comments", {
 *     error: [ArticleNotFound]
 *   })
 * )
 * ```
 *
 * @see {@link https://jsonapi.org/format/1.1/#crud-updating-to-many-relationships}
 * @since 0.1.0
 * @category constructors
 */
export function addRelationship<
  Type extends string,
  Attributes extends Schema.Struct.Fields,
  Rels extends Relationships,
  Meta extends Schema.Top,
  IdSchema extends Schema.Codec<unknown, string>,
  const Name extends ToManyName<Resource<Type, Attributes, Rels, Meta, IdSchema>>,
  const Errors extends ErrorOption = readonly [],
  const EndpointName extends string = `add${Capitalize<Name>}Relationship`,
  const Path extends `/${string}` = `/${Type}/:id/relationships/${WireNameOf<Rels[Name], Name>}`,
  DocMeta extends Schema.Top = typeof AnyMeta,
  const Include extends RelationshipIncludeOption<
    Resource<Type, Attributes, Rels, Meta, IdSchema>,
    Name
  > = false,
  const Fields extends boolean = false,
  Success extends Responses = RelationshipSuccess<
    Resource<Type, Attributes, Rels, Meta, IdSchema>,
    Name,
    DocMeta,
    Include,
    Fields
  >,
  const Idem extends Idempotency.Option = false,
  const Params extends Schema.Struct.Fields = NoMembers,
  const Headers extends Schema.Struct.Fields = NoMembers,
  const Atomic extends boolean = true,
>(
  resource: Parameter<Type, Attributes, Rels, Meta, IdSchema>,
  name: Name,
  options?: AtomicOption<Atomic> &
    CommonOptions<EndpointName, Path, Errors, Params, Headers> &
    RelationshipWriteOptions<Success, Idem> &
    RelationshipWriteReadOptions<Include, Fields> & {
      /** Override the linkage document's `meta` schema. */
      readonly meta?: DocMeta;
    },
): Corresponding<
  Idempotency.Applied<
    HttpApiEndpoint.HttpApiEndpoint<
      EndpointName,
      "POST",
      Path,
      Schema.toCodecStringTree<
        ParamsWith<
          {
            readonly id: IdSchema;
          },
          Params
        >
      >,
      ToStringTreeCodec<
        RelationshipWriteQuery<
          Resource<Type, Attributes, Rels, Meta, IdSchema>,
          Name,
          Include,
          Fields
        >
      >,
      Schema.toCodecJson<
        Schema.Struct<{
          readonly data: AsSchema<
            LinkageData<Resource<Type, Attributes, Rels, Meta, IdSchema>, Name>
          >;
        }>
      >,
      ToStringTreeCodec<HeadersWith<Idem, Headers>>,
      ToSuccessCodec<Success>,
      ToJsonCodec<Wires<Errors>>,
      ContentNegotiation | SchemaErrors
    >,
    Idem
  >,
  Atomic,
  {
    op: "add";
    resource: Parameter<Type, Attributes, Rels, Meta, IdSchema>;
    relationship: Name;
  }
>;
// Erased: the overload names the schemas the defaults build.
export function addRelationship(
  resource: Any,
  name: string,
  options?: ErasedRelationshipOptions,
): HttpApiEndpoint.Top {
  return buildAddRelationship(resource, name, options);
}

// `addRelationship` with its type parameters erased, which `resource` builds with too.
function buildAddRelationship(
  resource: Any,
  name: string,
  options?: ErasedRelationshipOptions,
): HttpApiEndpoint.Top {
  const descriptor = descriptorFor(resource, name);
  const target = descriptor.ref();
  const data = Schema.Array(target.identifier);
  const payload = linkagePayload(data);
  const reading = relationshipReading(resource, name, options);
  const success = reading.success;

  return documented(
    corresponding(
      Idempotency.applied(
        endpoint("POST")(
          options?.identifier ?? options?.name ?? `add${capitalize(name)}Relationship`,
          options?.path ?? `/${resource.type}/:id/relationships/${wireMember(resource, name)}`,
          {
            params: withParams({ id: resource.Id }, options),
            ...someMember("query", relationshipWriteQuery(reading, options?.fields)),
            ...someMember("headers", withHeaders(options)),
            payload: asMediaType(payload, options?.payloadMediaType ?? MEDIA_TYPE),
            success: served(options?.success ?? success, profilesOf(options), options?.status),
            error: wires(options?.error ?? options?.errors),
          },
        )
          .annotate(Operation, { _tag: "addRelationship", type: resource.type, relationship: name })
          .middleware(ContentNegotiation)
          .middleware(SchemaErrors),
        options?.idempotency,
      ),
      options,
      { op: "add", resource, relationship: name },
    ),
    `Add to ${relationshipOf(resource, name)}`,
    options?.openApi,
  );
}

// ---------------------------------------------------------------------------
// removeRelationship — DELETE /<type>/:id/relationships/<name> (to-many only)
// ---------------------------------------------------------------------------

/**
 * `DELETE /<type>/:id/relationships/<name>` — remove members from a to-many
 * relationship.
 *
 * Only `many` / `paginated` relationships have this endpoint. The payload is
 * the identifiers to remove; members not present are ignored. Success is a
 * 204 No Content response, unless `success` declares another of the spec's
 * answers ({@link RelationshipWriteOptions}).
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { ApiError, Endpoint, Group, Relationship, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Person = Resource.make("people", {
 *   attributes: { firstName: Schema.NonEmptyString, lastName: Schema.NonEmptyString }
 * })
 * const Tag = Resource.make("tags", { attributes: { name: Schema.NonEmptyString } })
 * const Comment = Resource.make("comments", {
 *   attributes: { body: Schema.NonEmptyString },
 *   relationships: { author: Relationship.one(() => Person) }
 * })
 * const Article = Resource.make("articles", {
 *   attributes: { title: Schema.NonEmptyString, body: Schema.String },
 *   relationships: {
 *     author: Relationship.one(() => Person),
 *     editor: Relationship.optional(() => Person),
 *     tags: Relationship.many(() => Tag),
 *     comments: Relationship.paginated(() => Comment)
 *   }
 * })
 *
 * class ArticleNotFound extends ApiError.make<ArticleNotFound>()("ArticleNotFound", {
 *   status: 404,
 *   fields: { id: Schema.String }
 * }) {}
 *
 * const articles = Group.make(
 *   Article,
 *   // DELETE /articles/:id/relationships/comments → 204 — detach comments
 *   Endpoint.removeRelationship(Article, "comments", {
 *     error: [ArticleNotFound]
 *   })
 * )
 * ```
 *
 * @see {@link https://jsonapi.org/format/1.1/#crud-updating-to-many-relationships}
 * @since 0.1.0
 * @category constructors
 */
export function removeRelationship<
  Type extends string,
  Attributes extends Schema.Struct.Fields,
  Rels extends Relationships,
  Meta extends Schema.Top,
  IdSchema extends Schema.Codec<unknown, string>,
  const Name extends ToManyName<Resource<Type, Attributes, Rels, Meta, IdSchema>>,
  const Errors extends ErrorOption = readonly [],
  const EndpointName extends string = `remove${Capitalize<Name>}Relationship`,
  const Path extends `/${string}` = `/${Type}/:id/relationships/${WireNameOf<Rels[Name], Name>}`,
  Success extends Responses = HttpApiSchema.NoContent,
  const Idem extends Idempotency.Option = false,
  const Params extends Schema.Struct.Fields = NoMembers,
  const Headers extends Schema.Struct.Fields = NoMembers,
  const Atomic extends boolean = true,
>(
  resource: Parameter<Type, Attributes, Rels, Meta, IdSchema>,
  name: Name,
  options?: AtomicOption<Atomic> &
    CommonOptions<EndpointName, Path, Errors, Params, Headers> &
    RelationshipWriteOptions<Success, Idem>,
): Corresponding<
  Idempotency.Applied<
    HttpApiEndpoint.HttpApiEndpoint<
      EndpointName,
      "DELETE",
      Path,
      Schema.toCodecStringTree<
        ParamsWith<
          {
            readonly id: IdSchema;
          },
          Params
        >
      >,
      never,
      Schema.toCodecJson<
        Schema.Struct<{
          readonly data: AsSchema<
            LinkageData<Resource<Type, Attributes, Rels, Meta, IdSchema>, Name>
          >;
        }>
      >,
      ToStringTreeCodec<HeadersWith<Idem, Headers>>,
      ToSuccessCodec<Success>,
      ToJsonCodec<Wires<Errors>>,
      ContentNegotiation | SchemaErrors
    >,
    Idem
  >,
  Atomic,
  {
    op: "remove";
    resource: Parameter<Type, Attributes, Rels, Meta, IdSchema>;
    relationship: Name;
  }
>;
// Erased: the overload names the schemas the defaults build.
export function removeRelationship(
  resource: Any,
  name: string,
  options?: ErasedRelationshipOptions,
): HttpApiEndpoint.Top {
  return buildRemoveRelationship(resource, name, options);
}

// `removeRelationship` with its type parameters erased, which `resource` builds with too.
function buildRemoveRelationship(
  resource: Any,
  name: string,
  options?: ErasedRelationshipOptions,
): HttpApiEndpoint.Top {
  const descriptor = descriptorFor(resource, name);
  const target = descriptor.ref();
  const payload = linkagePayload(Schema.Array(target.identifier));

  return documented(
    corresponding(
      Idempotency.applied(
        endpoint("DELETE")(
          options?.identifier ?? options?.name ?? `remove${capitalize(name)}Relationship`,
          options?.path ?? `/${resource.type}/:id/relationships/${wireMember(resource, name)}`,
          {
            params: withParams({ id: resource.Id }, options),
            ...someMember("headers", withHeaders(options)),
            payload: asMediaType(payload, options?.payloadMediaType ?? MEDIA_TYPE),
            success: noContentSuccess(
              Option.fromUndefinedOr(options?.success),
              profilesOf(options),
              options?.status,
            ),
            error: wires(options?.error ?? options?.errors),
          },
        )
          .annotate(Operation, {
            _tag: "removeRelationship",
            type: resource.type,
            relationship: name,
          })
          .middleware(ContentNegotiation)
          .middleware(SchemaErrors),
        options?.idempotency,
      ),
      options,
      { op: "remove", resource, relationship: name },
    ),
    `Remove from ${relationshipOf(resource, name)}`,
    options?.openApi,
  );
}

// ---------------------------------------------------------------------------
// action / collectionAction — custom operations beside CRUD
// ---------------------------------------------------------------------------

/**
 * The HTTP methods a custom action can be served under.
 *
 * @since 0.24.0
 * @category models
 */
export type ActionMethod = "POST" | "PUT" | "PATCH" | "DELETE";

/**
 * Options of {@link action} and {@link collectionAction}.
 *
 * @since 0.24.0
 * @category models
 */
export interface ActionOptions<
  Method extends ActionMethod,
  Path extends `/${string}`,
  Errors,
  Payload extends Schema.Top,
  Success extends Responses,
  QuerySchema extends Schema.Top,
  Idem extends Idempotency.Option,
  Params extends Schema.Struct.Fields = NoMembers,
  Headers extends Schema.Struct.Fields = NoMembers,
> extends CommonOptions<never, Path, Errors, Params, Headers> {
  /** The HTTP method. Defaults to `"POST"`. */
  readonly method?: Method;
  /**
   * The request body, served under `payloadMediaType`. Defaults to none: a
   * bodyless action such as `POST /articles/1/publish`.
   */
  readonly payload?: Payload;
  /**
   * The media type the payload is registered under. Defaults to
   * `application/vnd.api+json`.
   */
  readonly payloadMediaType?: string;
  /**
   * The success response. Defaults to the resource's `document()` (200).
   * Pass `HttpApiSchema.NoContent` for a 204, any schema (served as
   * `application/vnd.api+json`), or a list of {@link Responses}.
   */
  readonly success?: Success;
  /** The success status of a single `success` schema. */
  readonly status?: number;
  /** The query parameters, as a schema. Defaults to none. */
  readonly query?: QuerySchema;
  /**
   * Declare the `Idempotency-Key` request header and honour it, as
   * {@link create} does. Off by default.
   */
  readonly idempotency?: Idem;
}

// The request body of an action: none, or `payload` under its media type.
const actionPayload = (options?: {
  readonly payload?: Schema.Top;
  readonly payloadMediaType?: string;
}): Option.Option<Schema.Top> =>
  Option.map(Option.fromUndefinedOr(options?.payload), (payload) =>
    asMediaType(payload, options?.payloadMediaType ?? MEDIA_TYPE),
  );

// What `action` and `collectionAction` both build: `target` is where they
// differ, one resource or the whole collection.
const buildAction = (
  resource: DocumentSource,
  name: string,
  target: {
    readonly path: `/${string}`;
    readonly params: { readonly params?: Schema.Top };
    /** The operation's object in its derived summary: "an article". */
    readonly of: string;
  },
  options?: ErasedActionOptions,
): HttpApiEndpoint.Top =>
  documented(
    Idempotency.applied(
      endpoint(options?.method ?? "POST")(name, options?.path ?? target.path, {
        ...target.params,
        ...definedMember("query", options?.query),
        ...someMember("headers", withHeaders(options)),
        ...someMember("payload", actionPayload(options)),
        success: served(
          options?.success ?? resource.document({}),
          profilesOf(options),
          options?.status,
        ),
        error: wires(options?.error ?? options?.errors),
      })
        .middleware(ContentNegotiation)
        .middleware(SchemaErrors),
      options?.idempotency,
    ),
    `${sentence(spaced(name))} ${target.of}`,
    options?.openApi,
  );

/**
 * A custom operation on one resource, beside the CRUD endpoints:
 * `POST /<type>/:id/<name>` by default (`POST /articles/1/publish`), with
 * `params.id` decoded by the resource's `Id`.
 *
 * It carries the conventions the other constructors do: JSON:API media type
 * on the payload and the response, content negotiation and the schema-error
 * middleware, `error` (`ApiError` classes answer with error documents), `idempotency` and
 * `profiles`. The response defaults to the resource's document; pass
 * `success: HttpApiSchema.NoContent` for a 204. {@link collectionAction} is
 * the same for the collection (`POST /<type>/<name>`).
 *
 * @example
 * ```ts
 * import { Effect, Schema } from "effect"
 * import { HttpApi, HttpApiBuilder } from "effect/http-api"
 * import { Endpoint, Group, Handlers, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Article = Resource.make("articles", {
 *   attributes: { title: Schema.String, published: Schema.Boolean }
 * })
 *
 * const Api = HttpApi.make("blog").add(
 *   Group.make(
 *     Article,
 *     Endpoint.get(Article),
 *     // POST /articles/:id/publish → 200 with the published article
 *     Endpoint.action(Article, "publish")
 *   )
 * )
 *
 * const ArticlesLive = HttpApiBuilder.group(Api, "articles", (handlers) =>
 *   handlers
 *     .handle("get", ({ params }) =>
 *       Effect.succeed(
 *         Handlers.data(Article.make({ id: params.id, attributes: { title: "Hi", published: false } }))
 *       )
 *     )
 *     .handle("publish", ({ params }) =>
 *       Effect.succeed(
 *         Handlers.data(Article.make({ id: params.id, attributes: { title: "Hi", published: true } }))
 *       )
 *     )
 * )
 *
 * console.log(typeof ArticlesLive) // object
 * ```
 *
 * @since 0.24.0
 * @category constructors
 */
export function action<
  Type extends string,
  Attributes extends Schema.Struct.Fields,
  Rels extends Relationships,
  Meta extends Schema.Top,
  IdSchema extends Schema.Codec<unknown, string> = Id<Type>,
  const Name extends string = string,
  const Method extends ActionMethod = "POST",
  const Path extends `/${string}` = `/${Type}/:id/${Name}`,
  const Errors extends ErrorOption = readonly [],
  Payload extends Schema.Top = never,
  Success extends Responses = DefaultDocument<Type, Attributes, Rels, Meta, IdSchema, Meta>,
  QuerySchema extends Schema.Top = never,
  const Idem extends Idempotency.Option = false,
  const Params extends Schema.Struct.Fields = NoMembers,
  const Headers extends Schema.Struct.Fields = NoMembers,
>(
  resource: Parameter<Type, Attributes, Rels, Meta, IdSchema>,
  name: Name,
  options?: ActionOptions<
    Method,
    Path,
    Errors,
    Payload,
    Success,
    QuerySchema,
    Idem,
    Params,
    Headers
  >,
): Idempotency.Applied<
  HttpApiEndpoint.HttpApiEndpoint<
    Name,
    Method,
    Path,
    Schema.toCodecStringTree<
      ParamsWith<
        {
          readonly id: IdSchema;
        },
        Params
      >
    >,
    ToStringTreeCodec<QuerySchema>,
    ToPayloadCodec<ToSchema<Payload>>,
    ToStringTreeCodec<HeadersWith<Idem, Headers>>,
    ToSuccessCodec<Success>,
    ToJsonCodec<Wires<Errors>>,
    ContentNegotiation | SchemaErrors
  >,
  Idem
>;
// Erased: the overload names the schemas the defaults build.
export function action(
  resource: DocumentSource,
  name: string,
  options?: ErasedActionOptions,
): HttpApiEndpoint.Top {
  return buildAction(
    resource,
    name,
    {
      path: `/${resource.type}/:id/${name}`,
      params: { params: withParams({ id: resource.Id }, options) },
      of: oneOf(resource),
    },
    options,
  );
}

/**
 * A custom operation on a resource's collection, beside the CRUD endpoints:
 * `POST /<type>/<name>` by default (`POST /articles/import`). Everything else
 * is as {@link action}.
 *
 * @since 0.24.0
 * @category constructors
 */
export function collectionAction<
  Type extends string,
  Attributes extends Schema.Struct.Fields,
  Rels extends Relationships,
  Meta extends Schema.Top,
  IdSchema extends Schema.Codec<unknown, string> = Id<Type>,
  const Name extends string = string,
  const Method extends ActionMethod = "POST",
  const Path extends `/${string}` = `/${Type}/${Name}`,
  const Errors extends ErrorOption = readonly [],
  Payload extends Schema.Top = never,
  Success extends Responses = DefaultDocument<Type, Attributes, Rels, Meta, IdSchema, Meta>,
  QuerySchema extends Schema.Top = never,
  const Idem extends Idempotency.Option = false,
  const Params extends Schema.Struct.Fields = NoMembers,
  const Headers extends Schema.Struct.Fields = NoMembers,
>(
  resource: Parameter<Type, Attributes, Rels, Meta, IdSchema>,
  name: Name,
  options?: ActionOptions<
    Method,
    Path,
    Errors,
    Payload,
    Success,
    QuerySchema,
    Idem,
    Params,
    Headers
  >,
): Idempotency.Applied<
  HttpApiEndpoint.HttpApiEndpoint<
    Name,
    Method,
    Path,
    ToStringTreeCodec<ExtraParams<Params>>,
    ToStringTreeCodec<QuerySchema>,
    ToPayloadCodec<ToSchema<Payload>>,
    ToStringTreeCodec<HeadersWith<Idem, Headers>>,
    ToSuccessCodec<Success>,
    ToJsonCodec<Wires<Errors>>,
    ContentNegotiation | SchemaErrors
  >,
  Idem
>;
// Erased: the overload names the schemas the defaults build.
export function collectionAction(
  resource: DocumentSource,
  name: string,
  options?: ErasedActionOptions,
): HttpApiEndpoint.Top {
  return buildAction(
    resource,
    name,
    {
      path: `/${resource.type}/${name}`,
      params: someMember("params", extraParams(options)),
      of: spaced(resource.type),
    },
    options,
  );
}

// ---------------------------------------------------------------------------
// operations — POST /operations, atomic operations extension
// ---------------------------------------------------------------------------

/**
 * The options {@link operations} and `Group.operations` share: the
 * endpoint's name, path, errors, success response and idempotency.
 *
 * @since 0.27.0
 * @category models
 */
export interface OperationsOptions<
  Name extends string,
  Path extends `/${string}`,
  Errors,
  DocMeta extends Schema.Top,
  Idem extends Idempotency.Option,
  Success extends Responses,
  Params extends Schema.Struct.Fields = NoMembers,
  Headers extends Schema.Struct.Fields = NoMembers,
> extends CommonOptions<Name, Path, Errors, Params, Headers> {
  /** Override the result document's `meta` schema. */
  readonly meta?: DocMeta;
  /**
   * Declare the `Idempotency-Key` request header and honour it. One key
   * covers the **whole** request — the extension's own unit of atomicity —
   * and replays the whole `atomic:results` document.
   *
   * @since 0.15.0
   */
  readonly idempotency?: Idem;
  /**
   * Override the success response. Defaults to the `atomic:results`
   * document (200). Pass `HttpApiSchema.NoContent` for an api whose
   * operations never return data (the extension's 204), or a list of
   * {@link Responses} — the results document and `HttpApiSchema.NoContent`
   * — to answer 204 when no operation returned data. A single schema is
   * served under the atomic media type.
   *
   * @since 0.23.0
   */
  readonly success?: Success;
  /**
   * The success status of a single `success` schema.
   *
   * @since 0.23.0
   */
  readonly status?: number;
  /**
   * The media type the request payload is registered under. Defaults to
   * `application/vnd.api+json`; see {@link create}'s.
   *
   * @since 0.23.0
   */
  readonly payloadMediaType?: string;
}

/**
 * `POST /operations` (path configurable) — the
 * {@link https://jsonapi.org/ext/atomic/ atomic operations extension}: a
 * single request carrying an ordered list of operations — creating, updating
 * and deleting resources or their relationships — that the handler processes
 * atomically.
 *
 * The request payload is an `atomic:operations` document whose operation union
 * spans every operation legal for the given resources (including relationship
 * operations and lid-based refs); success is a 200 `atomic:results` document
 * whose entries correspond to the operations, in order, or what `success`
 * declares (a 204 when no operation returns data).
 *
 * Spec-compliant clients send the JSON:API media type with the
 * `ext="https://jsonapi.org/ext/atomic"` parameter. The endpoint declares the
 * extension as its own ({@link withExtensions}), so the content-negotiation
 * middleware accepts those requests here and nowhere else, with no
 * api-wide `extensions` option.
 *
 * The default request document does not support client-generated ids: an
 * `add` operation carrying a `data.id` is answered with 403 Forbidden,
 * `source.pointer` `/atomic:operations/N/data/id`, and the handler never
 * runs, so no operation is performed (§Client-Generated IDs, which the
 * extension's §Processing Errors applies to an operation). Pass `clientId:
 * "optional"` (or `"required"`) to accept them, decoded with each resource's
 * `Id` schema; answering a duplicate with 409 (`ApiError.DuplicateId`) is
 * then the handler's to do.
 *
 * It accepts every operation of the given resources. For an endpoint that
 * accepts exactly the operations of the api's write endpoints, one per
 * write, use `Group.operations`.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { ApiError, Endpoint, Group, Relationship, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Person = Resource.make("people", {
 *   attributes: { firstName: Schema.NonEmptyString, lastName: Schema.NonEmptyString }
 * })
 * const Tag = Resource.make("tags", { attributes: { name: Schema.NonEmptyString } })
 * const Comment = Resource.make("comments", {
 *   attributes: { body: Schema.NonEmptyString },
 *   relationships: { author: Relationship.one(() => Person) }
 * })
 * const Article = Resource.make("articles", {
 *   attributes: { title: Schema.NonEmptyString, body: Schema.String },
 *   relationships: {
 *     author: Relationship.one(() => Person),
 *     editor: Relationship.optional(() => Person),
 *     tags: Relationship.many(() => Tag),
 *     comments: Relationship.paginated(() => Comment)
 *   }
 * })
 *
 * class OperationFailed extends ApiError.make<OperationFailed>()("OperationFailed", {
 *   status: 422,
 *   fields: { operation: Schema.Int, reason: Schema.String }
 * }) {}
 *
 * const operations = Group.make(
 *   "operations",
 *   // POST /operations with an atomic:operations document
 *   Endpoint.operations([Article, Comment], {
 *     error: [OperationFailed]
 *   })
 * )
 * // payload:  { "atomic:operations": [{ op: "add", data: {...} }, ...] }
 * // success:  { "atomic:results": [{ data: {...} }, ...] }   (200)
 * ```
 *
 * @since 0.1.0
 * @category constructors
 */
export function operations<
  const Resources extends ReadonlyArray<Any>,
  const Errors extends ErrorOption = readonly [],
  const Name extends string = "operations",
  const Path extends `/${string}` = "/operations",
  DocMeta extends Schema.Top = typeof AnyMeta,
  const Idem extends Idempotency.Option = false,
  const ClientId extends false | ClientIdPresence = never,
  Payload extends Schema.Top = Atomic.RequestDocument<Resources[number], ClientId>,
  Success extends Responses = Atomic.ResultDocument<Resources[number], DocMeta>,
  const Params extends Schema.Struct.Fields = NoMembers,
  const Headers extends Schema.Struct.Fields = NoMembers,
>(
  resources: Resources,
  options?: OperationsOptions<Name, Path, Errors, DocMeta, Idem, Success, Params, Headers> & {
    /**
     * Whether an `add` operation accepts a client-generated `data.id`,
     * decoded with its resource's `Id` schema: `"optional"`, `"required"`, or
     * `false`, which answers one with 403 Forbidden at
     * `/atomic:operations/N/data/id`. Defaults to each resource's own
     * `clientId` (`Resource.make`'s option); when given, it applies to every
     * resource. A duplicate id is the handler's to answer, with
     * `ApiError.DuplicateId`. Ignored when `payload` is given.
     *
     * @since 0.25.0
     */
    readonly clientId?: ClientId;
    /**
     * Override the request payload schema. Defaults to
     * `Atomic.RequestDocument(resources)`, whose `add` operations refuse a
     * client-generated `data.id` with 403; pass a request document of your
     * own — one whose `add` declares an `id`, say — to accept what it
     * declares.
     *
     * @since 0.18.0
     */
    readonly payload?: Payload;
  },
): Idempotency.Applied<
  HttpApiEndpoint.HttpApiEndpoint<
    Name,
    "POST",
    Path,
    ToStringTreeCodec<ExtraParams<Params>>,
    never,
    ToPayloadCodec<ToSchema<Payload["Rebuild"]>>,
    ToStringTreeCodec<HeadersWith<Idem, Headers>>,
    ToSuccessCodec<Success>,
    ToJsonCodec<Wires<Errors>>,
    ContentNegotiation | SchemaErrors
  >,
  Idem
>;
// Erased: the overload names the schemas the defaults build.
export function operations(
  resources: ReadonlyArray<Any>,
  options?: ErasedOperationsOptions,
): HttpApiEndpoint.Top {
  return documented(
    Idempotency.applied(
      endpoint("POST")(identifierOr("operations", options), options?.path ?? "/operations", {
        ...someMember("params", extraParams(options)),
        ...someMember("headers", withHeaders(options)),
        payload: asMediaType(
          options?.payload ??
            Atomic.RequestDocument(resources, {
              ...definedMember("clientId", options?.clientId),
            }),
          options?.payloadMediaType ?? MEDIA_TYPE,
        ),
        success: served(
          options?.success ??
            Atomic.ResultDocument(resources, definedMember("meta", options?.meta)),
          [],
          options?.status,
          (schema, _profiles, status) => asJsonApiAtomic(schema, status),
        ),
        error: wires(options?.error ?? options?.errors),
      })
        .annotate(EndpointExtensions, [Atomic.EXTENSION_URI])
        .middleware(ContentNegotiation)
        .middleware(SchemaErrors),
      options?.idempotency,
    ),
    "Apply atomic operations",
    options?.openApi,
  );
}

/**
 * Declares JSON:API extensions an endpoint supports on top of the api-wide
 * ones (`JsonApiConfig`'s / `Middleware.layerWith`'s `extensions`): the
 * content-negotiation middleware accepts a `Content-Type` or `Accept` naming
 * them on this endpoint alone, and answers 415 / 406 elsewhere.
 * {@link operations} declares the atomic extension this way. Repeated calls
 * replace the endpoint's list.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Endpoint, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Article = Resource.make("articles", { attributes: { title: Schema.String } })
 *
 * // an extension of the api's own, served by `POST /articles` only
 * const create = Endpoint.withExtensions(Endpoint.create(Article), ["https://example.com/ext/bulk"])
 * console.log(create.path)
 * // → /articles
 * ```
 *
 * @since 0.25.0
 * @category combinators
 */
export const withExtensions: {
  /**
   * Data-last, for `pipe`: `endpoint.pipe(Endpoint.withExtensions([uri]))`.
   *
   * @since 0.27.0
   */
  (extensions: ReadonlyArray<string>): <E extends HttpApiEndpoint.Top>(endpoint: E) => E;
  <E extends HttpApiEndpoint.Top>(endpoint: E, extensions: ReadonlyArray<string>): E;
} = dual(
  2,
  (endpoint: HttpApiEndpoint.Top, extensions: ReadonlyArray<string>): HttpApiEndpoint.Top =>
    endpoint.annotate(EndpointExtensions, extensions),
);

// ---------------------------------------------------------------------------
// resource — generate an entire endpoint set from a resource definition
// ---------------------------------------------------------------------------

/**
 * The CRUD operation names {@link resource} can emit.
 *
 * @since 0.1.0
 * @category models
 */
export type CrudOperation = "get" | "list" | "create" | "update" | "delete";

/**
 * A `meta` option for a generated document: a `Schema` (overriding the meta
 * schema) or a function that builds one from the resource's base meta schema
 * (extending rather than replacing it).
 *
 * @since 0.1.0
 * @category models
 */
export type MetaOption<Meta extends Schema.Top> = Schema.Top | ((base: Meta) => Schema.Top);

/**
 * Per-endpoint configuration for the read-one (`get`) endpoint.
 *
 * @since 0.1.0
 * @category models
 */
export interface GetConfig<Meta extends Schema.Top, Res extends Any = Any> {
  /** The endpoint's identifier within its group (since 0.27.0). */
  readonly identifier?: string;
  /** @deprecated Use `identifier`. */
  readonly name?: string;
  readonly path?: `/${string}`;
  readonly error?: ErrorOption;
  /** @deprecated Use `error`. */
  readonly errors?: ErrorOption;
  /** The operation's OpenAPI text, as the constructors' `openApi` option (since 0.34.0). */
  readonly openApi?: OpenApiOptions;
  /** Path parameters beyond `:id`, for a custom `path` (since 0.27.0). */
  readonly params?: Schema.Struct.Fields;
  /** Request headers the endpoint decodes (since 0.27.0). */
  readonly headers?: Schema.Struct.Fields;
  /**
   * Declare conditional reads, as {@link get}'s `conditional` option.
   *
   * @since 0.33.0
   */
  readonly conditional?: boolean;
  /**
   * Enable `?include=`. `true` legalises the resource's whole relationship
   * graph to a depth of 2; a `Query.IncludeOptions` object constrains that to
   * an explicit `paths` allow-list and/or a `depth` bound; an
   * `Include.Surface` legalises exactly a declared surface and derives the
   * matching `included` union for this endpoint's document.
   */
  readonly include?: Query.IncludeOption<Res>;
  readonly fields?: boolean;
  /**
   * Enable `?withCount=`, as {@link get} and {@link list} take it. Per
   * endpoint only: {@link resource} has no top-level default for it.
   *
   * @since 0.34.0
   */
  readonly withCount?: Query.WithCountOption<Res>;
  readonly meta?: MetaOption<Meta>;
  /**
   * Override the whole query schema. Defaults to the `Query.schema`
   * composition of `include` / `fields`; pass any schema for a read contract of
   * your own. `ListConfig` documents the collection counterpart.
   *
   * @since 0.11.0
   */
  readonly query?: Schema.Top;
  /**
   * Override the success document schema. Defaults to the resource's
   * `document()` (which `meta` then tunes); pass a wire variant of the
   * resource, or any schema of your own.
   *
   * @since 0.10.0
   */
  readonly success?: Schema.Top;
}

/**
 * Per-endpoint configuration for the collection (`list`) endpoint.
 *
 * @since 0.1.0
 * @category models
 */
export interface ListConfig<Res extends Any, Meta extends Schema.Top> extends GetConfig<Meta, Res> {
  readonly sort?: boolean | ReadonlyArray<SortKeys<Res>>;
  readonly page?: PageOption;
  /** `true` for the filter grammar over the resource's declaration, or a per-key field map. */
  readonly filter?: Query.FilterOption;
  /**
   * Override the whole query schema. Defaults to the `Query.schema`
   * composition of `include` / `fields` / `sort` / `page` / `filter`; pass any
   * schema for a list contract of your own.
   */
  readonly query?: Schema.Top;
  /**
   * Override the success document schema. Defaults to the resource's
   * `collection()` (which `meta` then tunes); pass a collection document over a
   * wire variant of the resource, or any schema of your own.
   *
   * @since 0.10.0
   */
  readonly success?: Schema.Top;
}

/**
 * Per-endpoint configuration for the `create` / `update` endpoints.
 *
 * @since 0.1.0
 * @category models
 */
export interface WriteConfig<Meta extends Schema.Top, Res extends Any = Any> extends AtomicOption {
  /** The endpoint's identifier within its group (since 0.27.0). */
  readonly identifier?: string;
  /** @deprecated Use `identifier`. */
  readonly name?: string;
  readonly path?: `/${string}`;
  readonly error?: ErrorOption;
  /** @deprecated Use `error`. */
  readonly errors?: ErrorOption;
  /** The operation's OpenAPI text, as the constructors' `openApi` option (since 0.34.0). */
  readonly openApi?: OpenApiOptions;
  /** Path parameters beyond `:id`, for a custom `path` (since 0.27.0). */
  readonly params?: Schema.Struct.Fields;
  /** Request headers the endpoint decodes (since 0.27.0). */
  readonly headers?: Schema.Struct.Fields;
  readonly meta?: MetaOption<Meta>;
  /**
   * Enable `?include=` on this write's response, as {@link create} and
   * {@link update} take it. Off by default; the top-level `include` applies
   * to `get` and `list` only.
   *
   * @since 0.23.0
   */
  readonly include?: Query.IncludeOption<Res>;
  /**
   * Enable `?fields[TYPE]=` on this write's response, as {@link create} and
   * {@link update} take it. Off by default; the top-level `fields` applies
   * to `get` and `list` only.
   *
   * @since 0.23.0
   */
  readonly fields?: boolean;
  /**
   * Override the request payload schema. Defaults to the resource's
   * `createPayload` / `updatePayload` (the JSON:API envelope); pass the
   * resource's flat `createInput` / `updateInput`, or any schema of your own.
   */
  readonly payload?: Schema.Top;
  /**
   * The media type the request payload is registered under, which the router
   * matches a request's `Content-Type` against. Defaults to
   * `application/vnd.api+json`; pass `"application/json"` for a host that
   * negotiates §6 upstream and relabels dispatched writes.
   *
   * @since 0.11.0
   */
  readonly payloadMediaType?: string;
  /**
   * Override the success document schema. Defaults to the resource's
   * `document()` (which `meta` then tunes); pass a wire variant of the
   * resource, or any schema of your own.
   *
   * @since 0.10.0
   */
  readonly success?: Schema.Top;
  /**
   * The success status. Defaults to 201 for `create` (the spec's
   * recommendation) and 200 for `update`, whether or not `success` is given.
   *
   * @since 0.11.0
   */
  readonly status?: number;
  /**
   * Declare the `Idempotency-Key` request header on this endpoint and honour
   * it: `true` to accept a key, `"required"` to insist on one.
   *
   * @since 0.15.0
   */
  readonly idempotency?: Idempotency.Option;
}

/**
 * Per-endpoint configuration for `update`, including write preconditions.
 *
 * @since 0.33.0
 * @category models
 */
export interface UpdateConfig<Meta extends Schema.Top, Res extends Any = Any> extends WriteConfig<
  Meta,
  Res
> {
  /**
   * Declare `If-Match` preconditions, as {@link update} takes.
   *
   * @since 0.33.0
   */
  readonly preconditions?: PreconditionOption;
}

/**
 * Per-endpoint configuration for the `create` endpoint: {@link WriteConfig}
 * and the client-generated id policy.
 *
 * @since 0.25.0
 * @category models
 */
export interface CreateConfig<Meta extends Schema.Top, Res extends Any = Any> extends WriteConfig<
  Meta,
  Res
> {
  /**
   * Accept a client-generated `data.id`, as {@link create}'s `clientId`
   * does: `"optional"` or `"required"`. Defaults to `false`, which answers
   * a `data.id` with 403. Ignored when `payload` is given.
   */
  readonly clientId?: false | ClientIdPresence;
}

/**
 * Per-endpoint configuration for the `delete` endpoint.
 *
 * @since 0.1.0
 * @category models
 */
export interface DeleteConfig extends AtomicOption {
  /** The endpoint's identifier within its group (since 0.27.0). */
  readonly identifier?: string;
  /** @deprecated Use `identifier`. */
  readonly name?: string;
  readonly path?: `/${string}`;
  readonly error?: ErrorOption;
  /** @deprecated Use `error`. */
  readonly errors?: ErrorOption;
  /** The operation's OpenAPI text, as the constructors' `openApi` option (since 0.34.0). */
  readonly openApi?: OpenApiOptions;
  /** Path parameters beyond `:id`, for a custom `path` (since 0.27.0). */
  readonly params?: Schema.Struct.Fields;
  /** Request headers the endpoint decodes (since 0.27.0). */
  readonly headers?: Schema.Struct.Fields;
  /**
   * Declare `If-Match` preconditions, as {@link deleteEndpoint} takes.
   *
   * @since 0.33.0
   */
  readonly preconditions?: PreconditionOption;
  /**
   * Override the success response schema. Defaults to `HttpApiSchema.NoContent`
   * (204, empty body); pass the resource's `document()` for a soft delete that
   * answers with the tombstone resource, or any schema of your own.
   */
  readonly success?: Schema.Top;
  /**
   * The success status. Defaults to 204 for the no-content default, 200 for a
   * `success` override.
   */
  readonly status?: number;
  /**
   * Declare the `Idempotency-Key` request header on this endpoint and honour
   * it: `true` to accept a key, `"required"` to insist on one.
   *
   * @since 0.15.0
   */
  readonly idempotency?: Idempotency.Option;
}

/**
 * The `endpoints` option: an object keyed by CRUD operation. Each value is
 * `true` (emit with the top-level defaults), `false` (omit), or an object
 * configuring that endpoint (overriding the top-level defaults). Operations
 * not mentioned are emitted with the defaults.
 *
 * @since 0.1.0
 * @category models
 */
export interface EndpointsOption<Res extends Any, Meta extends Schema.Top> {
  readonly get?: boolean | GetConfig<Meta, Res>;
  readonly list?: boolean | ListConfig<Res, Meta>;
  readonly create?: boolean | CreateConfig<Meta, Res>;
  readonly update?: boolean | UpdateConfig<Meta, Res>;
  readonly delete?: boolean | DeleteConfig;
}

/**
 * Per-relationship configuration for a relationship's generated endpoints.
 *
 * `include`, `fields` and `sort` configure the `related` endpoint, whose
 * paths are its target's; `relationshipInclude` and `relationshipFields`
 * configure the `getRelationship` endpoint, whose paths are the parent's
 * rooted at the relationship (see {@link getRelationship}), overriding
 * {@link ResourceOptions}' options of the same names.
 *
 * @since 0.1.0 (`relationshipInclude` and `relationshipFields` since 0.18.0)
 * @category models
 */
export interface RelationshipConfig<Res extends Any = Any, Name extends string = string> {
  readonly error?: ErrorOption;
  /** @deprecated Use `error`. */
  readonly errors?: ErrorOption;
  /**
   * The OpenAPI text of the generated `related` and `getRelationship`
   * operations; the writes take theirs in `update`, `add` and `remove`.
   *
   * @since 0.34.0
   */
  readonly openApi?: {
    readonly related?: OpenApiOptions;
    readonly getRelationship?: OpenApiOptions;
  };
  /**
   * The generated `updateRelationship` endpoint's options, as
   * {@link updateRelationship} takes them: its response (`success`,
   * `status`), `payloadMediaType`, `idempotency`, and `include` / `fields`
   * on the linkage it answers with.
   *
   * @since 0.25.0
   */
  readonly update?: RelationshipWriteConfig<Res, Name>;
  /**
   * The generated `addRelationship` endpoint's options (to-many
   * relationships only), as {@link addRelationship} takes them.
   *
   * @since 0.25.0
   */
  readonly add?: RelationshipWriteConfig<Res, Name>;
  /**
   * The generated `removeRelationship` endpoint's options (to-many
   * relationships only), as {@link removeRelationship} takes them.
   *
   * @since 0.25.0
   */
  readonly remove?: RelationshipWriteOptions<Responses, Idempotency.Option> & AtomicOption;
  readonly include?: boolean;
  readonly fields?: boolean;
  readonly sort?: boolean;
  readonly page?: PageOption;
  /**
   * The `include` option of this relationship's generated `getRelationship`
   * endpoint ({@link RelationshipIncludeOption}): `true`, a `{ paths }` /
   * `{ depth }` constraint, or a declared `Include.Surface` over the parent
   * rooted at the relationship. Overrides the top-level
   * `relationshipInclude`; `false` turns it off here.
   *
   * @since 0.18.0
   */
  readonly relationshipInclude?: RelationshipIncludeOption<Res, Name>;
  /**
   * The `fields` option of this relationship's generated `getRelationship`
   * endpoint: `true` declares `?fields[TYPE]=` for every type its include
   * paths reach and makes those `included` members partial. Overrides the
   * top-level `relationshipFields`; `false` turns it off here. Without
   * `relationshipInclude` nothing is included, so it declares no fieldset.
   *
   * @since 0.18.0
   */
  readonly relationshipFields?: boolean;
}

/**
 * The options of a generated linkage-answering relationship write
 * (`updateRelationship`, `addRelationship`) under
 * {@link RelationshipConfig}'s `update` and `add`.
 *
 * @since 0.25.0
 * @category models
 */
export interface RelationshipWriteConfig<Res extends Any = Any, Name extends string = string>
  extends
    AtomicOption,
    RelationshipWriteOptions<Responses, Idempotency.Option>,
    RelationshipWriteReadOptions<RelationshipIncludeOption<Res, Name>, boolean> {}

/**
 * The resource-wide `relationshipInclude` option of {@link resource}: the
 * `include` option every generated `getRelationship` endpoint takes unless
 * its relationship's {@link RelationshipConfig} overrides it. `false` (the
 * default) leaves compound relationship documents off; `true` or a
 * `{ depth }` bound turns them on, each relationship's paths being the
 * parent's rooted at it. An explicit `paths` allow-list or a declared surface
 * names one relationship's paths, so it is per-relationship only.
 *
 * On a `paginated` relationship's endpoint it legalises that relationship's
 * name and the paths rooted at it, as on a `many` (see {@link getRelationship}).
 *
 * @since 0.18.0
 * @category models
 */
export type ResourceRelationshipIncludeOption =
  | boolean
  | { readonly depth?: IncludeDepth; readonly paths?: never };

/**
 * The `relationships` option: `true` (all relationships, the default) or
 * `false` (none) as a shorthand, or an object keyed by relationship name —
 * each `false` to exclude that relationship, or an object to configure its
 * endpoints. Relationships not mentioned are emitted with the top-level
 * defaults.
 *
 * @since 0.1.0
 * @category models
 */
export type RelationshipsOption<Res extends Any> =
  | boolean
  | { readonly [K in RelationshipName<Res>]?: boolean | RelationshipConfig<Res, K> };

// --- extraction helpers (config objects are captured via `const`) ----------

// The captured config object for CRUD op `Op` (or the empty
// `NoMembers` when absent / boolean).
type ConfigObject<E, Op extends string> = E extends undefined
  ? NoMembers
  : Op extends keyof E
    ? NonNullable<E[Op]> extends infer V
      ? V extends boolean
        ? NoMembers
        : V
      : NoMembers
    : NoMembers;

// Field `K` of config object `C`, else fallback `F`.
type FieldOr<C, K extends string, F> = K extends keyof C ? Exclude<C[K], undefined> : F;

// A config's identifier: its `identifier`, else its deprecated `name`, else `F`.
type IdentifierOf<C, F> = FieldOr<C, "identifier", FieldOr<C, "name", F>>;

// A config's errors: its `error`, else its deprecated `errors`, else `F`.
type ErrorsOf<C, F> = FieldOr<C, "error", FieldOr<C, "errors", F>>;

// Whether CRUD op `Op` is emitted: absent → emit; `false` → omit; else emit.
type EmitOp<E, Op extends string> = E extends undefined
  ? true
  : Op extends keyof E
    ? NonNullable<E[Op]> extends false
      ? false
      : true
    : true;

// The captured config object for relationship `K` (or `NoMembers`).
type RelConfigObject<RO, K extends string> = RO extends boolean
  ? NoMembers
  : RO extends undefined
    ? NoMembers
    : K extends keyof RO
      ? NonNullable<RO[K]> extends infer V
        ? V extends boolean
          ? NoMembers
          : V
        : NoMembers
      : NoMembers;

// Whether relationship `K` is emitted.
type EmitRel<RO, K extends string> = RO extends false
  ? false
  : RO extends true
    ? true
    : RO extends undefined
      ? true
      : K extends keyof RO
        ? NonNullable<RO[K]> extends false
          ? false
          : true
        : true;

// Resolve a meta option (schema or function) to its effective schema type.
type ResolveMeta<M, Meta extends Schema.Top> = [M] extends [(...args: never) => infer Ret]
  ? Ret extends Schema.Top
    ? Ret
    : Meta
  : M extends Schema.Top
    ? M
    : Meta;

type EffMeta<C, GMeta, Meta extends Schema.Top> = ResolveMeta<FieldOr<C, "meta", GMeta>, Meta>;

// The effective write payload of a `create` / `update` config: the captured
// `payload` override, else the resource's enveloped default.
type EffPayload<C, Default extends Schema.Top> =
  FieldOr<C, "payload", Default> extends infer Pay
    ? Pay extends Schema.Top
      ? Pay
      : Default
    : Default;

// The effective `clientId` option of a `create` config: the captured value,
// else `false`.
type EffClientId<C, ResClientId extends false | ClientIdPresence> =
  FieldOr<C, "clientId", ResClientId> extends false | ClientIdPresence
    ? FieldOr<C, "clientId", ResClientId>
    : ResClientId;

// The effective `idempotency` option of a write config: the captured
// per-endpoint value, else the top-level default.
type EffIdem<C, GIdem extends Idempotency.Option> =
  FieldOr<C, "idempotency", GIdem> extends Idempotency.Option
    ? FieldOr<C, "idempotency", GIdem>
    : GIdem;

type EffConditional<C> =
  FieldOr<C, "conditional", false> extends boolean ? FieldOr<C, "conditional", false> : false;

type EffPreconditions<C> =
  FieldOr<C, "preconditions", false> extends PreconditionOption
    ? FieldOr<C, "preconditions", false>
    : false;

// The effective success response of an endpoint config: the captured `success`
// override, else that endpoint's default response — the resource's document /
// collection for the primary-data endpoints, the 204 no-content for `delete`.
type EffSuccess<C, Default extends Schema.Top> =
  FieldOr<C, "success", Default> extends infer S ? (S extends Schema.Top ? S : Default) : Default;

// The effective query schema of a `list` config: the captured `query`
// override, else the `Query.schema` composition of its feature options.
type EffQuery<C, Default extends Schema.Top> =
  FieldOr<C, "query", Default> extends infer Q ? (Q extends Schema.Top ? Q : Default) : Default;

// Whether `sort` is enabled at all: `false` only when explicitly disabled.
type EnabledSort<Sort> = [Sort] extends [false] ? false : true;

// Whether `include` is enabled at all. A `Query.IncludeOptions` object
// constrains the *resource's own* paths, which a relationship endpoint — whose
// graph is its target's — can't reuse; it only learns that the parameter is on.
type EnabledInclude<Include> = [Include] extends [false] ? false : true;

// The effective query feature options of a `get` / `list` config: the captured
// override, else the top-level default. Named (rather than inlined at each use
// site) because `list` needs them twice — once as its own options, once to
// reconstruct the query schema they compose by default.
type ListInclude<C, Res extends Any, GInclude extends Query.IncludeOption<Res>> =
  FieldOr<C, "include", GInclude> extends Query.IncludeOption<Res>
    ? FieldOr<C, "include", GInclude>
    : GInclude;
type ListFields<C, GFields extends boolean> =
  FieldOr<C, "fields", GFields> extends boolean ? FieldOr<C, "fields", GFields> : GFields;
type EffCount<C, Res extends Any> =
  FieldOr<C, "withCount", false> extends Query.WithCountOption<Res>
    ? FieldOr<C, "withCount", false>
    : false;
type ListSort<C, Res extends Any, GSort extends boolean | ReadonlyArray<SortKeys<Res>>> =
  FieldOr<C, "sort", GSort> extends boolean | ReadonlyArray<SortKeys<Res>>
    ? FieldOr<C, "sort", GSort>
    : GSort;
type ListPage<C, GPage extends PageOption> =
  FieldOr<C, "page", GPage> extends PageOption ? FieldOr<C, "page", GPage> : GPage;
type ListFilter<C, GFilter extends Query.FilterOption> =
  FieldOr<C, "filter", GFilter> extends Query.FilterOption
    ? FieldOr<C, "filter", GFilter>
    : GFilter;

// A config's `params` / `headers` fields, else the resource-wide ones.
type EffFields<C, K extends "params" | "headers", G extends Schema.Struct.Fields> =
  FieldOr<C, K, G> extends Schema.Struct.Fields ? FieldOr<C, K, G> : G;

// --- the effective generated endpoint types --------------------------------

type GeneratedGet<
  Type extends string,
  Attributes extends Schema.Struct.Fields,
  Rels extends Relationships,
  Meta extends Schema.Top,
  IdSchema extends Schema.Codec<unknown, string>,
  E,
  GErrors extends ErrorOption,
  GInclude extends Query.IncludeOption<Resource<Type, Attributes, Rels, Meta, IdSchema>>,
  GFields extends boolean,
  GMeta,
  GParams extends Schema.Struct.Fields,
  GHeaders extends Schema.Struct.Fields,
  C = ConfigObject<E, "get">,
> =
  EmitOp<E, "get"> extends true
    ? ReturnType<
        typeof get<
          Type,
          Attributes,
          Rels,
          Meta,
          IdSchema,
          ErrorsOf<C, GErrors> extends ErrorOption ? ErrorsOf<C, GErrors> : GErrors,
          IdentifierOf<C, "get"> extends string ? IdentifierOf<C, "get"> : "get",
          FieldOr<C, "path", `/${Type}/:id`> extends `/${string}`
            ? FieldOr<C, "path", `/${Type}/:id`>
            : `/${Type}/:id`,
          ListInclude<C, Resource<Type, Attributes, Rels, Meta, IdSchema>, GInclude>,
          ListFields<C, GFields>,
          EffCount<C, Resource<Type, Attributes, Rels, Meta, IdSchema>>,
          EffMeta<C, GMeta, Meta>,
          EffQuery<
            C,
            DefaultGetQuery<
              Type,
              Attributes,
              Rels,
              Meta,
              IdSchema,
              ListInclude<C, Resource<Type, Attributes, Rels, Meta, IdSchema>, GInclude>,
              ListFields<C, GFields>,
              EffCount<C, Resource<Type, Attributes, Rels, Meta, IdSchema>>
            >
          >,
          EffSuccess<
            C,
            DefaultDocument<
              Type,
              Attributes,
              Rels,
              Meta,
              IdSchema,
              EffMeta<C, GMeta, Meta>,
              ListInclude<C, Resource<Type, Attributes, Rels, Meta, IdSchema>, GInclude>,
              ListFields<C, GFields>
            >
          >,
          EffFields<C, "params", GParams>,
          EffFields<C, "headers", GHeaders>,
          EffConditional<C>
        >
      >
    : never;

type GeneratedList<
  Type extends string,
  Attributes extends Schema.Struct.Fields,
  Rels extends Relationships,
  Meta extends Schema.Top,
  IdSchema extends Schema.Codec<unknown, string>,
  E,
  GErrors extends ErrorOption,
  GInclude extends Query.IncludeOption<Resource<Type, Attributes, Rels, Meta, IdSchema>>,
  GFields extends boolean,
  GSort extends boolean | ReadonlyArray<SortKeys<Resource<Type, Attributes, Rels, Meta, IdSchema>>>,
  GPage extends PageOption,
  GFilter extends Query.FilterOption,
  GMeta,
  GParams extends Schema.Struct.Fields,
  GHeaders extends Schema.Struct.Fields,
  C = ConfigObject<E, "list">,
> =
  EmitOp<E, "list"> extends true
    ? ReturnType<
        typeof list<
          Type,
          Attributes,
          Rels,
          Meta,
          IdSchema,
          ErrorsOf<C, GErrors> extends ErrorOption ? ErrorsOf<C, GErrors> : GErrors,
          IdentifierOf<C, "list"> extends string ? IdentifierOf<C, "list"> : "list",
          FieldOr<C, "path", `/${Type}`> extends `/${string}`
            ? FieldOr<C, "path", `/${Type}`>
            : `/${Type}`,
          ListInclude<C, Resource<Type, Attributes, Rels, Meta, IdSchema>, GInclude>,
          ListFields<C, GFields>,
          ListSort<C, Resource<Type, Attributes, Rels, Meta, IdSchema>, GSort>,
          ListPage<C, GPage>,
          ListFilter<C, GFilter>,
          EffCount<C, Resource<Type, Attributes, Rels, Meta, IdSchema>>,
          EffMeta<C, GMeta, Meta>,
          EffQuery<
            C,
            DefaultListQuery<
              Type,
              Attributes,
              Rels,
              Meta,
              IdSchema,
              ListInclude<C, Resource<Type, Attributes, Rels, Meta, IdSchema>, GInclude>,
              ListFields<C, GFields>,
              ListSort<C, Resource<Type, Attributes, Rels, Meta, IdSchema>, GSort>,
              ListPage<C, GPage>,
              ListFilter<C, GFilter>,
              EffCount<C, Resource<Type, Attributes, Rels, Meta, IdSchema>>
            >
          >,
          EffSuccess<
            C,
            DefaultCollection<
              Type,
              Attributes,
              Rels,
              Meta,
              IdSchema,
              EffMeta<C, GMeta, Meta>,
              ListInclude<C, Resource<Type, Attributes, Rels, Meta, IdSchema>, GInclude>,
              ListFields<C, GFields>
            >
          >,
          EffFields<C, "params", GParams>,
          EffFields<C, "headers", GHeaders>
        >
      >
    : never;

type GeneratedCreate<
  Type extends string,
  Attributes extends Schema.Struct.Fields,
  Rels extends Relationships,
  Meta extends Schema.Top,
  IdSchema extends Schema.Codec<unknown, string>,
  E,
  GErrors extends ErrorOption,
  GMeta,
  GIdem extends Idempotency.Option,
  GParams extends Schema.Struct.Fields,
  GHeaders extends Schema.Struct.Fields,
  ResClientId extends false | ClientIdPresence,
  C = ConfigObject<E, "create">,
> =
  EmitOp<E, "create"> extends true
    ? ReturnType<
        typeof create<
          Type,
          Attributes,
          Rels,
          Meta,
          IdSchema,
          ResClientId,
          ErrorsOf<C, GErrors> extends ErrorOption ? ErrorsOf<C, GErrors> : GErrors,
          IdentifierOf<C, "create"> extends string ? IdentifierOf<C, "create"> : "create",
          FieldOr<C, "path", `/${Type}`> extends `/${string}`
            ? FieldOr<C, "path", `/${Type}`>
            : `/${Type}`,
          ListInclude<C, Resource<Type, Attributes, Rels, Meta, IdSchema>, false>,
          ListFields<C, false>,
          DefaultWriteQuery<
            Type,
            Attributes,
            Rels,
            Meta,
            IdSchema,
            ListInclude<C, Resource<Type, Attributes, Rels, Meta, IdSchema>, false>,
            ListFields<C, false>
          >,
          EffMeta<C, GMeta, Meta>,
          EffClientId<C, ResClientId>,
          EffPayload<
            C,
            DefaultCreatePayload<
              Type,
              Attributes,
              Rels,
              IdSchema,
              EffClientId<C, ResClientId>,
              Meta
            >
          >,
          EffSuccess<
            C,
            DefaultDocument<
              Type,
              Attributes,
              Rels,
              Meta,
              IdSchema,
              EffMeta<C, GMeta, Meta>,
              ListInclude<C, Resource<Type, Attributes, Rels, Meta, IdSchema>, false>,
              ListFields<C, false>
            >
          >,
          EffIdem<C, GIdem>,
          EffFields<C, "params", GParams>,
          EffFields<C, "headers", GHeaders>,
          EffAtomic<C>
        >
      >
    : never;

type GeneratedUpdate<
  Type extends string,
  Attributes extends Schema.Struct.Fields,
  Rels extends Relationships,
  Meta extends Schema.Top,
  IdSchema extends Schema.Codec<unknown, string>,
  E,
  GErrors extends ErrorOption,
  GMeta,
  GIdem extends Idempotency.Option,
  GParams extends Schema.Struct.Fields,
  GHeaders extends Schema.Struct.Fields,
  C = ConfigObject<E, "update">,
> =
  EmitOp<E, "update"> extends true
    ? ReturnType<
        typeof update<
          Type,
          Attributes,
          Rels,
          Meta,
          IdSchema,
          ErrorsOf<C, GErrors> extends ErrorOption ? ErrorsOf<C, GErrors> : GErrors,
          IdentifierOf<C, "update"> extends string ? IdentifierOf<C, "update"> : "update",
          FieldOr<C, "path", `/${Type}/:id`> extends `/${string}`
            ? FieldOr<C, "path", `/${Type}/:id`>
            : `/${Type}/:id`,
          ListInclude<C, Resource<Type, Attributes, Rels, Meta, IdSchema>, false>,
          ListFields<C, false>,
          DefaultWriteQuery<
            Type,
            Attributes,
            Rels,
            Meta,
            IdSchema,
            ListInclude<C, Resource<Type, Attributes, Rels, Meta, IdSchema>, false>,
            ListFields<C, false>
          >,
          EffMeta<C, GMeta, Meta>,
          EffPayload<C, Resource<Type, Attributes, Rels, Meta, IdSchema>["updatePayload"]>,
          EffSuccess<
            C,
            DefaultDocument<
              Type,
              Attributes,
              Rels,
              Meta,
              IdSchema,
              EffMeta<C, GMeta, Meta>,
              ListInclude<C, Resource<Type, Attributes, Rels, Meta, IdSchema>, false>,
              ListFields<C, false>
            >
          >,
          EffIdem<C, GIdem>,
          EffFields<C, "params", GParams>,
          EffFields<C, "headers", GHeaders>,
          EffAtomic<C>,
          EffPreconditions<C>
        >
      >
    : never;

type GeneratedDelete<
  Type extends string,
  Attributes extends Schema.Struct.Fields,
  Rels extends Relationships,
  Meta extends Schema.Top,
  IdSchema extends Schema.Codec<unknown, string>,
  E,
  GErrors extends ErrorOption,
  GIdem extends Idempotency.Option,
  GParams extends Schema.Struct.Fields,
  GHeaders extends Schema.Struct.Fields,
  C = ConfigObject<E, "delete">,
> =
  EmitOp<E, "delete"> extends true
    ? ReturnType<
        typeof deleteEndpoint<
          Type,
          Attributes,
          Rels,
          Meta,
          IdSchema,
          ErrorsOf<C, GErrors> extends ErrorOption ? ErrorsOf<C, GErrors> : GErrors,
          IdentifierOf<C, "delete"> extends string ? IdentifierOf<C, "delete"> : "delete",
          FieldOr<C, "path", `/${Type}/:id`> extends `/${string}`
            ? FieldOr<C, "path", `/${Type}/:id`>
            : `/${Type}/:id`,
          EffSuccess<C, HttpApiSchema.NoContent>,
          EffIdem<C, GIdem>,
          EffFields<C, "params", GParams>,
          EffFields<C, "headers", GHeaders>,
          EffAtomic<C>,
          EffPreconditions<C>
        >
      >
    : never;

// per-relationship effective option helpers
type RelErrors<RC, GErrors extends ErrorOption> =
  ErrorsOf<RC, GErrors> extends ErrorOption ? ErrorsOf<RC, GErrors> : GErrors;
type RelInclude<RC, GInclude extends boolean> =
  FieldOr<RC, "include", GInclude> extends boolean ? FieldOr<RC, "include", GInclude> : GInclude;
type RelFields<RC, GFields extends boolean> =
  FieldOr<RC, "fields", GFields> extends boolean ? FieldOr<RC, "fields", GFields> : GFields;
// The `include` option a generated `getRelationship` over `Res`'s relationship
// `K` takes: the relationship's own `relationshipInclude`, else the top-level
// one.
type RelRelationshipInclude<Res extends Any, K extends string, RC, GRelInclude> =
  FieldOr<RC, "relationshipInclude", GRelInclude> extends infer I
    ? I extends RelationshipIncludeOption<Res, K>
      ? I
      : false
    : false;
// The `fields` option a generated `getRelationship` takes: the relationship's
// own `relationshipFields`, else the top-level one.
type RelRelationshipFields<RC, GRelFields extends boolean> =
  FieldOr<RC, "relationshipFields", GRelFields> extends boolean
    ? FieldOr<RC, "relationshipFields", GRelFields>
    : GRelFields;
// A relationship's captured `update` / `add` / `remove` config, and the
// options the generated write takes from it (each defaulting to the
// constructor's own).
type RelWriteObject<RC, Op extends string> = Op extends keyof RC
  ? Exclude<RC[Op], undefined>
  : NoMembers;
type RelWriteInclude<Res extends Any, K extends string, W> =
  FieldOr<W, "include", false> extends infer I
    ? I extends RelationshipIncludeOption<Res, K>
      ? I
      : false
    : false;
type RelWriteFields<W> =
  FieldOr<W, "fields", false> extends boolean ? FieldOr<W, "fields", false> : false;
type RelWriteSuccess<W, Default extends Responses> =
  FieldOr<W, "success", Default> extends infer S ? (S extends Responses ? S : Default) : Default;
// A generated write's `atomic` option: `true` unless its config sets one.
type EffAtomic<C> = FieldOr<C, "atomic", true> extends infer A extends boolean ? A : true;

type RelWriteIdem<W> =
  FieldOr<W, "idempotency", false> extends Idempotency.Option
    ? FieldOr<W, "idempotency", false>
    : false;
type RelPage<RC, GPage extends PageOption> =
  FieldOr<RC, "page", GPage> extends PageOption ? FieldOr<RC, "page", GPage> : GPage;

type GeneratedRelated<
  Type extends string,
  Attributes extends Schema.Struct.Fields,
  Rels extends Relationships,
  Meta extends Schema.Top,
  IdSchema extends Schema.Codec<unknown, string>,
  K extends RelationshipName<Resource<Type, Attributes, Rels, Meta, IdSchema>>,
  RC,
  GErrors extends ErrorOption,
  GInclude extends boolean,
  GFields extends boolean,
  GSort,
  GPage extends PageOption,
  GParams extends Schema.Struct.Fields = NoMembers,
  GHeaders extends Schema.Struct.Fields = NoMembers,
> =
  Rels[K] extends Relationship.ToMany<Any>
    ? ReturnType<
        typeof related<
          Type,
          Attributes,
          Rels,
          Meta,
          IdSchema,
          K,
          RelErrors<RC, GErrors>,
          K,
          `/${Type}/:id/${WireNameOf<Rels[K], K>}`,
          RelInclude<RC, GInclude>,
          RelFields<RC, GFields>,
          EnabledSort<FieldOr<RC, "sort", GSort>>,
          RelPage<RC, GPage>,
          never,
          typeof AnyMeta,
          GParams,
          GHeaders
        >
      >
    : ReturnType<
        typeof related<
          Type,
          Attributes,
          Rels,
          Meta,
          IdSchema,
          K,
          RelErrors<RC, GErrors>,
          K,
          `/${Type}/:id/${WireNameOf<Rels[K], K>}`,
          RelInclude<RC, GInclude>,
          RelFields<RC, GFields>,
          false,
          never,
          never,
          typeof AnyMeta,
          GParams,
          GHeaders
        >
      >;

// A to-one relationship declared read-only, for which `resource` generates no
// `updateRelationship` endpoint.
type ReadOnlyToOne = { readonly kind: "one" | "optional"; readonly writable: false };

type GeneratedRelationships<
  Type extends string,
  Attributes extends Schema.Struct.Fields,
  Rels extends Relationships,
  Meta extends Schema.Top,
  IdSchema extends Schema.Codec<unknown, string>,
  RO,
  GErrors extends ErrorOption,
  GInclude extends boolean,
  GFields extends boolean,
  GSort,
  GPage extends PageOption,
  GRelInclude = false,
  GRelFields extends boolean = false,
  GParams extends Schema.Struct.Fields = NoMembers,
  GHeaders extends Schema.Struct.Fields = NoMembers,
> =
  | {
      readonly [K in RelationshipName<Resource<Type, Attributes, Rels, Meta, IdSchema>>]: EmitRel<
        RO,
        K
      > extends true
        ? | GeneratedRelated<
              Type,
              Attributes,
              Rels,
              Meta,
              IdSchema,
              K,
              RelConfigObject<RO, K>,
              GErrors,
              GInclude,
              GFields,
              GSort,
              GPage,
              GParams,
              GHeaders
            >
          | ReturnType<
              typeof getRelationship<
                Type,
                Attributes,
                Rels,
                Meta,
                IdSchema,
                K,
                RelErrors<RelConfigObject<RO, K>, GErrors>,
                `${K}Relationship`,
                `/${Type}/:id/relationships/${WireNameOf<Rels[K], K>}`,
                Rels[K] extends Relationship.ToMany<Any>
                  ? RelPage<RelConfigObject<RO, K>, GPage>
                  : never,
                typeof AnyMeta,
                RelRelationshipInclude<
                  Resource<Type, Attributes, Rels, Meta, IdSchema>,
                  K,
                  RelConfigObject<RO, K>,
                  GRelInclude
                >,
                RelRelationshipFields<RelConfigObject<RO, K>, GRelFields>,
                GParams,
                GHeaders
              >
            >
          | (Rels[K] extends ReadOnlyToOne
              ? never
              : ReturnType<
                  typeof updateRelationship<
                    Type,
                    Attributes,
                    Rels,
                    Meta,
                    IdSchema,
                    K,
                    RelErrors<RelConfigObject<RO, K>, GErrors>,
                    `update${Capitalize<K>}Relationship`,
                    `/${Type}/:id/relationships/${WireNameOf<Rels[K], K>}`,
                    typeof AnyMeta,
                    RelWriteInclude<
                      Resource<Type, Attributes, Rels, Meta, IdSchema>,
                      K,
                      RelWriteObject<RelConfigObject<RO, K>, "update">
                    >,
                    RelWriteFields<RelWriteObject<RelConfigObject<RO, K>, "update">>,
                    RelWriteSuccess<
                      RelWriteObject<RelConfigObject<RO, K>, "update">,
                      RelationshipSuccess<
                        Resource<Type, Attributes, Rels, Meta, IdSchema>,
                        K,
                        typeof AnyMeta,
                        RelWriteInclude<
                          Resource<Type, Attributes, Rels, Meta, IdSchema>,
                          K,
                          RelWriteObject<RelConfigObject<RO, K>, "update">
                        >,
                        RelWriteFields<RelWriteObject<RelConfigObject<RO, K>, "update">>
                      >
                    >,
                    RelWriteIdem<RelWriteObject<RelConfigObject<RO, K>, "update">>,
                    GParams,
                    GHeaders,
                    EffAtomic<RelWriteObject<RelConfigObject<RO, K>, "update">>
                  >
                >)
        : never;
    }[RelationshipName<Resource<Type, Attributes, Rels, Meta, IdSchema>>]
  | {
      readonly [K in ToManyName<Resource<Type, Attributes, Rels, Meta, IdSchema>>]: EmitRel<
        RO,
        K
      > extends true
        ? | ReturnType<
              typeof addRelationship<
                Type,
                Attributes,
                Rels,
                Meta,
                IdSchema,
                K,
                RelErrors<RelConfigObject<RO, K>, GErrors>,
                `add${Capitalize<K>}Relationship`,
                `/${Type}/:id/relationships/${WireNameOf<Rels[K], K>}`,
                typeof AnyMeta,
                RelWriteInclude<
                  Resource<Type, Attributes, Rels, Meta, IdSchema>,
                  K,
                  RelWriteObject<RelConfigObject<RO, K>, "add">
                >,
                RelWriteFields<RelWriteObject<RelConfigObject<RO, K>, "add">>,
                RelWriteSuccess<
                  RelWriteObject<RelConfigObject<RO, K>, "add">,
                  RelationshipSuccess<
                    Resource<Type, Attributes, Rels, Meta, IdSchema>,
                    K,
                    typeof AnyMeta,
                    RelWriteInclude<
                      Resource<Type, Attributes, Rels, Meta, IdSchema>,
                      K,
                      RelWriteObject<RelConfigObject<RO, K>, "add">
                    >,
                    RelWriteFields<RelWriteObject<RelConfigObject<RO, K>, "add">>
                  >
                >,
                RelWriteIdem<RelWriteObject<RelConfigObject<RO, K>, "add">>,
                GParams,
                GHeaders,
                EffAtomic<RelWriteObject<RelConfigObject<RO, K>, "add">>
              >
            >
          | ReturnType<
              typeof removeRelationship<
                Type,
                Attributes,
                Rels,
                Meta,
                IdSchema,
                K,
                RelErrors<RelConfigObject<RO, K>, GErrors>,
                `remove${Capitalize<K>}Relationship`,
                `/${Type}/:id/relationships/${WireNameOf<Rels[K], K>}`,
                RelWriteSuccess<
                  RelWriteObject<RelConfigObject<RO, K>, "remove">,
                  HttpApiSchema.NoContent
                >,
                RelWriteIdem<RelWriteObject<RelConfigObject<RO, K>, "remove">>,
                GParams,
                GHeaders,
                EffAtomic<RelWriteObject<RelConfigObject<RO, K>, "remove">>
              >
            >
        : never;
    }[ToManyName<Resource<Type, Attributes, Rels, Meta, IdSchema>>];

/**
 * The union of every endpoint {@link resource} emits for a resource and its
 * configuration.
 *
 * @since 0.1.0
 * @category type-level
 */
export type ResourceEndpoint<
  Type extends string,
  Attributes extends Schema.Struct.Fields,
  Rels extends Relationships,
  Meta extends Schema.Top,
  IdSchema extends Schema.Codec<unknown, string>,
  Endpoints,
  RelationshipsOpt,
  Errors extends ErrorOption,
  Include extends Query.IncludeOption<Resource<Type, Attributes, Rels, Meta, IdSchema>>,
  Fields extends boolean,
  Sort extends boolean | ReadonlyArray<SortKeys<Resource<Type, Attributes, Rels, Meta, IdSchema>>>,
  Page extends PageOption,
  Filter extends Query.FilterOption,
  GMeta,
  GIdem extends Idempotency.Option = false,
  GRelInclude extends ResourceRelationshipIncludeOption = false,
  GRelFields extends boolean = false,
  GParams extends Schema.Struct.Fields = NoMembers,
  GHeaders extends Schema.Struct.Fields = NoMembers,
  ResClientId extends false | ClientIdPresence = false,
> =
  | GeneratedGet<
      Type,
      Attributes,
      Rels,
      Meta,
      IdSchema,
      Endpoints,
      Errors,
      Include,
      Fields,
      GMeta,
      GParams,
      GHeaders
    >
  | GeneratedList<
      Type,
      Attributes,
      Rels,
      Meta,
      IdSchema,
      Endpoints,
      Errors,
      Include,
      Fields,
      Sort,
      Page,
      Filter,
      GMeta,
      GParams,
      GHeaders
    >
  | GeneratedCreate<
      Type,
      Attributes,
      Rels,
      Meta,
      IdSchema,
      Endpoints,
      Errors,
      GMeta,
      GIdem,
      GParams,
      GHeaders,
      ResClientId
    >
  | GeneratedUpdate<
      Type,
      Attributes,
      Rels,
      Meta,
      IdSchema,
      Endpoints,
      Errors,
      GMeta,
      GIdem,
      GParams,
      GHeaders
    >
  | GeneratedDelete<
      Type,
      Attributes,
      Rels,
      Meta,
      IdSchema,
      Endpoints,
      Errors,
      GIdem,
      GParams,
      GHeaders
    >
  | GeneratedRelationships<
      Type,
      Attributes,
      Rels,
      Meta,
      IdSchema,
      RelationshipsOpt,
      Errors,
      EnabledInclude<Include>,
      Fields,
      Sort,
      Page,
      GRelInclude,
      GRelFields,
      GParams,
      GHeaders
    >;

/**
 * The non-empty tuple of endpoints {@link resource} returns.
 *
 * @since 0.1.0
 * @category type-level
 */
export type ResourceEndpoints<
  Type extends string,
  Attributes extends Schema.Struct.Fields,
  Rels extends Relationships,
  Meta extends Schema.Top,
  IdSchema extends Schema.Codec<unknown, string>,
  Endpoints,
  RelationshipsOpt,
  Errors extends ErrorOption,
  Include extends Query.IncludeOption<Resource<Type, Attributes, Rels, Meta, IdSchema>>,
  Fields extends boolean,
  Sort extends boolean | ReadonlyArray<SortKeys<Resource<Type, Attributes, Rels, Meta, IdSchema>>>,
  Page extends PageOption,
  Filter extends Query.FilterOption,
  GMeta,
  GIdem extends Idempotency.Option = false,
  GRelInclude extends ResourceRelationshipIncludeOption = false,
  GRelFields extends boolean = false,
  GParams extends Schema.Struct.Fields = NoMembers,
  GHeaders extends Schema.Struct.Fields = NoMembers,
  ResClientId extends false | ClientIdPresence = false,
> = NonEmpty<
  ResourceEndpoint<
    Type,
    Attributes,
    Rels,
    Meta,
    IdSchema,
    Endpoints,
    RelationshipsOpt,
    Errors,
    Include,
    Fields,
    Sort,
    Page,
    Filter,
    GMeta,
    GIdem,
    GRelInclude,
    GRelFields,
    GParams,
    GHeaders,
    ResClientId
  >
>;

// A non-empty readonly tuple of `E`.
type NonEmpty<E> = readonly [E, ...ReadonlyArray<E>];

/**
 * Configuration for {@link resource} — the whole-resource endpoint generator.
 *
 * Every field is optional; the defaults emit the full CRUD set, every
 * relationship's endpoints, and derived `include` / `fields` / `sort`
 * parameters.
 *
 * @since 0.1.0
 * @category models
 */
export interface ResourceOptions<
  Type extends string,
  Attributes extends Schema.Struct.Fields,
  Rels extends Relationships,
  Meta extends Schema.Top,
  IdSchema extends Schema.Codec<unknown, string>,
  Endpoints extends EndpointsOption<Resource<Type, Attributes, Rels, Meta, IdSchema>, Meta>,
  RelationshipsOpt extends RelationshipsOption<Resource<Type, Attributes, Rels, Meta, IdSchema>>,
  Errors extends ErrorOption,
  Include extends Query.IncludeOption<Resource<Type, Attributes, Rels, Meta, IdSchema>>,
  Fields extends boolean,
  Sort extends boolean | ReadonlyArray<SortKeys<Resource<Type, Attributes, Rels, Meta, IdSchema>>>,
  Page extends PageOption,
  Filter extends Query.FilterOption,
  GMeta extends Schema.Top,
  GIdem extends Idempotency.Option = false,
  GRelInclude extends ResourceRelationshipIncludeOption = false,
  GRelFields extends boolean = false,
  GParams extends Schema.Struct.Fields = NoMembers,
  GHeaders extends Schema.Struct.Fields = NoMembers,
> {
  /** Which CRUD endpoints to emit and how to configure each. Defaults to all five. */
  readonly endpoints?: Endpoints;
  /** Which relationships' endpoints to emit. `true` (all, default) / `false` (none) or a per-relationship object. */
  readonly relationships?: RelationshipsOpt;
  /** Errors applied to every generated endpoint (overridable per endpoint / relationship): one error schema or a list. */
  readonly error?: Errors;
  /** @deprecated Use `error`. */
  readonly errors?: Errors;
  /**
   * Path parameters beyond the derived ones, for every generated endpoint
   * (overridable per CRUD endpoint), for custom paths that share a prefix
   * such as `/tenants/:tenant`.
   *
   * @since 0.27.0
   */
  readonly params?: GParams;
  /**
   * Request headers every generated endpoint decodes (overridable per CRUD
   * endpoint), merged with `Idempotency-Key` where `idempotency` is on.
   *
   * @since 0.27.0
   */
  readonly headers?: GHeaders;
  /**
   * Enable `?include=` on the collection-bearing endpoints. Defaults to `true`
   * — the resource's whole relationship graph at depth 2. A
   * `Query.IncludeOptions` object constrains that (`paths` allow-list and/or
   * `depth`) for `get` and `list`, and an `Include.Surface` legalises exactly a
   * declared surface there *and* derives their documents' `included` union;
   * the `related` endpoints, whose paths are their target's graph, only see
   * that `include` is on. The `getRelationship` endpoints are governed by
   * `relationshipInclude` instead.
   */
  readonly include?: Include;
  /**
   * Turn on compound relationship documents (`?include=` on every generated
   * `getRelationship` endpoint, see {@link getRelationship}): `true` for each
   * relationship's paths rooted at it (depth 2 from the parent), or a
   * `{ depth }` bound. Defaults to `false`, and is overridable per
   * relationship (`relationships: { comments: { relationshipInclude: … } }`),
   * which also takes a `paths` allow-list or a declared `Include.Surface`. A
   * `paginated` relationship's endpoint legalises its paths as a `many`'s
   * does ({@link ResourceRelationshipIncludeOption}).
   *
   * @since 0.18.0
   */
  readonly relationshipInclude?: GRelInclude;
  /**
   * Enable `?fields[TYPE]=` sparse fieldsets on every generated
   * `getRelationship` endpoint's `included` members, as
   * {@link getRelationship}'s `fields` does: each type that relationship's
   * include paths reach gets a fieldset, and its members admit any subset of
   * their attributes, so a handler can answer with `Handlers.project`. It
   * pairs with `relationshipInclude` as `fields` pairs with `include` (an
   * endpoint without include paths declares no fieldset). Defaults to
   * `false` — independent of the top-level `fields`, which governs `get`,
   * `list` and the `related` endpoints — and is overridable per relationship
   * (`relationships: { comments: { relationshipFields: … } }`).
   *
   * @since 0.18.0
   */
  readonly relationshipFields?: GRelFields;
  /**
   * Enable `?fields[TYPE]=` sparse fieldsets. Defaults to `true`, which makes
   * the attributes and relationships of the read endpoints' default
   * documents optional (see
   * {@link get}); pass `false` to keep them strict.
   */
  readonly fields?: Fields;
  /** Enable `?sort=`: `true` for all attributes, an explicit list, or `false` to disable. Defaults to `true`. */
  readonly sort?: Sort;
  /** Enable `?page[*]=` on `list`, to-many `related` and paginated-linkage endpoints (see `Query.Page`). */
  readonly page?: Page;
  /** Enable `?filter[*]=` on `list` (user-defined fields). */
  readonly filter?: Filter;
  /**
   * Declare the `Idempotency-Key` request header on every generated write
   * endpoint (`create` / `update` / `delete`) and honour it: `true` to accept
   * a key, `"required"` to insist on one. Off by default, and overridable per
   * endpoint. Opting in attaches `Idempotency.Middleware`, so the api cannot
   * be built without an `Idempotency.layer()` over an `Idempotency.Store`.
   *
   * @since 0.15.0
   */
  readonly idempotency?: GIdem;
  /**
   * The `meta` schema of the primary-data documents (`get` / `list` / `create`
   * / `update`): a `Schema` (overriding it) or a function `(base) => schema`
   * (extending the resource's base meta rather than replacing it).
   */
  readonly meta?: GMeta | ((base: Meta) => GMeta);
}

// A relationship's captured config under the `relationships` map: `None`
// when it is omitted (`false`), else its config object (`{}` when it is
// absent or `true`).
const relationshipConfig = (
  relMap: RelationshipsMap,
  name: string,
): Option.Option<RelationshipConfig> => {
  const value = relMap[name];
  if (value === false) return Option.none();
  return Option.some(value === undefined || value === true ? {} : value);
};

// The `relationships` map as `resource` reads it at runtime: each entry a
// shorthand or a `RelationshipConfig`, whatever relationship it names.
type RelationshipsMap = Readonly<Record<string, boolean | RelationshipConfig>>;

// A generated `getRelationship`'s `include` option: absent while it is off,
// so the endpoint is exactly the one built without it.
const includeOpt = (include?: IncludeArgument): { readonly include?: IncludeArgument } =>
  include === undefined || include === false ? {} : { include };

// A generated `getRelationship`'s compound-document options. Each is off
// unless asked for: the relationship's own `relationshipInclude` /
// `relationshipFields`, else the top-level one. On a `paginated` relationship
// `include` legalises the paths rooted at it, as on a `many`, and never
// throws; with no include paths `fields` declares no fieldset, so `false`
// builds exactly the endpoint built without it.
const compoundOpts = (relConfig: RelationshipConfig, defaults: CompoundDefaults = {}) => ({
  ...includeOpt(pick(relConfig, "relationshipInclude", defaults.relationshipInclude)),
  fields: pick(relConfig, "relationshipFields", defaults.relationshipFields) === true,
});

// A generated relationship write's own options: the relationship's `update`
// / `add` / `remove` config, with every absent key left absent so the
// constructor's default applies.
const relationshipWriteOpts = (config: Partial<RelationshipWriteConfig> = {}) => ({
  ...definedMember("success", config.success),
  ...definedMember("status", config.status),
  ...definedMember("payloadMediaType", config.payloadMediaType),
  ...definedMember("idempotency", config.idempotency),
  ...definedMember("atomic", config.atomic),
  ...definedMember("openApi", config.openApi),
  ...definedMember("include", config.include),
  ...definedMember("fields", config.fields),
});

// The top-level options `compoundOpts` falls back to, whatever `resource`'s
// type arguments.
interface CompoundDefaults {
  readonly relationshipInclude?: ResourceRelationshipIncludeOption;
  readonly relationshipFields?: boolean;
}

// An op's own value under `key` when it sets one (even `undefined`), else the
// top-level default.
const pick = <C extends object, K extends keyof C & string, F>(
  config: C,
  key: K,
  fallback: F,
): C[K] | F => (key in config ? config[key] : fallback);

// A CRUD op's captured config: `None` when it is omitted (`false`), else its
// config object (`empty` when it is `true`).
const opConfig = <C extends object>(value: boolean | C, empty: NoInfer<C>): Option.Option<C> =>
  value === false ? Option.none() : Option.some(value === true ? empty : value);

// The keys every CRUD op's config shares.
type CommonConfig = Pick<
  DeleteConfig,
  "identifier" | "name" | "path" | "error" | "errors" | "params" | "headers" | "openApi"
> & { readonly meta?: MetaOption<Schema.Top> };

// `resource`'s options, with the defaults of the ones every endpoint inherits.
interface ResourceDefaults extends ErasedResourceOptions {
  readonly include: Query.IncludeOption<Any>;
  readonly fields: boolean;
  readonly sort: boolean | ReadonlyArray<string>;
}

// What `resource` reads of its resource at runtime.
interface GeneratorSource extends CreateSource {
  readonly updatePayload: Schema.Top;
}

// The options `resource` reads, with every type parameter erased.
interface ErasedResourceOptions {
  readonly endpoints?: EndpointsOption<Any, Schema.Top>;
  readonly relationships?: boolean | RelationshipsMap;
  readonly error?: ErrorOption;
  readonly errors?: ErrorOption;
  readonly params?: Schema.Struct.Fields;
  readonly headers?: Schema.Struct.Fields;
  readonly include?: Query.IncludeOption<Any>;
  readonly relationshipInclude?: ResourceRelationshipIncludeOption;
  readonly relationshipFields?: boolean;
  readonly fields?: boolean;
  readonly sort?: boolean | ReadonlyArray<string>;
  readonly page?: PageOption;
  readonly filter?: Query.FilterOption;
  readonly idempotency?: Idempotency.Option;
  readonly meta?: MetaOption<Schema.Top>;
}

/**
 * Generates the entire JSON:API endpoint set for a resource definition — the
 * full CRUD surface plus, for every relationship, the `related` and linkage
 * endpoints appropriate to its kind — with `include`, `fields` and `sort`
 * query parameters derived from the resource graph.
 *
 * The result is a plain tuple of `HttpApiEndpoint` values, ready to spread into
 * {@link Group.make} (or `Group.resource`, which does exactly that). Trim or
 * extend it like any array; override individual endpoints by replacing them.
 *
 * Defaults (all overridable):
 *   - emits `get`, `list`, `create`, `update`, `delete` (configure with `endpoints`)
 *   - emits every relationship's endpoints (configure with `relationships`)
 *   - enables `include`, `fields` and `sort` (derived from the graph & attributes)
 *   - leaves `page` and `filter` off (their semantics are application-defined)
 *   - applies `error` to every generated endpoint, overridable per endpoint / relationship
 *   - leaves `include` and `fields` off on the `getRelationship` endpoints
 *     (turn them on with `relationshipInclude` and `relationshipFields`,
 *     top-level or per relationship)
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { HttpApi } from "effect/http-api"
 * import { ApiError, Endpoint, Group, Query, Relationship, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Person = Resource.make("people", {
 *   attributes: { firstName: Schema.NonEmptyString, lastName: Schema.NonEmptyString }
 * })
 * const Article = Resource.make("articles", {
 *   attributes: { title: Schema.NonEmptyString, body: Schema.String },
 *   relationships: {
 *     author: Relationship.one(() => Person),
 *     comments: Relationship.paginated(() => Person)
 *   }
 * })
 *
 * class ArticleNotFound extends ApiError.make<ArticleNotFound>()("ArticleNotFound", {
 *   status: 404,
 *   fields: { id: Schema.String }
 * }) {}
 * class TitleTaken extends ApiError.make<TitleTaken>()("TitleTaken", {
 *   status: 409,
 *   fields: { title: Schema.String }
 * }) {}
 *
 * const articles = Group.make(
 *   Article,
 *   ...Endpoint.resource(Article, {
 *     error: [ArticleNotFound],
 *     page: Query.Page.Offset,
 *     // compound relationship documents on the generated relationship
 *     // endpoints: GET /articles/:id/relationships/author?include=author,
 *     // and on the paginated `comments`, ?include=comments (the page's),
 *     // with sparse fieldsets on their `included` members: &fields[people]=firstName
 *     relationshipInclude: true,
 *     relationshipFields: true,
 *     // per-endpoint config overrides the top-level defaults:
 *     endpoints: {
 *       create: { error: [TitleTaken] },
 *       list: { filter: { author: Schema.optionalKey(Schema.String) } }
 *     }
 *   })
 * )
 *
 * const Api = HttpApi.make("blog").add(articles)
 * ```
 *
 * @since 0.1.0 (`relationshipInclude` and `relationshipFields` since 0.18.0)
 * @category constructors
 */
export function resource<
  Type extends string,
  Attributes extends Schema.Struct.Fields,
  Rels extends Relationships,
  Meta extends Schema.Top,
  IdSchema extends Schema.Codec<unknown, string> = Id<Type>,
  const Endpoints extends EndpointsOption<Resource<Type, Attributes, Rels, Meta, IdSchema>, Meta> =
    NoMembers,
  const RelationshipsOpt extends RelationshipsOption<
    Resource<Type, Attributes, Rels, Meta, IdSchema>
  > = true,
  const Errors extends ErrorOption = readonly [],
  const Include extends Query.IncludeOption<Resource<Type, Attributes, Rels, Meta, IdSchema>> =
    true,
  const Fields extends boolean = true,
  const Sort extends
    | boolean
    | ReadonlyArray<SortKeys<Resource<Type, Attributes, Rels, Meta, IdSchema>>> = true,
  const Page extends PageOption = never,
  const Filter extends Query.FilterOption = never,
  const GMeta extends Schema.Top = Meta,
  const GIdem extends Idempotency.Option = false,
  const GRelInclude extends ResourceRelationshipIncludeOption = false,
  const GRelFields extends boolean = false,
  const GParams extends Schema.Struct.Fields = NoMembers,
  const GHeaders extends Schema.Struct.Fields = NoMembers,
  ResClientId extends false | ClientIdPresence = false,
>(
  resource: Parameter<Type, Attributes, Rels, Meta, IdSchema, ResClientId>,
  options?: ResourceOptions<
    Type,
    Attributes,
    Rels,
    Meta,
    IdSchema,
    Endpoints,
    RelationshipsOpt,
    Errors,
    Include,
    Fields,
    Sort,
    Page,
    Filter,
    GMeta,
    GIdem,
    GRelInclude,
    GRelFields,
    GParams,
    GHeaders
  >,
): ResourceEndpoints<
  Type,
  Attributes,
  Rels,
  Meta,
  IdSchema,
  Endpoints,
  RelationshipsOpt,
  Errors,
  Include,
  Fields,
  Sort,
  Page,
  Filter,
  GMeta,
  GIdem,
  GRelInclude,
  GRelFields,
  GParams,
  GHeaders,
  ResClientId
>;
// Erased: the overload names the endpoints the options leave on.
export function resource(
  resource: GeneratorSource,
  options?: ErasedResourceOptions,
): ReadonlyArray<HttpApiEndpoint.Top> {
  const defaults = {
    ...options,
    include: options?.include ?? true,
    fields: options?.fields ?? true,
    sort: options?.sort ?? true,
  };
  const relationshipsOpt = options?.relationships ?? true;
  return [
    // An absent `endpoints` map configures nothing: every op is emitted.
    ...crudEndpoints(resource, options?.endpoints ?? {}, defaults),
    // `true` configures nothing per relationship: every one is emitted.
    ...(relationshipsOpt === false
      ? []
      : relationshipEndpoints(
          resource,
          relationshipsOpt === true ? {} : relationshipsOpt,
          defaults,
        )),
  ];
}

// The CRUD endpoints `resource` emits, each with the top-level defaults its
// config doesn't override.
const crudEndpoints = (
  resource: GeneratorSource,
  endpointsOpt: EndpointsOption<Any, Schema.Top>,
  defaults: ResourceDefaults,
): Array<HttpApiEndpoint.Top> => {
  // The resource's base meta schema, for resolving `meta` functions.
  const baseMeta = resource.fields.meta.schema;
  // A schema class is a function too, so a schema is checked first.
  const resolveMeta = (value: MetaOption<Schema.Top>): Schema.Top =>
    Schema.isSchema(value) ? value : value(baseMeta);

  // The shared name / path / errors / params / headers (and, optionally,
  // meta) overrides of an op.
  const commonOpts = (config: CommonConfig, withMeta: boolean) => {
    const meta = withMeta ? pick(config, "meta", defaults.meta) : undefined;
    return {
      ...definedMember(
        "error",
        pick(config, "error", pick(config, "errors", defaults.error ?? defaults.errors)),
      ),
      ...definedMember("params", pick(config, "params", defaults.params)),
      ...definedMember("headers", pick(config, "headers", defaults.headers)),
      ...definedMember("identifier", pick(config, "identifier", config.name)),
      ...definedMember("path", config.path),
      ...definedMember("openApi", config.openApi),
      ...definedMember("meta", meta === undefined ? undefined : resolveMeta(meta)),
    };
  };

  // An endpoint's `success` and `query` overrides, and a write's `status` and
  // `payload`, are per-endpoint only: each endpoint's default differs, so an
  // absent key stays absent and the constructor's default applies.
  // `idempotency` is the one write option with a top-level default, so an
  // absent per-endpoint key inherits it rather than staying absent.
  const writeOpts = (config: WriteConfig<Schema.Top> | DeleteConfig) => ({
    ...definedMember("success", config.success),
    ...definedMember("status", config.status),
    ...definedMember("idempotency", pick(config, "idempotency", defaults.idempotency)),
    ...definedMember("atomic", config.atomic),
  });
  // A write's `payload` and `include` / `fields` are per-endpoint only: the
  // top-level options configure the reads.
  const writeQueryOpts = (config: WriteConfig<Schema.Top>) => ({
    ...definedMember("payload", config.payload),
    ...definedMember("payloadMediaType", config.payloadMediaType),
    ...definedMember("include", config.include),
    ...definedMember("fields", config.fields),
  });

  const endpoints: Array<HttpApiEndpoint.Top> = [];

  Option.map(opConfig(endpointsOpt.get ?? true, {}), (config) =>
    endpoints.push(
      buildGet(resource, {
        ...definedMember("include", pick(config, "include", defaults.include)),
        ...definedMember("fields", pick(config, "fields", defaults.fields)),
        ...definedMember("withCount", config.withCount),
        ...definedMember("query", config.query),
        ...commonOpts(config, true),
        ...definedMember("success", config.success),
        ...definedMember("conditional", config.conditional),
      }),
    ),
  );
  Option.map(opConfig(endpointsOpt.list ?? true, {}), (config) =>
    endpoints.push(
      buildList(resource, {
        ...definedMember("include", pick(config, "include", defaults.include)),
        ...definedMember("fields", pick(config, "fields", defaults.fields)),
        ...definedMember("sort", pick(config, "sort", defaults.sort)),
        ...definedMember("page", pick(config, "page", defaults.page)),
        ...definedMember("filter", pick(config, "filter", defaults.filter)),
        ...definedMember("withCount", config.withCount),
        ...definedMember("query", config.query),
        ...commonOpts(config, true),
        ...definedMember("success", config.success),
      }),
    ),
  );
  Option.map(opConfig(endpointsOpt.create ?? true, {}), (config) =>
    endpoints.push(
      buildCreate(resource, {
        ...commonOpts(config, true),
        ...definedMember("clientId", config.clientId),
        ...writeQueryOpts(config),
        ...writeOpts(config),
      }),
    ),
  );
  Option.map(opConfig(endpointsOpt.update ?? true, {}), (config) =>
    endpoints.push(
      buildUpdate(resource, {
        ...commonOpts(config, true),
        ...writeQueryOpts(config),
        ...writeOpts(config),
        ...definedMember("preconditions", config.preconditions),
      }),
    ),
  );
  Option.map(opConfig(endpointsOpt.delete ?? true, {}), (config) =>
    endpoints.push(
      buildDelete(resource, {
        ...commonOpts(config, false),
        ...writeOpts(config),
        ...definedMember("preconditions", config.preconditions),
      }),
    ),
  );

  return endpoints;
};

// The relationship endpoints `resource` emits: each relationship's related,
// relationship and relationship-write endpoints, with the top-level defaults
// its config doesn't override.
const relationshipEndpoints = (
  resource: GeneratorSource,
  relMap: RelationshipsMap,
  defaults: ResourceDefaults,
): Array<HttpApiEndpoint.Top> =>
  Array.flatMap(Record.toEntries(resource.relationships), ([name, descriptor]) => {
    const captured = relationshipConfig(relMap, name);
    if (Option.isNone(captured)) return [];
    const relConfig = captured.value;
    const toMany = Relationship.isToMany(descriptor);
    // A constrained `include` names this resource's paths, not the target's:
    // a relationship endpoint only inherits that the parameter is on.
    const inheritedInclude = pick(relConfig, "include", defaults.include);
    const include = Predicate.isObjectOrArray(inheritedInclude) ? true : inheritedInclude;
    const page = toMany ? pick(relConfig, "page", defaults.page) : undefined;
    const shared = {
      ...definedMember(
        "error",
        pick(relConfig, "error", pick(relConfig, "errors", defaults.error ?? defaults.errors)),
      ),
      ...definedMember("params", defaults.params),
      ...definedMember("headers", defaults.headers),
    };
    // A to-one relationship nobody may write gets no write endpoint.
    const writes = [
      ...(toMany || Relationship.isWritable(descriptor)
        ? [
            buildUpdateRelationship(resource, name, {
              ...relationshipWriteOpts(relConfig.update),
              ...shared,
            }),
          ]
        : []),
      ...(toMany
        ? [
            buildAddRelationship(resource, name, {
              ...relationshipWriteOpts(relConfig.add),
              ...shared,
            }),
            buildRemoveRelationship(resource, name, {
              ...relationshipWriteOpts(relConfig.remove),
              ...shared,
            }),
          ]
        : []),
    ];
    return [
      buildRelated(resource, name, {
        ...definedMember("include", include),
        ...definedMember("fields", pick(relConfig, "fields", defaults.fields)),
        ...definedMember(
          "sort",
          toMany ? pick(relConfig, "sort", defaults.sort) !== false : undefined,
        ),
        ...definedMember("page", page),
        ...definedMember("openApi", relConfig.openApi?.related),
        ...shared,
      }),
      buildGetRelationship(resource, name, {
        ...definedMember("page", page),
        ...compoundOpts(relConfig, defaults),
        ...definedMember("openApi", relConfig.openApi?.getRelationship),
        ...shared,
      }),
      ...writes,
    ];
  });
// ---------------------------------------------------------------------------
// The flat contract: string-link documents and the §7.4 related endpoint
// ---------------------------------------------------------------------------

/**
 * Options of {@link ResourceDocument}, {@link CollectionDocument} and
 * {@link RelatedDocument}.
 *
 * @since 0.16.0
 * @category models
 */
export interface FlatDocumentOptions<Included extends Schema.Top, TM extends Schema.Top = never> {
  /**
   * The union of resource schemas an `?include=` walk over this endpoint can
   * hoist (`Include.make(...).included`), declared so the compound `included`
   * member survives the success-schema encode — without it the response
   * encoder strips whatever the handler resolved.
   */
  readonly included?: Included;
  /**
   * The schema every to-many relationship object's `meta` is narrowed to, in
   * the primary data and `included` alike (`Document.wire`'s `toManyMeta`).
   *
   * @since 0.20.0
   */
  readonly toManyMeta?: TM;
}

// `never` is what a flat group without an include surface passes as
// `Included` (the `included` of no surface). It reads as `Schema.Top`,
// the unconstrained `included` such a group always declared, so only a group
// that has a surface gets the narrower type, and the handlers typed against a
// surface-less group still match.
type IncludedOrNone<Included extends Schema.Top> = [Included] extends [never]
  ? Schema.Top
  : Included;

/**
 * The `success:` document of a flat `get` / `create` / `update`: a
 * single-resource data document over the **wire** form of `resource`
 * (`Document.wire` — string links, since the assembler stringifies every
 * `URL` before the document leaves the server), annotated with the JSON:API
 * media type. `data` is non-null: a missing resource is a 404, never
 * `200 { data: null }`.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { HttpApiEndpoint } from "effect/http-api"
 * import { Endpoint, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Article = Resource.make("articles", { attributes: { title: Schema.NonEmptyString } })
 *
 * const latest = HttpApiEndpoint.get("latest", "/articles/latest", {
 *   success: Endpoint.ResourceDocument(Article)
 * })
 * console.log(latest.path)
 * // → /articles/latest
 * ```
 *
 * @since 0.16.0
 * @category constructors
 */
export const ResourceDocument = <
  S extends Schema.Top,
  Included extends Schema.Top = typeof Schema.Never,
  TM extends Schema.Top = never,
>(
  resource: S,
  options?: FlatDocumentOptions<Included, TM>,
): DataDocument<WireSchema<S, TM>, WireSchema<IncludedOrNone<Included>, TM>> =>
  asJsonApi(
    lazy(
      () =>
        DataDocument(
          wire(resource, { ...definedMember("toManyMeta", options?.toManyMeta) }),
          options?.included === undefined
            ? undefined
            : {
                included: wire(options.included, {
                  ...definedMember("toManyMeta", options.toManyMeta),
                }),
              },
        ),
      ["fields", "mapFields"],
    ),
  );

/**
 * The `success:` document of a committed flat `create` / `update` whose
 * resource is hidden from its writer (`ResourceHandlers.HiddenWrite`): a
 * data document whose primary data is the resource reduced to its
 * identifier — `type`, `id` and an optional `meta` (`meta.version`, when
 * the write reported one) — with no `attributes` or `relationships`, both
 * optional members of a resource object (JSON:API 1.1 §Resource Objects).
 * Annotated with the JSON:API media type.
 *
 * The identifier is **closed**: a resource object carrying any member the
 * identifier doesn't declare (`attributes`, `relationships`, `links`, …) is
 * rejected, decoding and encoding alike, rather than stripped down to its
 * `type` and `id`. So inside {@link WriteDocument} a full document that fails
 * {@link ResourceDocument} (an attribute its schema rejects) fails the union
 * too — a defect on the server (a 500), a decode failure on the client —
 * instead of going out, or coming in, as this identifier document. The
 * closedness is a **parse** rule (decode and encode): `Schema.is` on this
 * schema and its `make` validate the type side, where an undeclared member
 * is dropped before the check sees it, so `Schema.is` accepts, and `make`
 * strips, a resource object carrying one.
 *
 * Closed also means the resource object carries no `links`, so no
 * `data.links.self` for `Middleware.CreatedLocation` to copy: by design, a
 * hidden write's 201 has no `Location` header, since the document
 * `ResourceHandlers` builds sets no top-level `links` either.
 *
 * This is the **schema**; `ResourceHandlers.CommittedDocument` is the
 * **value** type a handler answers with, which this schema encodes — the same
 * split as this module's {@link ResourceDocument} and
 * `Assemble.ResourceDocument`.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Endpoint, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Article = Resource.make("articles", { attributes: { title: Schema.NonEmptyString } })
 *
 * const committed = Schema.decodeUnknownSync(Endpoint.CommittedDocument(Article))({
 *   data: { type: "articles", id: "1", meta: { version: 2 } }
 * })
 * console.log(committed.data.meta)
 * // → { version: 2 }
 * ```
 *
 * @since 0.17.0
 * @category constructors
 */
export const CommittedDocument = <F extends Schema.Struct.Fields>(resource: {
  readonly identifier: { readonly fields: F };
}): DataDocument<Schema.Struct<F>> =>
  asJsonApi(
    lazy(
      () =>
        DataDocument(closedStruct(resource.identifier.fields, defaultMaxUndeclaredMemberErrors)),
      ["fields", "mapFields"],
    ),
  );

/**
 * The `success:` document of a flat `create` / `update` that may answer a
 * hidden write: {@link ResourceDocument} or {@link CommittedDocument} — a
 * document carrying the full resource decodes as the first, one whose
 * resource object is exactly an identifier (`type`, `id`, `meta?`) as the
 * second. No document matches both, so the members' order is not observable:
 * a resource object in {@link ResourceDocument} always carries `attributes`
 * (even for a resource that declares none), and the closed identifier
 * rejects one that does. For the same reason a document that fails the
 * first and carries a member the identifier doesn't declare fails both, so
 * an invalid full document is never answered, or accepted, as the
 * identifier document. What `Group.flat({ …, hiddenWrites: true })` declares.
 *
 * @since 0.17.0
 * @category constructors
 */
export const WriteDocument = <
  S extends Schema.Top & StructIdentified,
  Included extends Schema.Top = typeof Schema.Never,
  TM extends Schema.Top = never,
>(
  resource: S,
  options?: FlatDocumentOptions<Included, TM>,
): WriteDocument<S, Included, TM> =>
  asJsonApi(
    lazy(
      () =>
        Schema.Union<WriteDocumentMembers<S, Included, TM>>([
          ResourceDocument(resource, options),
          CommittedDocument(resource),
        ]),
      ["members", "mapMembers"],
    ),
  );

/** A resource definition whose identifier is a struct, as `Resource.make`'s is. */
type StructIdentified = { readonly identifier: { readonly fields: Schema.Struct.Fields } };

/** The members of {@link WriteDocument}. */
type WriteDocumentMembers<
  S extends Schema.Top & StructIdentified,
  Included extends Schema.Top,
  TM extends Schema.Top = never,
> = readonly [
  DataDocument<WireSchema<S, TM>, WireSchema<Included, TM>>,
  DataDocument<Schema.Struct<S["identifier"]["fields"]>>,
];

/**
 * The schema {@link WriteDocument} builds.
 *
 * @since 0.17.0
 * @category models
 */
export interface WriteDocument<
  S extends Schema.Top & StructIdentified,
  Included extends Schema.Top = typeof Schema.Never,
  TM extends Schema.Top = never,
> extends Schema.Union<WriteDocumentMembers<S, Included, TM>> {}

/**
 * The `success:` document of a §7.4 related-resource fetch of a **to-one**
 * relationship: {@link ResourceDocument} whose `data` may be `null` (empty
 * linkage).
 *
 * @since 0.16.0
 * @category constructors
 */
export const RelatedDocument = <
  S extends Schema.Top,
  Included extends Schema.Top = typeof Schema.Never,
>(
  resource: S,
  options?: FlatDocumentOptions<Included>,
): DataDocument<Schema.NullOr<WireSchema<S>>, WireSchema<Included>> =>
  asJsonApi(
    lazy(
      () =>
        DataDocument(
          Schema.NullOr(wire(resource)),
          options?.included === undefined ? undefined : { included: wire(options.included) },
        ),
      ["fields", "mapFields"],
    ),
  );

/**
 * The `success:` document of a flat `list` (or a to-many related fetch): a
 * collection document over the wire form of `resource`, annotated with the
 * JSON:API media type. A list endpoint that resolves an `?include=` walk
 * MUST pass `included`, or the walk silently returns nothing.
 *
 * @since 0.16.0
 * @category constructors
 */
export const FlatCollectionDocument = <
  S extends Schema.Top,
  Included extends Schema.Top = typeof Schema.Never,
  TM extends Schema.Top = never,
>(
  resource: S,
  options?: FlatDocumentOptions<Included, TM>,
): CollectionDocument<WireSchema<S, TM>, WireSchema<IncludedOrNone<Included>, TM>> =>
  asJsonApi(
    lazy(
      () =>
        CollectionDocument(
          wire(resource, { ...definedMember("toManyMeta", options?.toManyMeta) }),
          options?.included === undefined
            ? undefined
            : {
                included: wire(options.included, {
                  ...definedMember("toManyMeta", options.toManyMeta),
                }),
              },
        ),
      ["fields", "mapFields"],
    ),
  );

/**
 * The endpoint (and handler) name of a flat §7.4 related-resource fetch —
 * `related_<key>`, collision-free with the CRUD and §8 operation names.
 *
 * @since 0.16.0
 * @category utils
 */
export const relatedName = <const Key extends string>(key: Key): `related_${Key}` =>
  `related_${key}`;

/**
 * The `get` query of a flat endpoint: the open `?include=` parameter and
 * nothing else.
 *
 * @since 0.16.0
 * @category schemas
 */
export const FlatGetQuery: Schema.Struct<typeof Query.includeListField> = Schema.Struct(
  Query.includeListField,
);

/**
 * The decoded type of a flat endpoint's {@link FlatGetQuery} `get` query.
 *
 * @since 0.18.0
 * @category models
 */
export type FlatGetQuery = typeof FlatGetQuery.Type;

/**
 * Options of {@link flatRelated}.
 *
 * @since 0.16.0
 * @category models
 */
export interface FlatRelatedOptions<Key extends string> {
  /** The relationship key: the field under `relationships`, and the path segment. */
  readonly key: Key;
  readonly cardinality: "one" | "many";
  /** The parent family's id schema, validating the `:id` path param. */
  readonly idSchema: Schema.Top;
  /** The related resource schema (a concrete schema, or a union for polymorphic refs). */
  readonly target: Schema.Top;
  /**
   * To-many only: the flat page-cursor struct, bracketed on the wire.
   * Defaults to `FlatQuery.pagination({ maxLimit: 100 })`.
   */
  readonly query?: Query.FlatListStruct;
  /**
   * To-one only: the `included` union an `?include=` walk over the related
   * resource can hoist. Omit when the relationship supports no includes —
   * the endpoint then carries no `include` parameter at all.
   */
  readonly included?: Schema.Top;
}

/**
 * A flat JSON:API §7.4 related-resource fetch endpoint for one declared
 * relationship, at `/:id/<key>` (relative — add it to the family's group,
 * which prefixes the path) and named {@link relatedName}: a to-many
 * relationship answers a paginated collection document
 * ({@link FlatCollectionDocument}, `page[…]` query), a to-one the nullable
 * {@link RelatedDocument}, with the open `?include=` when `included` is
 * declared.
 *
 * The package-native counterpart, deriving everything from the relationship
 * declaration, is {@link related}.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { HttpApiGroup } from "effect/http-api"
 * import { Endpoint, Relationship, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Person = Resource.make("people", { attributes: { name: Schema.NonEmptyString } })
 * const Article = Resource.make("articles", {
 *   attributes: { title: Schema.NonEmptyString },
 *   relationships: { author: Relationship.one(() => Person) }
 * })
 *
 * const author = Endpoint.flatRelated({
 *   key: "author",
 *   cardinality: "one",
 *   idSchema: Article.Id,
 *   target: Person
 * })
 * console.log(author.identifier, author.path)
 * // → related_author /:id/author
 *
 * const group = HttpApiGroup.make("articles").add(author).prefix("/articles")
 * console.log(Object.keys(group.endpoints))
 * // → [ "related_author" ]
 * ```
 *
 * @since 0.16.0
 * @category constructors
 */
export const flatRelated = <const Key extends string>(options: FlatRelatedOptions<Key>) => {
  const path = `/:id/${options.key}` as const;
  const name = relatedName(options.key);
  const params = { id: options.idSchema };
  if (options.cardinality === "many") {
    return HttpApiEndpoint.get(name, path, {
      params,
      query: Query.flatList(
        options.query ?? Schema.Struct(FlatQuery.pagination({ maxLimit: 100 })),
        { include: false },
      ),
      success: FlatCollectionDocument(options.target),
    });
  }
  if (options.included === undefined) {
    return HttpApiEndpoint.get(name, path, {
      params,
      success: RelatedDocument(options.target),
    });
  }
  return HttpApiEndpoint.get(name, path, {
    params,
    query: FlatGetQuery,
    success: RelatedDocument(options.target, { included: options.included }),
  });
};
