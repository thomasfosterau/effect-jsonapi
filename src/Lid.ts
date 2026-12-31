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
 * const ref = lids.identifier(Article, operation.ref)          // { type, id }
 * const linkage = lids.resolveLinkage(Article, operation.data.relationships)
 * ```
 *
 * @since 0.1.0
 */
import * as Option from "effect/Option";
import * as MutableHashMap from "effect/MutableHashMap";
import * as Record from "effect/Record";
import * as Array from "effect/Array";
import type * as Schema from "effect/Schema";
import * as Types from "effect/Types";
import type { MetaValue } from "./Handlers.js";
import type * as Relationship from "./Relationship.js";
import type { Any, RefValue } from "./Resource.js";
import { declarationError } from "./internal/errors.js";

/**
 * Thrown when resolving a ref whose `lid` was never assigned an id — the
 * client referenced a local id that no earlier operation declared.
 *
 * @example
 * ```ts
 * import { Effect, Schema } from "effect"
 * import { Lid, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Article = Resource.make("articles", {
 *   attributes: { title: Schema.NonEmptyString, body: Schema.String }
 * })
 *
 * const lids = Lid.make()
 *
 * // converting the thrown error into an Effect failure
 * const program = Effect.try({
 *   try: () => lids.identifier(Article, { type: "articles", lid: "never-created" }),
 *   catch: (error) =>
 *     error instanceof Lid.UnknownLidError ? error : new Error(String(error))
 * })
 * ```
 *
 * @since 0.1.0
 * @category errors
 */
export class UnknownLidError extends Error {
  /**
   * The error name (`"UnknownLidError"`).
   *
   * @since 0.1.0
   * @category models
   */
  override readonly name = "UnknownLidError";
  /**
   * The unresolved local id that no earlier operation in the request created.
   *
   * @since 0.1.0
   * @category models
   */
  readonly lid: string;
  constructor(lid: string) {
    super(
      `Unknown lid "${lid}": no resource with this local id was created by an earlier operation in the request`,
    );
    this.lid = lid;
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
 * Resolution throws {@link UnknownLidError} for lids no earlier operation
 * assigned — convert it to your 4xx error of choice with `Effect.try`.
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
   * Throws {@link UnknownLidError} for unassigned lids.
   */
  readonly identifier: <Res extends Any>(resource: Res, ref: RefValue) => Res["identifier"]["Type"];
  /**
   * Resolves every lid-based identifier inside relationship linkage to an
   * id-based identifier — the shape the resource's own relationship schemas
   * expect. Absent linkage resolves to an empty record. Throws
   * {@link UnknownLidError} for unassigned lids.
   */
  readonly resolveLinkage: <Res extends Any>(
    resource: Res,
    relationships?: RefLinkageValue,
  ) => ResolvedLinkage<Res>;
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
 * import { Schema } from "effect"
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
 * const id = lids.identifier(Article, { type: "articles", lid: "a1" }) // { type: "articles", id: "42" }
 *
 * // resolve lid-based identifiers inside relationship linkage
 * lids.assign("comments", "c1", "100")
 * const linkage = lids.resolveLinkage(Article, {
 *   comments: { data: [{ type: "comments", lid: "c1" }] }
 * })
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

  const resolveRef = (ref: RefValue): ResolvedRef => {
    if ("id" in ref) return ref;
    return Option.match(assignedId(ref.type, ref.lid), {
      onNone: () => {
        throw new UnknownLidError(ref.lid);
      },
      onSome: (id) => ({ type: ref.type, id }),
    });
  };

  // `_resource` only pins down the return type.
  function resolveLinkage<Res extends Any>(
    resource: Res,
    relationships?: RefLinkageValue,
  ): ResolvedLinkage<Res>;
  // Erased: each linkage keeps its shape with every ref resolved, as
  // `ResolvedLinkage` names.
  function resolveLinkage(
    _resource: Any,
    relationships?: RefLinkageValue,
  ): Record.ReadonlyRecord<string, unknown> {
    if (relationships === undefined) return {};
    const resolved: Types.Mutable<Record.ReadonlyRecord<string, unknown>> = {};
    Array.forEach(Record.toEntries(relationships), ([key, value]) => {
      const linkage = value.data;
      // An own data property, so a member named `__proto__` stays a key
      // instead of re-parenting `resolved` (plain assignment would).
      Object.defineProperty(resolved, key, {
        value: {
          ...value,
          data:
            linkage === null || linkage === undefined
              ? null
              : "type" in linkage
                ? resolveRef(linkage)
                : linkage.map(resolveRef),
        },
        enumerable: true,
        writable: true,
        configurable: true,
      });
    });
    return resolved;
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
