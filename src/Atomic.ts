/**
 * JSON:API Atomic Operations extension.
 *
 * Models the {@link https://jsonapi.org/ext/atomic/ atomic operations extension}:
 * a single request carrying an ordered list of operations — creating, updating
 * and deleting resources or relationships — that the server processes
 * atomically (all succeed, or none are applied).
 *
 * Everything is derived from {@link Resource} definitions, like the rest of
 * the library. The operations derived for a resource are, exactly:
 *
 * | Operation                                | Wire form                                          |
 * | ---------------------------------------- | -------------------------------------------------- |
 * | `add`                                    | `{ op: "add", data: { type, lid?, attributes, relationships } }` |
 * | `update`                                 | `{ op: "update", data: { type, id \| lid, attributes?, relationships? } }` |
 * | `remove`                                 | `{ op: "remove", ref: { type, id \| lid } }`       |
 * | per `one` relationship: `update`         | `{ op: "update", ref: { type, id \| lid, relationship }, data: ref }` |
 * | per `optional` relationship: `update`    | `{ op: "update", ref: { type, id \| lid, relationship }, data: ref \| null }` |
 * | per `many` / `paginated` relationship: `add` / `update` / `remove` | `{ op, ref: { type, id \| lid, relationship }, data: [refs] }` |
 *
 * Like create/update payloads, the `relationships` linkage inside `add` /
 * `update` operations covers the non-`paginated` relationships (required `one`
 * relationships must be present when adding); `paginated` relationships are
 * managed through their relationship operations instead. And like
 * `createPayload`, an `add` declares no `id`: a client-generated `data.id` is
 * rejected, and `Middleware.SchemaErrors` answers the request with 403
 * Forbidden naming `/atomic:operations/N/data/id`.
 *
 * {@link operationsFor} returns this set as a named, introspectable record of
 * schemas; {@link Operations} / {@link RequestDocument} build the request
 * union from it.
 *
 * ```ts skip-type-checking
 * // The endpoint (one per api, conventionally POST /operations):
 * const operations = Group.make("operations",
 *   Endpoint.operations([Article, Comment])
 * )
 *
 * // A client request: create an article and a comment linked to it,
 * // atomically. The article doesn't exist yet, so it is referenced by `lid`.
 * yield* client.operations.operations({
 *   payload: Atomic.request(
 *     Atomic.add(Article, {
 *       lid: "a1",
 *       attributes: { title: "Hello" },
 *       relationships: { author: { data: Person.ref("9") } }
 *     }),
 *     Atomic.add(Comment, {
 *       lid: "c1",
 *       attributes: { body: "First!" },
 *       relationships: { author: { data: Person.ref("9") } }
 *     }),
 *     Atomic.addToRelationship(Article, { lid: "a1" }, "comments", [Comment.lidRef("c1")])
 *   )
 * })
 * ```
 *
 * @see {@link https://jsonapi.org/ext/atomic/}
 * @since 0.1.0
 */
import * as Record from "effect/Record";
import * as Array from "effect/Array";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { atomicMembers } from "./internal/atomicExtension.js";
import { named } from "./internal/components.js";
import { AnyMeta, JsonApiObject, TopLevelLinks } from "./Document.js";
import type { LinksValue, MetaValue, ResourceValue } from "./Handlers.js";
import { ATOMIC_EXTENSION_URI, ATOMIC_MEDIA_TYPE } from "./internal/media.js";
import { refusingClientId } from "./internal/refusedClientId.js";
import {
  defaultMaxUndeclaredMemberErrors,
  validateCarriedCap,
  wireStruct,
} from "./internal/schemaExt.js";
import { renamedLiterals } from "./internal/codecs.js";
import * as Relationship from "./Relationship.js";
import type { Relationships } from "./Relationship.js";
import type {
  Any,
  ClientIdOf,
  ClientIdPresence,
  CreateAttributes,
  DeclaredAttributesOf,
  HasRequiredRelationship,
  RefValue,
  RelationshipName,
  ToManyName,
  UpdateAttributes,
  WireNameOf,
  WireStruct,
} from "./Resource.js";
import {
  createAttributeFields,
  declaredAttributes,
  extensionMembers,
  memberNames,
  Ref,
  updateAttributeFields,
} from "./Resource.js";
import { definedMember } from "./internal/members.js";

// ---------------------------------------------------------------------------
// Extension constants
// ---------------------------------------------------------------------------

/**
 * The atomic operations extension URI:
 * `"https://jsonapi.org/ext/atomic"`.
 *
 * Pass it to `Middleware.layerWith({ extensions: [Atomic.EXTENSION_URI] })` so
 * content negotiation accepts the extension media type.
 *
 * @since 0.1.0
 * @category constants
 */
export const EXTENSION_URI: string = ATOMIC_EXTENSION_URI;

/**
 * The JSON:API media type carrying the atomic operations `ext` parameter:
 * `'application/vnd.api+json;ext="https://jsonapi.org/ext/atomic"'`.
 *
 * @since 0.1.0
 * @category constants
 */
export const MEDIA_TYPE: string = ATOMIC_MEDIA_TYPE;

/**
 * A ready-made top-level `jsonapi` member value advertising support for the
 * atomic operations extension.
 *
 * @since 0.1.0
 * @category constants
 */
export const jsonapi: JsonApiObject = { version: "1.1", ext: [ATOMIC_EXTENSION_URI] };

// ---------------------------------------------------------------------------
// Operation refs (atomic-specific: with / without a `relationship` member)
// ---------------------------------------------------------------------------

/**
 * A ref to a resource *as a whole* — the target of resource-level `update` /
 * `remove` operations.
 *
 * Structurally a `Ref` (id- or lid-based, see `Resource.Ref`) whose
 * `relationship` member is forbidden (`optionalKey(Never)`), which is what
 * makes the operation union unambiguous: a ref carrying `relationship` can
 * only decode as a relationship operation.
 *
 * @since 0.1.0
 * @category models
 */
export interface ResourceRef<Res extends Any> extends Schema.Union<
  readonly [
    Schema.Struct<{
      readonly type: Schema.tag<Res["type"]>;
      readonly id: Res["Id"];
      readonly meta: Schema.optionalKey<typeof AnyMeta>;
      readonly relationship: Schema.optionalKey<typeof Schema.Never>;
    }>,
    Schema.Struct<{
      readonly type: Schema.tag<Res["type"]>;
      readonly lid: Schema.String;
      readonly meta: Schema.optionalKey<typeof AnyMeta>;
      readonly relationship: Schema.optionalKey<typeof Schema.Never>;
    }>,
  ]
> {}

/**
 * Creates the resource-ref schema for a resource.
 *
 * @since 0.1.0
 * @category constructors
 */
export function ResourceRef<Res extends Any>(resource: Res): ResourceRef<Res>;
// Erased: the union is the two ref structs `ResourceRef` spells.
export function ResourceRef(resource: Any): Schema.Top {
  return Schema.Union([
    Schema.Struct({
      type: Schema.tag(resource.type),
      id: resource.Id,
      meta: Schema.optionalKey(AnyMeta),
      relationship: Schema.optionalKey(Schema.Never),
    }),
    Schema.Struct({
      type: Schema.tag(resource.type),
      lid: Schema.String,
      meta: Schema.optionalKey(AnyMeta),
      relationship: Schema.optionalKey(Schema.Never),
    }),
  ]);
}

/**
 * A ref to one of a resource's relationships — the target of relationship
 * operations: `{ type, id | lid, relationship }`.
 *
 * @see {@link https://jsonapi.org/ext/atomic/#auto-id-updating-to-one-relationships}
 * @since 0.1.0
 * @category models
 */
