/**
 * Lid (local id) resolution.
 *
 * JSON:API v1.1 lets clients identify resources they are creating — before the
 * server has assigned them an `id` — with a `lid` (local id): in creation
 * payloads, and across the operations of an atomic operations request, where
 * later operations may reference resources created by earlier ones.
 *
 * {@link make} is the server-side counterpart: while a handler processes a
 * request, it records the real id assigned to each lid and resolves lid-based
 * refs back to typed identifiers — including inside relationship linkage.
 *
 * ```ts skip-type-checking
 * const lids = Lid.make()
 *
 * // when a creation with a lid succeeds (a lid is unique by type):
 * lids.assign(operation.data.type, operation.data.lid, createdId)
 *
 * // when a later operation references it:
 * const ref = yield* Effect.fromResult(lids.identifier(Article, operation.ref)) // { type, id }
 * const linkage = yield* Effect.fromResult(
 *   lids.resolveLinkage(Article, operation.data.relationships)
 * )
 * ```
 *
 * @since 0.1.0
 */
import * as Option from "effect/Option";
import * as MutableHashMap from "effect/MutableHashMap";
import * as Record from "effect/Record";
import * as Array from "effect/Array";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type { MetaValue } from "./Handlers.js";
import type * as Relationship from "./Relationship.js";
import type { Any, RefValue } from "./Resource.js";
import { declarationError } from "./internal/errors.js";

/**
 * A ref names a `lid` that was never assigned an id: no earlier operation in
 * the request created a resource of that type with it. {@link LidMap} fails
 * with it; map it to the 4xx your endpoint declares.
 *
 * @example
 * ```ts
 * import { strictEqual } from "node:assert"
 * import { Effect, Schema } from "effect"
 * import { ApiError, Lid, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Article = Resource.make("articles", {
 *   attributes: { title: Schema.NonEmptyString, body: Schema.String }
 * })
 *
 * class UnknownLocalId extends ApiError.make<UnknownLocalId>()("UnknownLocalId", {
 *   status: 422
 * }) {}
 *
 * const lids = Lid.make()
 *
 * const program = Effect.fromResult(
 *   lids.identifier(Article, { type: "articles", lid: "never-created" })
 * ).pipe(
 *   Effect.catchTag("UnknownLidError", (error) => {
 *     strictEqual(error.lid, "never-created")
 *     return Effect.fail(new UnknownLocalId())
 *   })
 * )
 *
 * strictEqual(Effect.runSync(Effect.flip(program))._tag, "UnknownLocalId")
 * ```
 *
 * @since 0.1.0
 * @category errors
 */
export class UnknownLidError extends Schema.TaggedError<
  UnknownLidError,
  { readonly brand: unique symbol }
>()("UnknownLidError", {
  /** The resource type the ref names. */
  type: Schema.String,
  /** The unresolved local id. */
  lid: Schema.String,
}) {
  /**
   * Names the type and local id that did not resolve.
   *
   * @since 0.1.0
   * @category models
   */
  override get message(): string {
    return `Unknown lid "${this.lid}": no "${this.type}" resource with this local id was created by an earlier operation in the request`;
  }
}

/**
 * The minimal runtime shape of relationship linkage holding refs (identifiers
 * that may be lid-based).
 *
 * @since 0.1.0
 * @category models
 */
export interface RefLinkageValue {
  readonly [key: string]: {
    readonly data?: Schema.NullOr<Schema.Schema<RefValue | ReadonlyArray<RefValue>>>["Type"];
    readonly meta?: MetaValue;
  };
}

/**
 * Maps relationship-descriptor records to their resolved (id-based) linkage
 * value type — the shape the resource's own schemas expect:
 *
 *   - `one` → `{ data: identifier }` (never null)
 *   - `optional` → `{ data: identifier | null }`
 *   - `many` → `{ data: identifier[] }`
 *   - `paginated` → excluded (no inline linkage)
 *
 * @since 0.1.0
 * @category models
 */
export type ResolvedLinkage<Res extends Any> = {
  readonly [
    K in keyof Res["relationships"] as Res["relationships"][K]["writable"] extends false ? never : K
  ]?: Res["relationships"][K] extends Relationship.One<infer T>
    ? { readonly data: T["identifier"]["Type"]; readonly meta?: MetaValue }
    : Res["relationships"][K] extends Relationship.Optional<infer T>
      ? { readonly data: Schema.NullOr<T["identifier"]>["Type"]; readonly meta?: MetaValue }
      : Res["relationships"][K] extends Relationship.Many<infer T>
        ? { readonly data: ReadonlyArray<T["identifier"]["Type"]>; readonly meta?: MetaValue }
        : never;
};

/**
 * Tracks the server-assigned ids of resources created with `lid`s while a
 * handler processes a request, and resolves lid-based refs to real
 * identifiers.
 *
 * A `lid` is scoped to its resource **type** (JSON:API 1.1: a `lid` uniquely
 * identifies a resource "by type" locally within the document), so the map is
 * keyed by `(type, lid)`: the same `lid` string may name an article and a
 * person in one request, and a ref resolves only against its own type.
 *
 * Resolution is a `Result` that fails with {@link UnknownLidError} for a lid no
 * earlier operation assigned: `yield* Effect.fromResult(…)` in a handler, and
 * `Effect.catchTag` to answer it with a 4xx error of your own.
 *
 * @since 0.1.0
 * @category models
 */