export interface RelationshipRef<Res extends Any, K extends string> extends Schema.Union<
  readonly [
    Schema.Struct<{
      readonly type: Schema.tag<Res["type"]>;
      readonly id: Res["Id"];
      readonly relationship: RelationshipTag<Res, K>;
    }>,
    Schema.Struct<{
      readonly type: Schema.tag<Res["type"]>;
      readonly lid: Schema.String;
      readonly relationship: RelationshipTag<Res, K>;
    }>,
  ]
> {}

/**
 * A relationship ref's `relationship` member: relationship `K`'s key once
 * decoded, its wire name (`Resource.make`'s `memberNames`) on the wire.
 *
 * @since 0.24.0
 * @category models
 */
export type RelationshipTag<Res extends Any, K extends string> =
  WireNameOf<Res["relationships"][K], K> extends K
    ? Schema.tag<K>
    : Schema.Codec<K, WireNameOf<Res["relationships"][K], K>>;

/**
 * Creates the relationship-ref schema for one of a resource's relationships.
 *
 * @since 0.1.0
 * @category constructors
 */
export function RelationshipRef<Res extends Any, const K extends RelationshipName<Res>>(
  resource: Res,
  relationship: K,
): RelationshipRef<Res, K>;
// Erased: the union is the two ref structs `RelationshipRef` spells, its tag
// decoding to `relationship` and encoding to its wire name.
export function RelationshipRef(resource: Any, relationship: string): Schema.Top {
  const wire = memberNames(resource)[relationship];
  const tag =
    wire === undefined
      ? Schema.tag(relationship)
      : renamedLiterals(
          [relationship],
          () => wire,
          () => ({}),
        );
  return Schema.Union([
    Schema.Struct({ type: Schema.tag(resource.type), id: resource.Id, relationship: tag }),
    Schema.Struct({ type: Schema.tag(resource.type), lid: Schema.String, relationship: tag }),
  ]);
}

// ---------------------------------------------------------------------------
// Relationship linkage inside operations (refs may be lid-based)
// ---------------------------------------------------------------------------

/**
 * The linkage of a required (`one`) to-one relationship inside an operation:
 * like the resource's own relationship schema, but identifiers may be
 * lid-based.
 *
 * @since 0.1.0
 * @category models
 */
export interface OneRefSchema<Res extends Any> extends Schema.Struct<{
  readonly data: Ref<Res>;
  readonly meta: Schema.optionalKey<typeof AnyMeta>;
}> {}

/**
 * The linkage of an `optional` (nullable) to-one relationship inside an
 * operation.
 *
 * @since 0.1.0
 * @category models
 */
export interface OptionalRefSchema<Res extends Any> extends Schema.Struct<{
  readonly data: Schema.NullOr<Ref<Res>>;
  readonly meta: Schema.optionalKey<typeof AnyMeta>;
}> {}

/**
 * The linkage of an inline (`many`) to-many relationship inside an operation.
 *
 * @since 0.1.0
 * @category models
 */
export interface ManyRefSchema<Res extends Any> extends Schema.Struct<{
  readonly data: Schema.$Array<Ref<Res>>;
  readonly meta: Schema.optionalKey<typeof AnyMeta>;
}> {}

/**
 * The operation-linkage schema of a relationship descriptor (id- or lid-based
 * identifiers). `paginated` relationships have none — their linkage is managed
 * through relationship operations, not inline.
 *
 * @since 0.1.0
 * @category type-level
 */
export type RefSchemaFor<D> =
  D extends Relationship.One<infer T>
    ? OneRefSchema<T>
    : D extends Relationship.Optional<infer T>
      ? OptionalRefSchema<T>
      : D extends Relationship.Many<infer T>
        ? ManyRefSchema<T>
        : never;

const refSchemaFor = (descriptor: Relationship.Descriptor): Schema.Top => {
  const data =
    descriptor.kind === "one"
      ? Ref(descriptor.ref)
      : descriptor.kind === "optional"
        ? Schema.NullOr(Ref(descriptor.ref))
        : Schema.Array(Ref(descriptor.ref));
  return Schema.Struct({
    data,
    meta: Schema.optionalKey(AnyMeta),
  });
};

// Resolves to `T` for every concrete relationship record; needed because the
// conditional mapped types below can't be proven to satisfy `Struct.Fields`
// while `Rels` is still generic.
type AsFields<T> = T extends Schema.Struct.Fields ? T : never;

/**
 * The relationship fields of an `add` operation's `data` — mirrors the create
 * payload: required `one` relationships must be present, `optional` / `many`
 * are optional, `paginated` are excluded. Identifiers may be lid-based.
 *
 * @since 0.1.0
 * @category type-level
 */
export type AddRelationshipFields<Rels extends Relationships> = {
  readonly [
    K in keyof Rels as Rels[K]["writable"] extends false ? never : K
  ]: Rels[K] extends Relationship.One<Any>
    ? RefSchemaFor<Rels[K]>
    : Schema.optionalKey<RefSchemaFor<Rels[K]>>;
};

/**
 * The `relationships` member of an `add` operation: a required key when the
 * resource has required (`one`) relationships, optional otherwise.
 *
 * @since 0.1.0
 * @category type-level
 */
export type AddRelationshipsMember<Rels extends Relationships> =
  HasRequiredRelationship<Rels> extends true
    ? WireStruct<Schema.Struct<AsFields<AddRelationshipFields<Rels>>>, Rels>
    : Schema.optionalKey<WireStruct<Schema.Struct<AsFields<AddRelationshipFields<Rels>>>, Rels>>;

/**
 * The relationship fields of an `update` operation's `data` — mirrors the
 * update payload: every non-`paginated` relationship, each optional (PATCH
 * semantics). Identifiers may be lid-based.
 *
 * @since 0.1.0
 * @category type-level
 */
export type UpdateRelationshipFields<Rels extends Relationships> = {
  readonly [K in keyof Rels as Rels[K]["writable"] extends false ? never : K]: Schema.optionalKey<
    RefSchemaFor<Rels[K]>
  >;
};

// How many undeclared members each operation member reports at its own path:
// the resource's own cap, which every definition `Resource.make` builds
// carries, or the default for a hand-rolled `Any` that carries none. A
// hand-rolled `Any`'s cap was never through `Resource.make`'s validation, so it
// is validated here by the same rule, and a bad one throws when the operation
// schema is defined, as `Resource.make` throws when the resource is.
const maxUndeclaredMemberErrorsOf = (operation: string, resource: Any): number =>
  validateCarriedCap(
    `Atomic.${operation}("${resource.type}")`,
    resource.maxUndeclaredMemberErrors ?? defaultMaxUndeclaredMemberErrors,
  );

// Runtime construction of the add / update operation relationship members.
const addRelationshipMembers = (resource: Any, cap: number) => {
  const relationships = resource.relationships;
  const fields: Record<string, Schema.Top> = {};
  const entries = Record.toEntries(relationships);
  Array.forEach(entries, ([key, descriptor]) => {
    if (!descriptor.writable) return;
    fields[key] =
      descriptor.kind === "one"
        ? refSchemaFor(descriptor)
        : Schema.optionalKey(refSchemaFor(descriptor));
  });
  const required = Array.some(
    entries,
    ([, descriptor]) => descriptor.kind === "one" && descriptor.writable,
  );
  return { struct: wireStruct(fields, memberNames(resource), cap), required };
};

const updateRelationshipFields = (resource: Any, cap: number): Schema.Top => {
  const fields: Record<string, Schema.Top> = {};
  Array.forEach(Record.toEntries(resource.relationships), ([key, descriptor]) => {
    if (!descriptor.writable) return;
    fields[key] = Schema.optionalKey(refSchemaFor(descriptor));
  });
  return wireStruct(fields, memberNames(resource), cap);
};

// ---------------------------------------------------------------------------
// Resource operations: add / update / remove
// ---------------------------------------------------------------------------

/**
 * An `add` operation: creates a resource. The operation's `data` is the
 * resource to create — no `id` (the server assigns one), an optional `lid` so
 * later operations in the same request can reference it, and relationship
 * linkage that may itself be lid-based (required `one` relationships must be
 * present, `paginated` relationships are excluded). Unless `ClientId` accepts
 * one, a client-generated `data.id` is rejected rather than dropped, which
 * `Middleware.SchemaErrors` answers with 403 Forbidden naming
 * `/atomic:operations/N/data/id`.
 *
 * @see {@link https://jsonapi.org/ext/atomic/#auto-id-creating-resources}
 * @since 0.1.0
 * @category models
 */
export interface AddOperation<
  Res extends Any,
  ClientId extends false | ClientIdPresence = ClientIdOf<Res>,
> extends Schema.Struct<{
  readonly op: Schema.tag<"add">;
  readonly data: Schema.Struct<AddDataFields<Res, ClientId>>;
  readonly meta: Schema.optionalKey<typeof AnyMeta>;
}> {}

// The members a resource's extensions put on its resource object: the ones
// named with a namespace.
type ExtensionFields<Res extends Any> = {
  readonly [
    K in keyof Res["fields"] as K extends `${string}:${string}` ? K : never
  ]: Res["fields"][K];
};

/**
 * The fields of an `add` operation's `data`: `type`, `lid`, `attributes` and
 * `relationships`, the members of the resource's extensions, and an `id` decoded with the resource's `Id` when
 * `ClientId` accepts a client-generated one.
 *
 * @since 0.25.0
 * @category models
 */
export type AddDataFields<
  Res extends Any,
  ClientId extends false | ClientIdPresence = ClientIdOf<Res>,
> = {
  readonly type: Schema.tag<Res["type"]>;
  readonly lid: Schema.optionalKey<Schema.String>;
  readonly attributes: WireStruct<
    Schema.Struct<CreateAttributes<DeclaredAttributesOf<Res>>>,
    DeclaredAttributesOf<Res>
  >;
  readonly relationships: AddRelationshipsMember<Res["relationships"]>;
} & ExtensionFields<Res> &
  ([ClientId] extends [ClientIdPresence]
    ? {
        readonly id: ClientId extends "required" ? Res["Id"] : Schema.optionalKey<Res["Id"]>;
      }
    : unknown) extends infer F extends Schema.Struct.Fields
  ? { readonly [K in keyof F]: F[K] }
  : never;

/**
 * Options for {@link AddOperation}, {@link operationsFor},
 * {@link Operations} and {@link RequestDocument}.
 *
 * @since 0.25.0
 * @category models
 */
export interface OperationOptions<ClientId extends false | ClientIdPresence = false> {
  /**
   * Whether an `add` accepts a client-generated `data.id`, decoded with the
   * resource's `Id` schema: `"optional"`, `"required"`, or `false`, which
   * answers one with 403 Forbidden at `/atomic:operations/N/data/id`
   * (§Client-Generated IDs). Defaults to each resource's own `clientId`
   * (`Resource.make`'s option), itself `false` by default; when given, it
   * applies to every resource.
   */
  readonly clientId?: ClientId;
}

/**
 * Creates the `add` operation schema for a resource. Its `data.attributes` and
 * `data.relationships` members reject, when decoding and when encoding, every
 * member they don't declare, as `createPayload`'s do. Its `data` rejects an
 * `id`, when decoding and when encoding, as `createPayload`'s does: the
 * operation does not support client-generated ids unless `clientId` opts in
 * (`"optional"` or `"required"`), which declares `data.id` with the
 * resource's `Id` schema instead.
 *
 * @since 0.1.0
 * @category schemas
 */
export function AddOperation<
  Res extends Any,
  const ClientId extends false | ClientIdPresence = ClientIdOf<Res>,
>(resource: Res, options?: OperationOptions<ClientId>): AddOperation<Res, ClientId>;
// Erased: the struct has exactly the fields `AddDataFields` names for its
// `ClientId`.
export function AddOperation(
  resource: Any,
  options?: OperationOptions<false | ClientIdPresence>,
): Schema.Top {
  const cap = maxUndeclaredMemberErrorsOf("AddOperation", resource);
  const { required, struct } = addRelationshipMembers(resource, cap);
  const fields = {
    type: Schema.tag(resource.type),
    lid: Schema.optionalKey(Schema.String),
    // From the *declared* map, so input-only attributes (`resource: false`)
    // are accepted here exactly as in `createPayload`.
    attributes: wireStruct(
      createAttributeFields(declaredAttributes(resource)),
      memberNames(resource),
      cap,
    ),
    relationships: required ? struct : Schema.optionalKey(struct),
    ...extensionMembers(resource),
  };
  const clientId = options?.clientId ?? resource.clientId ?? false;
  return Schema.Struct({
    op: Schema.tag("add"),
    data:
      clientId === false
        ? // A `data.id` is a client-generated id, which this operation does
          // not support: rejected at `data/id` rather than dropped, and
          // answered 403 by `Middleware.SchemaErrors`.
          refusingClientId(Schema.Struct(fields))
        : Schema.Struct({
            ...fields,
            id: clientId === "required" ? resource.Id : Schema.optionalKey(resource.Id),
          }),
    meta: Schema.optionalKey(AnyMeta),
  });
}

/**
 * An `update` operation: updates a resource. The target is named by the
 * operation's `data` (`type` plus `id` — or `lid`, for resources created
 * earlier in the same request); attributes and relationships are partial,
 * `paginated` relationships are excluded.
 *
 * @see {@link https://jsonapi.org/ext/atomic/#auto-id-updating-resources}
 * @since 0.1.0
 * @category models
 */
export interface UpdateOperation<Res extends Any> extends Schema.Struct<{
  readonly op: Schema.tag<"update">;
  readonly ref: Schema.optionalKey<ResourceRef<Res>>;
  readonly data: Schema.Struct<
    {
      readonly type: Schema.tag<Res["type"]>;
      readonly id: Schema.optionalKey<Res["Id"]>;
      readonly lid: Schema.optionalKey<Schema.String>;
      readonly attributes: Schema.optionalKey<
        WireStruct<
          Schema.Struct<UpdateAttributes<DeclaredAttributesOf<Res>>>,
          DeclaredAttributesOf<Res>
        >
      >;
      readonly relationships: Schema.optionalKey<
        WireStruct<
          Schema.Struct<AsFields<UpdateRelationshipFields<Res["relationships"]>>>,
          Res["relationships"]
        >
      >;
    } & ExtensionFields<Res>
  >;
  readonly meta: Schema.optionalKey<typeof AnyMeta>;
}> {}

/**
 * Creates the `update` operation schema for a resource. Its `data.attributes`
 * and `data.relationships` members reject, when decoding and when encoding,
 * every member they don't declare, as `updatePayload`'s do.
 *
 * @since 0.1.0
 * @category schemas
 */
export function UpdateOperation<Res extends Any>(resource: Res): UpdateOperation<Res>;
// Erased: the struct is the one `UpdateOperation` spells.
export function UpdateOperation(resource: Any): Schema.Top {
  const cap = maxUndeclaredMemberErrorsOf("UpdateOperation", resource);
  return Schema.Struct({
    op: Schema.tag("update"),
    ref: Schema.optionalKey(ResourceRef(resource)),
    data: Schema.Struct({
      type: Schema.tag(resource.type),
      id: Schema.optionalKey(resource.Id),
      lid: Schema.optionalKey(Schema.String),
      attributes: Schema.optionalKey(
        wireStruct(updateAttributeFields(declaredAttributes(resource)), memberNames(resource), cap),
      ),
      relationships: Schema.optionalKey(updateRelationshipFields(resource, cap)),
      ...extensionMembers(resource),
    }),
    meta: Schema.optionalKey(AnyMeta),
  });
}