export interface LidMap {
  /** Records the server-assigned id for a `(type, lid)` pair. */
  readonly assign: (type: string, lid: string, id: string) => void;
  /** The id assigned to a `(type, lid)` pair, or `Option.none()` when none was. */
  readonly id: (type: string, lid: string) => Option.Option<string>;
  /**
   * Resolves a ref (id- or lid-based) to the resource's typed identifier.
   * Fails with {@link UnknownLidError} for an unassigned lid. A ref of another
   * type than the resource's is a mistake in the calling code, and throws.
   */
  readonly identifier: <Res extends Any>(
    resource: Res,
    ref: RefValue,
  ) => Result.Result<Res["identifier"]["Type"], UnknownLidError>;
  /**
   * Resolves every lid-based identifier inside relationship linkage to an
   * id-based identifier — the shape the resource's own relationship schemas
   * expect. Absent linkage resolves to an empty record. Fails with
   * {@link UnknownLidError} for the first unassigned lid.
   */
  readonly resolveLinkage: <Res extends Any>(
    resource: Res,
    relationships?: RefLinkageValue,
  ) => Result.Result<ResolvedLinkage<Res>, UnknownLidError>;
}

// A reference with its `lid` swapped for the server-assigned `id`.
interface ResolvedRef {
  readonly type: string;
  readonly id: string;
}

/**
 * Creates an empty {@link LidMap}.
 *
 * @example
 * ```ts
 * import { deepStrictEqual } from "node:assert"
 * import { Result, Schema } from "effect"
 * import { Lid, Relationship, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Person = Resource.make("people", {
 *   attributes: { firstName: Schema.NonEmptyString, lastName: Schema.NonEmptyString }
 * })
 * const Comment = Resource.make("comments", {
 *   attributes: { body: Schema.NonEmptyString },
 *   relationships: { author: Relationship.one(() => Person) }
 * })
 * const Article = Resource.make("articles", {
 *   attributes: { title: Schema.NonEmptyString, body: Schema.String },
 *   relationships: {
 *     author: Relationship.optional(() => Person),
 *     comments: Relationship.many(() => Comment)
 *   }
 * })
 *
 * const lids = Lid.make()
 *
 * // record the server-assigned id of a resource created with a lid
 * lids.assign("articles", "a1", "42")
 *
 * // resolve a later lid-based ref to a typed identifier
 * deepStrictEqual(
 *   lids.identifier(Article, { type: "articles", lid: "a1" }),
 *   Result.succeed({ type: "articles", id: "42" })
 * )
 *
 * // resolve lid-based identifiers inside relationship linkage
 * lids.assign("comments", "c1", "100")
 * deepStrictEqual(
 *   lids.resolveLinkage(Article, { comments: { data: [{ type: "comments", lid: "c1" }] } }),
 *   Result.succeed({ comments: { data: [{ type: "comments", id: "100" }] } })
 * )
 * ```
 *
 * @since 0.1.0
 * @category constructors
 */
export const make = (): LidMap => {
  // Keyed by type, then lid: a lid is unique by type, not across types.
  const byType = MutableHashMap.empty<string, MutableHashMap.MutableHashMap<string, string>>();
  const assignedId = (type: string, lid: string): Option.Option<string> =>
    Option.flatMap(MutableHashMap.get(byType, type), (ids) => MutableHashMap.get(ids, lid));

  const resolveRef = (ref: RefValue): Result.Result<ResolvedRef, UnknownLidError> =>
    "id" in ref
      ? Result.succeed(ref)
      : Result.map(
          Result.fromOption(
            assignedId(ref.type, ref.lid),
            () => new UnknownLidError({ type: ref.type, lid: ref.lid }),
          ),
          (id) => ({ type: ref.type, id }),
        );

  const resolveData = (
    data: RefLinkageValue[string]["data"],
  ): Result.Result<unknown, UnknownLidError> => {
    if (data === null || data === undefined) return Result.succeed(null);
    return "type" in data ? resolveRef(data) : Result.all(data.map(resolveRef));
  };

  // `_resource` only pins down the return type.
  function resolveLinkage<Res extends Any>(
    resource: Res,
    relationships?: RefLinkageValue,
  ): Result.Result<ResolvedLinkage<Res>, UnknownLidError>;
  // Erased: each linkage keeps its shape with every ref resolved, as
  // `ResolvedLinkage` names.
  function resolveLinkage(
    _resource: Any,
    relationships: RefLinkageValue = {},
  ): Result.Result<Record.ReadonlyRecord<string, unknown>, UnknownLidError> {
    // `fromEntries` defines own members, so one named `__proto__` stays a key
    // instead of re-parenting the result.
    return Result.map(
      Result.all(
        Array.map(Record.toEntries(relationships), ([key, value]) =>
          Result.map(resolveData(value.data), (data) => [key, { ...value, data }] as const),
        ),
      ),
      Record.fromEntries,
    );
  }

  return {
    assign: (type, lid, id) => {
      const ids =
        Option.getOrUndefined(MutableHashMap.get(byType, type)) ??
        MutableHashMap.empty<string, string>();
      MutableHashMap.set(ids, lid, id);
      MutableHashMap.set(byType, type, ids);
    },
    id: assignedId,
    identifier: (resource, ref) => {
      if (ref.type !== resource.type) {
        throw declarationError(
          `Ref type "${ref.type}" does not match resource type "${resource.type}"`,
        );
      }
      return resolveRef(ref);
    },
    resolveLinkage,
  };
};