/**
 * A `remove` operation: deletes the resource targeted by `ref`.
 *
 * @see {@link https://jsonapi.org/ext/atomic/#auto-id-deleting-resources}
 * @since 0.1.0
 * @category models
 */
export interface RemoveOperation<Res extends Any> extends Schema.Struct<{
  readonly op: Schema.tag<"remove">;
  readonly ref: ResourceRef<Res>;
  readonly meta: Schema.optionalKey<typeof AnyMeta>;
}> {}

/**
 * Creates the `remove` operation schema for a resource.
 *
 * @since 0.1.0
 * @category schemas
 */
export const RemoveOperation = <Res extends Any>(resource: Res): RemoveOperation<Res> =>
  Schema.Struct({
    op: Schema.tag("remove"),
    ref: ResourceRef(resource),
    meta: Schema.optionalKey(AnyMeta),
  });

// ---------------------------------------------------------------------------
// Relationship operations
// ---------------------------------------------------------------------------

/**
 * An `update` operation on a to-one relationship: replaces the linkage.
 *
 * `Data` is the target's ref for required (`one`) relationships — which can
 * never be cleared — or the target's ref / `null` for `optional` ones.
 *
 * @see {@link https://jsonapi.org/ext/atomic/#auto-id-updating-to-one-relationships}
 * @since 0.1.0
 * @category models
 */
export interface UpdateToOneRelationshipOperation<
  Res extends Any,
  K extends string,
  Data extends Schema.Top,
> extends Schema.Struct<{
  readonly op: Schema.tag<"update">;
  readonly ref: RelationshipRef<Res, K>;
  readonly data: Data;
  readonly meta: Schema.optionalKey<typeof AnyMeta>;
}> {}

/**
 * An operation on a to-many relationship (`many` or `paginated`): `add`
 * appends members, `update` replaces all members, `remove` deletes members.
 *
 * @see {@link https://jsonapi.org/ext/atomic/#auto-id-updating-to-many-relationships}
 * @since 0.1.0
 * @category models
 */
export interface ToManyRelationshipOperation<
  Op extends "add" | "update" | "remove",
  Res extends Any,
  K extends string,
  T extends Any,
> extends Schema.Struct<{
  readonly op: Schema.tag<Op>;
  readonly ref: RelationshipRef<Res, K>;
  readonly data: Schema.$Array<Ref<T>>;
  readonly meta: Schema.optionalKey<typeof AnyMeta>;
}> {}

// ---------------------------------------------------------------------------
// The operations derived for a resource, as an introspectable record
// ---------------------------------------------------------------------------

/**
 * The operations derived for one relationship, by kind:
 *
 *   - `one` → `update` (data: the target's ref — never null)
 *   - `optional` → `update` (data: the target's ref or null)
 *   - `many` / `paginated` → `add` / `update` / `remove` (data: an array of refs)
 *
 * @since 0.1.0
 * @category type-level
 */
export type RelationshipOperationsFor<Res extends Any, K extends string, Rel> =
  Rel extends Relationship.One<infer T>
    ? {
        /** Replace the to-one linkage with another identifier (required: never null). */
        readonly update: UpdateToOneRelationshipOperation<Res, K, Ref<T>>;
      }
    : Rel extends Relationship.Optional<infer T>
      ? {
          /** Replace the to-one linkage with an identifier, or `null` to clear it. */
          readonly update: UpdateToOneRelationshipOperation<Res, K, Schema.NullOr<Ref<T>>>;
        }
      : Rel extends Relationship.ToMany<infer T>
        ? {
            /** Append members to the to-many linkage. */
            readonly add: ToManyRelationshipOperation<"add", Res, K, T>;
            /** Replace all members of the to-many linkage. */
            readonly update: ToManyRelationshipOperation<"update", Res, K, T>;
            /** Delete members from the to-many linkage. */
            readonly remove: ToManyRelationshipOperation<"remove", Res, K, T>;
          }
        : never;

/**
 * Every operation derived for a resource, as a named record of schemas —
 * the single source of truth the request document union is built from, and
 * the answer to "what operations exist for this resource?".
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Atomic, Relationship, Resource } from "@thomasfosterau/effect-jsonapi"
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
 * const ops = Atomic.operationsFor(Article)
 * ops.add                              // create an article
 * ops.update                           // update an article
 * ops.remove                           // delete an article
 * ops.relationships.author.update      // replace its author (`one`: never null)
 * ops.relationships.comments.add       // append comments (`paginated` to-many)
 * ops.relationships.comments.update    // replace all comments
 * ops.relationships.comments.remove    // delete comments from the linkage
 * ```
 *
 * @since 0.1.0
 * @category models
 */
export interface ResourceOperations<
  Res extends Any,
  ClientId extends false | ClientIdPresence = ClientIdOf<Res>,
> {
  /** `{ op: "add", data: { type, lid?, attributes, relationships } }` — create the resource. */
  readonly add: AddOperation<Res, ClientId>;
  /** `{ op: "update", data: { type, id | lid, attributes?, relationships? } }` — update the resource. */
  readonly update: UpdateOperation<Res>;
  /** `{ op: "remove", ref: { type, id | lid } }` — delete the resource. */
  readonly remove: RemoveOperation<Res>;
  /** Operations on each of the resource's relationships, by relationship key. */
  readonly relationships: {
    readonly [K in RelationshipName<Res>]: RelationshipOperationsFor<
      Res,
      K,
      Res["relationships"][K]
    >;
  };
}

// `operationsFor`'s result with its resource erased.
interface ErasedOperations {
  readonly add: Schema.Top;
  readonly update: Schema.Top;
  readonly remove: Schema.Top;
  readonly relationships: Record.ReadonlyRecord<string, Record.ReadonlyRecord<string, Schema.Top>>;
}

/**
 * Derives the full set of operations for a resource: resource-level
 * add / update / remove plus the operations of each of its relationships.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Atomic, Relationship, Resource } from "@thomasfosterau/effect-jsonapi"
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
 * const ops = Atomic.operationsFor(Article)
 * Object.keys(ops)                 // ["add", "update", "remove", "relationships"]
 * Object.keys(ops.relationships)   // the resource's relationship keys
 * ```
 *
 * @since 0.1.0
 * @category constructors
 */
export function operationsFor<
  Res extends Any,
  const ClientId extends false | ClientIdPresence = ClientIdOf<Res>,
>(resource: Res, options?: OperationOptions<ClientId>): ResourceOperations<Res, ClientId>;
// Erased over the relationship keys and operations, which the overload names.
export function operationsFor(
  resource: Any,
  options?: OperationOptions<false | ClientIdPresence>,
): ErasedOperations {
  const relationships: Record<string, Record<string, Schema.Top>> = {};
  Array.forEach(Record.toEntries(resource.relationships), ([key, descriptor]) => {
    const ref = RelationshipRef(resource, key);
    if (Relationship.isToOne(descriptor)) {
      relationships[key] = {
        update: Schema.Struct({
          op: Schema.tag("update"),
          ref,
          data:
            descriptor.kind === "one" ? Ref(descriptor.ref) : Schema.NullOr(Ref(descriptor.ref)),
          meta: Schema.optionalKey(AnyMeta),
        }),
      };
    } else {
      const data = Schema.Array(Ref(descriptor.ref));
      relationships[key] = Record.fromEntries(
        (["add", "update", "remove"] as const).map((op) => [
          op,
          Schema.Struct({
            op: Schema.tag(op),
            ref,
            data,
            meta: Schema.optionalKey(AnyMeta),
          }),
        ]),
      );
    }
  });
  return {
    add: AddOperation(resource, options),
    update: UpdateOperation(resource),
    remove: RemoveOperation(resource),
    relationships,
  };
}

// ---------------------------------------------------------------------------
// The operation union and the request document
// ---------------------------------------------------------------------------

/**
 * The union of relationship operations legal for a resource, derived from its
 * relationship descriptors.
 *
 * @since 0.1.0
 * @category type-level
 */
export type RelationshipOperation<Res extends Any> = {
  [K in RelationshipName<Res>]: Res["relationships"][K] extends Relationship.One<infer T>
    ? UpdateToOneRelationshipOperation<Res, K, Ref<T>>
    : Res["relationships"][K] extends Relationship.Optional<infer T>
      ? UpdateToOneRelationshipOperation<Res, K, Schema.NullOr<Ref<T>>>
      : Res["relationships"][K] extends Relationship.ToMany<infer T>
        ? | ToManyRelationshipOperation<"add", Res, K, T>
          | ToManyRelationshipOperation<"update", Res, K, T>
          | ToManyRelationshipOperation<"remove", Res, K, T>
        : never;
}[RelationshipName<Res>];

/**
 * Every operation legal for a resource: its relationship operations plus
 * resource-level add / update / remove — the union of everything in
 * {@link operationsFor}.
 *
 * Distributes over unions of resource definitions.
 *
 * @since 0.1.0
 * @category type-level
 */
export type Operation<
  Res extends Any,
  ClientId extends false | ClientIdPresence = never,
> = Res extends Any
  ? | RelationshipOperation<Res>
    | AddOperation<Res, [ClientId] extends [never] ? ClientIdOf<Res> : ClientId>
    | UpdateOperation<Res>
    | RemoveOperation<Res>
  : never;

/**
 * The schema of the operation union across a set of resources.
 *
 * @since 0.1.0
 * @category models
 */
export interface Operations<
  Res extends Any,
  ClientId extends false | ClientIdPresence = never,
> extends Schema.Union<ReadonlyArray<Operation<Res, ClientId>>> {}

// Flattens one resource's operations record into union members. Relationship
// operations come before resource operations: their refs carry a
// `relationship` member, which resource-operation refs forbid, so decoding is
// unambiguous.
const flattenOperations = (
  operations: ResourceOperations<Any, false | ClientIdPresence>,
): Array<Schema.Top> => [
  ...Record.values(operations.relationships).flatMap((ops) =>
    Record.values<string, Schema.Top>(ops),
  ),
  operations.add,
  operations.update,
  operations.remove,
];

/**
 * Creates the operation union schema for a set of resources — the union of
 * every schema in each resource's {@link operationsFor} record.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Atomic, Relationship, Resource } from "@thomasfosterau/effect-jsonapi"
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
 * const Operations = Atomic.Operations([Article, Comment])
 * ```
 *
 * @since 0.1.0
 * @category schemas
 */
export function Operations<
  const Resources extends ReadonlyArray<Any>,
  const ClientId extends false | ClientIdPresence = never,
>(
  resources: Resources,
  options?: OperationOptions<ClientId>,
): Operations<Resources[number], ClientId>;
export function Operations(
  resources: ReadonlyArray<Any>,
  options?: OperationOptions<false | ClientIdPresence>,
): Schema.Top {
  return Schema.Union(
    resources.flatMap((resource) => flattenOperations(operationsFor(resource, options))),
  );
}

/**
 * The `atomic:operations` request document schema for a set of resources: a
 * non-empty, ordered list of operations.
 *
 * @see {@link https://jsonapi.org/ext/atomic/#operation-objects}
 * @since 0.1.0
 * @category models
 */
export interface RequestDocument<
  Res extends Any,
  ClientId extends false | ClientIdPresence = never,
> extends Schema.Struct<{
  readonly "atomic:operations": Schema.$Array<Operations<Res, ClientId>>;
  readonly meta: Schema.optionalKey<typeof AnyMeta>;
  readonly jsonapi: Schema.optionalKey<typeof JsonApiObject>;
}> {}

/**
 * Creates the `atomic:operations` request document schema for a set of
 * resources.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Atomic, Relationship, Resource } from "@thomasfosterau/effect-jsonapi"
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
 * const Request = Atomic.RequestDocument([Article, Comment])
 * ```
 *
 * @since 0.1.0
 * @category schemas
 */
export const RequestDocument = <
  const Resources extends ReadonlyArray<Any>,
  const ClientId extends false | ClientIdPresence = never,
>(
  resources: Resources,
  options?: OperationOptions<ClientId>,
): RequestDocument<Resources[number], ClientId> =>
  named(
    Schema.Struct({
      ...atomicMembers({
        operations: Schema.Array(Operations(resources, options)).check(Schema.isMinLength(1)),
      }),
      meta: Schema.optionalKey(AnyMeta),
      jsonapi: Schema.optionalKey(JsonApiObject),
    }),
    Option.some("AtomicRequestDocument"),
  );

// ---------------------------------------------------------------------------
// The result document
// ---------------------------------------------------------------------------

/**
 * One result object: the outcome of one operation. Operations that return
 * nothing produce an empty object (or `{ data: null }`).
 *
 * @see {@link https://jsonapi.org/ext/atomic/#auto-id-result-objects}
 * @since 0.1.0
 * @category models
 */
export interface Result<Res extends Any> extends Schema.Struct<{
  readonly data: Schema.optionalKey<Schema.NullOr<Schema.Union<ReadonlyArray<Res>>>>;
  readonly meta: Schema.optionalKey<typeof AnyMeta>;
}> {}

/**
 * Creates the result-object schema for a set of resources.
 *
 * @since 0.1.0
 * @category schemas
 */
export const Result = <const Resources extends ReadonlyArray<Any>>(
  resources: Resources,
): Result<Resources[number]> =>
  Schema.Struct({
    data: Schema.optionalKey(Schema.NullOr(Schema.Union(resources))),
    meta: Schema.optionalKey(AnyMeta),
  });

/**
 * The `atomic:results` response document schema: one result object per
 * operation, in request order.
 *
 * @see {@link https://jsonapi.org/ext/atomic/#auto-id-responses-4}
 * @since 0.1.0
 * @category models
 */
export interface ResultDocument<
  Res extends Any,
  M extends Schema.Top = typeof AnyMeta,
> extends Schema.Struct<{
  readonly "atomic:results": Schema.$Array<Result<Res>>;
  readonly links: Schema.optionalKey<typeof TopLevelLinks>;
  readonly meta: Schema.optionalKey<M>;
  readonly jsonapi: Schema.optionalKey<typeof JsonApiObject>;
}> {}

/**
 * Creates the `atomic:results` response document schema for a set of
 * resources.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Atomic, Relationship, Resource } from "@thomasfosterau/effect-jsonapi"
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
 * const Results = Atomic.ResultDocument([Article, Comment])
 * ```
 *
 * @since 0.1.0
 * @category schemas
 */
export function ResultDocument<
  const Resources extends ReadonlyArray<Any>,
  M extends Schema.Top = typeof AnyMeta,
>(
  resources: Resources,
  options?: {
    readonly meta?: M;
  },
): ResultDocument<Resources[number], M>;
// Erased: the struct is the one `ResultDocument` spells.
export function ResultDocument(
  resources: ReadonlyArray<Any>,
  options?: { readonly meta?: Schema.Top },
): Schema.Top {
  return named(
    Schema.Struct({
      ...atomicMembers({ results: Schema.Array(Result(resources)) }),
      links: Schema.optionalKey(TopLevelLinks),
      meta: Schema.optionalKey(options?.meta ?? AnyMeta),
      jsonapi: Schema.optionalKey(JsonApiObject),
    }),
    Option.some("AtomicResultDocument"),
  );
}

// ---------------------------------------------------------------------------
// Operation value constructors (client side)
// ---------------------------------------------------------------------------

const targetRef = (type: string, target: string | { readonly lid: string }): RefValue =>
  Predicate.isString(target) ? { type, id: target } : { type, lid: target.lid };

// An operation value with its resource erased, which the constructors'
// overloads type per resource.
interface OperationValue {
  readonly op: "add" | "update" | "remove";
  readonly data?: unknown;
  readonly ref?: Record.ReadonlyRecord<string, unknown>;
  readonly meta?: MetaValue;
}

type OperationData = Record.ReadonlyRecord<string, unknown>;

/**
 * Builds an `add` operation value: creates a resource.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Atomic, Relationship, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Person = Resource.make("people", {
 *   attributes: { firstName: Schema.NonEmptyString, lastName: Schema.NonEmptyString }
 * })
 * const Tag = Resource.make("tags", { attributes: { name: Schema.NonEmptyString } })
 * const Comment = Resource.make("comments", {
 *   attributes: { body: Schema.NonEmptyString },
 *   relationships: { author: Relationship.one(() => Person, { writable: true }) }
 * })
 * const Article = Resource.make("articles", {
 *   attributes: { title: Schema.NonEmptyString, body: Schema.String },
 *   relationships: {
 *     author: Relationship.one(() => Person, { writable: true }),
 *     editor: Relationship.optional(() => Person),
 *     tags: Relationship.many(() => Tag),
 *     comments: Relationship.paginated(() => Comment)
 *   }
 * })
 *
 * Atomic.add(Article, {
 *   lid: "a1",                          // so later operations can reference it
 *   attributes: { title: "Hello", body: "World" },
 *   relationships: { author: { data: Person.ref("9") } }
 * })
 * ```
 *
 * @since 0.1.0
 * @category constructors
 */
export function add<Res extends Any>(
  resource: Res,
  data: Omit<AddOperation<Res>["Type"]["data"], "type">,
  options?: { readonly meta?: MetaValue },
): AddOperation<Res>["Type"];
// Erased: the value carries exactly the members its operation type names.
export function add(
  resource: Any,
  data: OperationData,
  options?: { readonly meta?: MetaValue },
): OperationValue {
  return {
    op: "add",
    data: { type: resource.type, ...data },
    ...definedMember("meta", options?.meta),
  };
}

/**
 * Builds an `update` operation value: updates a resource (partial attributes).
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Atomic, Relationship, Resource } from "@thomasfosterau/effect-jsonapi"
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
 * Atomic.update(Article, {
 *   id: Article.Id.make("1"),
 *   attributes: { title: "Updated" }
 * })
 * ```
 *
 * @since 0.1.0
 * @category constructors
 */
export function update<Res extends Any>(
  resource: Res,
  data: Omit<UpdateOperation<Res>["Type"]["data"], "type">,
  options?: { readonly meta?: MetaValue },
): UpdateOperation<Res>["Type"];
// Erased: the value carries exactly the members its operation type names.
export function update(
  resource: Any,
  data: OperationData,
  options?: { readonly meta?: MetaValue },
): OperationValue {
  return {
    op: "update",
    data: { type: resource.type, ...data },
    ...definedMember("meta", options?.meta),
  };
}

/**
 * Builds a `remove` operation value: deletes a resource by id — or by lid, for
 * resources created earlier in the same request.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Atomic, Relationship, Resource } from "@thomasfosterau/effect-jsonapi"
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
 * Atomic.remove(Article, "1")
 * Atomic.remove(Article, { lid: "a1" })
 * ```
 *
 * @since 0.1.0
 * @category constructors
 */
export function remove<Res extends Any>(
  resource: Res,
  target: string | { readonly lid: string },
  options?: { readonly meta?: MetaValue },
): RemoveOperation<Res>["Type"];
// Erased: the value carries exactly the members its operation type names.
export function remove(
  resource: Any,
  target: string | { readonly lid: string },
  options?: { readonly meta?: MetaValue },
): OperationValue {
  return {
    op: "remove",
    ref: targetRef(resource.type, target),
    ...definedMember("meta", options?.meta),
  };
}

/**
 * The ref values accepted for a target resource: its typed identifier or a
 * lid-based local identifier (`Target.ref(id)` / `Target.lidRef(lid)`).
 *
 * @since 0.1.0
 * @category type-level
 */
export type RefValueFor<T extends Any> = Ref<T>["Type"];

/**
 * The linkage value of a relationship operation, by relationship kind: one ref
 * for required to-one (`one`), one ref or `null` for `optional`, an array of
 * refs for to-many (`many` / `paginated`).
 *
 * @since 0.1.0
 * @category type-level
 */
export type RelationshipDataValue<Res extends Any, K extends RelationshipName<Res>> =
  Res["relationships"][K] extends Relationship.One<infer T>
    ? RefValueFor<T>
    : Res["relationships"][K] extends Relationship.Optional<infer T>
      ? Schema.NullOr<Ref<T>>["Type"]
      : Res["relationships"][K] extends Relationship.ToMany<infer T>
        ? ReadonlyArray<RefValueFor<T>>
        : never;

/**
 * The value type of an `update` operation on relationship `K` of `Res`.
 *
 * @since 0.1.0
 * @category type-level
 */
export type UpdateRelationshipValue<Res extends Any, K extends RelationshipName<Res>> =
  Res["relationships"][K] extends Relationship.One<infer T>
    ? UpdateToOneRelationshipOperation<Res, K, Ref<T>>["Type"]
    : Res["relationships"][K] extends Relationship.Optional<infer T>
      ? UpdateToOneRelationshipOperation<Res, K, Schema.NullOr<Ref<T>>>["Type"]
      : Res["relationships"][K] extends Relationship.ToMany<infer T>
        ? ToManyRelationshipOperation<"update", Res, K, T>["Type"]
        : never;

/**
 * Builds an `update` operation on a relationship: replaces a to-one linkage
 * (an identifier — or `null`, for `optional` relationships) or all members of
 * a to-many linkage.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Atomic, Relationship, Resource } from "@thomasfosterau/effect-jsonapi"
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
 * Atomic.updateRelationship(Comment, "5", "author", Person.ref("9"))
 * Atomic.updateRelationship(Article, "1", "comments", [Comment.ref("3")])
 * Atomic.updateRelationship(Article, { lid: "a1" }, "editor", null) // `optional` only
 * ```
 *
 * @since 0.1.0
 * @category constructors
 */
export function updateRelationship<Res extends Any, const K extends RelationshipName<Res>>(
  resource: Res,
  target: string | { readonly lid: string },
  relationship: K,
  data: RelationshipDataValue<Res, K>,
  options?: { readonly meta?: MetaValue },
): UpdateRelationshipValue<Res, K>;
// Erased: the value carries exactly the members its operation type names.
export function updateRelationship<Data>(
  resource: Any,
  target: string | { readonly lid: string },
  relationship: string,
  data: Data,
  options?: { readonly meta?: MetaValue },
): OperationValue {
  return {
    op: "update",
    ref: { ...targetRef(resource.type, target), relationship },
    data,
    ...definedMember("meta", options?.meta),
  };
}

/**
 * The target resource of a to-many relationship key.
 *
 * @since 0.1.0
 * @category type-level
 */
export type ToManyTarget<Res extends Any, K extends ToManyName<Res>> =
  Res["relationships"][K] extends Relationship.ToMany<infer T> ? T : never;

/**
 * Builds an `add` operation on a to-many relationship (`many` or `paginated`):
 * appends members.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Atomic, Relationship, Resource } from "@thomasfosterau/effect-jsonapi"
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
 * Atomic.addToRelationship(Article, "1", "comments", [Comment.ref("5")])
 * ```
 *
 * @since 0.1.0
 * @category constructors
 */
export const addToRelationship = <Res extends Any, const K extends ToManyName<Res>>(
  resource: Res,
  target: string | { readonly lid: string },
  relationship: K,
  data: ReadonlyArray<RefValueFor<ToManyTarget<Res, K>>>,
  options?: { readonly meta?: MetaValue },
): ToManyRelationshipOperation<"add", Res, K, ToManyTarget<Res, K>>["Type"] => ({
  op: "add",
  ref: { ...targetRef(resource.type, target), relationship },
  data,
  ...definedMember("meta", options?.meta),
});

/**
 * Builds a `remove` operation on a to-many relationship (`many` or
 * `paginated`): deletes members.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Atomic, Relationship, Resource } from "@thomasfosterau/effect-jsonapi"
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
 * Atomic.removeFromRelationship(Article, "1", "comments", [Comment.ref("5")])
 * ```
 *
 * @since 0.1.0
 * @category constructors
 */
export const removeFromRelationship = <Res extends Any, const K extends ToManyName<Res>>(
  resource: Res,
  target: string | { readonly lid: string },
  relationship: K,
  data: ReadonlyArray<RefValueFor<ToManyTarget<Res, K>>>,
  options?: { readonly meta?: MetaValue },
): ToManyRelationshipOperation<"remove", Res, K, ToManyTarget<Res, K>>["Type"] => ({
  op: "remove",
  ref: { ...targetRef(resource.type, target), relationship },
  data,
  ...definedMember("meta", options?.meta),
});

/**
 * The value {@link request} builds: an `atomic:operations` document holding
 * the given operations, in order.
 *
 * @since 0.20.0
 * @category models
 */
export interface RequestValue<Ops extends ReadonlyArray<unknown>> {
  readonly "atomic:operations": Ops;
}

/**
 * Builds an `atomic:operations` request document value from operation values.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Atomic, Relationship, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Person = Resource.make("people", {
 *   attributes: { firstName: Schema.NonEmptyString, lastName: Schema.NonEmptyString }
 * })
 * const Tag = Resource.make("tags", { attributes: { name: Schema.NonEmptyString } })
 * const Comment = Resource.make("comments", {
 *   attributes: { body: Schema.NonEmptyString },
 *   relationships: { author: Relationship.one(() => Person, { writable: true }) }
 * })
 * const Article = Resource.make("articles", {
 *   attributes: { title: Schema.NonEmptyString, body: Schema.String },
 *   relationships: {
 *     author: Relationship.one(() => Person, { writable: true }),
 *     editor: Relationship.optional(() => Person),
 *     tags: Relationship.many(() => Tag),
 *     comments: Relationship.paginated(() => Comment)
 *   }
 * })
 *
 * const doc = Atomic.request(
 *   Atomic.add(Article, {
 *     lid: "a1",
 *     attributes: { title: "Hello", body: "World" },
 *     relationships: { author: { data: Person.ref("9") } }
 *   }),
 *   Atomic.remove(Comment, "5")
 * )
 * ```
 *
 * @since 0.1.0
 * @category constructors
 */
export const request = <
  const Ops extends ReadonlyArray<{ readonly op: "add" | "update" | "remove" }>,
>(
  ...ops: Ops
): RequestValue<Ops> => ({ "atomic:operations": ops });

// ---------------------------------------------------------------------------
// Handler-side helpers
// ---------------------------------------------------------------------------

/**
 * The minimal runtime shape of one result object value.
 *
 * @since 0.1.0
 * @category models
 */
export interface ResultValue {
  readonly data?: Schema.NullOr<Schema.Schema<ResourceValue>>["Type"];
  readonly meta?: MetaValue;
}

/**
 * The type of {@link emptyResult}: a result object that carries no `data`.
 *
 * @since 0.20.0
 * @category models
 */
export interface EmptyResult {
  readonly data?: never;
}

/**
 * An empty result object — for operations that complete without returning
 * data (relationship updates, removals).
 *
 * @since 0.1.0
 * @category constructors
 */
export const emptyResult: EmptyResult = {};

/**
 * The value {@link result} builds: one result object, with its `data` and an
 * optional `meta`.
 *
 * @since 0.20.0
 * @category models
 */
export interface ResultEntry<Res, M extends MetaValue = never> {
  readonly data: Res;
  readonly meta?: M;
}

/**
 * Builds one result object value.
 *
 * @example
 * ```ts
 * import { Atomic } from "@thomasfosterau/effect-jsonapi"
 *
 * Atomic.result({ type: "articles", id: "1", attributes: { title: "Hello" } })
 * ```
 *
 * @since 0.1.0
 * @category constructors
 */
export const result = <
  const R extends Schema.NullOr<Schema.Schema<ResourceValue>>["Type"],
  const M extends MetaValue = never,
>(
  data: R,
  meta?: M,
): ResultEntry<R, M> => ({
  data,
  ...definedMember("meta", meta),
});

/**
 * The value {@link results} builds: an `atomic:results` document holding one
 * entry per operation, in request order.
 *
 * @since 0.20.0
 * @category models
 */
export interface ResultsValue<Entries extends ReadonlyArray<ResultValue>> {
  readonly "atomic:results": Entries;
}

/**
 * Builds an `atomic:results` document value: one entry per operation, in
 * request order.
 *
 * @example
 * ```ts
 * import { Effect, Schema } from "effect"
 * import { HttpApi, HttpApiBuilder } from "effect/http-api"
 * import { Atomic, Endpoint, Group, Relationship, Resource } from "@thomasfosterau/effect-jsonapi"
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
 *   relationships: { author: Relationship.one(() => Person) }
 * })
 *
 * const Api = HttpApi.make("blog").add(
 *   Group.make("operations", Endpoint.operations([Article, Comment]))
 * )
 *
 * // one result entry per operation; removals and relationship updates return no data
 * type ResultEntry = { readonly data?: typeof Article.Type | typeof Comment.Type | null }
 *
 * // apply one operation, returning its result entry (your domain logic)
 * const apply = (
 *   operation: Atomic.Operation<typeof Article | typeof Comment>["Type"]
 * ): Effect.Effect<ResultEntry> => Effect.succeed({})
 *
 * export const OperationsLive = HttpApiBuilder.group(Api, "operations", (handlers) =>
 *   handlers.handle("operations", ({ payload }) =>
 *     Effect.gen(function*() {
 *       const entries: Array<ResultEntry> = []
 *       for (const operation of payload["atomic:operations"]) {
 *         entries.push(yield* apply(operation)) // { data: resource } or Atomic.emptyResult
 *       }
 *       return Atomic.results(entries)
 *     })))
 * ```
 *
 * @since 0.1.0
 * @category constructors
 */
export const results = <const Entries extends ReadonlyArray<ResultValue>>(
  entries: Entries,
  options?: {
    readonly meta?: MetaValue;
    readonly links?: LinksValue;
  },
): ResultsValue<Entries> => ({
  "atomic:results": entries,
  ...definedMember("meta", options?.meta),
  ...definedMember("links", options?.links),
});

/**
 * The JSON Pointer to the operation at `index` in a request document — for
 * error objects' `source.pointer` member, per the extension's recommendation
 * that errors identify the operation that failed.
 *
 * @example
 * ```ts
 * import { Atomic } from "@thomasfosterau/effect-jsonapi"
 *
 * Atomic.operationPointer(1) // "/atomic:operations/1"
 * ```
 *
 * @since 0.1.0
 * @category accessors
 */
export const operationPointer = (index: number): string => `/atomic:operations/${index}`;

// ---------------------------------------------------------------------------
// Operation discrimination (handler side)
// ---------------------------------------------------------------------------

/**
 * Type guard: does this operation target a relationship (rather than a
 * resource)? Relationship operations are the ones whose `ref` carries a
 * `relationship` member.
 *
 * @example
 * ```ts
 * import { Effect, Schema } from "effect"
 * import { HttpApi, HttpApiBuilder } from "effect/http-api"
 * import { Atomic, Endpoint, Group, Relationship, Resource } from "@thomasfosterau/effect-jsonapi"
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
 *   relationships: { author: Relationship.one(() => Person) }
 * })
 *
 * const Api = HttpApi.make("blog").add(
 *   Group.make("operations", Endpoint.operations([Article, Comment]))
 * )
 *
 * export const OperationsLive = HttpApiBuilder.group(Api, "operations", (handlers) =>
 *   handlers.handle("operations", ({ payload }) =>
 *     Effect.gen(function*() {
 *       for (const operation of payload["atomic:operations"]) {
 *         if (Atomic.isRelationshipOperation(operation)) {
 *           operation.ref.relationship // typed relationship key
 *         } else {
 *           operation.op               // "add" | "update" | "remove" on a resource
 *         }
 *       }
 *       return Atomic.results([])
 *     })))
 * ```
 *
 * @since 0.1.0
 * @category guards
 */
export const isRelationshipOperation = <Op extends { readonly op: string }>(
  operation: Op,
): operation is Extract<Op, { readonly ref: { readonly relationship: string } }> => {
  return (
    Predicate.hasProperty(operation, "ref") && Predicate.hasProperty(operation.ref, "relationship")
  );
};

/**
 * What an operation that targets resource `Res` itself looks like: `add` /
 * `update` operations carry `Res`'s type in `data.type`; `remove` operations in
 * `ref.type` (with no `relationship` member).
 *
 * @since 0.20.0
 * @category type-level
 */
export type ResourceOperationTarget<Res extends Any> =
  | { readonly data: { readonly type: Res["type"] } }
  | {
      readonly op: "remove";
      readonly ref: { readonly type: Res["type"]; readonly relationship?: never };
    };

/**
 * The operations of `Op` that target resource `Res` itself (not one of its
 * relationships).
 *
 * @since 0.1.0
 * @category type-level
 */
export type TargetsResource<Op, Res extends Any> = Extract<Op, ResourceOperationTarget<Res>>;

const targetsResourceImpl = (operation: { readonly op: string }, resource: Any): boolean => {
  if (isRelationshipOperation(operation)) return false;
  if (Predicate.hasProperty(operation, "data") && Predicate.isObject(operation.data)) {
    return Predicate.hasProperty(operation.data, "type") && operation.data.type === resource.type;
  }
  return (
    Predicate.hasProperty(operation, "ref") &&
    Predicate.hasProperty(operation.ref, "type") &&
    operation.ref.type === resource.type
  );
};

/**
 * Type guard: does this operation target the given resource (an `add` /
 * `update` / `remove` of the resource itself, not of a relationship)?
 *
 * Narrows the operation union to that resource's operations, so handlers can
 * switch on `op` with fully typed `data` / `ref`.
 *
 * Dual API — data-first for `if` statements, data-last (curried) for pattern
 * matching with Effect's `Match` module:
 *
 * @example
 * ```ts
 * import { Match, Schema } from "effect"
 * import { Atomic, Relationship, Resource } from "@thomasfosterau/effect-jsonapi"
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
 *   relationships: { author: Relationship.one(() => Person) }
 * })
 *
 * // `operation` is one element of a decoded `atomic:operations` payload
 * const handle = (operation: Atomic.Operation<typeof Article | typeof Comment>["Type"]) => {
 *   // data-first
 *   if (Atomic.targetsResource(operation, Article)) {
 *     switch (operation.op) {
 *       case "add":     operation.data.attributes.title; break // typed
 *       case "update":  operation.data.id; break
 *       case "remove":  operation.ref; break
 *     }
 *   }
 *
 *   // data-last, with Match
 *   return Match.value(operation).pipe(
 *     Match.when(Atomic.targetsResource(Article), (op) => `${op.op} article`),
 *     Match.orElse(() => "other")
 *   )
 * }
 * ```
 *
 * @since 0.1.0
 * @category guards
 */
export function targetsResource<Res extends Any>(
  resource: Res,
): (operation: unknown) => operation is ResourceOperationTarget<Res>;
export function targetsResource<Op extends { readonly op: string }, Res extends Any>(
  operation: Op,
  resource: Res,
): operation is TargetsResource<Op, Res>;
export function targetsResource(
  ...args: readonly [resource: Any] | readonly [operation: { readonly op: string }, resource: Any]
) {
  return args.length === 2
    ? // data-first: (operation, resource)
      targetsResourceImpl(args[0], args[1])
    : // data-last: (resource) => (operation) => ...
      (operation: { readonly op: string }) => targetsResourceImpl(operation, args[0]);
}

/**
 * What an operation that targets relationship `K` of resource `Res` looks like:
 * its `ref` names the resource type and the relationship.
 *
 * @since 0.20.0
 * @category type-level
 */
export type RelationshipOperationTarget<Res extends Any, K extends string> = {
  readonly ref: { readonly type: Res["type"]; readonly relationship: K };
};

/**
 * The operations of `Op` that target relationship `K` of resource `Res`.
 *
 * @since 0.1.0
 * @category type-level
 */
export type TargetsRelationship<Op, Res extends Any, K extends string> = Extract<
  Op,
  RelationshipOperationTarget<Res, K>
>;

const targetsRelationshipImpl = (
  operation: { readonly op: string },
  resource: Any,
  relationship: string,
): boolean => {
  if (!Predicate.hasProperty(operation, "ref")) return false;
  const ref = operation.ref;
  return (
    Predicate.hasProperty(ref, "type") &&
    Predicate.hasProperty(ref, "relationship") &&
    ref.type === resource.type &&
    ref.relationship === relationship
  );
};

/**
 * Type guard: does this operation target the given relationship of the given
 * resource?
 *
 * Narrows the operation union to exactly that relationship's operations, so
 * `data` has the right linkage type (one ref — nullable for `optional` — for
 * to-one, an array of refs for to-many).
 *
 * Dual API — data-first for `if` statements, data-last (curried) for pattern
 * matching with Effect's `Match` module:
 *
 * @example
 * ```ts
 * import { Match, Schema } from "effect"
 * import { Atomic, Relationship, Resource } from "@thomasfosterau/effect-jsonapi"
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
 * // `operation` is one element of a decoded `atomic:operations` payload
 * const handle = (operation: Atomic.Operation<typeof Article | typeof Comment>["Type"]) => {
 *   // data-first
 *   if (Atomic.targetsRelationship(operation, Article, "comments")) {
 *     operation.op   // "add" | "update" | "remove"
 *     operation.data // ReadonlyArray<comment ref>
 *   }
 *
 *   // data-last, with Match
 *   return Match.value(operation).pipe(
 *     Match.when(Atomic.targetsRelationship(Comment, "author"), (op) =>
 *       op.data // person ref (never null: `one`)
 *     ),
 *     Match.orElse(() => undefined)
 *   )
 * }
 * ```
 *
 * @since 0.1.0
 * @category guards
 */
export function targetsRelationship<Res extends Any, const K extends RelationshipName<Res>>(
  resource: Res,
  relationship: K,
): (operation: unknown) => operation is RelationshipOperationTarget<Res, K>;
export function targetsRelationship<
  Op extends { readonly op: string },
  Res extends Any,
  const K extends RelationshipName<Res>,
>(operation: Op, resource: Res, relationship: K): operation is TargetsRelationship<Op, Res, K>;
export function targetsRelationship(
  ...args:
    | readonly [resource: Any, relationship: string]
    | readonly [operation: { readonly op: string }, resource: Any, relationship: string]
) {
  return args.length === 3
    ? // data-first: (operation, resource, relationship)
      targetsRelationshipImpl(args[0], args[1], args[2])
    : // data-last: (resource, relationship) => (operation) => ...
      (operation: { readonly op: string }) => targetsRelationshipImpl(operation, args[0], args[1]);
}
