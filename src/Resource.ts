/**
 * JSON:API resource definitions — the single source of truth.
 *
 * A {@link Resource} definition captures a resource's type name, attributes,
 * relationships and meta *once*; everything else is derived from it:
 *
 *   - the resource object schema (the definition *is* a `Schema.Struct`)
 *   - `Id` — the branded id schema (ids can't be mixed across resource types)
 *   - `identifier` — the `{ type, id }` resource-identifier schema
 *   - `localIdentifier` — the `{ type, lid }` schema for resources the client
 *     is creating (no server-assigned id yet); `lidRef(lid)` makes values
 *   - `createPayload` — `{ data: { type, lid?, attributes, relationships } }`
 *     (required `one` relationships must be present; a `data.id` is rejected)
 *   - `updatePayload` — `{ data: { type, id, attributes? (partial), relationships? } }`
 *   - `document(...)` / `collection(...)` — top-level document schemas whose
 *     `included` union is derived from the relationship graph
 *
 * Relationships are declared with the `Relationship` module's constructors
 * (`Relationship.one(() => Person)`, `Relationship.many(() => Comment)`, …) and
 * reference other resource definitions through lazy thunks, so a typo'd
 * reference is a compile error and the relationship graph can be walked at
 * runtime. The graph may be **cyclic** — the ordinary parent ⇄ child
 * JSON:API shape — given one interface annotation per resource in the cycle;
 * see {@link make}.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Relationship, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Person = Resource.make("people", {
 *   attributes: {
 *     firstName: Schema.NonEmptyString,
 *     lastName: Schema.NonEmptyString
 *   }
 * })
 *
 * const Article = Resource.make("articles", {
 *   attributes: { title: Schema.NonEmptyString },
 *   relationships: {
 *     author: Relationship.one(() => Person)
 *   }
 * })
 * ```
 *
 * @since 0.1.0
 */
import * as MutableHashMap from "effect/MutableHashMap";
import * as MutableHashSet from "effect/MutableHashSet";
import * as HashSet from "effect/HashSet";
import * as Record from "effect/Record";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type * as Types from "effect/Types";
import * as SchemaAST from "effect/SchemaAST";
import * as SchemaIssue from "effect/SchemaIssue";
import * as SchemaTransformation from "effect/SchemaTransformation";
import * as Struct from "effect/Struct";
import {
  AnyMeta,
  CollectionDocument,
  DataDocument,
  ResourceLinks,
  type NoMembers,
} from "./Document.js";
import type * as Extension from "./Extension.js";
import * as Filter from "./Filter.js";
import { isOneOf, resolveOperators } from "./internal/operators.js";
import { refusingClientId } from "./internal/refusedClientId.js";
import {
  serviceFree,
  wireStruct,
  IGNORE_UNDECLARED_MEMBERS,
  defaultMaxUndeclaredMemberErrors,
  validateMaxUndeclaredMemberErrors,
} from "./internal/schemaExt.js";
import type { ComponentOption } from "./internal/components.js";
import {
  componentAnnotations,
  expectedTypes,
  identifierOf,
  named,
  suffixed,
} from "./internal/components.js";
import { componentName } from "./internal/words.js";
import * as Relationship from "./Relationship.js";
import type { RelationshipFields, Relationships, WriteSchemaFor } from "./Relationship.js";
import * as Sort from "./Sort.js";
import { render } from "./internal/json.js";
import { declarationError } from "./internal/errors.js";
import { isMemberName } from "./internal/memberName.js";
import type { MemberNames as MemberNameFormat, WireName } from "./internal/memberNames.js";
import { resolveWireNames, wireName } from "./internal/memberNames.js";
type VersionDeclaration =
  | { readonly attribute: string }
  | { readonly meta: string }
  | ((value: never) => string);

const versionMember = (version: Option.Option<VersionDeclaration>) =>
  Option.match(version, {
    onNone: () => ({}),
    onSome: (declaration) => ({ version: declaration }),
  });

const openApiMember = (openApi: Option.Option<ComponentOption>) =>
  Option.match(openApi, { onNone: () => ({}), onSome: (value) => ({ openApi: value }) });

// The relationship descriptor types (`Descriptor`, `Relationships`,
// `RelationshipSchemas`) are part of the public API under the `Relationship`
// namespace (`Relationship.Descriptor`, …); they are not re-exported at
// the top level to avoid duplicate documentation entries.

// ---------------------------------------------------------------------------
// Id / identifier schemas
// ---------------------------------------------------------------------------

/**
 * The branded id schema for a resource type: `string & Brand<"<type>Id">`.
 *
 * Branding the id by resource type means ids cannot be accidentally mixed
 * across resource types at the type level.
 *
 * @since 0.1.0
 * @category models
 */
export interface Id<Type extends string> extends Schema.brand<Schema.String, `${Type}Id`> {}

/**
 * Creates the branded id schema for a resource type.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Person = Resource.make("people", {
 *   attributes: { firstName: Schema.NonEmptyString }
 * })
 *
 * const personId = Person.Id.make("9") // branded with "peopleId"
 * ```
 *
 * @since 0.1.0
 * @category constructors
 */
export const Id = <const Type extends string>(type: Type): Id<Type> =>
  Schema.String.pipe(idBrand(type));

// `Schema.brand` types its identifier as `B & EnsureSingleBrandKey<B>`, which a
// template over a generic type cannot satisfy. The explicit type argument
// carries the brand (a `string` or union `type` still yields one); the runtime
// string is only a label.
function brandLabel<B extends string>(label: B): Parameters<typeof Schema.brand<B>>[0];
// Erased: the overload states the single-key guard the compiler cannot decide.
function brandLabel(label: string): string {
  return label;
}

// The `${type}Id` brand of a resource type's id schema, shared by `Id` and
// `extend`'s `inheritId`.
const idBrand = <const Type extends string>(type: Type) =>
  Schema.brand<`${Type}Id`>(brandLabel<`${Type}Id`>(`${type}Id`));

/**
 * The resource-identifier schema for a resource type: `{ type, id, meta? }`.
 *
 * `IdSchema` defaults to the auto-derived branded {@link Id}; pass a custom id
 * schema (its `Encoded` side must stay `string` for the wire) to carry a
 * consumer-defined id brand instead.
 *
 * @since 0.1.0
 * @category models
 */
export interface Identifier<
  Type extends string,
  IdSchema extends Schema.Codec<unknown, string> = Id<Type>,
> extends Schema.Struct<{
  readonly type: Schema.tag<Type>;
  readonly id: IdSchema;
  readonly meta: Schema.optionalKey<typeof AnyMeta>;
}> {}

/**
 * Creates the resource-identifier schema for a resource type.
 *
 * Useful standalone — e.g. to validate a `{ type, id }` linkage independently
 * of any resource definition. Pass a custom `id` schema (encoding to `string`)
 * to brand the id with the consumer's own schema instead of the default
 * {@link Id}.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const PersonIdentifier = Resource.Identifier("people")
 * const decoded = Schema.decodeUnknownSync(PersonIdentifier)({ type: "people", id: "9" })
 * ```
 *
 * @since 0.1.0
 * @category constructors
 */
export function Identifier<
  const Type extends string,
  IdSchema extends Schema.Codec<unknown, string> = Id<Type>,
>(type: Type, id?: IdSchema): Identifier<Type, IdSchema>;
// Erased: without an `id`, the default `IdSchema` is the type's own `Id`.
export function Identifier(type: string, id?: Schema.Codec<unknown, string>): Schema.Top {
  return Schema.Struct({
    type: Schema.tag(type),
    id: id ?? Id(type),
    meta: Schema.optionalKey(AnyMeta),
  });
}

/**
 * The local-identifier schema for a resource type: `{ type, lid, meta? }`.
 *
 * A local identifier (JSON:API v1.1 `lid`) identifies a resource the client is
 * creating, before the server has assigned it an `id` — in creation payloads
 * and in atomic operations, where later operations can reference resources
 * created by earlier ones.
 *
 * @see {@link https://jsonapi.org/format/1.1/#document-resource-object-identification}
 *
 * @since 0.1.0
 * @category models
 */
export interface LocalIdentifier<Type extends string> extends Schema.Struct<{
  readonly type: Schema.tag<Type>;
  readonly lid: Schema.String;
  readonly meta: Schema.optionalKey<typeof AnyMeta>;
}> {}

/**
 * Creates the local-identifier schema for a resource type.
 *
 * @since 0.1.0
 * @category constructors
 */
export const LocalIdentifier = <const Type extends string>(type: Type): LocalIdentifier<Type> =>
  Schema.Struct({
    type: Schema.tag(type),
    lid: Schema.String,
    meta: Schema.optionalKey(AnyMeta),
  });

/**
 * A ref to a resource: either its `{ type, id }` identifier or — for resources
 * that don't have a server-assigned id yet — its `{ type, lid }` local
 * identifier.
 *
 * @since 0.1.0
 * @category models
 */
export interface Ref<Res extends Any> extends Schema.Union<
  readonly [Schema.suspend<Res["identifier"]>, Schema.suspend<LocalIdentifier<Res["type"]>>]
> {}

/**
 * Creates the ref schema for a resource: identifier or local identifier.
 *
 * Accepts the resource definition or a thunk, so refs can be built lazily from
 * relationship descriptors.
 *
 * @since 0.1.0
 * @category constructors
 */
export const Ref = <Res extends Any>(resource: Res | (() => Res)): Ref<Res> => {
  // Resource definitions are themselves callable (schemas are functions), so
  // `typeof resource === "function"` no longer distinguishes a resource from a
  // lazy thunk. `type` is a resource-only own property (never present on a
  // plain `() => Res` thunk), so check for that instead.
  const thunk: () => Res =
    Predicate.isFunction(resource) && !("type" in resource) ? resource : () => resource;
  return Schema.Union([
    Schema.suspend((): Res["identifier"] => thunk().identifier),
    Schema.suspend((): LocalIdentifier<Res["type"]> => LocalIdentifier(thunk().type)),
  ]);
};

/**
 * A ref *value*: an id-based identifier or a lid-based local identifier.
 *
 * @since 0.1.0
 * @category models
 */
export type RefValue =
  | { readonly type: string; readonly id: string }
  | { readonly type: string; readonly lid: string };

// ---------------------------------------------------------------------------
// Per-attribute projection descriptors
// ---------------------------------------------------------------------------

// The annotation key under which an attribute schema carries its projection
// descriptor at *runtime* — stamped by `attribute`, read back by `make` and the
// Atomic module. Namespaced so it never collides with a consumer's own
// annotations.
const AttributeDescriptorAnnotationId = "@thomasfosterau/effect-jsonapi/attribute";

// The phantom property key carrying the descriptor config at the *type* level.
// It is never present at runtime; it exists only so the create/update
// projections can read an attribute's config from its schema type.
type AttributeConfigKey = "~@thomasfosterau/effect-jsonapi/attribute";

/**
 * Whether attributes appear in a write projection (the create/update payloads
 * and flat inputs):
 *
 *   - `"required"` — a required key (create only);
 *   - `"optional"` — a `Schema.optional` key: absent, or present with a value
 *     or `undefined` (an explicit `undefined` is "not supplied", and collapses
 *     into an absent key on a JSON wire);
 *   - `false` — excluded from the projection entirely.
 *
 * @since 0.5.0
 * @category type-level
 */
export type AttributePresence = "required" | "optional" | false;

/**
 * The `filter` option of {@link attribute} / {@link readOnlyAttribute} — sugar
 * for `Filter.able`:
 *
 *   - `true` — every operator in the core (`Filter.coreOperators`);
 *   - an array of operator names — that subset, in the order given (the only
 *     way to declare the text operators, on a string attribute);
 *   - `false` (the default) — not filterable.
 *
 * @since 0.13.0
 * @category type-level
 */
export type FilterDeclaration = boolean | ReadonlyArray<Filter.Declarable>;

/**
 * The type-level config carried by an {@link Attribute}: the base schema, how
 * the attribute appears in each write projection, and whether it appears on the
 * resource object at all (`resource: false` marks an **input-only** attribute).
 * (The `filter` / `sort` declarations are not here — they ride on the schema
 * itself, as `Filter.able` / `Sort.able` markers.)
 *
 * @since 0.5.0
 * @category type-level
 */
export interface AttributeConfig<
  S extends Schema.Top,
  Create extends AttributePresence,
  Update extends "optional" | false,
  Clearable extends boolean,
  Resource extends boolean | "optional" = true,
> {
  readonly schema: S;
  readonly resource: Resource;
  readonly create: Create;
  readonly update: Update;
  readonly clearable: Clearable;
}

/**
 * Whether a schema is `Schema.NullOr<...>` (nullable) — the default for an
 * attribute's `clearable` flag.
 *
 * @since 0.5.0
 * @category type-level
 */
export type IsNullable<S extends Schema.Top> = S extends Schema.NullOr<Schema.Top> ? true : false;

/**
 * The resource-object projection of an {@link Attribute}: the base schema when
 * `Resource` is `true`, or an optional key when `Resource` is `"optional"`.
 * (An input-only attribute — `Resource` `false` — is left as the base schema
 * here; {@link ResourceAttributes} drops it from the resource object.)
 *
 * @since 0.5.0
 * @category type-level
 */
export type AttributeResourceField<
  S extends Schema.Top,
  Resource extends boolean | "optional",
> = Resource extends "optional" ? Schema.optionalKey<S> : S;

/**
 * A per-attribute **projection descriptor**: the resource-object schema for an
 * attribute, tagged with a type-level marker describing how the attribute
 * appears in each write projection. Build one with {@link attribute} (or a
 * shorthand such as {@link readOnlyAttribute}).
 *
 * Structurally it *is* the resource-object schema (the base schema, or an
 * `optionalKey` of it when `Resource` is `"optional"`), so the attribute behaves
 * normally everywhere a resource is surfaced — the resource `Schema.Struct`, its
 * `Document`s, {@link attributeKeys}, {@link attributeAnnotations}, sparse
 * `fields`, `include` — and is carried through {@link extend}. The four write
 * projections ({@link CreatePayload}, {@link UpdatePayload}, {@link CreateInput},
 * {@link UpdateInput}) read the marker to include, exclude or re-shape the
 * attribute. An **input-only** attribute (`Resource` `false`) is the exception:
 * {@link ResourceAttributes} drops it from the resource object altogether, so it
 * exists only in the write projections its `create` / `update` settings admit.
 * A `filter` / `sort` declaration is not part of the descriptor: it rides on `S`
 * itself (`Filter.able` / `Sort.able`), and {@link filterable} / {@link sortable}
 * read it through the descriptor.
 *
 * @since 0.5.0
 * @category models
 */
export type Attribute<
  S extends Schema.Top,
  Resource extends boolean | "optional" = true,
  Create extends AttributePresence = "required",
  Update extends "optional" | false = "optional",
  Clearable extends boolean = IsNullable<S>,
> = AttributeResourceField<S, Resource> & {
  readonly [K in AttributeConfigKey]: AttributeConfig<S, Create, Update, Clearable, Resource>;
};

/**
 * A read-only (server-set) attribute — shorthand for an {@link Attribute} that
 * is excluded from every write projection (`{ create: false, update: false }`).
 *
 * @since 0.5.0
 * @category models
 */
export type ReadOnlyAttribute<S extends Schema.Top> = Attribute<
  S,
  true,
  false,
  false,
  IsNullable<S>
>;

/**
 * Resolves an attribute's `clearable` flag: the explicit option when given,
 * otherwise whether the base schema is nullable.
 */
type ResolveClearable<S extends Schema.Top, Clearable extends boolean> = [Clearable] extends [never]
  ? IsNullable<S>
  : Clearable;

// The `filter` / `sort` sugar of `attribute` at the type level: the same markers
// `Filter.able` / `Sort.able` stamp, applied in that order, so both spellings
// produce one type. `false` (the default) leaves the schema untouched.
type WithFilter<S extends Schema.Top, D extends FilterDeclaration, Literal> = [D] extends [false]
  ? S
  : Filter.Declared<S, AttributeOperators<D>, Literal, AttributeCustoms<D>>;
// The operators and custom operators an attribute's `filter` sugar declares.
type AttributeOperators<D extends FilterDeclaration> = D extends
  | true
  | ReadonlyArray<Filter.Declarable>
  ? Filter.OperatorsIn<D>
  : never;
type AttributeCustoms<D extends FilterDeclaration> = D extends
  | true
  | ReadonlyArray<Filter.Declarable>
  ? Filter.CustomsIn<D>
  : never;
type WithSort<S extends Schema.Top, Sortable extends boolean> = [Sortable] extends [true]
  ? Sort.Declared<S>
  : S;
type Declare<
  S extends Schema.Top,
  D extends FilterDeclaration,
  Sortable extends boolean,
  Literal,
> = WithSort<WithFilter<S, D, Literal>, Sortable>;

// Refuses, at the type level, a schema that already carries the marker the
// sugar would stamp again (`never` makes the `schema` argument unassignable).
type NotAlready<S, Key extends string, Given> = [Given] extends [false]
  ? unknown
  : S extends Record.ReadonlyRecord<Key, unknown>
    ? never
    : unknown;

// Refuses, at the type level, a `resource` option that is not a literal: a
// plain `boolean` would leave the attribute on the resource-object *type* while
// the runtime dropped it (`ResourceAttributes` reads the literal off the
// config), so the option must be `true`, `false` or `"optional"` statically.
type LiteralResource<Res> = boolean extends Res ? never : unknown;

// The `filter` / `sort` sugar at runtime: `Filter.able` then `Sort.able` on the
// inner schema — the annotation is the only record of the declaration. A schema
// that already carries the declaration the sugar would stamp is refused: the
// sugar would silently override it (and the type-level markers would clash).
const declare = (
  schema: Schema.Top,
  options?: {
    readonly filter?: FilterDeclaration;
    readonly filterLiteral?: Schema.Codec<unknown, string>;
    readonly sort?: boolean;
  },
): Schema.Top => {
  let declared = schema;
  const filter = options?.filter;
  if (filter !== undefined && filter !== false) {
    if (annotationAt(schema.ast, Filter.AnnotationId, isFilterAnnotation).kind !== "absent") {
      throw declarationError(
        "Resource.attribute: the schema is already Filter.able; drop the `filter` option or the pipe, not both",
      );
    }
    declared =
      options?.filterLiteral === undefined
        ? Filter.able(filter)(declared)
        : Filter.able(filter, { literal: options.filterLiteral })(declared);
  } else if (options?.filterLiteral !== undefined) {
    throw declarationError(
      "Resource.attribute: `filterLiteral` given without `filter`; declare the operators the literal is for",
    );
  }
  if (options?.sort === true) {
    if (annotationAt(schema.ast, Sort.AnnotationId, isSortAnnotation).kind !== "absent") {
      throw declarationError(
        "Resource.attribute: the schema is already Sort.able; drop the `sort` option or the pipe, not both",
      );
    }
    declared = Sort.able()(declared);
  }
  return declared;
};

/**
 * Defines a per-attribute **projection descriptor**, controlling how a single
 * attribute appears in the resource object versus the write projections.
 *
 * Options (all optional; the defaults reproduce a plain `Schema` attribute):
 *
 *   - `resource` — presence in the resource object schema + documents, as a
 *     literal (a non-literal `boolean` is a compile error — the resource-object
 *     type has to be decided statically): `true` (default, required),
 *     `"optional"` (an optional key), or `false`
 *     (**input-only**: absent from the resource object, its documents,
 *     {@link attributeKeys}, sparse `fields` and the {@link filterable} /
 *     {@link sortable} accessors, yet still projected into the write inputs
 *     per `create` / `update` — an upload's file, a password, a one-time
 *     token). An input-only attribute must keep at least one write projection,
 *     and cannot carry a `filter` / `sort` declaration; {@link make} throws
 *     otherwise, naming the attribute.
 *   - `create` — presence in `createPayload` / `createInput`: `"required"`
 *     (default), `"optional"` (a `Schema.optional` key — absent, a value, or an
 *     explicit `undefined`, matching the update projection's shape so the same
 *     `{ x: maybeUndefined }` input fits both; on a JSON wire `undefined` and
 *     absent are the same), or `false` (excluded).
 *   - `update` — presence in `updatePayload` / `updateInput`: `"optional"`
 *     (default, tri-state) or `false` (excluded).
 *   - `clearable` — whether the update projection additionally accepts `null`
 *     to clear the value. Defaults to whether the schema is `Schema.NullOr`;
 *     setting it `true` wraps a non-nullable schema in `Schema.NullOr` for the
 *     update projection only.
 *
 * Whether the attribute may appear in `?filter[...]=` / `?sort=` is declared on
 * the schema itself, by piping it through `Filter.able` / `Sort.able` — see
 * {@link filterable} and {@link sortable}. Three further options are sugar for
 * exactly those calls on the inner schema, and stamp nothing else:
 *
 *   - `filter` — `true` (every operator in `Filter.coreOperators`), an array of
 *     operator names (that subset), or `false` (default); `Filter.able(filter)`.
 *   - `filterLiteral` — an explicit `Codec<Type, string>` for the wire literal,
 *     for the rare attribute whose encoded form is not a JSON scalar;
 *     `Filter.able(filter, { literal })`. It must not decode any wire string
 *     to `null`: NULL is never a literal, so a filter that decodes to one is
 *     a 400 (and a tree holding one does not encode); `isnull` names it.
 *   - `sort` — `true` to allow `?sort=`; `Sort.able()`.
 *
 * The descriptor rides on the attribute's schema value, so it is carried through
 * {@link extend} and read by {@link make}, the Atomic operations and the
 * {@link filterable} / {@link sortable} accessors.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Filter, Resource, Sort } from "@thomasfosterau/effect-jsonapi"
 *
 * const Article = Resource.make("articles", {
 *   attributes: {
 *     title: Schema.NonEmptyString,
 *     // server-set: on the resource + documents, never a write input
 *     createdAt: Resource.attribute(Schema.Date, { create: false, update: false }),
 *     // set at create, optional thereafter, clearable on update
 *     summary: Resource.attribute(Schema.NullOr(Schema.String), { create: "optional" }),
 *     // input-only: accepted at create, never on the resource object
 *     coverUpload: Resource.attribute(Schema.Uint8Array, { resource: false, update: false }),
 *     // filterable with a subset of operators, and sortable — declared on the schema
 *     priceCents: Resource.attribute(Schema.Int.pipe(Filter.able([Filter.Op.eq, Filter.Op.gt]), Sort.able()), {
 *       create: "optional"
 *     }),
 *     // the same declaration, as sugar: `filter` / `sort` apply Filter.able / Sort.able
 *     status: Resource.attribute(Schema.Literals(["draft", "published"]), { filter: true, sort: true })
 *   }
 * })
 *
 * Resource.attributeKeys(Article) // ["title", "createdAt", "summary", "priceCents", "status"] — no coverUpload
 * Object.keys(Article.createInput.fields) // ["title", "summary", "coverUpload", "priceCents", "status"]
 * Object.keys(Resource.filterable(Article)) // ["priceCents", "status"]
 * Resource.sortable(Article) // ["priceCents", "status"]
 * ```
 *
 * @since 0.5.0
 * @category constructors
 */
export function attribute<
  S extends Schema.Top,
  const Resource extends boolean | "optional" = true,
  const Create extends AttributePresence = "required",
  const Update extends "optional" | false = "optional",
  const Clearable extends boolean = never,
  const FilterDecl extends FilterDeclaration = false,
  const Sortable extends boolean = false,
  Literal = FilterLiteralType<S>,
>(
  // `Literal` is inferred from `filterLiteral` and, as for `Filter.able`, the
  // schema's `Type` must fit it; a schema already `Filter.able` / `Sort.able`
  // is refused when the corresponding sugar option is given.
  schema: S & {
    readonly Type: Schema.NullOr<Schema.Schema<NoInfer<Literal>>>["Type"];
  } & NotAlready<S, Filter.MarkerKey, FilterDecl> &
    NotAlready<S, Sort.MarkerKey, Sortable> &
    Filter.TextOnString<AttributeOperators<FilterDecl>, NoInfer<Literal>>,
  options?: {
    // A literal only: a non-literal `boolean` cannot decide, at the type level,
    // whether the attribute is on the resource object.
    readonly resource?: Resource & LiteralResource<Resource>;
    readonly create?: Create;
    readonly update?: Update;
    readonly clearable?: Clearable;
    readonly filter?: FilterDecl;
    readonly filterLiteral?: Schema.Codec<Literal, string>;
    readonly sort?: Sortable;
  },
): Attribute<
  Declare<S, FilterDecl, Sortable, Literal>,
  Resource,
  Create,
  Update,
  ResolveClearable<S, Clearable>
>;
// Erased: the annotated field is the `Attribute` the overload names.
export function attribute(
  schema: Schema.Top,
  options?: {
    readonly resource?: boolean | "optional";
    readonly create?: AttributePresence;
    readonly update?: "optional" | false;
    readonly clearable?: boolean;
    readonly filter?: FilterDeclaration;
    readonly filterLiteral?: Schema.Codec<unknown, string>;
    readonly sort?: boolean;
  },
): Schema.Top {
  const resource = options?.resource ?? true;
  const create = options?.create ?? "required";
  const update = options?.update ?? "optional";
  const clearable = options?.clearable ?? isNullable(schema);
  const declared = declare(schema, options);
  const config: RuntimeAttributeConfig = { schema: declared, resource, create, update, clearable };
  // An input-only attribute (`resource: false`) still has to be *some* schema
  // value in the declared map — `make` drops it from the resource object.
  const resourceField = resource === "optional" ? Schema.optionalKey(declared) : declared;
  return resourceField.annotate({
    [AttributeDescriptorAnnotationId]: config,
  });
}

/**
 * Marks an attribute as **read-only** (server-set): present in the resource
 * object schema and its documents, but excluded from the create/update payloads
 * (`createPayload` / `updatePayload`) and the flat create/update inputs
 * (`createInput` / `updateInput`). Shorthand for
 * `Resource.attribute(schema, { create: false, update: false })`.
 *
 * Use it for attributes the server computes, assigns or derives — version-chain
 * timestamps (`createdAt`, `updatedAt`, `publishedAt`, `deletedAt`), counters,
 * computed state — that appear in responses but must never be accepted as client
 * input. A plain `Schema` attribute stays read-write exactly as before, so this
 * is fully opt-in and non-breaking.
 *
 * The attribute keeps the underlying schema's behaviour everywhere it is
 * surfaced (the resource object, documents, {@link attributeKeys},
 * {@link attributeAnnotations}, sparse `fields`, `include`) and is carried
 * through {@link extend}.
 *
 * Server-set timestamps are the attributes most often filtered and sorted on:
 * declare that on the schema with `Filter.able` / `Sort.able` (or the
 * equivalent `filter` / `filterLiteral` / `sort` sugar of {@link attribute},
 * accepted here too).
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Filter, Resource, Sort } from "@thomasfosterau/effect-jsonapi"
 *
 * const Article = Resource.make("articles", {
 *   attributes: {
 *     title: Schema.NonEmptyString,
 *     // on the resource + in documents, never a create/update input:
 *     createdAt: Resource.readOnlyAttribute(Schema.DateFromString.pipe(Filter.able(["gte", "lt"]), Sort.able()))
 *   }
 * })
 *
 * // Article.Type.attributes                  → { title, createdAt }
 * // Article.createPayload.Type … attributes  → { title }
 * // Article.updatePayload.Type … attributes  → { title? }
 * // Article.createInput.Type                 → { title }
 * // Article.updateInput.Type                 → { id, title? }
 * Resource.filterable(Article).createdAt.operators // ["gte", "lt"]
 * Resource.sortable(Article) // ["createdAt"]
 * ```
 *
 * @since 0.5.0
 * @category constructors
 */
export function readOnlyAttribute<
  S extends Schema.Top,
  const FilterDecl extends FilterDeclaration = false,
  const Sortable extends boolean = false,
  Literal = FilterLiteralType<S>,
>(
  schema: S & {
    readonly Type: Schema.NullOr<Schema.Schema<NoInfer<Literal>>>["Type"];
  } & NotAlready<S, Filter.MarkerKey, FilterDecl> &
    NotAlready<S, Sort.MarkerKey, Sortable> &
    Filter.TextOnString<AttributeOperators<FilterDecl>, NoInfer<Literal>>,
  options?: {
    readonly filter?: FilterDecl;
    readonly filterLiteral?: Schema.Codec<Literal, string>;
    readonly sort?: Sortable;
  },
): ReadOnlyAttribute<Declare<S, FilterDecl, Sortable, Literal>>;
// Erased: `attribute` declares `schema` with these very options, so its
// read-only projection is the `Declare` of them.
export function readOnlyAttribute(
  schema: Schema.Top,
  {
    filterLiteral,
    ...options
  }: {
    readonly filter?: FilterDeclaration;
    readonly filterLiteral?: Schema.Codec<unknown, string>;
    readonly sort?: boolean;
  } = {},
): Schema.Top {
  return Option.match(Option.fromUndefinedOr(filterLiteral), {
    onNone: () => attribute(schema, { ...options, create: false, update: false }),
    onSome: (literal) =>
      attribute(schema, { ...options, filterLiteral: literal, create: false, update: false }),
  });
}

// The runtime shape of an attribute's descriptor, stored under
// `AttributeDescriptorAnnotationId`. `schema` is the inner (declared) schema:
// the `filter` / `sort` declarations are its own `Filter.able` / `Sort.able`
// annotations, not descriptor fields.
interface RuntimeAttributeConfig {
  readonly schema: Schema.Top;
  readonly resource?: boolean | "optional";
  readonly create?: AttributePresence;
  readonly update?: "optional" | false;
  readonly clearable?: boolean;
}

// Whether an AST is a `Schema.NullOr(...)` — a two-member union with a `Null`
// member. The one definition of "nullable" the runtime shares: `isNullable`,
// `nonNullableBase` and the declaration readers all go through it.
const isNullableAst = (ast: SchemaAST.AST): ast is SchemaAST.Union =>
  SchemaAST.isUnion(ast) &&
  ast.types.length === 2 &&
  ast.types.some((member) => SchemaAST.isNull(member));

// The non-null member of a `Schema.NullOr(...)` at the AST level; `None` for
// anything else.
const nullableBaseAst = (ast: SchemaAST.AST): Option.Option<SchemaAST.AST> =>
  isNullableAst(ast)
    ? Array.findFirst(ast.types, (member) => !SchemaAST.isNull(member))
    : Option.none();

// Whether a schema is a two-member `Schema.NullOr(...)` union, at runtime.
const isNullable = (schema: Schema.Top): boolean => isNullableAst(schema.ast);

// The base schema of a `Schema.NullOr(...)` — the member whose AST is the
// non-null one — or the schema itself if it is not a nullable union.
const nonNullableBase = (schema: Schema.Top): Schema.Top =>
  Option.match(nullableBaseAst(schema.ast), {
    onNone: () => schema,
    onSome: (baseAst) => {
      const members =
        Predicate.hasProperty(schema, "members") && Array.isArray(schema.members)
          ? Array.filter(schema.members, Schema.isSchema)
          : [];
      return Option.getOrElse(
        Array.findFirst(members, (member) => member.ast === baseAst),
        () => schema,
      );
    },
  });

// Wraps a schema in `Schema.NullOr` unless it is already nullable.
const ensureNullable = (schema: Schema.Top): Schema.Top =>
  isNullable(schema) ? schema : Schema.NullOr(schema);

// Reads an attribute's runtime projection descriptor, or `None` for a plain
// schema attribute (which projects with the read-write defaults).
const descriptorOf = (schema: Schema.Top): Option.Option<RuntimeAttributeConfig> =>
  Option.filter(
    Option.fromUndefinedOr(Schema.resolveAnnotations(schema)?.[AttributeDescriptorAnnotationId]),
    isRuntimeAttributeConfig,
  );

// A descriptor: its declared schema, and the projections `attribute` stamps
// beside it (a descriptor stamped by hand may leave them out).
const isRuntimeAttributeConfig = Schema.is(
  Schema.Struct({
    schema: Schema.declare(Schema.isSchema),
    resource: Schema.optionalKey(Schema.Literals([true, false, "optional"])),
    create: Schema.optionalKey(Schema.Literals(["required", "optional", false])),
    update: Schema.optionalKey(Schema.Literals(["optional", false])),
    clearable: Schema.optionalKey(Schema.Boolean),
  }),
);

// Whether an attribute field is input-only (`resource: false`): declared for
// the write projections, absent from the resource object.
const isInputOnly = (field: Schema.Top): boolean =>
  Option.exists(descriptorOf(field), (descriptor) => descriptor.resource === false);

// A struct's fields as schemas: every `Schema.Struct.Fields` value is one.
const schemaEntries = (
  fields: Schema.Struct.Fields,
): ReadonlyArray<readonly [string, Schema.Top]> =>
  Array.flatMap(Record.toEntries(fields), ([key, field]) =>
    Schema.isSchema(field) ? [[key, field] as const] : [],
  );

// Builds the resource-object field map for a resource's declared attribute
// fields: every attribute except the input-only ones (`resource: false`), each
// kept as declared (a plain schema, or the descriptor's resource-object field —
// the base schema, or an `optionalKey` of it for `resource: "optional"`). Used
// by `make` for the resource `Schema.Struct`.
function resourceAttributeFields<A extends Schema.Struct.Fields>(fields: A): ResourceAttributes<A>;
function resourceAttributeFields(fields: Schema.Struct.Fields) {
  const result: Record<string, Schema.Top> = {};
  Array.forEach(schemaEntries(fields), ([key, field]) => {
    if (isInputOnly(field)) return;
    result[key] = field;
  });
  return result;
}

// The schema a bare `Schema.optionalKey(S)` attribute wraps (`S`), or `None`
// for anything else — a required field, or a field that already admits
// `undefined` (`Schema.optional(S)` is `optionalKey(UndefinedOr(S))`), which
// needs no widening.
const strictOptionalInner = (field: Schema.Top): Option.Option<Schema.Top> => {
  if (field.ast.context?.isOptional !== true) return Option.none();
  return Option.filter(
    Predicate.hasProperty(field, "schema") && Schema.isSchema(field.schema)
      ? Option.some(field.schema)
      : Option.none(),
    ({ ast }) =>
      !(SchemaAST.isUnion(ast) && ast.types.some((member) => SchemaAST.isUndefined(member))),
  );
};

/**
 * Builds the **create** field map for a resource's attribute fields: each
 * attribute projected by its descriptor (`create: false` excluded, `"optional"`
 * a `Schema.optional` — the key may be absent or its value `undefined`, as in
 * the update projection — `"required"` a required key). A plain schema
 * attribute is required, except a bare `Schema.optionalKey(S)`, which projects
 * as `Schema.optional(S)` too (the update projection already widens it, so the
 * same `{ x: maybeUndefined }` input fits both). Used by `createPayload` /
 * `createInput` and the Atomic `add` operation.
 *
 * @since 0.5.0
 * @category utils
 */
export function createAttributeFields<A extends Schema.Struct.Fields>(
  fields: A,
): CreateAttributes<A>;
export function createAttributeFields(fields: Schema.Struct.Fields) {
  const result: Record<string, Schema.Top> = {};
  Array.forEach(schemaEntries(fields), ([key, field]) => {
    const found = descriptorOf(field);
    if (Option.isNone(found)) {
      result[key] = Option.match(strictOptionalInner(field), {
        onNone: () => field,
        onSome: (inner) => Schema.optional(inner),
      });
      return;
    }
    const descriptor = found.value;
    if (descriptor.create === false) return;
    result[key] =
      descriptor.create === "optional" ? Schema.optional(descriptor.schema) : descriptor.schema;
  });
  return result;
}

/**
 * Builds the **update** field map for a resource's attribute fields: each
 * attribute as a tri-state `Schema.optional` (`update: false` excluded),
 * additionally accepting `null` when the descriptor is `clearable`. A plain
 * schema attribute becomes `Schema.optional(schema)`. Used by `updatePayload` /
 * `updateInput` and the Atomic `update` operation.
 *
 * @since 0.5.0
 * @category utils
 */
export function updateAttributeFields<A extends Schema.Struct.Fields>(
  fields: A,
): UpdateAttributes<A>;
export function updateAttributeFields(fields: Schema.Struct.Fields) {
  const result: Record<string, Schema.Top> = {};
  Array.forEach(schemaEntries(fields), ([key, field]) => {
    const attribute = field;
    const found = descriptorOf(attribute);
    if (Option.isNone(found)) {
      result[key] = Schema.optional(attribute);
      return;
    }
    const descriptor = found.value;
    if (descriptor.update === false) return;
    const base = descriptor.clearable
      ? ensureNullable(descriptor.schema)
      : nonNullableBase(descriptor.schema);
    result[key] = Schema.optional(base);
  });
  return result;
}

// ---------------------------------------------------------------------------
// Type-level write projections
// ---------------------------------------------------------------------------

// The descriptor config carried by an attribute field, or `undefined` for a
// plain schema attribute.
type ConfigOf<F> = F extends { readonly [K in AttributeConfigKey]: infer C } ? C : undefined;

// The update value schema for a descriptor: nullable when `clearable`, the
// non-null base otherwise.
type UpdateValueSchema<S extends Schema.Top, Clearable extends boolean> = Clearable extends true
  ? S extends Schema.NullOr<Schema.Top>
    ? S
    : Schema.NullOr<S>
  : S extends Schema.NullOr<infer X extends Schema.Top>
    ? X
    : S;

/**
 * The **resource-object** attribute field map derived from a resource's declared
 * attribute fields: every attribute except the input-only ones (`resource:
 * false`), each as declared. This is what the resource `Schema.Struct` carries
 * under `attributes`, so it is also what {@link AttributeKeys},
 * {@link AttributesOf}, sparse fieldsets and the documents see; the declared map
 * (with the input-only attributes) stays reachable as
 * {@link DeclaredAttributesOf} / `declaredAttributes`.
 *
 * @since 0.14.0
 * @category type-level
 */
export type ResourceAttributes<Attributes extends Schema.Struct.Fields> = AsFields<{
  readonly [
    K in keyof Attributes as ConfigOf<Attributes[K]> extends { readonly resource: false }
      ? never
      : K
  ]: Attributes[K];
}>;

/**
 * The **create** attribute field map derived from a resource's attribute fields:
 * each attribute projected by its descriptor — `create: false` removed,
 * `"optional"` made a `Schema.optional` (the key may be absent, or present as
 * `undefined` — the same shape {@link UpdateAttributes} gives every attribute,
 * so a caller building `{ x: maybeUndefined }` type-checks against both),
 * `"required"` (and plain schema attributes) a required key. A bare
 * `Schema.optionalKey<S>` attribute is widened to `Schema.optional<S>` the same
 * way; a bare `Schema.optional<S>` already is one and stays as declared.
 *
 * **On the wire.** JSON cannot carry `undefined`, so over a JSON:API HTTP body an
 * explicit `undefined` and an absent key are the same thing — the attribute is
 * simply not supplied. The distinction exists in-process and for codec-based
 * transports (RPC / remote functions) that preserve `undefined`, exactly as for
 * {@link PartialAttributes}.
 *
 * @since 0.5.0
 * @category type-level
 */
export type CreateAttributes<Attributes extends Schema.Struct.Fields> = AsFields<{
  readonly [
    K in keyof Attributes as ConfigOf<Attributes[K]> extends { readonly create: false } ? never : K
  ]: ConfigOf<Attributes[K]> extends AttributeConfig<
    infer S,
    infer C,
    infer _Update,
    infer _Clearable,
    infer _Resource
  >
    ? C extends "optional"
      ? Schema.optional<S>
      : S
    : Attributes[K] extends Schema.optional<Schema.Top>
      ? Attributes[K]
      : Attributes[K] extends Schema.optionalKey<infer S extends Schema.Top>
        ? Schema.optional<S>
        : Attributes[K];
}>;

/**
 * The **update** attribute field map derived from a resource's attribute fields:
 * each non-excluded attribute as a tri-state {@link PartialAttributes} entry
 * (`update: false` removed), additionally accepting `null` when `clearable`.
 *
 * @since 0.5.0
 * @category type-level
 */
export type UpdateAttributes<Attributes extends Schema.Struct.Fields> = AsFields<{
  readonly [
    K in keyof Attributes as ConfigOf<Attributes[K]> extends { readonly update: false } ? never : K
  ]: ConfigOf<Attributes[K]> extends AttributeConfig<
    infer S,
    infer _Create,
    "optional",
    infer Cl,
    infer _Resource
  >
    ? Schema.optional<UpdateValueSchema<S, Cl>>
    : Schema.optional<Attributes[K]>;
}>;

// ---------------------------------------------------------------------------
// The resource definition
// ---------------------------------------------------------------------------

/**
 * How {@link make}'s `memberNames` option names a resource's members on the
 * wire: `"kebab"` (`createdAt` as `created-at`), `"snake"` (`created_at`),
 * `"camel"` (`created-at` as `createdAt`), a record from key to wire name
 * (a key it omits keeps its name), or a function from key to wire name.
 *
 * @since 0.24.0
 * @category models
 */
export type MemberNames = MemberNameFormat;

/**
 * The phantom property key carrying a member's wire name at the type level:
 * the name `Resource.make`'s `memberNames` gives the member on the wire. Never
 * present at runtime.
 *
 * @since 0.24.0
 * @category type-level
 */
export type WireNameKey = "~@thomasfosterau/effect-jsonapi/wireName";

/**
 * A member (an attribute schema or a relationship descriptor) whose wire name
 * is `W`. Structurally it is the member itself; only the readers of
 * {@link WireNameKey} see the tag.
 *
 * @since 0.24.0
 * @category type-level
 */
export type WireNamed<M, W extends string> = M & { readonly [K in WireNameKey]: W };

/**
 * The wire name of member `F` under key `K`: the name {@link WireNamed}
 * records, or `K` itself.
 *
 * @since 0.24.0
 * @category type-level
 */
export type WireNameOf<F, K extends PropertyKey> = F extends {
  readonly [W in WireNameKey]: infer Name extends string;
}
  ? Name
  : K;

/**
 * The renamed members of a field or descriptor map, as an `encodeKeys`
 * mapping: each key whose wire name differs, to that name. Empty when no
 * member is renamed.
 *
 * @since 0.24.0
 * @category type-level
 */
export type WireMapping<Members, Keys = keyof Members> = {
  readonly [
    K in keyof Members as K extends string & Keys
      ? WireNameOf<Members[K], K> extends K
        ? never
        : K
      : never
  ]: WireNameOf<Members[K], K>;
};

/**
 * A struct whose renamed members (see {@link WireMapping}; those it has, of
 * `Members`) carry their wire names on the encoded side: the struct itself
 * when none is renamed, else `Schema.encodeKeys` over it, keeping the
 * struct's `fields`.
 *
 * @since 0.24.0
 * @category type-level
 */
export type WireStruct<S extends Schema.Struct<Schema.Struct.Fields>, Members> = [
  keyof WireMapping<Members, keyof S["fields"]>,
] extends [never]
  ? S
  : Schema.encodeKeys<
      S,
      WireMapping<Members, keyof S["fields"]> extends infer M extends {
        readonly [K in keyof S["fields"]]?: PropertyKey;
      }
        ? M
        : never
    > & { readonly fields: S["fields"] };

/**
 * Members with the wire names a `memberNames` option gives them, as
 * {@link WireNamed} markers. `Names` of `never`, or the whole
 * `MemberNames` union (no option given), leaves them as they are.
 *
 * @since 0.24.0
 * @category type-level
 */
export type NamedMembers<Members, Names> = [Names] extends [never]
  ? Members
  : [MemberNames] extends [Names]
    ? Members
    : {
        readonly [K in keyof Members]: K extends string
          ? WireName<K, Names> extends K
            ? Members[K]
            : WireNamed<Members[K], WireName<K, Names>>
          : Members[K];
      };

/**
 * The key {@link WithExtensions} marks a resource's `meta` schema with, at the
 * type level only.
 *
 * @since 0.34.0
 * @category type-level
 */
export type ExtensionsKey = "~@thomasfosterau/effect-jsonapi/extensions";

/**
 * A resource's `Meta` parameter carrying the extensions {@link make}'s
 * `extensions` option gave it. Name it where a resource needs an explicit
 * interface (see {@link make} on mutually-recursive definitions):
 * `Resource<"articles", Attributes, Rels, WithExtensions<typeof Document.AnyMeta,
 * readonly [typeof Versioning]>>`.
 *
 * @since 0.34.0
 * @category type-level
 */
export type WithExtensions<
  Meta extends Schema.Top,
  Extensions extends ReadonlyArray<Extension.Any>,
> = Extensions extends readonly []
  ? Meta
  : Meta & {
      readonly [K in ExtensionsKey]: {
        readonly [E in Extensions[number] as E["namespace"]]: E;
      };
    };

/**
 * The members a resource's extensions define at one level, read off its `Meta`
 * parameter: `unknown`, which adds nothing, for a resource with none.
 *
 * @since 0.34.0
 * @category type-level
 */
export type ExtensionMembers<Meta, L extends Extension.Level> = Meta extends {
  readonly [K in ExtensionsKey]: infer Extensions;
}
  ? Extension.MembersOf<Extract<Extensions[keyof Extensions], Extension.Any>, L>
  : unknown;

// A `Meta` replaced by `extend` keeps the extensions of the one it replaces.
type InheritExtensions<Meta extends Schema.Top, BaseMeta> = BaseMeta extends {
  readonly [K in ExtensionsKey]: infer Extensions;
}
  ? Meta & { readonly [K in ExtensionsKey]: Extensions }
  : Meta;

// Relationship object schemas with the members `Meta`'s extensions define on
// a relationship.
type WithRelationshipMembers<Fields extends Schema.Struct.Fields, Meta> = [
  keyof ExtensionMembers<Meta, "relationship">,
] extends [never]
  ? Fields
  : AsFields<{
      readonly [K in keyof Fields]: Fields[K] extends Schema.optionalKey<infer S>
        ? Schema.optionalKey<RelationshipWith<S, ExtensionMembers<Meta, "relationship">>>
        : RelationshipWith<Fields[K], ExtensionMembers<Meta, "relationship">>;
    }>;

type RelationshipWith<S extends Schema.Constraint, Members> = S extends {
  readonly fields: infer Fields;
}
  ? Schema.Struct<AsFields<Fields & Members>>
  : S;

/**
 * The field map of a resource object schema. `attributes` is the
 * {@link ResourceAttributes} projection of the declared map: input-only
 * attributes (`resource: false`) are not on the resource object.
 *
 * @since 0.1.0
 * @category type-level
 */
export type ResourceFields<
  Type extends string,
  Attributes extends Schema.Struct.Fields,
  Rels extends Relationships,
  Meta extends Schema.Top,
  IdSchema extends Schema.Codec<unknown, string> = Id<Type>,
> = {
  readonly type: Schema.tag<Type>;
  readonly id: IdSchema;
  readonly attributes: WireStruct<Schema.Struct<ResourceAttributes<Attributes>>, Attributes>;
  readonly relationships: Schema.optionalKey<
    WireStruct<Schema.Struct<WithRelationshipMembers<RelationshipFields<Rels>, Meta>>, Rels>
  >;
  readonly links: Schema.optionalKey<typeof ResourceLinks>;
  readonly meta: Schema.optionalKey<Meta>;
} & ExtensionMembers<Meta, "resource">;

/**
 * The union of resource definitions referenced by a relationship record —
 * every relationship's target, regardless of kind.
 *
 * @since 0.1.0
 * @category type-level
 */
export type RelationshipTargets<Rels extends Relationships> = {
  [K in keyof Rels]: Rels[K] extends { readonly ref: () => infer Res extends Any } ? Res : never;
}[keyof Rels];

/**
 * The union of resource definitions that can appear in a compound document's
 * `included` member: the targets of every includable relationship (not
 * `paginated` ones, whose data is never inlined, nor `includable: false`).
 *
 * @since 0.1.0
 * @category type-level
 */
export type IncludableTargets<Rels extends Relationships> = {
  [K in keyof Rels]: Rels[K]["includable"] extends false
    ? never
    : Rels[K] extends { readonly ref: () => infer Res extends Any }
      ? Res
      : never;
}[keyof Rels];

// Resolves to `T` for every concrete relationship record; needed because the
// conditional mapped types below can't be proven to satisfy `Struct.Fields`
// while `Rels` is still generic.
type AsFields<T> = T extends Schema.Struct.Fields ? T : never;

// The relationship-record counterpart of `AsFields`: pins a merged descriptor
// record back to `Relationships` so it satisfies the constraint generically.
type AsRelationships<T> = T extends Relationships ? T : never;

/**
 * Whether a relationship record contains at least one required (`one`)
 * relationship — in which case the create payload's `relationships` member is
 * itself required.
 *
 * @since 0.1.0
 * @category type-level
 */
export type HasRequiredRelationship<Rels extends Relationships> = {
  [K in keyof Rels]: Rels[K] extends Relationship.One<Any>
    ? Rels[K]["writable"] extends false
      ? never
      : true
    : never;
}[keyof Rels] extends never
  ? false
  : true;

/**
 * The relationship fields of a create payload:
 *
 *   - `one` relationships are **required** (the resource cannot exist without them)
 *   - `optional` / `many` relationships are optional
 *   - `paginated` relationships (and any declared `writable: false`) are
 *     excluded — unbounded collections are managed through relationship
 *     endpoints, not create payloads
 *
 * @since 0.1.0
 * @category type-level
 */
export type CreateRelationshipFields<Rels extends Relationships> = {
  readonly [
    K in keyof Rels as Rels[K]["writable"] extends false ? never : K
  ]: Rels[K] extends Relationship.One<Any>
    ? WriteSchemaFor<Rels[K]>
    : Schema.optionalKey<WriteSchemaFor<Rels[K]>>;
};

/**
 * The `relationships` member of a create payload: a required key when the
 * resource has required (`one`) relationships, optional otherwise.
 *
 * @since 0.1.0
 * @category type-level
 */
export type CreateRelationshipsMember<Rels extends Relationships, Meta = unknown> =
  HasRequiredRelationship<Rels> extends true
    ? WireStruct<
        Schema.Struct<WithRelationshipMembers<AsFields<CreateRelationshipFields<Rels>>, Meta>>,
        Rels
      >
    : Schema.optionalKey<
        WireStruct<
          Schema.Struct<WithRelationshipMembers<AsFields<CreateRelationshipFields<Rels>>, Meta>>,
          Rels
        >
      >;

/**
 * The relationship fields of an update payload: every writable relationship
 * (not `paginated`, nor `writable: false`), each optional (PATCH semantics —
 * omitted means unchanged).
 *
 * @since 0.1.0
 * @category type-level
 */
export type UpdateRelationshipFields<Rels extends Relationships> = {
  readonly [K in keyof Rels as Rels[K]["writable"] extends false ? never : K]: Schema.optionalKey<
    WriteSchemaFor<Rels[K]>
  >;
};

/**
 * The request body schema for creating a resource: the client supplies
 * attributes (and relationships and optionally a local id `lid`) but never an
 * `id`. A client-generated `data.id` is rejected at `/data/id`, which
 * `Middleware.SchemaErrors` answers with 403 Forbidden (§Client-Generated
 * IDs).
 *
 * Required (`one`) relationships must be present; `paginated` relationships
 * cannot appear.
 *
 * @see {@link https://jsonapi.org/format/1.1/#crud-creating}
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Article = Resource.make("articles", {
 *   attributes: { title: Schema.NonEmptyString }
 * })
 *
 * // { data: { type: "articles", lid?, attributes, relationships? } }
 * const CreateArticle = Article.createPayload
 * ```
 *
 * @since 0.1.0
 * @category models
 */
export interface CreatePayload<
  Type extends string,
  Attributes extends Schema.Struct.Fields,
  Rels extends Relationships,
  Meta = unknown,
> extends Schema.Struct<{
  readonly data: Schema.Struct<
    {
      readonly type: Schema.tag<Type>;
      readonly lid: Schema.optionalKey<Schema.String>;
      readonly attributes: WireStruct<Schema.Struct<CreateAttributes<Attributes>>, Attributes>;
      readonly relationships: CreateRelationshipsMember<Rels, Meta>;
    } & ExtensionMembers<Meta, "resource">
  >;
}> {}

/**
 * A resource's `createPayload`: {@link CreatePayload}, or, with a `clientId`
 * policy, the {@link ClientIdPayload} over its `data` fields. Distributes over
 * a union `ClientId`, as a resource of unknown policy's payload is any of them.
 *
 * @since 0.29.0
 * @category type-level
 */
export type ResourceCreatePayload<
  Type extends string,
  Attributes extends Schema.Struct.Fields,
  Rels extends Relationships,
  IdSchema extends Schema.Codec<unknown, string>,
  ClientId extends false | ClientIdPresence,
  Meta = unknown,
> = ClientId extends ClientIdPresence
  ? ClientIdPayload<
      CreatePayload<Type, Attributes, Rels, Meta>["fields"]["data"]["fields"],
      ClientId,
      IdSchema
    >
  : CreatePayload<Type, Attributes, Rels, Meta>;

/**
 * The `clientId` policy of a resource definition: what {@link make}'s
 * `clientId` option gave it, `false` for one built without it.
 *
 * @since 0.29.0
 * @category type-level
 */
export type ClientIdOf<Res> = Res extends {
  readonly clientId: infer ClientId extends false | ClientIdPresence;
}
  ? ClientId
  : false;

/**
 * The partial attributes of an update payload.
 *
 * Each attribute becomes `Schema.optional`, which captures the three update
 * states the spec's PATCH semantics require, distinctly:
 *
 *   - **set** — the key is present with a value;
 *   - **unset** — the key is present as `undefined` (clear the attribute);
 *   - **leave unchanged** — the key is absent.
 *
 * (`optional(S)` is `optionalKey(UndefinedOr(S))`: the `optionalKey` part models
 * "leave unchanged", the `UndefinedOr` part models "unset". A nullable attribute
 * — `Schema.NullOr(X)` — therefore accepts `value | null | undefined`.)
 *
 * **On the wire.** JSON cannot carry `undefined`, so over a JSON:API HTTP body
 * the "unset via `undefined`" state collapses into "absent / leave unchanged";
 * the wire-expressible way to clear a value is `null` on a nullable attribute
 * (a non-nullable attribute therefore has no over-the-wire clear). The full
 * three-state distinction is available in-process and for codec-based transports
 * (RPC / remote functions) that preserve `undefined`.
 *
 * @since 0.1.0
 * @category type-level
 */
export type PartialAttributes<Attributes extends Schema.Struct.Fields> = {
  readonly [K in keyof Attributes]: Schema.optional<Attributes[K]>;
};

/**
 * The request body schema for updating a resource: `id` is mandatory,
 * attributes and relationships are partial. `paginated` relationships cannot
 * appear (use relationship endpoints).
 *
 * @see {@link https://jsonapi.org/format/1.1/#crud-updating}
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Article = Resource.make("articles", {
 *   attributes: { title: Schema.NonEmptyString }
 * })
 *
 * // { data: { type: "articles", id, attributes?, relationships? } }
 * const UpdateArticle = Article.updatePayload
 * ```
 *
 * @since 0.1.0
 * @category models
 */
export interface UpdatePayload<
  Type extends string,
  Attributes extends Schema.Struct.Fields,
  Rels extends Relationships,
  IdSchema extends Schema.Codec<unknown, string> = Id<Type>,
  Meta = unknown,
> extends Schema.Struct<{
  readonly data: Schema.Struct<
    {
      readonly type: Schema.tag<Type>;
      readonly id: IdSchema;
      readonly attributes: Schema.optionalKey<
        WireStruct<Schema.Struct<UpdateAttributes<Attributes>>, Attributes>
      >;
      readonly relationships: Schema.optionalKey<
        WireStruct<
          Schema.Struct<WithRelationshipMembers<AsFields<UpdateRelationshipFields<Rels>>, Meta>>,
          Rels
        >
      >;
    } & ExtensionMembers<Meta, "resource">
  >;
}> {}

/**
 * The flat ("command-style") create request shape derived from a resource: the
 * attributes struct alone, *without* the nested
 * `{ data: { type, attributes } }` JSON:API envelope.
 *
 * Useful for transports — RPC, remote functions — that carry a flat attribute
 * payload rather than a JSON:API request body. Opt-in: a resource exposes both
 * the spec {@link CreatePayload} and this flat projection.
 *
 * @since 0.3.0
 * @category models
 */
export type CreateInput<Attributes extends Schema.Struct.Fields> = WireStruct<
  CreateInputStruct<Attributes>,
  Attributes
>;

/**
 * The struct of a {@link CreateInput}, before any member is renamed.
 *
 * @since 0.24.0
 * @category models
 */
export interface CreateInputStruct<Attributes extends Schema.Struct.Fields> extends Schema.Struct<
  CreateAttributes<Attributes>
> {}

/**
 * The flat ("command-style") update request shape: the resource id plus the
 * tri-state {@link PartialAttributes}, *without* the JSON:API envelope.
 *
 * @since 0.3.0
 * @category models
 */
export type UpdateInput<
  Attributes extends Schema.Struct.Fields,
  IdSchema extends Schema.Codec<unknown, string>,
> = WireStruct<UpdateInputStruct<Attributes, IdSchema>, Attributes>;

/**
 * The struct of an {@link UpdateInput}, before any member is renamed.
 *
 * @since 0.24.0
 * @category models
 */
export interface UpdateInputStruct<
  Attributes extends Schema.Struct.Fields,
  IdSchema extends Schema.Codec<unknown, string>,
> extends Schema.Struct<
  AsFields<Omit<UpdateAttributes<Attributes>, "id"> & { readonly id: IdSchema }>
> {}

/**
 * The default `included` union for a resource's compound documents: the
 * resource definitions referenced by its non-`paginated` relationships.
 *
 * @since 0.1.0
 * @category models
 */
export interface DefaultIncluded<Rels extends Relationships> extends Schema.Union<
  ReadonlyArray<IncludableTargets<Rels>>
> {}

/**
 * A JSON:API resource definition: the resource object `Schema.Struct` itself,
 * augmented with every schema derived from it.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Person = Resource.make("people", {
 *   attributes: { firstName: Schema.NonEmptyString }
 * })
 *
 * // Everything is derived from the definition:
 * Person.Id            // branded id schema
 * Person.identifier    // { type, id } schema
 * Person.createPayload // create request body schema
 * Person.document()    // single-resource document schema
 * ```
 *
 * @since 0.1.0
 * @category models
 */
export interface Resource<
  Type extends string,
  Attributes extends Schema.Struct.Fields,
  Rels extends Relationships = NoMembers,
  Meta extends Schema.Top = typeof AnyMeta,
  IdSchema extends Schema.Codec<unknown, string> = Id<Type>,
  // Any policy unless given: a definition of unknown policy is any of them.
  ClientId extends false | ClientIdPresence = false | ClientIdPresence,
> extends Schema.Struct<ResourceFields<Type, Attributes, Rels, Meta, IdSchema>> {
  /** The resource type name. */
  readonly type: Type;
  /** The id schema for this resource type (the auto branded {@link Id}, or the injected custom id). */
  readonly Id: IdSchema;
  /** The `{ type, id }` resource-identifier schema. */
  readonly identifier: Identifier<Type, IdSchema>;
  /** The `{ type, lid }` local-identifier schema (for resources not yet assigned an id). */
  readonly localIdentifier: LocalIdentifier<Type>;
  /** The relationship descriptors, as declared. */
  readonly relationships: Rels;
  /**
   * The attribute field map **as declared** — including input-only attributes
   * (`resource: false`), which the resource object's `fields.attributes` omits.
   * This is the map the write projections are derived from, and what
   * {@link extend} inherits.
   */
  readonly declaredAttributes: Attributes;
  /**
   * How many undeclared members each write body member reports, each at its
   * own pointer, before one more error at the member summarises the rest: the
   * {@link make} option of the same name, `12` when it isn't given.
   *
   * @since 0.17.0
   */
  readonly maxUndeclaredMemberErrors: number;
  /**
   * Request body schema for creating this resource (no `id`, optional `lid`,
   * required `one` relationships). A client-generated `data.id` is rejected
   * at `/data/id`, when decoding and when encoding, rather than dropped:
   * `Middleware.SchemaErrors` answers it with 403 Forbidden. Its
   * `attributes` and `relationships` members reject, when decoding and when
   * encoding, every member they don't declare: the first
   * `maxUndeclaredMemberErrors` each as an "Expected no excess property"
   * issue at that member, any more as one issue at the `attributes` /
   * `relationships` member saying how many. An @-member (`@context`), which
   * JSON:API 1.1 §7.10.2 says to ignore, is accepted and dropped.
   *
   * With {@link make}'s `clientId` option, `data.id` is accepted instead,
   * decoded with the resource's `Id` schema, as {@link clientIdPayload}'s.
   */
  readonly createPayload: ResourceCreatePayload<Type, Attributes, Rels, IdSchema, ClientId, Meta>;
  /**
   * Whether a create accepts a client-generated `data.id`: {@link make}'s
   * `clientId` option, `false` when it isn't given. `createPayload`, the
   * `Endpoint.create` default payload and the atomic `add` operation follow
   * it.
   *
   * @since 0.29.0
   */
  readonly clientId: ClientId;
  /**
   * Request body schema for updating this resource (`id` required, attributes
   * partial). Its `attributes` and `relationships` members reject, when
   * decoding and when encoding, every member they don't declare, except an
   * @-member, which is dropped.
   */
  readonly updatePayload: UpdatePayload<Type, Attributes, Rels, IdSchema, Meta>;
  /**
   * Flat ("command-style") create request schema: the attributes struct alone,
   * without the JSON:API `{ data: { type, attributes } }` envelope — for
   * transports that carry a flat attribute payload (RPC, remote functions).
   * It is the same closed struct as `createPayload`'s `attributes`, so it
   * rejects every key it doesn't declare; `.fields` lists the keys it does.
   */
  readonly createInput: CreateInput<Attributes>;
  /**
   * Flat ("command-style") update request schema: the resource id plus the
   * tri-state partial attributes, without the JSON:API envelope. It rejects
   * every key besides `id` and the update attributes.
   */
  readonly updateInput: UpdateInput<Attributes, IdSchema>;
  /**
   * Creates a typed resource-identifier value (a "ref"): `{ type, id }` with
   * this resource's type tag and branded id.
   *
   * ```ts
   * Article.ref("1")   // { type: "articles", id: "1" } — id is branded
   * // handy for relationship linkage:
   * relationships: { author: { data: Person.ref("9") } }
   * ```
   */
  ref(id: string): Identifier<Type, IdSchema>["Type"];
  /**
   * Creates a typed local-identifier value: `{ type, lid }` with this
   * resource's type tag — the counterpart of {@link ref} for resources that
   * don't have a server-assigned id yet (creation payloads, atomic
   * operations).
   *
   * ```ts
   * Article.lidRef("a1")   // { type: "articles", lid: "a1" }
   * ```
   */
  lidRef(lid: string): LocalIdentifier<Type>["Type"];
  /**
   * Single-resource document schema with this resource as primary `data`
   * (non-null) — the canonical document for an existing resource. When the data
   * can be absent, build `Document.DataDocument(Schema.NullOr(R))` (for
   * `Res | null`) or `Document.DataDocument(R.nullable())` (for `Option<Res>`)
   * instead. The compound `included` union defaults to the resources referenced
   * by this resource's non-`paginated` relationships; override it (or the
   * document `meta`) per call.
   */
  document<
    Included extends Schema.Top = DefaultIncluded<Rels>,
    M extends Schema.Top = Meta,
  >(options?: {
    readonly included?: Included;
    readonly meta?: M;
  }): DataDocument<Resource<Type, Attributes, Rels, Meta, IdSchema>, Included, M>;
  /**
   * Collection document schema (strict array `data`). Same defaults as
   * {@link document}.
   */
  collection<
    Included extends Schema.Top = DefaultIncluded<Rels>,
    M extends Schema.Top = Meta,
  >(options?: {
    readonly included?: Included;
    readonly meta?: M;
  }): CollectionDocument<Resource<Type, Attributes, Rels, Meta, IdSchema>, Included, M>;
  /**
   * This resource wrapped for nullable primary `data`:
   * `Schema.OptionFromNullOr<this>`, decoding and encoding `None ⇆ null` on the
   * wire — the spec-clean way to model JSON:API's `null` primary data.
   *
   * Pass it to `Document.DataDocument` for a single-resource document whose
   * `data` is `Option<Res>`:
   *
   * ```ts
   * Document.DataDocument(Article.nullable()) // data: Option<Article>, ⇆ null
   * ```
   *
   * Prefer this to effect's *structural* `Schema.Option` (`{ _tag, value }`),
   * which would serialise a non-conformant body. For a plain `data: Res | null`
   * (no `Option`), wrap with `Schema.NullOr(R)` instead.
   */
  nullable(): Schema.OptionFromNullOr<Resource<Type, Attributes, Rels, Meta, IdSchema>>;
}

/**
 * A resource definition in **parameter position**, for APIs that destructure it
 * into its `Type` / `Attributes` / `Rels` / `Meta` / `IdSchema` parameters —
 * `Endpoint.*`, `Group.resource`, {@link extend} and {@link family}.
 *
 * As a *type* this is exactly {@link Resource}; it differs only in where
 * `Type` is inferred from. Writing the parameter as `Resource<Type, …>` leaves
 * `Type` to structural inference over the whole definition, which silently
 * degrades to `string` when the argument is a definition carrying an explicit
 * **interface annotation** — the annotation that makes a mutually-recursive
 * resource graph authorable (see {@link make}). Every default computed from
 * `Type` degrades with it, starting with the endpoint path `/${Type}/:id`.
 * Reading `Type` off the definition's own `type` tag instead is exact for both.
 *
 * @since 0.15.0
 * @category type-level
 */
export type Parameter<
  Type extends string,
  Attributes extends Schema.Struct.Fields,
  Rels extends Relationships = NoMembers,
  Meta extends Schema.Top = typeof AnyMeta,
  IdSchema extends Schema.Codec<unknown, string> = Id<Type>,
  ClientId extends false | ClientIdPresence = false | ClientIdPresence,
> = Resource<NoInfer<Type>, Attributes, Rels, Meta, IdSchema, ClientId> & { readonly type: Type };

/**
 * The structural interface every {@link Resource} definition satisfies.
 * Use as the constraint when accepting "any resource definition".
 *
 * @since 0.1.0
 * @category models
 */
export interface Any extends Schema.Top {
  readonly type: string;
  readonly Id: Schema.Top;
  readonly identifier: Schema.Top;
  readonly relationships: Relationships;
  readonly fields: {
    readonly attributes: Schema.Top & { readonly fields: Schema.Struct.Fields };
  };
  /**
   * The attribute field map **as declared** — input-only attributes
   * (`resource: false`) included, which `fields.attributes` omits. Every
   * definition {@link make}, {@link extend} or {@link family} builds carries
   * one; it is optional here only so a hand-rolled `Any` need not supply it,
   * and {@link declaredAttributes} falls back to the resource-object map.
   *
   * @since 0.15.0
   */
  readonly declaredAttributes?: Schema.Struct.Fields;
  /**
   * How many undeclared members each write body member reports at its own
   * pointer before one summary error (see {@link make}'s
   * `maxUndeclaredMemberErrors`). Every definition {@link make} or {@link extend}
   * builds carries one, as does a {@link family} anchored on one; the atomic
   * `add` / `update` operations read it, use `12` when it is absent, and
   * throw when it is not a positive integer or `Infinity`. A definition built
   * with `undeclaredMembers: "ignore"` carries `0`, which drops them.
   *
   * @since 0.17.0
   */
  readonly maxUndeclaredMemberErrors?: number;
  /**
   * The resource's `clientId` policy (see {@link make}). Every definition
   * {@link make} or {@link extend} builds carries one; absent is `false`.
   *
   * @since 0.29.0
   */
  readonly clientId?: false | ClientIdPresence;
}

/**
 * The attribute keys of a resource definition, as a union of string literals.
 *
 * Distributes over unions of resource definitions (the keys of *any* member),
 * so it also serves heterogeneous endpoints.
 *
 * @since 0.1.0
 * @category type-level
 */
export type AttributeKeys<Res extends Any> = Res extends Any
  ? keyof Res["fields"]["attributes"]["fields"] & string
  : never;

/**
 * The relationship keys of a resource definition, as a union of string
 * literals. Distributes over unions of resource definitions, as
 * {@link AttributeKeys} does.
 *
 * @since 0.18.0
 * @category type-level
 */
export type RelationshipKeys<Res extends Any> = Res extends Any
  ? keyof Res["relationships"] & string
  : never;

/**
 * The field names of a resource definition: its attributes and its
 * relationships, which JSON:API 1.1 calls its "fields" together (§Resource
 * Object Fields). They are the vocabulary of a sparse fieldset
 * (`?fields[articles]=title,author`). Distributes over unions of resource
 * definitions, as {@link AttributeKeys} does.
 *
 * @see {@link https://jsonapi.org/format/1.1/#document-resource-object-fields}
 * @since 0.18.0
 * @category type-level
 */
export type FieldKeys<Res extends Any> = AttributeKeys<Res> | RelationshipKeys<Res>;

/**
 * The attribute field map of a resource definition's **resource object** — the
 * `Schema.Struct.Fields` record under its `attributes` member: every declared
 * attribute except the input-only ones (`resource: false`).
 *
 * The type-level counterpart of {@link attributes}; spread the runtime value
 * into another resource's `attributes` to reuse a resource's attribute schemas.
 * For the map *as declared*, input-only attributes included, see
 * {@link DeclaredAttributesOf}.
 *
 * @since 0.2.0
 * @category type-level
 */
export type AttributesOf<Res extends Any> = Res["fields"]["attributes"]["fields"];

/**
 * The attribute field map of a resource definition **as declared** — the record
 * passed to {@link make}, including input-only attributes (`resource: false`)
 * that {@link AttributesOf} omits. The map the write projections and the Atomic
 * `add` / `update` operations derive from.
 *
 * A {@link Family} declares nothing itself: its declared map is its
 * resource-object map.
 *
 * @since 0.14.0
 * @category type-level
 */
export type DeclaredAttributesOf<Res extends Any> = Res extends {
  readonly declaredAttributes: infer Declared extends Schema.Struct.Fields;
}
  ? Declared
  : AttributesOf<Res>;

/**
 * The per-attribute annotation bags of a resource definition: for each
 * attribute key, the annotations stamped on its schema; an attribute that
 * carries none has no key.
 *
 * The annotation bag is the open Effect annotation record, so consumers stamp
 * their own metadata — a `dbColumn` mapping, a presentation hint — onto an
 * attribute with `schema.annotate({ ... })` and read it back via
 * {@link attributeAnnotations}.
 *
 * @since 0.3.0
 * @category type-level
 */
export type AttributeAnnotationsOf<Res extends Any> = {
  readonly [K in AttributeKeys<Res>]?: Schema.Annotations.Annotations;
};

// ---------------------------------------------------------------------------
// Relationship names & targets (type level)
// ---------------------------------------------------------------------------

/**
 * The relationship keys of a resource definition, as a union of string
 * literals.
 *
 * @since 0.1.0
 * @category type-level
 */
export type RelationshipName<Res extends Any> = keyof Res["relationships"] & string;

/**
 * What a resource declares about one attribute, as plain data: its declared
 * schema, how it is projected into the resource object and the two write
 * projections, and its clearability, nullability and read-only-ness. Produced
 * in declaration order by {@link attributeDescriptors}.
 *
 * Every field here is decided at declaration time by {@link attribute} (or by
 * the defaults a plain schema attribute takes), so a consumer deriving from a
 * resource — database columns, a form descriptor, a search index — reads it
 * rather than reconstructing it from the attribute struct's AST or by probing
 * a decoder with sentinel values.
 *
 * @since 0.15.0
 * @category models
 */
export interface AttributeDescriptor<Key extends string = string> {
  /** The attribute key, as declared. */
  readonly key: Key;
  /**
   * The attribute's own schema — the one passed to {@link attribute}, or the
   * plain schema declared for it, with any key-optionality wrapper removed.
   * Erased to a `Schema.Codec<unknown, unknown>`, so it decodes and encodes as
   * it is (`Schema.decodeUnknownSync(descriptor.schema)`) without a cast;
   * for the attribute's *precise* schema type, index the map
   * {@link declaredAttributes} returns. Anything further about its shape (that
   * it is an array, a `Date`, a literal union) is a question for this schema's
   * own API, not for this package.
   */
  readonly schema: Schema.Codec<unknown, unknown>;
  /**
   * Presence in the resource object and its documents: `"required"`,
   * `"optional"` (an optional key), or `false` for an **input-only** attribute
   * (`resource: false`), which appears only in the write projections.
   */
  readonly resource: AttributePresence;
  /** Presence in `createPayload` / `createInput`. */
  readonly create: AttributePresence;
  /** Presence in `updatePayload` / `updateInput` — tri-state, or excluded. */
  readonly update: "optional" | false;
  /** Whether the update projection additionally accepts `null`, to clear the value. */
  readonly clearable: boolean;
  /** Whether the attribute's own schema is `Schema.NullOr(...)`. */
  readonly nullable: boolean;
  /** Whether the attribute is server-set: excluded from *both* write projections. */
  readonly readOnly: boolean;
  /**
   * The annotations stamped on the attribute — the same bag
   * {@link attributeAnnotations} reports for this key; absent when it carries
   * none.
   */
  readonly annotations?: Schema.Annotations.Annotations;
}

// A declared attribute schema, erased for the descriptor. `Schema.Struct.Fields`
// types its values as `Schema.Top`, whose service parameters are `unknown` and
// so cannot be handed to `Schema.decodeUnknownSync`; every schema a resource is
// actually declared with is service-free, so the package absorbs this cast once
// rather than leaving every consumer to widen through `unknown`.
const erase = (schema: Schema.Top): Schema.Codec<unknown, unknown> => serviceFree(schema);

// The descriptor of one declared attribute field. A field built by `attribute`
// carries its projection config; a plain schema attribute takes the defaults
// `createAttributeFields` / `updateAttributeFields` apply to it — required
// everywhere, except a bare `Schema.optionalKey(S)`, which is an optional key
// on the resource object and an optional key at create.
const describeAttribute = (key: string, field: Schema.Top): AttributeDescriptor => {
  const annotations = Schema.resolveAnnotations(field);
  // `annotations` is a member only when the attribute carries some.
  const described = (descriptor: AttributeDescriptor): AttributeDescriptor =>
    annotations === undefined ? descriptor : { ...descriptor, annotations };
  const found = descriptorOf(field);
  if (Option.isNone(found)) {
    const schema = attributeSchemaOf(field);
    const presence: AttributePresence =
      field.ast.context?.isOptional === true ? "optional" : "required";
    // A plain attribute's update projection is `Schema.optional(field)`, so it
    // admits `null` exactly when its own schema does — the same default
    // `attribute` resolves `clearable` to.
    const nullable = isNullable(schema);
    return described({
      key,
      schema: erase(schema),
      resource: presence,
      create: presence,
      update: "optional",
      clearable: nullable,
      nullable,
      readOnly: false,
    });
  }
  const config = found.value;
  return described({
    key,
    schema: erase(config.schema),
    resource:
      config.resource === true || config.resource === undefined ? "required" : config.resource,
    create: config.create ?? "required",
    update: config.update ?? "optional",
    clearable: config.clearable ?? isNullable(config.schema),
    nullable: isNullable(config.schema),
    readOnly: config.create === false && config.update === false,
  });
};

/**
 * The per-attribute {@link AttributeDescriptor}s of a resource definition, in
 * declaration order — one for every attribute in {@link declaredAttributes},
 * input-only ones (`resource: false`) included, since their exclusion from the
 * resource object is itself one of the things reported.
 *
 * This is the shape of a resource's attributes as *declared*, handed over as
 * plain data: a consumer deriving from a resource never has to reach into
 * `resource.fields.attributes.ast`, widen the definition through `unknown`, or
 * run a decoder against sentinel values to discover what the declaration
 * already said. Filterability and sortability are declared on the attribute's
 * schema rather than its projection, and are read with {@link filterable} /
 * {@link sortable}.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Article = Resource.make("articles", {
 *   attributes: {
 *     title: Schema.NonEmptyString,
 *     summary: Resource.attribute(Schema.NullOr(Schema.String), { create: "optional" }),
 *     createdAt: Resource.readOnlyAttribute(Schema.DateFromString),
 *     draftBody: Resource.attribute(Schema.String, { resource: false, update: false })
 *   }
 * })
 *
 * const descriptors = Resource.attributeDescriptors(Article)
 * descriptors.map((descriptor) => descriptor.key) // ["title", "summary", "createdAt", "draftBody"]
 *
 * const summary = descriptors[1]!
 * summary.resource // "required"
 * summary.create // "optional"
 * summary.update // "optional"
 * summary.nullable // true — `Schema.NullOr`, so clearable by default
 * summary.clearable // true
 *
 * descriptors[2]!.readOnly // true — server-set, in no write projection
 * descriptors[3]!.resource // false — input-only, never on the resource object
 * ```
 *
 * @since 0.15.0
 * @category accessors
 */
export const attributeDescriptors = <Res extends Any>(
  resource: Res,
): ReadonlyArray<AttributeDescriptor<keyof DeclaredAttributesOf<Res> & string>> =>
  schemaEntries(declaredAttributes(resource)).map(([key, field]) => describeAttribute(key, field));

/**
 * The relationship descriptor record of a resource definition — the
 * `Relationship.Relationships` record it was defined with.
 *
 * The type-level counterpart of {@link relationships}; spread the runtime value
 * into another resource's `relationships` to reuse a resource's relationships.
 *
 * @since 0.2.0
 * @category type-level
 */
export type RelationshipsOf<Res extends Any> = Res["relationships"];

/**
 * The to-one (`one` / `optional`) relationship keys of a resource definition.
 *
 * @since 0.1.0
 * @category type-level
 */
export type ToOneName<Res extends Any> = {
  [K in keyof Res["relationships"]]: Res["relationships"][K] extends Relationship.ToOne<Any>
    ? K
    : never;
}[keyof Res["relationships"]] &
  string;

/**
 * The to-many (`many` / `paginated`) relationship keys of a resource
 * definition.
 *
 * @since 0.1.0
 * @category type-level
 */
export type ToManyName<Res extends Any> = {
  [K in keyof Res["relationships"]]: Res["relationships"][K] extends Relationship.ToMany<Any>
    ? K
    : never;
}[keyof Res["relationships"]] &
  string;

/**
 * The resource definition a relationship key points at.
 *
 * @since 0.1.0
 * @category type-level
 */
export type Target<Res extends Any, K> = Res["relationships"][K &
  keyof Res["relationships"]] extends {
  readonly ref: () => infer T;
}
  ? T extends Any
    ? T
    : never
  : never;

/**
 * The resource definitions referenced by a resource's relationships.
 *
 * Distributes over unions of resource definitions.
 *
 * @since 0.1.0
 * @category type-level
 */
export type TargetsOf<Res extends Any> = Res extends Any
  ? RelationshipTargets<Res["relationships"]>
  : never;

// ---------------------------------------------------------------------------
// Include paths (type level)
// ---------------------------------------------------------------------------

/**
 * The relationship keys of a resource that can appear in `?include=` paths —
 * every includable key: not `paginated` relationships, whose data is never
 * inlined, nor ones declared `includable: false`.
 *
 * @since 0.1.0
 * @category type-level
 */
export type IncludableKeys<Res extends Any> = {
  [K in keyof Res["relationships"]]: Res["relationships"][K]["includable"] extends false
    ? never
    : K;
}[keyof Res["relationships"]] &
  string;

// The `meta` member a relationship's count is written under, if it is countable.
type CountKeyIn<D> = D extends { readonly countable: infer C } ? Extract<C, string> : never;

/**
 * The relationship keys of a resource that `?withCount=` can name: every
 * to-many relationship declared `countable`.
 *
 * @since 0.34.0
 * @category type-level
 */
export type CountableKeys<Res extends Any> = Res extends Any
  ? {
      [K in keyof Res["relationships"]]: [CountKeyIn<Res["relationships"][K]>] extends [never]
        ? never
        : K;
    }[keyof Res["relationships"]] &
      string
  : never;

/**
 * The legal `include` query parameter paths for a resource, as a union of
 * string literals — every non-`paginated` relationship key, plus dotted paths
 * one further hop into the graph (e.g. `"author" | "comments" | "comments.author"`).
 *
 * Mirrors {@link includePaths} (the runtime walk) at depth 2, and distributes
 * over unions of resource definitions.
 *
 * @since 0.1.0
 * @category type-level
 */
export type IncludePath<Res extends Any> = Res extends Any
  ? {
      [K in IncludableKeys<Res>]: K | `${K}.${IncludableKeys<Target<Res, K>>}`;
    }[IncludableKeys<Res>]
  : never;

/**
 * How many hops into the relationship graph an `include` path may take. The
 * derivation defaults to 2 — the depth {@link IncludePath} models.
 *
 * @since 0.9.0
 * @category type-level
 */
export type IncludeDepth = 1 | 2 | 3;

// The depth-3 walk: a relationship key, plus every depth-2 path of its target.
type IncludePathDepth3<Res extends Any> = Res extends Any
  ? {
      [K in IncludableKeys<Res>]: K | `${K}.${IncludePath<Target<Res, K>>}`;
    }[IncludableKeys<Res>]
  : never;

/**
 * The legal `include` query parameter paths for a resource, bounded to `Depth`
 * hops into the relationship graph — the type-level mirror of
 * {@link includePaths}' `maxDepth`.
 *
 * `IncludePathsTo<Res, 2>` is {@link IncludePath}, the default derivation.
 *
 * @since 0.9.0
 * @category type-level
 */
export type IncludePathsTo<Res extends Any, Depth extends IncludeDepth> = Res extends Any
  ? [Depth] extends [1]
    ? IncludableKeys<Res>
    : [Depth] extends [3]
      ? IncludePathDepth3<Res>
      : IncludePath<Res>
  : never;

// The target of `Res`'s relationship `Key` when an include path may cross it:
// `never` for a `paginated` relationship (whose data is never inlined) and for
// a key `Res` does not declare.
type IncludableTarget<Res extends Any, Key> =
  Key extends IncludableKeys<Res> ? Target<Res, Key> : never;

// One hop of an include path: the targets of every includable relationship of
// `Res` whose key the segment admits. A literal segment admits its own key; a
// wide `string` segment (from a `string` or `${string}.${string}` path) admits
// every key; a pattern segment such as `auth${string}` admits the keys it
// matches.
type IncludeHop<Res extends Any, Segment> = IncludableTarget<
  Res,
  Extract<IncludableKeys<Res>, Segment>
>;

/**
 * The resource definitions brought into a compound document by one include
 * path. Dotted paths include the intermediate resources as well as the leaf,
 * per the spec.
 *
 * Distributes over unions of resource definitions, and walks each member's
 * includable relationships only: a path segment naming a member's `paginated`
 * relationship (legal for another member, where it is a to-one or to-many)
 * reaches nothing for that member, at the first hop or any later one, since a
 * `paginated` relationship's target never appears in `included`. A segment a
 * member does not declare likewise reaches nothing for it.
 *
 * A wide segment — a `string` path, or the `string` parts of a template
 * literal such as `` `${string}.${string}` `` — may name any relationship, so
 * it reaches every includable direct target of the resource it is resolved
 * against; a pattern segment such as `` `auth${string}` `` reaches the
 * includable targets of the keys it matches.
 *
 * @since 0.1.0
 * @category type-level
 */
export type ResolveIncludePath<Res extends Any, Path> = Res extends Any
  ? Path extends `${infer Head}.${infer Rest}`
    ? IncludeHop<Res, Head> | ResolveIncludePath<IncludeHop<Res, Head>, Rest>
    : IncludeHop<Res, Path>
  : never;

/**
 * The union of resource definitions brought into a compound document by a set
 * of requested include paths.
 *
 * Per the spec, a server "MUST NOT include unrequested resource objects", so
 * this is exactly the `included` member union of a compliant response.
 *
 * @see {@link https://jsonapi.org/format/1.1/#fetching-includes}
 *
 * @since 0.1.0
 * @category type-level
 */
export type IncludedFor<Res extends Any, Paths extends ReadonlyArray<string>> = ResolveIncludePath<
  Res,
  Paths[number]
>;

// ---------------------------------------------------------------------------
// Runtime graph walking
// ---------------------------------------------------------------------------

/**
 * The attribute keys of a resource definition, at runtime.
 *
 * @since 0.1.0
 * @category accessors
 */
export function attributeKeys<Res extends Any>(resource: Res): ReadonlyArray<AttributeKeys<Res>>;
export function attributeKeys(resource: Any): ReadonlyArray<string> {
  return Record.keys(resource.fields.attributes.fields);
}

/**
 * The {@link CountableKeys} of a resource definition, at runtime.
 *
 * @since 0.34.0
 * @category accessors
 */
export function countableKeys<Res extends Any>(resource: Res): ReadonlyArray<CountableKeys<Res>>;
// Erased: `CountableKeys` selects the same relationships by their type.
export function countableKeys(resource: Any): ReadonlyArray<string> {
  return Record.keys(
    Record.filter(
      resource.relationships,
      (descriptor) => "countable" in descriptor && Predicate.isString(descriptor.countable),
    ),
  );
}

/**
 * The relationship keys of a resource definition, at runtime.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Relationship, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Person = Resource.make("people", { attributes: { name: Schema.String } })
 * const Article = Resource.make("articles", {
 *   attributes: { title: Schema.String },
 *   relationships: { author: Relationship.one(() => Person) }
 * })
 *
 * console.log(Resource.relationshipKeys(Article)) // → ["author"]
 * ```
 *
 * @since 0.18.0
 * @category accessors
 */
export function relationshipKeys<Res extends Any>(
  resource: Res,
): ReadonlyArray<RelationshipKeys<Res>>;
// The keys of the descriptor record `RelationshipKeys` reads.
export function relationshipKeys(resource: Any): ReadonlyArray<string> {
  return Record.keys(resource.relationships);
}

/**
 * The field names of a resource definition, at runtime: its attribute keys,
 * then its relationship keys ({@link FieldKeys}), each once.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Relationship, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Person = Resource.make("people", { attributes: { name: Schema.String } })
 * const Article = Resource.make("articles", {
 *   attributes: { title: Schema.String },
 *   relationships: { author: Relationship.one(() => Person) }
 * })
 *
 * console.log(Resource.fieldKeys(Article)) // → ["title", "author"]
 * ```
 *
 * @since 0.18.0
 * @category accessors
 */
export const fieldKeys = <Res extends Any>(resource: Res): ReadonlyArray<FieldKeys<Res>> =>
  Array.dedupe([...attributeKeys(resource), ...relationshipKeys(resource)]);

/**
 * The attribute field map of a resource definition's **resource object** — the
 * `Schema.Struct.Fields` record under its `attributes` member. Every declared
 * attribute is here except the input-only ones (`resource: false`), which are
 * not on the resource object; {@link declaredAttributes} returns the map as
 * declared, those included.
 *
 * Spread the result into another resource's `attributes` to reuse a resource's
 * attribute schemas (the runtime counterpart of {@link AttributesOf}). To
 * inherit a resource's attributes *and* relationships wholesale — input-only
 * attributes included — reach for {@link extend} instead.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Person = Resource.make("people", {
 *   attributes: { firstName: Schema.NonEmptyString, lastName: Schema.NonEmptyString }
 * })
 *
 * // Reuse Person's attribute schemas, adding one of its own.
 * const Profile = Resource.make("profiles", {
 *   attributes: { ...Resource.attributes(Person), bio: Schema.String }
 * })
 * ```
 *
 * @since 0.2.0
 * @category accessors
 */
export const attributes = <Res extends Any>(resource: Res): AttributesOf<Res> =>
  resource.fields.attributes.fields;

/**
 * The attribute field map of a resource definition **as declared** — the record
 * passed to {@link make}, including input-only attributes (`resource: false`)
 * that {@link attributes} omits because they are not on the resource object.
 * The runtime counterpart of {@link DeclaredAttributesOf}; what {@link extend}
 * inherits and the Atomic `add` / `update` operations project from.
 *
 * For a {@link Family}, which declares nothing itself, this is its resource-object
 * map.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Upload = Resource.make("uploads", {
 *   attributes: {
 *     fileName: Schema.NonEmptyString,
 *     // input-only: accepted at create, never on the resource object
 *     file: Resource.attribute(Schema.Uint8Array, { resource: false, update: false })
 *   }
 * })
 *
 * Object.keys(Resource.attributes(Upload)) // ["fileName"]
 * Object.keys(Resource.declaredAttributes(Upload)) // ["fileName", "file"]
 * ```
 *
 * @since 0.14.0
 * @category accessors
 */
export function declaredAttributes<Res extends Any>(resource: Res): DeclaredAttributesOf<Res>;
// Erased: a definition without input-only attributes declares exactly its
// resource object's attributes.
export function declaredAttributes(resource: Any): Schema.Struct.Fields {
  return resource.declaredAttributes ?? resource.fields.attributes.fields;
}

/**
 * The per-attribute annotation bags of a resource definition: a record from
 * each attribute key to the annotations stamped on its schema (or `undefined`).
 *
 * Consumers stamp metadata onto an attribute with Effect's native
 * `schema.annotate({ ... })` and read it back here — e.g. a database column
 * name that rides alongside the attribute schema:
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Person = Resource.make("people", {
 *   attributes: {
 *     bio: Schema.NullOr(Schema.String).annotate({ dbColumn: "biography" })
 *   }
 * })
 *
 * Resource.attributeAnnotations(Person).bio?.dbColumn // "biography"
 * ```
 *
 * @since 0.3.0
 * @category accessors
 */
export function attributeAnnotations<Res extends Any>(resource: Res): AttributeAnnotationsOf<Res>;
// Erased over the attribute keys, which the overload names.
export function attributeAnnotations(
  resource: Any,
): Record.ReadonlyRecord<string, Schema.Annotations.Annotations> {
  return Record.fromEntries(
    Array.flatMap(schemaEntries(resource.fields.attributes.fields), ([key, field]) =>
      Array.fromOption(
        Option.map(
          Option.fromUndefinedOr(Schema.resolveAnnotations(field)),
          (annotations) => [key, annotations] as const,
        ),
      ),
    ),
  );
}

/**
 * The relationship descriptor record of a resource definition — the
 * `Relationship.Relationships` record it was defined with.
 *
 * Spread the result into another resource's `relationships` to reuse a
 * resource's relationships (the runtime counterpart of {@link RelationshipsOf}).
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Relationship, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Person = Resource.make("people", {
 *   attributes: { firstName: Schema.NonEmptyString }
 * })
 *
 * const Comment = Resource.make("comments", {
 *   attributes: { body: Schema.NonEmptyString },
 *   relationships: { author: Relationship.one(() => Person) }
 * })
 *
 * Resource.relationships(Comment).author.kind // "one"
 * ```
 *
 * @since 0.2.0
 * @category accessors
 */
export const relationships = <Res extends Any>(resource: Res): RelationshipsOf<Res> =>
  resource.relationships;

// Resource definitions are deduplicated by identity: `Arr.dedupe` compares
// structurally, which would hash whole schema graphs.
const dedupe = <A>(values: ReadonlyArray<A>): ReadonlyArray<A> =>
  Array.dedupeWith(values, Object.is);

/**
 * Resource definitions referenced by `resource`'s non-`paginated`
 * relationships — the ones whose data can appear inline (and therefore in
 * compound documents).
 *
 * @since 0.1.0
 * @category accessors
 */
export const directTargets = (resource: Any): ReadonlyArray<Any> =>
  dedupe(
    Record.values(resource.relationships)
      .filter(Relationship.isIncludable)
      .map((descriptor) => descriptor.ref()),
  );

/**
 * Resource definitions referenced by *all* of `resource`'s relationships,
 * including `paginated` ones, whose data never appears inline (compare
 * {@link directTargets}).
 *
 * @since 0.1.0
 * @category accessors
 */
export const allTargets = (resource: Any): ReadonlyArray<Any> =>
  dedupe(Record.values(resource.relationships).map((descriptor) => descriptor.ref()));

/**
 * The legal `include` query parameter paths for a resource: every
 * non-`paginated` relationship path reachable from it, as dot-separated keys,
 * up to `maxDepth` hops.
 *
 * Cycles in the relationship graph are handled by the depth limit.
 *
 * @see {@link https://jsonapi.org/format/1.1/#fetching-includes}
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Relationship, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Person = Resource.make("people", {
 *   attributes: { firstName: Schema.NonEmptyString }
 * })
 * const Article = Resource.make("articles", {
 *   attributes: { title: Schema.NonEmptyString },
 *   relationships: { author: Relationship.one(() => Person) }
 * })
 *
 * Resource.includePaths(Article) // ["author"]
 * ```
 *
 * @since 0.1.0
 * @category accessors
 */
export const includePaths = (resource: Any, maxDepth: number = 3): ReadonlyArray<string> => {
  const paths: Array<string> = [];
  const visit = (current: Any, prefix: string, depth: number): void => {
    if (depth > maxDepth) return;
    Array.forEach(Record.toEntries(current.relationships), ([key, descriptor]) => {
      if (!descriptor.includable) return;
      const path = prefix === "" ? key : `${prefix}.${key}`;
      paths.push(path);
      visit(descriptor.ref(), path, depth + 1);
    });
  };
  visit(resource, "", 1);
  return paths;
};

// ---------------------------------------------------------------------------
// Filterable and sortable attributes
// ---------------------------------------------------------------------------

// The type-level marker `Filter.able` / `Sort.able` leave under `Key`, read off
// an attribute field: on the field itself, through an `optionalKey` wrapper,
// through a `Schema.NullOr` union (the non-null member — NULL is never a literal
// and never a sort key), or through the descriptor's inner schema. `never` when
// the field carries none. (`Schema.suspend` is opaque at the type level; the
// runtime readers below follow its thunk.)
type MarkerOf<F, Key extends string> = F extends { readonly [K in Key]: infer M }
  ? M
  : F extends Schema.optionalKey<infer X>
    ? MarkerOf<X, Key>
    : F extends Schema.NullOr<infer X>
      ? MarkerOf<X, Key>
      : ConfigOf<F> extends { readonly schema: infer X }
        ? MarkerOf<X, Key>
        : never;

// The `Filter.able` declaration of an attribute field (`never` when undeclared)
// and whether the field is `Sort.able`.
type FilterMarkerOf<F> =
  MarkerOf<F, Filter.MarkerKey> extends infer M extends Filter.Marker<
    string,
    unknown,
    Filter.AnyCustomOperator
  >
    ? M
    : never;
// (`never` — no marker — must be caught first: it satisfies any `extends`.)
type SortDeclarationOf<F> = [MarkerOf<F, Sort.MarkerKey>] extends [never]
  ? false
  : MarkerOf<F, Sort.MarkerKey> extends true
    ? true
    : false;

// The `filter` declaration of a to-one relationship descriptor; `false` for
// to-many descriptors, which cannot be filter fields.
type RelationshipFilterDeclarationOf<D> = D extends {
  readonly kind: "one" | "optional";
  readonly filter: infer F extends Relationship.FilterDeclaration;
}
  ? F
  : false;

// The relationship keys declared filterable. A resource whose relationship
// names are not statically known (`Relationships` itself) declares none; a
// name-only family's synthesised to-one relationships are typed `filter: false`
// (`FamilyRelationships`).
type FilterableRelationshipKeys<Res extends Any> =
  string extends RelationshipName<Res>
    ? never
    : {
        [K in RelationshipName<Res>]: RelationshipFilterDeclarationOf<
          Res["relationships"][K]
        > extends false
          ? never
          : K;
      }[RelationshipName<Res>];

// `"id"` when the resource's id schema is `Filter.able`, else `never`.
// The id is not an attribute — JSON:API reserves the name — so it can never
// collide with an attribute or relationship key.
type FilterableIdKey<Res extends Any> = [FilterMarkerOf<Res["Id"]>] extends [never] ? never : "id";

// The operators a declaration admits: the whole set for `true`, the subset
// otherwise.
type DeclaredOperators<D, Whole extends All, All extends string = Whole> = D extends true
  ? Whole
  : D extends ReadonlyArray<infer Op extends All>
    ? Op
    : never;

/**
 * The keys of a resource declared filterable, as a union of string literals:
 * `"id"` when the id schema passed to `Resource.make`'s `id` option is
 * `Filter.able`, attributes whose schema is `Filter.able` (piped, or via the
 * `filter` sugar of `Resource.attribute`) and to-one relationships declared with
 * `Relationship.one(ref, { filter })` / `Relationship.optional(ref, { filter })`.
 * A plain schema attribute, a to-many relationship, or anything declared
 * without `filter`, is not filterable — the declaration fails closed, like
 * `include` / `fields` / `sort`. A to-one relationship declared with
 * `traverse: true` adds its target's own filterable keys as dotted paths
 * (`"author.name"`, {@link FilterPathKeys}).
 *
 * Resolved from the `Filter.able` marker alone, looked for on the attribute
 * schema itself and through `Schema.optionalKey` / `Schema.NullOr` around it.
 *
 * Distributes over unions of resource definitions.
 *
 * @since 0.13.0
 * @category type-level
 */
export type FilterableKeys<Res extends Any> = Res extends Any
  ? OwnFilterableKeys<Res> | FilterPathKeys<Res>
  : never;

/**
 * The to-one relationship keys of a resource declared with `traverse: true`:
 * the relationships whose target's own filterable and sortable fields are
 * reachable as dotted paths.
 *
 * @since 0.24.0
 * @category type-level
 */
export type TraversableKeys<Res extends Any> = Res extends Any
  ? string extends RelationshipName<Res>
    ? never
    : {
        [K in RelationshipName<Res>]: Res["relationships"][K] extends {
          readonly kind: "one" | "optional";
          readonly traverse: true;
        }
          ? K
          : never;
      }[RelationshipName<Res>]
  : never;

/**
 * The dotted filter paths of a resource: for each {@link TraversableKeys}
 * relationship, its target's own filterable keys prefixed with the
 * relationship name (`"author.name"`, `"author.id"`). One hop: a target's own
 * paths are not reached.
 *
 * @since 0.24.0
 * @category type-level
 */
export type FilterPathKeys<Res extends Any> = Res extends Any
  ? {
      [K in TraversableKeys<Res>]: `${K}.${OwnFilterableKeys<Target<Res, K>>}`;
    }[TraversableKeys<Res>]
  : never;

/**
 * The dotted sort paths of a resource: for each {@link TraversableKeys}
 * relationship, its target's own sortable attributes prefixed with the
 * relationship name (`"author.name"`).
 *
 * @since 0.24.0
 * @category type-level
 */
export type SortPathKeys<Res extends Any> = Res extends Any
  ? {
      [K in TraversableKeys<Res>]: `${K}.${OwnSortableKeys<Target<Res, K>>}`;
    }[TraversableKeys<Res>]
  : never;

/**
 * What a `sort` allow-list may name: any attribute of the resource, and its
 * dotted {@link SortPathKeys}.
 *
 * @since 0.24.0
 * @category type-level
 */
export type SortKeys<Res extends Any> = AttributeKeys<Res> | SortPathKeys<Res>;

// The keys a resource declares filterable itself, without paths.
type OwnFilterableKeys<Res extends Any> = Res extends Any
  ? | FilterableIdKey<Res>
    | {
        [K in AttributeKeys<Res>]: [FilterMarkerOf<AttributesOf<Res>[K]>] extends [never]
          ? never
          : K;
      }[AttributeKeys<Res>]
    | FilterableRelationshipKeys<Res>
  : never;

/**
 * The operators a filterable key admits, as a union of string literals: for
 * `Filter.able()` / `filter: true`, every `Filter.Operator` on an attribute or
 * every `Relationship.FilterOperator` on a to-one relationship; otherwise
 * exactly the declared subset.
 *
 * @since 0.13.0
 * @category type-level
 */
export type FilterOperators<
  Res extends Any,
  K extends FilterableKeys<Res>,
> = K extends `${infer Name extends TraversableKeys<Res>}.${infer Sub}`
  ? OwnFilterOperators<Target<Res, Name>, Sub>
  : OwnFilterOperators<Res, K>;

/**
 * The custom operators (`Filter.CustomOperator`) a filterable key declares, as
 * a union; `never` when it declares none.
 *
 * @since 0.24.0
 * @category type-level
 */
export type FilterCustomOperators<
  Res extends Any,
  K extends FilterableKeys<Res>,
> = K extends `${infer Name extends TraversableKeys<Res>}.${infer Sub}`
  ? OwnFilterCustomOperators<Target<Res, Name>, Sub>
  : OwnFilterCustomOperators<Res, K>;

// The custom operators of a key a resource declares filterable itself.
type OwnFilterCustomOperators<Res extends Any, K> =
  K extends FilterableIdKey<Res>
    ? FilterMarkerOf<Res["Id"]>["custom"]
    : K extends AttributeKeys<Res>
      ? FilterMarkerOf<AttributesOf<Res>[K]>["custom"]
      : never;

// The operators of a key a resource declares filterable itself.
type OwnFilterOperators<Res extends Any, K> =
  K extends FilterableIdKey<Res>
    ? FilterMarkerOf<Res["Id"]>["operators"]
    : K extends AttributeKeys<Res>
      ? FilterMarkerOf<AttributesOf<Res>[K]>["operators"]
      : K extends RelationshipName<Res>
        ? DeclaredOperators<
            RelationshipFilterDeclarationOf<Res["relationships"][K]>,
            Relationship.FilterOperator
          >
        : never;

/**
 * The attribute keys of a resource declared sortable — whose schema is
 * `Sort.able` (piped, or via the `sort: true` sugar of `Resource.attribute`) —
 * as a union of string literals. A plain schema attribute is not sortable. A
 * to-one relationship declared with `traverse: true` adds its target's own
 * sortable attributes as dotted paths (`"author.name"`, {@link SortPathKeys}).
 *
 * Distributes over unions of resource definitions.
 *
 * @since 0.13.0
 * @category type-level
 */
export type SortableKeys<Res extends Any> = Res extends Any
  ? OwnSortableKeys<Res> | SortPathKeys<Res>
  : never;

// The attributes a resource declares sortable itself, without paths.
type OwnSortableKeys<Res extends Any> = Res extends Any
  ? {
      [K in AttributeKeys<Res>]: SortDeclarationOf<AttributesOf<Res>[K]> extends true ? K : never;
    }[AttributeKeys<Res>]
  : never;

/**
 * The decoded type of a filter literal for an attribute schema: the schema's
 * own `Type`, minus `null` — `NULL` is never a literal (`isnull` names it), so
 * a `Schema.NullOr(X)` attribute's literals are `X`. An alias of
 * `Filter.LiteralType`.
 *
 * @since 0.13.0
 * @category type-level
 */
export type FilterLiteralType<S extends { readonly Type: unknown }> = Filter.LiteralType<S>;

/**
 * One entry of {@link Filterable}: the operators a filterable key admits and
 * the codec between the wire literal (a string) and its decoded type — the
 * attribute's `Type` for an attribute, the target's id `Type` for a to-one
 * relationship.
 *
 * @since 0.13.0
 * @category models
 */
export interface FilterableField<Op extends string, Literal, RD = never, RE = never> {
  /**
   * The declared operators, in declaration order (the whole set for `filter: true`);
   * a custom operator by its name.
   */
  readonly operators: ReadonlyArray<Op>;
  /** The custom operators declared, when there are any. */
  readonly custom?: ReadonlyArray<Filter.AnyCustomOperator>;
  /**
   * The literal codec: decodes a wire string to the field's `Type` (through the
   * attribute schema, so refinements and brands apply — or through the target's
   * `Id` schema for a relationship) and encodes it back.
   */
  readonly literal: Schema.Codec<Literal, string, RD, RE>;
}

/**
 * The filterable fields of a resource definition: a record from each declared
 * key — attributes and to-one relationships alike — to its
 * {@link FilterableField}. Undeclared keys are absent, so the keys are exactly
 * {@link FilterableKeys}.
 *
 * @since 0.13.0
 * @category type-level
 */
export type Filterable<Res extends Any> = {
  readonly [
    K in FilterableKeys<Res>
  ]: K extends `${infer Name extends TraversableKeys<Res>}.${infer Sub}`
    ? Sub extends keyof OwnFilterable<Target<Res, Name>>
      ? OwnFilterable<Target<Res, Name>>[Sub]
      : never
    : K extends keyof OwnFilterable<Res>
      ? OwnFilterable<Res>[K]
      : never;
};

// The entries a resource declares filterable itself, without paths.
type OwnFilterable<Res extends Any> = {
  readonly [K in OwnFilterableKeys<Res>]: K extends FilterableIdKey<Res>
    ? FilterableField<
        OwnFilterOperators<Res, K>,
        FilterMarkerOf<Res["Id"]>["literal"],
        Res["Id"]["DecodingServices"],
        Res["Id"]["EncodingServices"]
      >
    : K extends AttributeKeys<Res>
      ? FilterableField<
          OwnFilterOperators<Res, K>,
          FilterMarkerOf<AttributesOf<Res>[K]>["literal"],
          AttributesOf<Res>[K]["DecodingServices"],
          AttributesOf<Res>[K]["EncodingServices"]
        >
      : FilterableField<OwnFilterOperators<Res, K>, Target<Res, K>["Id"]["Type"]>;
};

// The JSON scalar kinds a filter literal can take on the wire.
type ScalarKind = "string" | "number" | "boolean";

// Classifies the encoded (wire) form of an attribute schema as one JSON scalar
// kind, looking through `NullOr` unions (NULL is never a literal), literal
// unions and suspensions. `None` when the form is not a scalar (a struct, an
// array, a `Date` declaration, …) or mixes kinds.
const scalarKindOf = (ast: SchemaAST.AST): Option.Option<ScalarKind> => {
  const kinds = MutableHashSet.empty<ScalarKind>();
  const visit = (node: SchemaAST.AST): boolean =>
    Match.value(node).pipe(
      Match.tag("String", () => {
        MutableHashSet.add(kinds, "string");
        return true;
      }),
      Match.tag("Number", () => {
        MutableHashSet.add(kinds, "number");
        return true;
      }),
      Match.tag("Boolean", () => {
        MutableHashSet.add(kinds, "boolean");
        return true;
      }),
      Match.tag("Null", () => true),
      Match.tag("Literal", (node) => {
        const literal = node.literal;
        if (Predicate.isString(literal)) MutableHashSet.add(kinds, "string");
        else if (Predicate.isNumber(literal)) MutableHashSet.add(kinds, "number");
        else if (Predicate.isBoolean(literal)) MutableHashSet.add(kinds, "boolean");
        else return false;
        return true;
      }),
      // Encodes as a plain string; the template's own check applies on decode.
      Match.tag("TemplateLiteral", () => {
        MutableHashSet.add(kinds, "string");
        return true;
      }),
      Match.tag("Union", (node) => node.types.every(visit)),
      Match.tag("Suspend", (node) => visit(node.thunk())),
      Match.orElse(() => false),
    );
  if (!visit(ast) || MutableHashSet.size(kinds) !== 1) return Option.none();
  return Array.head(Array.fromIterable(kinds));
};

// A strict decimal: an optional sign, digits with an optional fraction (or a
// bare fraction), an optional exponent. Deliberately narrower than `Number()`,
// which also accepts `""`, whitespace, hex, binary and octal forms.
const DECIMAL = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

// Parses a wire literal as one scalar kind; `None` when it is not one.
const parseScalar = (kind: ScalarKind, input: string): Option.Option<string | number | boolean> =>
  Match.value(kind).pipe(
    Match.when("string", () => Option.some(input)),
    Match.when("number", () =>
      DECIMAL.test(input) ? Option.liftPredicate(Number(input), Number.isFinite) : Option.none(),
    ),
    Match.when("boolean", () =>
      input === "true" ? Option.some(true) : input === "false" ? Option.some(false) : Option.none(),
    ),
    Match.exhaustive,
  );

// The literal codec for an attribute whose encoded form is `kind`: wire string
// → scalar (strictly) → the attribute schema's own decoder, and the reverse on
// encode. `target` is the attribute schema with any `NullOr` stripped, so the
// codec's `Type` never includes `null`.
const scalarLiteral = (kind: ScalarKind, target: Schema.Top): Schema.Codec<unknown, string> => {
  const literal: Schema.Codec<unknown, string, unknown, unknown> = Schema.String.pipe(
    Schema.decodeTo(
      target,
      SchemaTransformation.transformEffect<unknown, string>({
        decode: (input, options) => {
          return Effect.fromOption(
            parseScalar(kind, input),
            () =>
              new SchemaIssue.InvalidValue(
                { message: `Expected a ${kind} filter literal, got ${render(input)}` },
                input,
                options,
              ),
          );
        },
        // `target` has already validated and encoded the value, so it arrives
        // here as a scalar of `kind`; the one thing left to refuse is a
        // non-finite number — `NaN` / `±Infinity` are numbers `Schema.Number`
        // admits but the decoder above rejects, and refusing them keeps
        // `decode ∘ encode` total. They are rendered with `String`:
        // `JSON.stringify` writes all three as `null`, which reads as a NULL
        // literal. (`null` itself never reaches here either — `target`
        // rejects it first; the tree encoder in `internal/filter.ts` names it.)
        encode: (value, options) =>
          kind !== "number" || Number.isFinite(value)
            ? Effect.succeed(String(value))
            : Effect.fail(
                new SchemaIssue.InvalidValue(
                  {
                    message: `Expected a finite number to encode as a filter literal, got ${String(value)}`,
                  },
                  value,
                  options,
                ),
              ),
      }),
    ),
  );
  // A filter literal is decoded and encoded by the query middleware, which
  // provides no services.
  return serviceFree(literal);
};

// Derives the literal codec for a filterable attribute from its schema, or
// throws when the schema's encoded form is not a JSON scalar. Called from
// `make`, so a bad declaration fails at definition time, naming the attribute.
const deriveFilterLiteral = (
  type: string,
  key: string,
  schema: Schema.Top,
): Schema.Codec<unknown, string> => {
  const base = nonNullableBase(schema);
  const kind = scalarKindOf(SchemaAST.toEncoded(base.ast));
  if (Option.isNone(kind)) {
    throw declarationError(
      `Resource.make("${type}"): attribute "${key}" is declared filterable but its encoded form is not a JSON scalar ` +
        "(string, number, boolean, or Schema.NullOr of one); pass `filterLiteral` to supply the literal codec explicitly",
    );
  }
  return scalarLiteral(kind.value, base);
};

// What a schema declares under an annotation id, read through a guard `is`:
// nothing, a declaration `is` accepts, or a present value `is` rejects — a
// definition error the caller names.
type Declared<A> =
  | { readonly kind: "absent" }
  | { readonly kind: "declared"; readonly declaration: A }
  | { readonly kind: "malformed" };

const absent: Declared<never> = { kind: "absent" };

// The annotation under `id` on a schema node itself. Effect's `annotate` stamps
// the node's *last* check when it has checks (the node otherwise), and a later
// `.check(...)` appends a new last check without touching the earlier ones — so
// the declaration may sit on any check or on the node. Scan them all, most
// recent first, rather than only what `Schema.resolveAnnotations` reads.
const ownAnnotationAt = <A>(
  ast: SchemaAST.AST,
  id: string,
  is: (found: unknown) => found is A,
): Declared<A> => {
  const candidates = [
    ...Array.reverse((ast.checks ?? []).map((check) => check.annotations?.[id])),
    ast.annotations?.[id],
  ];
  const found = candidates.find((candidate) => candidate !== undefined);
  if (found === undefined) return absent;
  return is(found) ? { kind: "declared", declaration: found } : { kind: "malformed" };
};

// Resolves the annotation under `id` from an AST, looking through the wrappers
// an attribute schema may carry: a `Schema.suspend` (its thunk) and a
// `Schema.NullOr` union (the non-null member — NULL is never a literal and never
// a sort key). `optionalKey` needs no case: it keeps the wrapped schema's
// annotations.
const annotationAt = <A>(
  ast: SchemaAST.AST,
  id: string,
  is: (found: unknown) => found is A,
): Declared<A> => {
  const own = ownAnnotationAt(ast, id, is);
  if (own.kind !== "absent") return own;
  if (SchemaAST.isSuspend(ast)) return annotationAt(ast.thunk(), id, is);
  return Option.match(nullableBaseAst(ast), {
    onNone: () => absent,
    onSome: (base) => annotationAt(base, id, is),
  });
};

// Reads a declaration (`Filter.able` / `Sort.able`) off an attribute field via
// its annotations — on the field itself (the descriptor's `annotate` merges
// with, never replaces, the declaration's), else through the wrappers above,
// else on the descriptor's inner schema (a descriptor stamped by hand).
const declarationOf = <A>(
  field: Schema.Top,
  id: string,
  is: (found: unknown) => found is A,
): Declared<A> => {
  const found = annotationAt(field.ast, id, is);
  if (found.kind !== "absent") return found;
  return Option.match(descriptorOf(field), {
    onNone: () => absent,
    onSome: ({ schema }) => annotationAt(schema.ast, id, is),
  });
};

// The schema an attribute field wraps, for deriving its literal codec: the
// descriptor's inner schema for a field built by `attribute`, the wrapped
// schema of a bare `Schema.optionalKey`, otherwise the field itself.
const attributeSchemaOf = (field: Schema.Top): Schema.Top => {
  const descriptor = descriptorOf(field);
  if (Option.isSome(descriptor)) return descriptor.value.schema;
  return Predicate.hasProperty(field, "schema") &&
    Schema.isSchema(field.schema) &&
    field.ast.context?.isOptional === true
    ? field.schema
    : field;
};

// Whether a value read from under `Filter.AnnotationId` is a well-formed
// declaration: a non-empty list of operators, each from the vocabulary or
// one of its custom operators, and a literal that is absent or a schema.
const isFilterAnnotation = (input: unknown): input is Filter.Annotation => {
  if (!Predicate.isObject(input)) return false;
  const { operators, literal, custom = [] } = input;
  return (
    globalThis.Array.isArray(operators) &&
    Array.isReadonlyArrayNonEmpty(operators) &&
    globalThis.Array.isArray(custom) &&
    custom.every(Filter.isCustomOperator) &&
    operators.every(
      (operator) => Filter.isOperator(operator) || custom.some((entry) => entry.name === operator),
    ) &&
    (literal === undefined || Schema.isSchema(literal))
  );
};

// Whether a value read from under `Sort.AnnotationId` is a well-formed
// declaration: `Sort.able` stamps `true`.
const isSortAnnotation = (input: unknown): input is true => input === true;

// The sortable keys of a resource's attribute fields, in declaration order. A
// present-but-malformed sort annotation (anything but `true`) is a definition
// error naming the attribute, as a malformed filter annotation is.
const sortableKeys = (type: string, fields: Schema.Struct.Fields): ReadonlyArray<string> => {
  const keys: Array<string> = [];
  Array.forEach(schemaEntries(fields), ([key, field]) => {
    const declared = declarationOf(field, Sort.AnnotationId, isSortAnnotation);
    if (declared.kind === "absent") return;
    if (declared.kind === "malformed") {
      throw declarationError(
        `Resource.make("${type}"): attribute "${key}" carries a malformed sort declaration under ` +
          `"${Sort.AnnotationId}"; declare it with Sort.able`,
      );
    }
    keys.push(key);
  });
  return keys;
};

// The sortable keys of each resource, built once by `make` (where a malformed
// declaration throws) and shared by the accessor; keyed like `filterableCache`.
const sortableCache = new WeakMap<object, ReadonlyArray<string>>();

const isTextOperator = isOneOf(Filter.textOperators);

// The runtime shape of one `filterable` entry.
interface RuntimeFilterable {
  readonly operators: ReadonlyArray<string>;
  readonly literal: Schema.Codec<unknown, string>;
  readonly custom?: ReadonlyArray<Filter.AnyCustomOperator>;
}

// Refuses, at definition time, a custom operator declared on an attribute
// whose encoded kind it does not apply to.
const checkCustomOperators = (
  type: string,
  key: string,
  declaration: Filter.Annotation,
  kind: Option.Option<ScalarKind>,
): void => {
  Array.forEach(declaration.custom ?? [], (custom) => {
    if (Option.isNone(custom.appliesTo)) return;
    if (
      Option.exists(kind, (scalarKind) =>
        custom.appliesTo.pipe(Option.exists((kinds) => kinds.includes(scalarKind))),
      )
    )
      return;
    throw declarationError(
      `Resource.make("${type}"): attribute "${key}" declares filter operator ${custom.name}, ` +
        `which applies to ${custom.appliesTo.value.join(", ")} attributes only`,
    );
  });
};

// The `custom` member of a filterable entry, present only when there is one.
const customMember = (
  declaration: Filter.Annotation,
): { readonly custom?: ReadonlyArray<Filter.AnyCustomOperator> } =>
  declaration.custom === undefined || Array.isReadonlyArrayEmpty(declaration.custom)
    ? {}
    : { custom: declaration.custom };

// The `Filter.able` declaration a schema carries, if any; a present but
// malformed one is a definition error naming `subject` (an attribute, or the id).
const filterDeclarationOf = (
  type: string,
  subject: string,
  schema: Schema.Top,
): Option.Option<Filter.Annotation> => {
  const declared = declarationOf(schema, Filter.AnnotationId, isFilterAnnotation);
  if (declared.kind === "malformed") {
    throw declarationError(
      `Resource.make("${type}"): ${subject} carries a malformed filter declaration under ` +
        `"${Filter.AnnotationId}"; declare it with Filter.able`,
    );
  }
  return declared.kind === "declared" ? Option.some(declared.declaration) : Option.none();
};

// Builds the filterable record for a resource: the resource id when its schema
// carries a `Filter.able` annotation, with the id schema itself (or the explicit
// `literal`) as its codec; each attribute carrying one, with its derived
// (or explicit) codec; then each declared to-one relationship with the target's
// `Id` schema as its literal codec. The target is resolved lazily
// (`Schema.suspend` over the descriptor's thunk), never here: definitions can be
// mutually recursive and out of order.
const filterableFields = (
  type: string,
  fields: Schema.Struct.Fields,
  relationships: Relationships,
  id: Schema.Top,
) => {
  const result: Record<string, RuntimeFilterable> = {};
  // The id's `Encoded` side is `string` (`make` requires it), so deriving its
  // literal never fails: a wire string decoded through the id schema.
  const idDeclaration = filterDeclarationOf(type, "the id schema", id);
  if (Option.isSome(idDeclaration)) {
    checkCustomOperators(type, "id", idDeclaration.value, Option.some("string"));
    result["id"] = {
      operators: idDeclaration.value.operators,
      literal: idDeclaration.value.literal ?? deriveFilterLiteral(type, "id", id),
      ...customMember(idDeclaration.value),
    };
  }
  Array.forEach(schemaEntries(fields), ([key, field]) => {
    const declared = filterDeclarationOf(type, `attribute "${key}"`, field);
    if (Option.isNone(declared)) return;
    const declaration = declared.value;
    const schema = attributeSchemaOf(field);
    const text = declaration.operators.filter(isTextOperator);
    const kind = scalarKindOf(SchemaAST.toEncoded(nonNullableBase(schema).ast));
    checkCustomOperators(type, key, declaration, kind);
    if (Array.isArrayNonEmpty(text) && !Option.contains(kind, "string")) {
      throw declarationError(
        `Resource.make("${type}"): attribute "${key}" declares filter operator ${text.join(", ")}, ` +
          "but its encoded form is not a string; the text operators apply to string attributes only",
      );
    }
    result[key] = {
      operators: declaration.operators,
      literal: declaration.literal ?? deriveFilterLiteral(type, key, schema),
      ...customMember(declaration),
    };
  });
  Array.forEach(Record.toEntries(relationships), ([key, descriptor]) => {
    if (!Relationship.isToOne(descriptor) || !descriptor.filter) return;
    result[key] = {
      operators: resolveOperators(
        descriptor.filter,
        Relationship.FilterOperator,
        `Resource.make("${type}"): relationship "${key}"`,
      ),
      // The target's id schema, over the string it reads from the wire.
      literal: Schema.String.pipe(
        Schema.decodeTo(
          serviceFree(Schema.suspend(() => descriptor.ref().Id)),
          SchemaTransformation.passthroughSubtype<unknown, string>(),
        ),
      ),
    };
  });
  return result;
};

// The filterable record of each resource, built once by `make` (which is where
// a bad declaration throws) and shared by the accessor. Keyed by the attribute
// struct so a base-anchored family (whose attributes *are* its base's, as are
// its relationships) reads the base's declaration.
const filterableCache = new WeakMap<object, Record<string, RuntimeFilterable>>();

// The attribute structs of name-only families: synthesised by intersection, so
// they carry no declaration of their own — nothing is filterable or sortable.
const nameOnlyFamilyAttributes = new WeakSet<object>();

/**
 * The filterable fields of a resource definition, at runtime: a read-only
 * record from each key declared filterable — an attribute whose schema is
 * `Filter.able` (piped, or via the `filter` sugar of {@link attribute}), a
 * to-one relationship via `Relationship.one(ref, { filter })` /
 * `Relationship.optional(ref, { filter })` — to its operator list and literal
 * codec. Undeclared keys are absent, so `Object.keys` is the filterable set —
 * empty when nothing is declared.
 *
 * The declaration is read from the attribute schema's `Filter.AnnotationId`
 * annotation, the single source of truth: on the schema itself (its node and
 * every check, so a `.check(...)` applied after `Filter.able` does not hide it),
 * and through a `Schema.optionalKey` wrapper, a `Schema.NullOr` union (its
 * non-null member), a `Schema.suspend`, or the descriptor an {@link attribute}
 * carries. Annotate last for the types: any rebuild drops the type-level marker
 * (see `Filter.able`).
 *
 * An attribute's literal codec is derived from its schema's encoded form: a wire
 * string is parsed strictly as that scalar (`number` accepts only a finite
 * decimal, `boolean` only `true` / `false`) and then decoded through the
 * attribute schema itself, so refinements, brands, literal unions and
 * `DateFromString` all apply, and `filter[priceCents][gt]=abc` fails decoding.
 * Encoding runs the reverse. A `Schema.NullOr` attribute's literals are the
 * non-null member's (`NULL` is never a literal).
 *
 * A relationship's literal codec is the related resource's `Id` schema, so
 * `filter[author]=9` decodes to the target's branded id. The target is resolved
 * lazily, so declaration order does not matter.
 *
 * The resource id is filterable too when the schema passed as {@link make}'s
 * `id` option is `Filter.able` (`id: Schema.String.pipe(Filter.able(["eq", "in"]))`):
 * it is reported under the key `id`, first, with the id schema itself as its
 * literal codec (or the declaration's explicit `literal`), so `filter[id]=…` is
 * legal in the shorthand, operator and group forms. JSON:API reserves `id` as a
 * field name, so this is the only way to declare it; an attribute named `id`
 * is still refused. The default derived id is not filterable. An
 * {@link extend} with `inheritId: true` inherits the declaration.
 *
 * A to-one relationship declared with `traverse: true` (`Relationship.one(ref,
 * { traverse: true })`) adds its target's own entries under dotted keys,
 * unchanged: `author.name` carries `Person`'s `name` operators and codec. The
 * target is read here, on first use, so declaration order does not matter.
 *
 * For a base-anchored {@link family} the base's declaration is reported; a
 * name-only family declares nothing.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Filter, Relationship, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Supplier = Resource.make("suppliers", {
 *   attributes: { name: Schema.NonEmptyString }
 * })
 *
 * const Product = Resource.make("products", {
 *   attributes: {
 *     name: Schema.NonEmptyString,
 *     priceCents: Schema.Int.pipe(Filter.able([Filter.Op.eq, Filter.Op.gt, Filter.Op.lt])),
 *     discontinued: Schema.Boolean.pipe(Filter.able()),
 *     // the same declaration as sugar on a projection descriptor
 *     sku: Resource.attribute(Schema.String, { create: "required", update: false, filter: ["eq"] })
 *   },
 *   relationships: {
 *     supplier: Relationship.one(() => Supplier, { filter: ["eq", "in"] })
 *   }
 * })
 *
 * const filterable = Resource.filterable(Product)
 * Object.keys(filterable) // ["priceCents", "discontinued", "sku", "supplier"]
 * filterable.priceCents.operators // ["eq", "gt", "lt"]
 * Schema.decodeUnknownSync(filterable.priceCents.literal)("1250") // 1250
 * Schema.encodeUnknownSync(filterable.discontinued.literal)(true) // "true"
 * Schema.decodeUnknownSync(filterable.supplier.literal)("9") // "9", branded as a Supplier id
 * ```
 *
 * @since 0.13.0
 * @category accessors
 */
export function filterable<Res extends Any>(resource: Res): Filterable<Res>;
// Erased over the filterable keys, which the overload names.
export function filterable(resource: Any): Record.ReadonlyRecord<string, RuntimeFilterable> {
  if (nameOnlyFamilyAttributes.has(resource.fields.attributes)) return {};
  return { ...ownFilterable(resource), ...withPaths(resource, ownFilterable) };
}

// The entries a resource declares filterable itself, without paths.
const ownFilterable = (resource: Any): Record.ReadonlyRecord<string, RuntimeFilterable> => {
  const attributes = resource.fields.attributes;
  if (nameOnlyFamilyAttributes.has(attributes)) return {};
  let result = filterableCache.get(attributes);
  if (result === undefined) {
    result = filterableFields(
      resource.type,
      attributes.fields,
      resource.relationships,
      resource.Id,
    );
    filterableCache.set(attributes, result);
  }
  return result;
};

// The dotted-path entries of a resource: for each to-one relationship declared
// `traverse: true`, its target's own entries (`own(target)`) keyed
// `<relationship>.<key>`. Targets are resolved here, on first read, never in
// `make`: definitions can be mutually recursive and out of order.
const withPaths = <A>(
  resource: Any,
  own: (target: Any) => Record.ReadonlyRecord<string, A>,
): Record.ReadonlyRecord<string, A> =>
  Record.fromEntries(
    Record.toEntries(resource.relationships).flatMap(([name, descriptor]) =>
      Relationship.isToOne(descriptor) && descriptor.traverse
        ? Record.toEntries(own(descriptor.ref())).map(
            ([key, entry]) => [`${name}.${key}`, entry] as const,
          )
        : [],
    ),
  );

/**
 * The sortable attributes of a resource definition, at runtime: the keys whose
 * schema is `Sort.able` (piped, or via the `sort: true` sugar of
 * {@link attribute}), in declaration order — empty when nothing is declared.
 *
 * The declaration is read from the attribute schema's `Sort.AnnotationId`
 * annotation, through the same wrappers as {@link filterable} (`optionalKey`,
 * `NullOr`, `suspend`, the descriptor; a later `.check(...)` does not hide it).
 * Annotate last for the types (see `Sort.able`).
 *
 * The result is typed as the literal key union, so it drops straight into the
 * `sort` allow-list of `Query.schema` / `Endpoint.list`:
 * `Endpoint.list(R, { sort: Resource.sortable(R) })`. (`sort: true` keeps
 * meaning "every attribute".)
 *
 * A to-one relationship declared with `traverse: true` adds its target's own
 * sortable attributes as dotted paths (`"author.name"`), after the resource's
 * own.
 *
 * For a base-anchored {@link family} the base's declaration is reported; a
 * name-only family declares nothing.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Query, Resource, Sort } from "@thomasfosterau/effect-jsonapi"
 *
 * const Article = Resource.make("articles", {
 *   attributes: {
 *     title: Schema.NonEmptyString.pipe(Sort.able()),
 *     body: Schema.String,
 *     createdAt: Resource.readOnlyAttribute(Schema.DateFromString.pipe(Sort.able())),
 *     // the same declaration as sugar
 *     updatedAt: Resource.attribute(Schema.DateFromString, { create: false, sort: true })
 *   }
 * })
 *
 * Resource.sortable(Article) // ["title", "createdAt", "updatedAt"]
 *
 * // the declared set as the endpoint's sort allow-list
 * const query = Query.schema(Article, { sort: Resource.sortable(Article) })
 * Schema.decodeUnknownSync(query)({ sort: "-createdAt" })
 * // → { sort: [{ field: "createdAt", direction: "desc" }] }
 * ```
 *
 * @since 0.13.0
 * @category accessors
 */
export function sortable<Res extends Any>(resource: Res): ReadonlyArray<SortableKeys<Res>>;
export function sortable(resource: Any): ReadonlyArray<string> {
  if (nameOnlyFamilyAttributes.has(resource.fields.attributes)) return [];
  const ownKeys = (target: Any) => Record.fromEntries(ownSortable(target).map((key) => [key, key]));
  return [...ownSortable(resource), ...Record.keys(withPaths(resource, ownKeys))];
}

// The attributes a resource declares sortable itself, without paths.
const ownSortable = (resource: Any): ReadonlyArray<string> => {
  const attributes = resource.fields.attributes;
  if (nameOnlyFamilyAttributes.has(attributes)) return [];
  let keys = sortableCache.get(attributes);
  if (keys === undefined) {
    keys = sortableKeys(resource.type, attributes.fields);
    sortableCache.set(attributes, keys);
  }
  return keys;
};

// Refuses, at definition time and naming the attribute, an input-only
// descriptor (`resource: false`) that declares nothing — excluded from the
// resource object *and* every write projection — or that declares a `filter` /
// `sort`: an attribute absent from the resource object cannot be filtered or
// sorted on.
const validateDescriptors = (type: string, fields: Schema.Struct.Fields): void => {
  Array.forEach(schemaEntries(fields), ([key, field]) => {
    const found = descriptorOf(field);
    if (Option.isNone(found) || found.value.resource !== false) return;
    const descriptor = found.value;
    if (descriptor.create === false && descriptor.update === false) {
      throw declarationError(
        `Resource.make("${type}"): attribute "${key}" declares resource: false with create: false and update: false, ` +
          "so it would appear nowhere; keep a create or update projection, or drop the attribute",
      );
    }
    if (declarationOf(field, Filter.AnnotationId, isFilterAnnotation).kind !== "absent") {
      throw declarationError(
        `Resource.make("${type}"): attribute "${key}" is input-only (resource: false) but declared filterable; ` +
          "an attribute absent from the resource object cannot be filtered on",
      );
    }
    if (declarationOf(field, Sort.AnnotationId, isSortAnnotation).kind !== "absent") {
      throw declarationError(
        `Resource.make("${type}"): attribute "${key}" is input-only (resource: false) but declared sortable; ` +
          "an attribute absent from the resource object cannot be sorted on",
      );
    }
  });
};

// The compile-time half of `validateFieldNames`: intersected with an
// `attributes` / `relationships` option, it types each offending key as an
// error message, so `Resource.make` rejects the field at the call site. A wide
// record (`string` keys), as `annotate` and `extend` pass internally, is left to
// the runtime check.
type ReservedFieldName = "type" | "id";

type CheckFieldNames<Own, Other> = string extends keyof Own
  ? unknown
  : {
      readonly [
        K in keyof Own & (ReservedFieldName | (string extends keyof Other ? never : keyof Other))
      ]?: K extends ReservedFieldName
        ? `JSON:API reserves the field name "${K}": a resource can not have an attribute or relationship named "type" or "id"`
        : `"${K & string}" is both an attribute and a relationship: JSON:API fields share one namespace`;
    };

// JSON:API 1.1 §Fields: a resource object's attributes and relationships share
// one namespace with each other and with `type` and `id`, so no field may be
// named `type` or `id`, and no name may be both an attribute and a
// relationship. Refused at definition time, naming the field.
const reservedFieldNames: HashSet.HashSet<string> = HashSet.make("type", "id");

// JSON:API 1.1 §7.10 Member Names: a resource type, attribute or
// relationship name is a member name. One with `.` or `,` would also break
// the package's own query grammar (include paths, `fields[TYPE]`, `sort`).
const validateMemberName = (context: string, what: string, name: string): void => {
  if (!isMemberName(name)) {
    throw declarationError(
      `${context}: ${what} ${render(name)} is not a legal JSON:API member name; ` +
        "it must be non-empty, start and end with a letter, digit or non-ASCII character, " +
        "and use only those, `-`, `_` and a space in between " +
        "(https://jsonapi.org/format/1.1/#document-member-names)",
    );
  }
};

const reservedInAttributes = ["links", "relationships"] as const;

// JSON:API 1.1 §7.2.2.1: an object in an attribute value "MUST NOT contain a
// `relationships` or `links` member". The encoded side is walked through
// structs, arrays and unions; a suspended (recursive) schema is not entered.
const reservedMemberIn = (ast: SchemaAST.AST): Option.Option<string> => {
  if (SchemaAST.isObjects(ast)) {
    const own = Array.findFirst(ast.propertySignatures, (property) =>
      Array.contains(reservedInAttributes, property.name),
    );
    return Option.isSome(own)
      ? Option.some(String(own.value.name))
      : Array.findFirst(ast.propertySignatures, (property) => reservedMemberIn(property.type));
  }
  if (SchemaAST.isArrays(ast)) {
    return Array.findFirst([...ast.elements, ...ast.rest], reservedMemberIn);
  }
  if (SchemaAST.isUnion(ast)) return Array.findFirst(ast.types, reservedMemberIn);
  return Option.none();
};

const validateAttributeValues = (context: string, attributes: Schema.Struct.Fields): void => {
  Array.forEach(Record.toEntries(attributes), ([key, schema]) => {
    const reserved = reservedMemberIn(SchemaAST.toEncoded(schema.ast));
    if (Option.isSome(reserved)) {
      throw declarationError(
        `${context}: attribute "${key}" holds an object with a "${reserved.value}" member, ` +
          "which JSON:API reserves inside attribute values " +
          "(https://jsonapi.org/format/1.1/#document-resource-object-attributes)",
      );
    }
  });
};

const validateFieldNames = (
  context: string,
  attributes: Schema.Struct.Fields,
  relationships: Relationships,
): void => {
  Array.forEach(Record.keys(attributes), (key) => validateMemberName(context, "attribute", key));
  Array.forEach(Record.keys(relationships), (key) =>
    validateMemberName(context, "relationship", key),
  );
  validateAttributeValues(context, attributes);
  Array.forEach(Record.keys(attributes), (key) => {
    if (HashSet.has(reservedFieldNames, key)) {
      throw declarationError(
        `${context}: attribute "${key}" uses a name JSON:API reserves; ` +
          'a resource can not have an attribute or relationship named "type" or "id"',
      );
    }
  });
  Array.forEach(Record.keys(relationships), (key) => {
    if (HashSet.has(reservedFieldNames, key)) {
      throw declarationError(
        `${context}: relationship "${key}" uses a name JSON:API reserves; ` +
          'a resource can not have an attribute or relationship named "type" or "id"',
      );
    }
    if (Object.hasOwn(attributes, key)) {
      throw declarationError(
        `${context}: "${key}" is declared as both an attribute and a relationship; ` +
          "JSON:API fields share one namespace, so rename one of them",
      );
    }
  });
  validateStorageKeys(context, attributes, relationships);
};

// A to-one relationship's storage key names a field of the stored row
// the resource's attributes do not, so it may not be an attribute name, and
// two to-one relationships can not share one column. Refused at definition
// time, naming both declarations.
const validateStorageKeys = (
  context: string,
  attributes: Schema.Struct.Fields,
  relationships: Relationships,
): void => {
  const claimed = MutableHashMap.empty<string, string>();
  Array.forEach(Record.toEntries(relationships), ([name, descriptor]) => {
    if (!Relationship.isToOne(descriptor) || Option.isNone(descriptor.key)) return;
    const key = descriptor.key.value;
    if (Object.hasOwn(attributes, key)) {
      throw declarationError(
        `${context}: relationship "${name}" declares storage key "${key}", which is also an attribute; ` +
          "a storage key names the stored field that holds the related id, so it can not be an attribute",
      );
    }
    const other = Option.getOrUndefined(MutableHashMap.get(claimed, key));
    if (other !== undefined) {
      throw declarationError(
        `${context}: relationships "${other}" and "${name}" both declare storage key "${key}"; ` +
          "each to-one relationship needs its own stored field",
      );
    }
    MutableHashMap.set(claimed, key, name);
  });
};

// ---------------------------------------------------------------------------
// The Resource constructor
// ---------------------------------------------------------------------------

// The inputs `make` was called with, kept per definition so `annotate` can
// rebuild a resource from its declaration rather than reverse-derive one from
// the schema it produced.
interface Definition {
  readonly id: Schema.Codec<unknown, string>;
  readonly attributes: Schema.Struct.Fields;
  readonly relationships: Relationships;
  readonly meta: Schema.Top;
  readonly version?: VersionDeclaration;
  readonly annotations: Schema.Annotations.Annotations;
  readonly openApi: Option.Option<ComponentOption>;
  readonly maxUndeclaredMemberErrors: number;
  readonly clientId: false | ClientIdPresence;
  readonly memberNames: Record.ReadonlyRecord<string, string>;
  readonly extensions: ReadonlyArray<Extension.Any>;
}

const definitions = new WeakMap<object, Definition>();

/** @internal */
export const versionDefinition = (
  resource: Any,
): Option.Option<{
  readonly declaration: VersionDeclaration;
  readonly attributes: Schema.Struct.Fields;
  readonly meta: Schema.Top;
}> =>
  Option.flatMap(Option.fromUndefinedOr(definitions.get(resource)), (definition) =>
    Option.map(Option.fromUndefinedOr(definition.version), (declaration) => ({
      declaration,
      attributes: definition.attributes,
      meta: definition.meta,
    })),
  );

const versionDeclaration = (resource: Any): Option.Option<VersionDeclaration> =>
  Option.map(versionDefinition(resource), (definition) => definition.declaration);

// The extensions a definition was built with; a family has none of its own.
const extensionsOf = (resource: Any): ReadonlyArray<Extension.Any> =>
  definitions.get(resource)?.extensions ?? [];

/**
 * The members a resource's extensions define on its resource object.
 *
 * @internal
 */
export const extensionMembers = (resource: Any): Schema.Struct.Fields =>
  membersAt(extensionsOf(resource), "resource");

const membersAt = (
  extensions: ReadonlyArray<Extension.Any>,
  level: Extension.Level,
): Schema.Struct.Fields =>
  Array.reduce(extensions, {}, (fields: Schema.Struct.Fields, extension) => ({
    ...fields,
    ...extension.members[level],
  }));

// One resource can't tell two extensions apart by a namespace they share.
const checkExtensions = (where: string, extensions: ReadonlyArray<Extension.Any>): void => {
  const clash = Array.findFirst(extensions, (extension, index) =>
    Array.some(
      extensions.slice(0, index),
      (other) => other !== extension && other.namespace === extension.namespace,
    ),
  );
  if (Option.isSome(clash)) {
    throw declarationError(
      `${where}: two extensions share the namespace "${clash.value.namespace}"`,
    );
  }
};

const wireNamesCache = new WeakMap<object, Record.ReadonlyRecord<string, string>>();

/**
 * The wire names of a resource's renamed members, from each key to the name
 * it carries on the wire: what {@link make}'s `memberNames` option (or
 * {@link extend}'s) resolved to. A member it omits keeps its key on the wire;
 * a resource that renames nothing, or a family, gives an empty record.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { strictEqual } from "node:assert"
 * import { Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Article = Resource.make("articles", {
 *   attributes: { title: Schema.String, createdAt: Schema.String },
 *   memberNames: "kebab"
 * })
 *
 * strictEqual(Resource.memberNames(Article).createdAt, "created-at")
 * strictEqual(Resource.memberNames(Article).title, undefined)
 * ```
 *
 * @since 0.24.0
 * @category accessors
 */
export const memberNames = (resource: Schema.Top): Record.ReadonlyRecord<string, string> =>
  wireNamesCache.get(resource) ?? {};

/**
 * Defines a JSON:API resource — the single source of truth from which the
 * resource object schema, identifier, payloads and documents are derived.
 *
 * The returned value *is* the resource object `Schema.Struct`, augmented with
 * the derived members.
 *
 * ## Mutually-recursive definitions
 *
 * Relationship references are thunks, so the graph they describe may contain
 * cycles — `articles` linking to their `comments` and each comment linking
 * back to its `article` is ordinary JSON:API. What such a pair needs is an
 * explicit **type annotation**, because `make`'s return type is inferred and
 * each definition's inferred type would otherwise depend on the other's
 * (`TS7022`). This is the same escape Effect's recursive schemas use, and the
 * whole of it: one `interface` per resource in the cycle, naming the
 * relationship record; hoist the attributes to a `const` so no attribute
 * schema is restated. Annotate the value with the interface of the same name
 * and everything else — documents, include paths, payloads, endpoints — keeps
 * deriving as usual. The second example below is a complete cyclic pair.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Relationship, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Person = Resource.make("people", {
 *   attributes: {
 *     firstName: Schema.NonEmptyString,
 *     lastName: Schema.NonEmptyString
 *   }
 * })
 *
 * const Article = Resource.make("articles", {
 *   attributes: { title: Schema.NonEmptyString },
 *   relationships: {
 *     author: Relationship.one(() => Person),
 *     comments: Relationship.paginated(() => Person)
 *   }
 * })
 * ```
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Endpoint, Relationship, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const articleAttributes = { title: Schema.NonEmptyString }
 * const commentAttributes = { body: Schema.NonEmptyString }
 *
 * interface Article extends Resource.Resource<"articles", typeof articleAttributes, {
 *   readonly comments: Relationship.many<Comment>
 * }> {}
 *
 * interface Comment extends Resource.Resource<"comments", typeof commentAttributes, {
 *   readonly article: Relationship.one<Article>
 * }> {}
 *
 * const Article: Article = Resource.make("articles", {
 *   attributes: articleAttributes,
 *   relationships: { comments: Relationship.many(() => Comment) }
 * })
 *
 * const Comment: Comment = Resource.make("comments", {
 *   attributes: commentAttributes,
 *   relationships: { article: Relationship.one(() => Article) }
 * })
 *
 * // Derivation is unaffected by the cycle: the `included` union is one hop
 * // wide, and include paths are bounded by depth rather than by the graph.
 * Resource.includePaths(Article, 2) // ["comments", "comments.article"]
 * Endpoint.get(Article).path        // "/articles/:id"
 * ```
 *
 * @example
 * ```ts
 * import { Result, Schema, SchemaIssue } from "effect"
 * import { Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * // Report at most two undeclared members per write body member, then one
 * // summary error at the member for the rest (the default is 12).
 * const Note = Resource.make("notes", {
 *   attributes: { body: Schema.String },
 *   maxUndeclaredMemberErrors: 2
 * })
 *
 * const result = Schema.decodeUnknownResult(Note.createInput)({
 *   body: "Hello",
 *   isAdmin: true,
 *   ownerId: "1",
 *   createdAt: "2026-01-01"
 * })
 * if (Result.isFailure(result)) {
 *   console.log(SchemaIssue.makeFormatterStandardSchemaV1()(result.failure.issue).issues)
 *   // [
 *   //   { path: ["isAdmin"], message: "Expected no excess property" },
 *   //   { path: ["ownerId"], message: "Expected no excess property" },
 *   //   { path: [], message: "1 more undeclared member not listed" }
 *   // ]
 * }
 * ```
 *
 * @since 0.1.0
 * @category constructors
 */
export function make<
  const Type extends string,
  const Attributes extends Schema.Struct.Fields,
  const Rels extends Relationships = NoMembers,
  Meta extends Schema.Top = typeof AnyMeta,
  IdSchema extends Schema.Codec<unknown, string> = Id<Type>,
  // Not `never`: a context-sensitive function is typed from the default, and
  // the whole union reads as "no option" (`NamedMembers`).
  const Names extends MemberNames = MemberNames,
  const ClientId extends false | ClientIdPresence = false,
  const Extensions extends ReadonlyArray<Extension.Any> = readonly [],
>(
  type: Type,
  options: {
    /**
     * The id schema for this resource. Any schema whose `Encoded` side is
     * `string` (so the wire stays spec-compliant); its decoded type becomes the
     * resource's id brand. Defaults to the auto-derived {@link Id} for `type`.
     * Pipe it through `Filter.able` (last) to make `filter[id]` legal: see
     * {@link filterable}.
     */
    readonly id?: IdSchema;
    /**
     * The attribute schemas. No attribute may be named `type` or `id`, nor share
     * a name with a relationship (JSON:API 1.1 §Fields): a type error where the
     * keys are known, and a throw when the resource is built.
     */
    readonly attributes: Attributes & CheckFieldNames<Attributes, NoMembers>;
    readonly relationships?: Rels & CheckFieldNames<Rels, Attributes>;
    readonly meta?: Meta;
    /**
     * Resource-level metadata, stamped onto the definition as Effect schema
     * annotations and read back with {@link annotations}. This is the place for
     * vocabulary JSON:API itself has no opinion about — a storage table or
     * column mapping, a sync-engine node kind — under keys namespaced to the
     * consumer that reads them. Declaring them here (rather than annotating
     * afterwards with {@link annotate}) keeps one definition object, so
     * relationship thunks pointing at this resource see the annotated one.
     *
     * @since 0.15.0
     */
    readonly annotations?: Schema.Annotations.Annotations;
    /**
     * How many undeclared members each write body member reports, each as its
     * own error at its own pointer, before one more error at the member says
     * how many the rest are ("9988 more undeclared members not listed"). It
     * bounds the number of error objects a 400 carries for a request with many
     * undeclared members (not its bytes: each pointer echoes a key name the
     * client sent), and applies to every write body member this definition
     * derives — `createPayload`, `updatePayload`, `createInput`,
     * `updateInput` and the atomic `add` / `update` operations — when
     * decoding and when encoding (`Client`). A
     * positive integer, or `Infinity` to report every undeclared member;
     * anything else throws (to drop them, use `undeclaredMembers`). Defaults to `12`. {@link extend} inherits it.
     *
     * @since 0.17.0
     */
    readonly maxUndeclaredMemberErrors?: number;
    /**
     * What a write body member does with a member it doesn't declare (an
     * unknown attribute or relationship): `"reject"`, the default, answers
     * 400 at its pointer; `"ignore"` drops it, so the handler never sees it,
     * which suits rolling deploys and clients built against a newer schema.
     * The specification permits either. Applies to every write body member
     * `maxUndeclaredMemberErrors` does, and {@link extend} inherits it.
     *
     * @since 0.23.0
     */
    readonly undeclaredMembers?: UndeclaredMembers;
    /**
     * The names attributes and relationships carry on the wire, when they
     * differ from their keys: `"kebab"` (`createdAt` as `created-at`),
     * `"snake"` (`created_at`) or `"camel"`, a record naming some keys' wire
     * names (the rest keep theirs), or a function from key to wire name. The
     * presets and the record are typed per key; the function's wire names are
     * typed `string`. Everything on the wire uses the wire names — documents,
     * payloads, `fields`, `sort`, `filter` and `include` vocabularies, error
     * pointers — and everything decoded uses the keys, so handlers never see
     * a wire name. Each wire name must be a legal member name other than
     * `type` and `id`, and no two members may share one. {@link extend}
     * inherits the base's names. Defaults to the keys themselves.
     *
     * @since 0.24.0
     */
    readonly memberNames?: Names;
    /**
     * The resource state a strong entity tag is derived from. Conditional
     * reads and write preconditions use it only when the api enables the
     * `"version"` validator policy. {@link extend} inherits the declaration.
     *
     * @since 0.33.0
     */
    readonly version?: Version<
      Resource<
        Type,
        NamedMembers<Attributes, Names>,
        NamedMembers<Rels, Names>,
        WithExtensions<Meta, Extensions>,
        IdSchema,
        ClientId
      >["Type"],
      Attributes,
      Meta
    >;
    /**
     * Accept a client-generated `data.id` on create (JSON:API 1.1
     * §Client-Generated IDs): `"optional"` or `"required"`, decoded with the
     * resource's `Id` schema. It sets the resource's own `createPayload`, so
     * `Endpoint.create` (and `Endpoint.resource`, `Group.resource` and
     * `Group.flat`), the atomic `add` operation and the `Client` all follow
     * it; an endpoint's own `clientId` option still overrides it. Defaults to
     * `false`, which answers a `data.id` with 403. Answer a taken id with
     * `ApiError.DuplicateId` (409). {@link extend} does not inherit it.
     *
     * @since 0.29.0
     */
    readonly clientId?: ClientId;
    /**
     * What this resource is, in a sentence: the `description` of its schema in
     * a generated OpenAPI document. The same as a `description` in
     * `annotations`, so {@link extend} inherits it.
     *
     * @since 0.34.0
     */
    readonly description?: string;
    /**
     * How a generated OpenAPI document names this resource's schemas under
     * `components.schemas`. They are named after its type, singular and in
     * PascalCase: `articles` gives `Article`, `ArticleIdentifier`,
     * `ArticleRelationships`, `ArticleCreatePayload`, `ArticleUpdatePayload`,
     * `ArticleDocument` and `ArticleCollectionDocument`. Pass `{ name }` where
     * that name is wrong or already taken, or `false` to write the schemas
     * inline. {@link extend} does not inherit it. Decoding, encoding and
     * error messages don't change.
     *
     * @since 0.34.0
     */
    readonly openApi?: false | { readonly name?: string };
    /**
     * The JSON:API extensions whose members this resource carries, each built
     * by `Extension.make`: its resource members on the resource object and on
     * create and update bodies, its relationship members on every relationship
     * object. All are optional, and `Middleware` puts them on the wire only for
     * a request that negotiates the extension. {@link extend} inherits them.
     *
     * @since 0.34.0
     */
    readonly extensions?: Extensions;
  },
): Resource<
  Type,
  NamedMembers<Attributes, Names>,
  NamedMembers<Rels, Names>,
  WithExtensions<Meta, Extensions>,
  IdSchema,
  ClientId
>;
// Erased: the wire names are phantom, so the named members are the declared
// ones at runtime, and `makeNamed` builds every wire key from the names.
export function make(
  type: string,
  options: ErasedDeclaration & { readonly memberNames?: MemberNames },
): Any {
  return makeNamed(type, options, Option.fromUndefinedOr(options.memberNames));
}

/**
 * The states of a {@link job}: `pending` and `running` are unfinished,
 * `succeeded` and `failed` are final.
 *
 * @since 0.34.0
 * @category schemas
 */
export const JobStatus = Schema.Literals(["pending", "running", "succeeded", "failed"]);

/**
 * The decoded type of {@link JobStatus}.
 *
 * @since 0.34.0
 * @category models
 */
export type JobStatus = typeof JobStatus.Type;

const jobAttributes = {
  status: readOnlyAttribute(JobStatus),
  createdAt: readOnlyAttribute(Schema.DateTimeUtcFromString),
  finishedAt: readOnlyAttribute(Schema.optionalKey(Schema.DateTimeUtcFromString)),
};

/**
 * The attributes {@link job} adds to a resource, all read-only.
 *
 * @since 0.34.0
 * @category type-level
 */
export type JobAttributes = typeof jobAttributes;

/**
 * Any resource {@link job} builds: what `Endpoint.create`'s `async` takes.
 *
 * @since 0.34.0
 * @category models
 */
export interface AnyJob extends Any {
  readonly fields: {
    readonly attributes: Schema.Top & {
      readonly fields: { readonly status: Schema.Top & { readonly Type: JobStatus } };
    };
  };
}

/**
 * The resource of an asynchronous operation, for a create that answers 202
 * Accepted and finishes later. It is {@link make} with three read-only
 * attributes added: `status` ({@link JobStatus}), `createdAt` and, once the
 * work ends, `finishedAt`. Declare the others the application reports
 * (`progress`, a failure message) as usual.
 *
 * Pass it to `Endpoint.create`'s `async`, and serve it with `Endpoint.get`
 * and its `completion`.
 *
 * @example
 * ```ts
 * import { deepStrictEqual } from "node:assert"
 * import { Schema } from "effect"
 * import { Endpoint, Group, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Report = Resource.make("reports", { attributes: { title: Schema.String } })
 * const ExportJob = Resource.job("export-jobs", { attributes: { progress: Schema.Finite } })
 *
 * deepStrictEqual(Resource.attributeKeys(ExportJob), [
 *   "progress",
 *   "status",
 *   "createdAt",
 *   "finishedAt"
 * ])
 *
 * // POST /reports: 201 with the report, or 202 with the job
 * const reports = Group.make(Report, Endpoint.create(Report, { async: ExportJob }))
 * // GET /export-jobs/:id: 200 while it runs, then 303 to the report
 * const jobs = Group.make(ExportJob, Endpoint.get(ExportJob, { completion: Report }))
 * ```
 *
 * @since 0.34.0
 * @category constructors
 */
export function job<
  const Type extends string,
  const Attributes extends Schema.Struct.Fields = NoMembers,
  const Rels extends Relationships = NoMembers,
  Meta extends Schema.Top = typeof AnyMeta,
  IdSchema extends Schema.Codec<unknown, string> = Id<Type>,
>(
  type: Type,
  options?: {
    /** The id schema, as {@link make}'s. */
    readonly id?: IdSchema;
    /** The attributes besides `status`, `createdAt` and `finishedAt`. */
    readonly attributes?: Attributes &
      CheckFieldNames<Attributes, NoMembers> & {
        readonly [K in keyof JobAttributes]?: never;
      };
    readonly relationships?: Rels & CheckFieldNames<Rels, Attributes & JobAttributes>;
    readonly meta?: Meta;
    /** Schema annotations, as {@link make}'s. */
    readonly annotations?: Schema.Annotations.Annotations;
    /** The schema's `description` in a generated OpenAPI document. */
    readonly description?: string;
    /** How OpenAPI names the schemas, as {@link make}'s. */
    readonly openApi?: false | { readonly name?: string };
  },
): Resource<Type, Attributes & JobAttributes, Rels, Meta, IdSchema, false>;
// Erased: the attributes are the declared ones with the job's own.
export function job(type: string, options?: Partial<ErasedDeclaration>): Any {
  return makeNamed(
    type,
    { ...options, attributes: { ...options?.attributes, ...jobAttributes } },
    Option.none(),
  );
}

// The declaration `makeNamed` builds from, with its members erased.
interface ErasedDeclaration {
  readonly extensions?: ReadonlyArray<Extension.Any>;
  readonly id?: Schema.Codec<unknown, string>;
  readonly attributes: Schema.Struct.Fields;
  readonly relationships?: Relationships;
  readonly meta?: Schema.Top;
  readonly annotations?: Schema.Annotations.Annotations;
  readonly maxUndeclaredMemberErrors?: number;
  readonly undeclaredMembers?: UndeclaredMembers;
  readonly version?: VersionDeclaration;
  readonly clientId?: false | ClientIdPresence;
  readonly description?: string;
  readonly openApi?: ComponentOption;
}

// The name a resource's OpenAPI component takes: `openApi.name`, a declared
// `identifier`, or the one its type gives.
const resourceComponent = (
  type: string,
  annotations: Schema.Annotations.Annotations,
  openApi: ComponentOption = {},
): Option.Option<string> =>
  openApi === false
    ? Option.none()
    : Option.fromUndefinedOr(openApi.name ?? annotations.identifier).pipe(
        Option.filter(Predicate.isString),
        Option.orElse(() => componentName(type)),
      );

// `make` with the members' wire names resolved from `memberNames` (code names
// as keys), shared by `extend` and `annotate`, which pass the record they
// inherit.
function makeNamed<
  const Type extends string,
  const Attributes extends Schema.Struct.Fields,
  const Rels extends Relationships,
  Meta extends Schema.Top,
  IdSchema extends Schema.Codec<unknown, string>,
  const ClientId extends false | ClientIdPresence = false,
>(
  type: Type,
  options: {
    readonly id?: IdSchema;
    readonly attributes: Attributes;
    readonly relationships?: Rels;
    readonly meta?: Meta;
    readonly annotations?: Schema.Annotations.Annotations;
    readonly maxUndeclaredMemberErrors?: number;
    readonly undeclaredMembers?: UndeclaredMembers;
    readonly version?: VersionDeclaration;
    readonly clientId?: ClientId;
    readonly description?: string;
    readonly openApi?: ComponentOption;
    readonly extensions?: ReadonlyArray<Extension.Any>;
  },
  memberNames: Option.Option<MemberNames>,
): Resource<Type, Attributes, Rels, Meta, IdSchema, ClientId>;
// Erased: every projection below is built from the declared members, so the
// overload's member-wise types describe it.
function makeNamed(
  type: string,
  options: ErasedDeclaration,
  memberNames: Option.Option<MemberNames>,
): Any {
  const maxUndeclaredMemberErrors =
    options.undeclaredMembers === "ignore"
      ? IGNORE_UNDECLARED_MEMBERS
      : validateMaxUndeclaredMemberErrors(
          `Resource.make("${type}")`,
          options.maxUndeclaredMemberErrors ?? defaultMaxUndeclaredMemberErrors,
        );
  const relationships: Relationships = options.relationships ?? {};
  // A legal type and field names, no field named `type` / `id`, and no
  // attribute and relationship sharing a name.
  validateMemberName("Resource.make", "type", type);
  validateFieldNames(`Resource.make("${type}")`, options.attributes, relationships);
  // Attribute and relationship wire names are checked together, so no two
  // members of either kind share one.
  const wire = resolveWireNames(`Resource.make("${type}")`, memberNames, [
    ...Record.keys(options.attributes),
    ...Record.keys(relationships),
  ]);
  const extensions = Array.dedupe(options.extensions ?? []);
  checkExtensions(`Resource.make("${type}")`, extensions);
  const resourceMembers = membersAt(extensions, "resource");
  const relationshipMembers = membersAt(extensions, "relationship");
  const meta = options.meta ?? AnyMeta;
  const id = options.id ?? Id(type);
  const annotations: Schema.Annotations.Annotations = {
    ...options.annotations,
    ...Record.getSomes({ description: Option.fromUndefinedOr(options.description) }),
  };
  const component = resourceComponent(type, annotations, options.openApi);
  const identifier = named(Identifier(type, id), suffixed(component, "Identifier"));
  const localIdentifier = named(LocalIdentifier(type), suffixed(component, "LocalIdentifier"));
  const relationshipSchemas = Relationship.extendedFields(relationships, relationshipMembers);
  // The resource object carries the declared attributes minus the input-only
  // ones (`resource: false`); a descriptor that declares nothing anywhere, or
  // declares an input-only attribute filterable / sortable, is refused here.
  validateDescriptors(type, options.attributes);
  const attributes = wireStruct(resourceAttributeFields(options.attributes), wire);
  const relationshipsStruct = wireStruct(
    relationshipSchemas,
    wire,
    undefined,
    Record.isEmptyReadonlyRecord(relationships)
      ? Option.none()
      : suffixed(component, "Relationships"),
  );

  // Per-attribute projections: each attribute may carry a descriptor (from
  // `attribute` / `readOnlyAttribute`) controlling how it appears in the write
  // projections. A plain schema attribute projects with the read-write defaults.
  // They derive from the *declared* map, so input-only attributes project too.
  // Every member struct of a write body is closed (`closedStruct`): a member a
  // client sends that it doesn't declare is a 400 at that member, where a
  // struct with fields would silently drop it and a bare empty struct
  // would hand it to the handler.
  // Each reports at most `maxUndeclaredMemberErrors` of them at their own paths.
  const createAttributes = wireStruct(
    createAttributeFields(options.attributes),
    wire,
    maxUndeclaredMemberErrors,
  );
  const updateAttributes = wireStruct(
    updateAttributeFields(options.attributes),
    wire,
    maxUndeclaredMemberErrors,
  );

  // Filter declarations are checked now, not on first use: an attribute declared
  // filterable whose encoded form has no literal codec, or a relationship
  // declaring an operator it cannot admit, throws here, naming the key.
  filterableCache.set(attributes, filterableFields(type, attributes.fields, relationships, id));
  sortableCache.set(attributes, sortableKeys(type, attributes.fields));

  const fields = {
    type: Schema.tag(type),
    id,
    attributes,
    relationships: Schema.optionalKey(relationshipsStruct),
    links: Schema.optionalKey(ResourceLinks),
    meta: Schema.optionalKey(meta),
    ...resourceMembers,
  };

  // Resource-level annotations ride the definition itself: it *is* a schema, so
  // they are ordinary Effect annotations (`Schema.resolveAnnotations` reads
  // them, as does `annotations`). They are re-stamped by every rebuild —
  // `extend` inherits them, `annotate` merges into them — so a resource never
  // silently loses its metadata the way a bare `schema.annotate(...)` would
  // lose the resource's own members.
  // The component name goes over them: `openApi.name` wins, and otherwise a
  // declared `identifier` is the name.
  const struct = Schema.Struct(fields).annotate({
    ...componentAnnotations(component),
    ...annotations,
    ...Record.getSomes({ identifier: component }),
  });

  // Create payload relationships: `one` required, `optional`/`many` optional,
  // `paginated` excluded. The member itself is required iff a `one` exists.
  const createRelationshipFields: Record<string, Schema.Top> = {};
  const relationshipEntries = Record.toEntries(relationships);
  Array.forEach(relationshipEntries, ([key, descriptor]) => {
    if (!descriptor.writable) return;
    const schema = Relationship.extendedWriteSchema(descriptor, relationshipMembers);
    createRelationshipFields[key] = descriptor.kind === "one" ? schema : Schema.optionalKey(schema);
  });
  const hasRequiredRelationship = Array.some(
    relationshipEntries,
    ([, descriptor]) => descriptor.kind === "one" && descriptor.writable,
  );
  const createRelationshipsStruct = wireStruct(
    createRelationshipFields,
    wire,
    maxUndeclaredMemberErrors,
  );

  const createDataFields = {
    type: Schema.tag(type),
    lid: Schema.optionalKey(Schema.String),
    attributes: createAttributes,
    relationships: hasRequiredRelationship
      ? createRelationshipsStruct
      : Schema.optionalKey(createRelationshipsStruct),
    ...resourceMembers,
  };
  const clientId = options.clientId ?? false;
  const createEnvelope = Schema.Struct({
    data:
      clientId === false
        ? // A `data.id` is a client-generated id, which this payload does not
          // support: rejected at `/data/id` rather than dropped, and answered
          // 403 by `Middleware.SchemaErrors`.
          refusingClientId(Schema.Struct(createDataFields))
        : Schema.Struct({
            ...createDataFields,
            id: clientId === "required" ? id : Schema.optionalKey(id),
          }),
  });
  const createPayload = named(createEnvelope, suffixed(component, "CreatePayload"));

  // Update payload relationships: every non-`paginated` relationship, optional.
  const updateRelationshipFields: Record<string, Schema.Top> = {};
  Array.forEach(Record.toEntries(relationships), ([key, descriptor]) => {
    if (!descriptor.writable) return;
    updateRelationshipFields[key] = Schema.optionalKey(
      Relationship.extendedWriteSchema(descriptor, relationshipMembers),
    );
  });

  // The update payload's attributes are the tri-state `Schema.optional`
  // projection (set / unset / leave-unchanged), with per-attribute descriptors
  // applied (excluded / clearability) — built once as `updateAttributes`.
  const updateEnvelope = Schema.Struct({
    data: Schema.Struct({
      type: Schema.tag(type),
      id,
      attributes: Schema.optionalKey(updateAttributes),
      relationships: Schema.optionalKey(
        wireStruct(updateRelationshipFields, wire, maxUndeclaredMemberErrors),
      ),
      ...resourceMembers,
    }),
  });
  const updatePayload = named(updateEnvelope, suffixed(component, "UpdatePayload"));

  // Flat ("command-style") projections of the create/update inputs, without the
  // JSON:API `{ data: { type, ... } }` envelope. They mirror the enveloped
  // payloads' attribute projections.
  const createInput = createAttributes;
  // Closed like the enveloped payload's attributes.
  // SAFETY: no attribute may be named `id` (`validateFieldNames`), so the
  // spread's `id` is the resource id and `UpdateInput`'s `Omit<…, "id">` drops
  // nothing the spread carries; its renamed members are `WireStruct`'s.
  const updateInput = wireStruct(
    {
      ...updateAttributeFields(options.attributes),
      id,
    },
    wire,
    maxUndeclaredMemberErrors,
  );

  // The default `included` union: resources referenced by non-`paginated`
  // relationships. Built lazily so out-of-order / mutually recursive
  // definitions resolve.
  const includedUnion = () =>
    Schema.Union(
      dedupe(
        Record.values(relationships)
          .filter(Relationship.isIncludable)
          .map((descriptor) => descriptor.ref()),
      ),
    );

  const resource: Any = Object.assign(struct, {
    type,
    Id: id,
    identifier,
    localIdentifier,
    relationships,
    declaredAttributes: options.attributes,
    maxUndeclaredMemberErrors,
    clientId,
    createPayload,
    updatePayload,
    createInput,
    updateInput,
    // Decode the wire string through the id schema (rather than `id.make`) so
    // `ref` honours whatever decoded type a custom `Codec<_, string>` id carries.
    ref: (refId: string) => identifier.make({ id: Schema.decodeSync(id)(refId) }),
    lidRef: (lid: string) => localIdentifier.make({ lid }),
    nullable: () => Schema.OptionFromNullOr(resource),
    document: (opts?: { readonly included?: Schema.Top; readonly meta?: Schema.Top }) =>
      DataDocument(resource, {
        included: opts?.included ?? includedUnion(),
        meta: opts?.meta ?? meta,
      }),
    collection: (opts?: { readonly included?: Schema.Top; readonly meta?: Schema.Top }) =>
      CollectionDocument(resource, {
        included: opts?.included ?? includedUnion(),
        meta: opts?.meta ?? meta,
      }),
  });

  definitions.set(resource, {
    id,
    attributes: options.attributes,
    relationships,
    meta,
    ...versionMember(Option.fromUndefinedOr(options.version)),
    annotations,
    openApi: Option.fromUndefinedOr(options.openApi),
    maxUndeclaredMemberErrors,
    clientId,
    memberNames: wire,
    extensions,
  });
  wireNamesCache.set(resource, wire);

  return resource;
}

// ---------------------------------------------------------------------------
// Resource-level annotations
// ---------------------------------------------------------------------------

/**
 * The resource-level annotations of a definition: the metadata stamped on it by
 * {@link make}'s `annotations` option or by {@link annotate}, as a plain record
 * (empty when none were declared).
 *
 * The bag is Effect's own open annotation record — the resource *is* a schema —
 * so `Schema.resolveAnnotations(resource)` reads the same thing, and a
 * consumer's keys sit alongside Effect's (`title`, `description`, …). Namespace
 * your keys, as this package namespaces its own.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Article = Resource.make("articles", {
 *   attributes: { title: Schema.NonEmptyString },
 *   annotations: { "acme/table": "articles_v2", title: "Article" }
 * })
 *
 * Resource.annotations(Article)["acme/table"] // "articles_v2"
 * Resource.annotations(Article).title // "Article"
 *
 * // A resource that declares none reads as an empty bag, never `undefined`.
 * const Tag = Resource.make("tags", { attributes: { name: Schema.NonEmptyString } })
 * Resource.annotations(Tag) // {}
 * ```
 *
 * @since 0.15.0
 * @category accessors
 */
export const annotations = (resource: Any): Schema.Annotations.Annotations => ({
  ...Option.match(Option.fromUndefinedOr(definitions.get(resource)), {
    // A family declares none, and any other schema's are its own.
    onNone: () =>
      Option.match(asFamily(resource), {
        onNone: () => Schema.resolveAnnotations(resource),
        onSome: () => ({}),
      }),
    onSome: (definition) => definition.annotations,
  }),
});

/**
 * Attaches resource-level metadata to a definition, **keeping it a resource**.
 *
 * A resource definition is a `Schema.Struct` with its derived members
 * (`type`, `Id`, `identifier`, `relationships`, `declaredAttributes`,
 * `createPayload`, `document()`, …) assigned onto it. Effect's own
 * `resource.annotate({ ... })` rebuilds the *schema*, so it returns a plain
 * annotated struct with every one of those members gone — it is no longer a
 * resource, and no longer a valid relationship target. This is the supported
 * seam: the definition is rebuilt from its declaration with the annotations
 * merged over any it already carries, so the result is a complete resource of
 * the same type, valid as a `Relationship.one(() => …)` target, and inherited
 * through {@link extend}. Read the metadata back with {@link annotations}.
 *
 * Like `Schema.annotate`, this returns a **new** definition rather than
 * mutating the one given — which matters when other resources already point at
 * the original: a relationship thunk (`Relationship.one(() => Article)`)
 * resolves its target by identity, so it keeps resolving to the *unannotated*
 * `Article`. Bind the annotated definition to the name everything else refers
 * to (`const Article = Resource.annotate(Resource.make(...), { ... })`), or
 * declare the metadata up front with {@link make}'s `annotations` option, and
 * the question never arises.
 *
 * Use it for vocabulary JSON:API has no opinion about — a storage table name, a
 * sync-engine node kind, an admin-UI label — under keys namespaced to whoever
 * reads them. Metadata that *is* JSON:API's business belongs in a declaration:
 * a paginated relationship's canonical order is `Relationship.paginated(ref,
 * { order })`, filterability is `Filter.able`, sortability is `Sort.able`.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Relationship, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * // A third-party derivation's namespaced key.
 * const TableName = "acme/table"
 *
 * const Person = Resource.annotate(
 *   Resource.make("people", { attributes: { name: Schema.NonEmptyString } }),
 *   { [TableName]: "people" }
 * )
 *
 * // Still a resource: every derived member survives …
 * Person.type // "people"
 * Object.keys(Person.createPayload.fields) // ["data"]
 * Resource.annotations(Person)[TableName] // "people"
 *
 * // … including as a relationship *target*, resolved lazily by identity.
 * const Article = Resource.make("articles", {
 *   attributes: { title: Schema.NonEmptyString },
 *   relationships: { author: Relationship.one(() => Person) }
 * })
 * Resource.directTargets(Article)[0] === Person // true
 *
 * // … and the annotations are inherited by an extension.
 * const Author = Resource.extend(Person, "authors", { attributes: { bio: Schema.String } })
 * Resource.annotations(Author)[TableName] // "people"
 * ```
 *
 * @since 0.15.0
 * @category combinators
 */
export function annotate<Res extends Any>(
  resource: Res,
  annotationsToAdd: Schema.Annotations.Annotations,
): Res;
// The rebuilt definition has the same declared members as `resource`, so it is
// a `Res` by construction.
export function annotate(resource: Any, annotationsToAdd: Schema.Annotations.Annotations): Any {
  const definition = definitions.get(resource);
  if (definition === undefined) {
    throw declarationError(
      `Resource.annotate("${resource.type}"): not a resource definition — ` +
        "expected one built by Resource.make or Resource.extend (a Resource.family cannot be annotated; " +
        "annotate its members instead)",
    );
  }
  return makeNamed(
    resource.type,
    {
      id: definition.id,
      attributes: definition.attributes,
      relationships: definition.relationships,
      meta: definition.meta,
      annotations: {
        ...definition.annotations,
        ...annotationsToAdd,
      },
      ...openApiMember(definition.openApi),
      maxUndeclaredMemberErrors: definition.maxUndeclaredMemberErrors,
      ...versionMember(versionDeclaration(resource)),
      clientId: definition.clientId,
      extensions: definition.extensions,
    },
    Option.some(definition.memberNames),
  );
}

// ---------------------------------------------------------------------------
// Extending (subtyping) a resource
// ---------------------------------------------------------------------------

/**
 * The attribute field map of a resource that {@link extend}s `Base` with
 * `Extra`: the base's attributes merged with the extra ones, the extra ones
 * winning on key collisions.
 *
 * @since 0.2.0
 * @category type-level
 */
export type ExtendedAttributes<
  Base extends Schema.Struct.Fields,
  Extra extends Schema.Struct.Fields,
> = AsFields<Struct.Assign<Base, Extra>>;

/**
 * The relationship descriptor record of a resource that {@link extend}s `Base`
 * with `Extra`: the base's relationships merged with the extra ones, the extra
 * ones winning on key collisions.
 *
 * @since 0.2.0
 * @category type-level
 */
export type ExtendedRelationships<
  Base extends Relationships,
  Extra extends Relationships,
> = AsRelationships<Struct.Assign<Base, Extra>>;

/**
 * The id schema of a resource that {@link extend}s a base whose id is `BaseId`.
 *
 * With `Inherit` false (the default) the child gets a fresh, independent
 * {@link Id} brand. With `Inherit` true the child's id is the base id *branded
 * again* with the child's type — accumulating the base's brand(s), so the child
 * id is assignable wherever the base id is expected (a true subtype), and so on
 * transitively through an `extend` chain.
 *
 * With `Custom` given (the `id` option of {@link extend}) the child's id is
 * exactly that schema — the consumer's own brand, with no package brand added —
 * taking precedence over both of the above.
 *
 * @since 0.3.0
 * @category type-level
 */
export type ExtendedId<
  BaseId extends Schema.Codec<unknown, string>,
  Type extends string,
  Inherit extends boolean,
  Custom extends Schema.Codec<unknown, string> = never,
> = [Custom] extends [never]
  ? Inherit extends true
    ? InheritedId<BaseId, Type>
    : Id<Type>
  : Custom;

// The base's id branded with the child's type. A `Filter.able` base id stays
// filterable at runtime through the brand (a rebuild keeps the annotation), so
// the type-level marker is carried over too, its literal re-typed to the child's
// brand.
type InheritedId<BaseId extends Schema.Top, Type extends string> = BaseId extends {
  readonly [K in Filter.MarkerKey]: Filter.Marker<infer Op, unknown>;
}
  ? Schema.brand<BaseId, `${Type}Id`> & {
      readonly [K in Filter.MarkerKey]: Filter.Marker<
        Op,
        Filter.LiteralType<Schema.brand<BaseId, `${Type}Id`>>
      >;
    }
  : Schema.brand<BaseId, `${Type}Id`>;

/**
 * What a write body member does with a member it doesn't declare: answer 400
 * (`"reject"`, the default) or drop it (`"ignore"`). See {@link make}'s
 * `undeclaredMembers` option.
 *
 * @since 0.23.0
 * @category models
 */
export type UndeclaredMembers = "reject" | "ignore";

/**
 * The resource state a strong entity tag is derived from: an attribute, a
 * meta member, or a function of the decoded resource value.
 *
 * @since 0.33.0
 * @category models
 */
export type Version<Value, Attributes extends Schema.Struct.Fields, Meta extends Schema.Top> =
  | { readonly attribute: Extract<keyof Attributes, string> }
  | { readonly meta: Extract<keyof Meta["Type"], string> }
  | ((value: Value) => string);

// The undeclared-member policy an `extend` passes on to `make`: the
// child's own, else the base's. Validated here, so a bad cap names the call
// that passed it.
interface UndeclaredPolicy {
  readonly undeclaredMembers: UndeclaredMembers;
  readonly maxUndeclaredMemberErrors: number;
}

const extendedUndeclaredPolicy = (
  where: string,
  base: { readonly maxUndeclaredMemberErrors: number },
  options?: Partial<UndeclaredPolicy>,
): UndeclaredPolicy => {
  const inheritsIgnore = base.maxUndeclaredMemberErrors === IGNORE_UNDECLARED_MEMBERS;
  const policy = options?.undeclaredMembers ?? (inheritsIgnore ? "ignore" : "reject");
  const cap =
    options?.maxUndeclaredMemberErrors ??
    (inheritsIgnore ? defaultMaxUndeclaredMemberErrors : base.maxUndeclaredMemberErrors);
  return {
    undeclaredMembers: policy,
    maxUndeclaredMemberErrors: validateMaxUndeclaredMemberErrors(where, cap),
  };
};

// What an extension says about itself: resource-level annotations are
// inherited like attributes and relationships are, the child's own keys
// winning. An `identifier` names the base's OpenAPI component, so the child
// gets one of its own.
const extendedDocumentation = (
  base: Any,
  options?: Pick<ErasedDeclaration, "annotations" | "description" | "openApi">,
) => {
  const { identifier: _identifier, ...inherited } = annotations(base);
  return {
    annotations: { ...inherited, ...options?.annotations },
    ...Record.getSomes({ description: Option.fromUndefinedOr(options?.description) }),
    ...openApiMember(Option.fromUndefinedOr(options?.openApi)),
  };
};

const extendedExtensionsMember = (
  base: Any,
  options?: Pick<ErasedDeclaration, "extensions">,
): Pick<ErasedDeclaration, "extensions"> => ({
  extensions: [...extensionsOf(base), ...(options?.extensions ?? [])],
});

const extendedVersionMember = (base: Any, options?: { readonly version?: VersionDeclaration }) =>
  versionMember(
    Option.orElse(Option.fromUndefinedOr(options?.version), () => versionDeclaration(base)),
  );

/**
 * Defines a new resource that **extends** (subtypes) an existing one: the new
 * resource inherits the base's attributes and relationships, to which `options`
 * adds more — keys present in `options` override the base's.
 *
 * JSON:API has no native subtyping, so the result is a *distinct* resource type
 * (its own `type` tag and branded id, with payloads and documents derived
 * afresh) that happens to share the base's structure — handy when several
 * resources carry a common set of attributes and relationships defined once.
 * `meta` is inherited from the base; pass `meta` to override it. The base's
 * resource-level {@link annotations} are inherited too, key by key, so metadata
 * declared once on a base reaches every extension; pass `annotations` to add to
 * or override them.
 *
 * By default the child gets a fresh, independent id brand, unrelated to the
 * base's. Pass `inheritId: true` to instead brand the *base's* id schema with
 * the child's type, so the child id accumulates the base's brand(s) and is
 * assignable wherever the base id is expected — a true subtype relationship,
 * transitive through an `extend` chain (`Admin.Id` ⊂ `Account.Id`, and a further
 * extension's id ⊂ `Admin.Id` ⊂ `Account.Id`).
 *
 * Alternatively pass your own `id` schema — exactly as {@link make}'s `id`
 * option — and the child's id is that schema and nothing else: no package brand
 * is added, so a consumer that keys its subtypes with its own brand catalogue
 * (branding at the row-mapping seam via `AdminId.make(row.id)`) can use
 * `extend` for subtype chains too. `id` and `inheritId: true` are contradictory
 * (one names the id schema outright, the other derives it from the base), so
 * passing both is a type error and throws at definition time.
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Relationship, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Organisation = Resource.make("organisations", {
 *   attributes: { name: Schema.NonEmptyString }
 * })
 *
 * // The shared shape, defined once.
 * const Account = Resource.make("accounts", {
 *   attributes: {
 *     email: Schema.NonEmptyString,
 *     createdAt: Schema.DateFromString
 *   },
 *   relationships: { organisation: Relationship.one(() => Organisation) }
 * })
 *
 * // `Admin` is its own resource type, but inherits Account's email, createdAt
 * // and organisation, adding a `permissions` attribute of its own.
 * const Admin = Resource.extend(Account, "admins", {
 *   attributes: { permissions: Schema.Array(Schema.String) }
 * })
 *
 * Admin.type // "admins"
 * Resource.attributeKeys(Admin) // ["email", "createdAt", "permissions"]
 *
 * // With `inheritId`, an Admin id IS an Account id (subtype):
 * const Manager = Resource.extend(Account, "managers", { inheritId: true })
 * const managerId = Manager.Id.make("1") // also usable wherever an Account id is expected
 *
 * // With `id`, the subtype carries the consumer's own brand and nothing else:
 * const AuditorId = Schema.String.pipe(Schema.brand("AuditorId"))
 * const Auditor = Resource.extend(Account, "auditors", { id: AuditorId })
 * const auditorId = Auditor.Id.make("1") // string & Brand<"AuditorId">
 * ```
 *
 * @since 0.2.0
 * @category constructors
 */
export function extend<
  const BaseType extends string,
  const BaseAttributes extends Schema.Struct.Fields,
  const BaseRels extends Relationships,
  BaseMeta extends Schema.Top,
  const Type extends string,
  const ExtraAttributes extends Schema.Struct.Fields = NoMembers,
  const ExtraRels extends Relationships = NoMembers,
  Meta extends Schema.Top = BaseMeta,
  BaseId extends Schema.Codec<unknown, string> = Id<BaseType>,
  const InheritId extends boolean = false,
  IdSchema extends Schema.Codec<unknown, string> = never,
  // Not `never`: a context-sensitive function is typed from the default, and
  // the whole union reads as "no option" (`NamedMembers`).
  const Names extends MemberNames = MemberNames,
  const ClientId extends false | ClientIdPresence = false,
  const Extensions extends ReadonlyArray<Extension.Any> = readonly [],
>(
  base: Parameter<BaseType, BaseAttributes, BaseRels, BaseMeta, BaseId>,
  type: Type,
  options?: {
    readonly attributes?: ExtraAttributes & CheckFieldNames<ExtraAttributes, BaseRels>;
    readonly relationships?: ExtraRels &
      CheckFieldNames<ExtraRels, ExtendedAttributes<BaseAttributes, ExtraAttributes>>;
    readonly meta?: Meta;
    /**
     * The id schema for this resource, exactly as {@link make}'s `id` option:
     * any schema whose `Encoded` side is `string`, whose decoded type becomes
     * the resource's id brand with no package brand added. Contradicts
     * `inheritId: true`. Defaults to the id {@link ExtendedId} derives.
     *
     * @since 0.14.0
     */
    readonly id?: IdSchema;
    /**
     * Brand the *base's* id schema with this resource's type instead of minting
     * a fresh independent id, so the child id is a subtype of the base id.
     * Defaults to `false`. Not admitted alongside `id`.
     */
    readonly inheritId?: [IdSchema] extends [never] ? InheritId : false;
    /**
     * Resource-level metadata for this resource, exactly as {@link make}'s
     * `annotations` option. The base's annotations are inherited; keys given
     * here override them. Read them back with {@link annotations}.
     *
     * @since 0.15.0
     */
    readonly annotations?: Schema.Annotations.Annotations;
    /**
     * How many undeclared members each write body member reports at its own
     * pointer, exactly as {@link make}'s `maxUndeclaredMemberErrors` option.
     * Defaults to the base's.
     *
     * @since 0.17.0
     */
    readonly maxUndeclaredMemberErrors?: number;
    /**
     * What write bodies do with undeclared members, exactly as {@link make}'s
     * `undeclaredMembers` option. Defaults to the base's.
     *
     * @since 0.23.0
     */
    readonly undeclaredMembers?: UndeclaredMembers;
    /**
     * The wire names of the members this call declares, exactly as
     * {@link make}'s `memberNames` option. The base's members keep the wire
     * names the base gives them, unless this call redeclares them.
     *
     * @since 0.24.0
     */
    readonly memberNames?: Names;
    /**
     * The resource state a strong entity tag is derived from, exactly as
     * {@link make}'s `version` option. Defaults to the base's declaration.
     *
     * @since 0.33.0
     */
    readonly version?: Version<
      Resource<
        Type,
        ExtendedAttributes<BaseAttributes, NamedMembers<ExtraAttributes, Names>>,
        ExtendedRelationships<BaseRels, NamedMembers<ExtraRels, Names>>,
        WithExtensions<InheritExtensions<Meta, BaseMeta>, Extensions>,
        ExtendedId<BaseId, Type, InheritId, IdSchema>,
        ClientId
      >["Type"],
      ExtendedAttributes<BaseAttributes, NamedMembers<ExtraAttributes, Names>>,
      Meta
    >;
    /**
     * This resource's `clientId` policy, exactly as {@link make}'s option.
     * Not inherited: defaults to `false` whatever the base's.
     *
     * @since 0.29.0
     */
    readonly clientId?: ClientId;
    /**
     * What this resource is, exactly as {@link make}'s `description` option.
     * Defaults to the base's.
     *
     * @since 0.34.0
     */
    readonly description?: string;
    /**
     * How a generated OpenAPI document names this resource's schemas, exactly
     * as {@link make}'s `openApi` option. Not inherited: defaults to the names
     * this resource's own type gives.
     *
     * @since 0.34.0
     */
    readonly openApi?: false | { readonly name?: string };
    /**
     * The JSON:API extensions this resource adds to the base's, exactly as
     * {@link make}'s `extensions` option.
     *
     * @since 0.34.0
     */
    readonly extensions?: Extensions;
  },
): Resource<
  Type,
  ExtendedAttributes<BaseAttributes, NamedMembers<ExtraAttributes, Names>>,
  ExtendedRelationships<BaseRels, NamedMembers<ExtraRels, Names>>,
  WithExtensions<InheritExtensions<Meta, BaseMeta>, Extensions>,
  ExtendedId<BaseId, Type, InheritId, IdSchema>,
  ClientId
>;
// Erased: the spread maps are the declared members, which `ExtendedAttributes`
// / `ExtendedRelationships` (`Struct.Assign`) and `ExtendedId` describe.
export function extend(
  base: Resource<
    string,
    Schema.Struct.Fields,
    Relationships,
    Schema.Top,
    Schema.Codec<unknown, string>
  >,
  type: string,
  options?: Omit<ErasedDeclaration, "attributes" | "relationships"> & {
    readonly attributes?: Schema.Struct.Fields;
    readonly relationships?: Relationships;
    readonly inheritId?: boolean;
    readonly memberNames?: MemberNames;
  },
): Any {
  if (options?.id !== undefined && options.inheritId === true) {
    throw declarationError(
      "Resource.extend: `id` and `inheritId: true` are contradictory; pass a custom `id` schema or `inheritId: true`, not both",
    );
  }
  // A custom id wins (the same rule `make` applies); otherwise inherit the
  // base's brand, or leave it to `make` to mint a fresh one.
  const id = options?.id ?? (options?.inheritId === true ? base.Id.pipe(idBrand(type)) : undefined);
  // The *declared* map, so the base's input-only attributes are inherited too
  // (the resource-object fields would have dropped them).
  const attributes = { ...base.declaredAttributes, ...options?.attributes };
  const relationships = { ...base.relationships, ...options?.relationships };
  // Checked here too, so a clash an extension introduces names the call that
  // introduced it.
  validateMemberName("Resource.extend", "type", type);
  validateFieldNames(`Resource.extend("${type}")`, attributes, relationships);
  const declaration = {
    attributes,
    relationships,
    meta: options?.meta ?? base.fields.meta.schema,
    ...extendedDocumentation(base, options),
    // Validated here, so a bad value names the call that passed it.
    ...extendedUndeclaredPolicy(`Resource.extend("${type}")`, base, options),
    ...extendedVersionMember(base, options),
    // Not inherited: the child's own policy, `false` by default.
    clientId: options?.clientId ?? false,
    ...extendedExtensionsMember(base, options),
  };
  // The base's wire names for the members this call doesn't redeclare, then
  // this call's for those it does; `makeNamed` checks them all together.
  const extra = [
    ...Record.keys(options?.attributes ?? {}),
    ...Record.keys(options?.relationships ?? {}),
  ];
  const names = {
    ...Record.filter(memberNames(base), (_, key) => !extra.includes(key)),
    ...Record.fromEntries(
      extra.map(
        (key) => [key, wireName(Option.fromUndefinedOr(options?.memberNames), key)] as const,
      ),
    ),
  };
  // `id` is a member only when one was given or inherited.
  return id === undefined
    ? makeNamed(type, declaration, Option.some(names))
    : makeNamed(type, { ...declaration, id }, Option.some(names));
}

// ---------------------------------------------------------------------------
// Polymorphic families (heterogeneous supertypes)
// ---------------------------------------------------------------------------

/**
 * The linkage schema of a {@link Family}: a union of its members' resource
 * identifiers, discriminated by the `type` tag. This is what makes a family a
 * valid relationship target — linkage decodes for *any* member.
 *
 * @since 0.4.0
 * @category type-level
 */
export interface FamilyIdentifier<Members extends ReadonlyArray<Any>> extends Schema.Union<{
  readonly [K in keyof Members]: Members[K]["identifier"];
}> {}

// Distributes `IncludableTargets` over the member union (the non-`paginated`
// targets of any member — what a family's compound `included` admits).
type FamilyIncludableTargets<Members extends ReadonlyArray<Any>> = Members[number] extends infer Res
  ? Res extends Any
    ? IncludableTargets<Res["relationships"]>
    : never
  : never;

/**
 * The default `included` union for a family's compound documents: the
 * non-`paginated` relationship targets of every member.
 *
 * @since 0.4.0
 * @category models
 */
export interface FamilyDefaultIncluded<Members extends ReadonlyArray<Any>> extends Schema.Union<
  ReadonlyArray<FamilyIncludableTargets<Members>>
> {}

// Whether every member in `Rest` declares the relationship `K` with the same
// `kind` and the same target `type` as `D` — the runtime test
// `intersectRelationships` applies to each of the first member's keys.
type SharesRelationship<Rest extends ReadonlyArray<Any>, K, D> = Rest extends readonly [
  infer Next extends Any,
  ...infer Tail extends ReadonlyArray<Any>,
]
  ? K extends keyof Next["relationships"]
    ? Next["relationships"][K] extends { readonly kind: infer Kind; readonly ref: () => infer T }
      ? D extends { readonly kind: infer DKind; readonly ref: () => infer DT }
        ? [Kind, DKind] extends [DKind, Kind]
          ? T extends Any
            ? DT extends Any
              ? [T["type"], DT["type"]] extends [DT["type"], T["type"]]
                ? SharesRelationship<Tail, K, D>
                : false
              : false
            : false
          : false
        : false
      : false
    : false
  : true;

// A to-one descriptor with its `filter` declaration dropped; any other as is.
type Unfiltered<D> =
  D extends Relationship.One<
    infer T,
    Relationship.FilterDeclaration,
    infer K,
    infer M,
    infer Tr,
    infer P
  >
    ? Relationship.One<T, false, K, M, Tr, P>
    : D extends Relationship.Optional<
          infer T,
          Relationship.FilterDeclaration,
          infer K,
          infer M,
          infer Tr,
          infer P
        >
      ? Relationship.Optional<T, false, K, M, Tr, P>
      : D;

/**
 * The relationships a name-only {@link family} synthesises from its members:
 * the first member's relationships, keeping a key only when every other member
 * declares it with the same kind and the same target type — the by-key
 * intersection the runtime computes. A kept to-one relationship is typed as
 * not filterable (`filter: false`), since nothing is filterable through a
 * name-only family ({@link filterable} reports none). Over a member list that
 * is not a tuple (so has no first member to read), the open
 * {@link Relationships} record.
 *
 * @since 0.17.0
 * @category type-level
 */
export type FamilyRelationships<Members extends ReadonlyArray<Any>> = Members extends readonly [
  infer First extends Any,
  ...infer Rest extends ReadonlyArray<Any>,
]
  ? AsRelationships<{
      readonly [
        K in keyof First["relationships"] as SharesRelationship<
          Rest,
          K,
          First["relationships"][K]
        > extends true
          ? K
          : never
      ]: Unfiltered<First["relationships"][K]>;
    }>
  : Relationships;

/**
 * A polymorphic resource family: a synthetic supertype over a set of member
 * resource definitions.
 *
 * A `Family` *is* the discriminated-union schema over its members (so it decodes
 * as primary `data`, discriminated by the `type` tag) and **also** structurally
 * satisfies {@link Any} — exposing a `type` name, a shared `Id`, a union
 * `identifier`, `relationships` and `fields` — so it can be used as a
 * relationship target (`Relationship.one(() => family)`) and flows through the
 * include machinery unchanged.
 *
 * Build one with {@link family}. When a `Base` is given, the shared `Id` /
 * `relationships` / attributes come from the base; otherwise they are
 * synthesised from the members (id-union, and the by-key intersection of the
 * members' relationships / attributes).
 *
 * @since 0.4.0
 * @category models
 */
export interface Family<
  Name extends string,
  Members extends ReadonlyArray<Any>,
  Base extends Any = never,
> extends Schema.Union<Members> {
  /** The family name (used to name groups; *not* a wire resource type). */
  readonly type: Name;
  /** The member resource definitions. */
  readonly members: Members;
  /** The shared id schema: the base's id, or a union of the members' ids. */
  readonly Id: [Base] extends [never]
    ? Schema.Union<{ readonly [K in keyof Members]: Members[K]["Id"] }>
    : Base["Id"];
  /** The linkage schema: a union of the members' identifiers. */
  readonly identifier: FamilyIdentifier<Members>;
  /** The shared relationships: the base's, or the by-key intersection of the members'. */
  readonly relationships: [Base] extends [never]
    ? FamilyRelationships<Members>
    : Base["relationships"];
  /**
   * The base's `maxUndeclaredMemberErrors`, for a family anchored on a base;
   * the default (`12`) on a name-only family.
   *
   * @since 0.17.0
   */
  readonly maxUndeclaredMemberErrors: [Base] extends [never]
    ? number
    : Base["maxUndeclaredMemberErrors"];
  /** The shared attributes: the base's, or the by-key intersection of the members'. */
  readonly fields: {
    readonly attributes: [Base] extends [never]
      ? Schema.Struct<Schema.Struct.Fields>
      : Base["fields"]["attributes"];
  };
  /**
   * Single-resource document schema whose primary `data` is the member union
   * (discriminated by `type`); `included` defaults to every member's
   * non-`paginated` targets.
   */
  document<
    Included extends Schema.Top = FamilyDefaultIncluded<Members>,
    M extends Schema.Top = typeof AnyMeta,
  >(options?: {
    readonly included?: Included;
    readonly meta?: M;
  }): DataDocument<Schema.Union<Members>, Included, M>;
  /** Collection document schema (array `data`). Same defaults as {@link document}. */
  collection<
    Included extends Schema.Top = FamilyDefaultIncluded<Members>,
    M extends Schema.Top = typeof AnyMeta,
  >(options?: {
    readonly included?: Included;
    readonly meta?: M;
  }): CollectionDocument<Schema.Union<Members>, Included, M>;
}

// Any family, whether or not it is anchored to a base resource (`Base` is
// `never`, absent, by default).
type AnyFamily = Family<string, ReadonlyArray<Any>, Any> | Family<string, ReadonlyArray<Any>>;

/**
 * The legal `include` query parameter paths for a family — the union of every
 * member's include paths.
 *
 * @since 0.4.0
 * @category type-level
 */
export type FamilyIncludePath<F extends AnyFamily> = IncludePath<F["members"][number]>;

/**
 * The `included` union for a family brought in by a set of include paths.
 *
 * @since 0.4.0
 * @category type-level
 */
export type FamilyIncluded<F extends AnyFamily, Paths extends ReadonlyArray<string>> = IncludedFor<
  F["members"][number],
  Paths
>;

// The by-key intersection of the members' relationships: keep a key only when
// every member declares it with the same kind and the same target type.
const intersectRelationships = (members: ReadonlyArray<Any>): Relationships => {
  const [first, ...rest] = members;
  if (first === undefined) return {};
  const result: Record<string, Relationship.Descriptor> = {};
  Array.forEach(Record.toEntries(first.relationships), ([key, descriptor]) => {
    const shared = rest.every((member) => {
      const other = member.relationships[key];
      return (
        other !== undefined &&
        other.kind === descriptor.kind &&
        other.ref().type === descriptor.ref().type
      );
    });
    if (shared) result[key] = descriptor;
  });
  return result;
};

// The by-key intersection of the members' attribute fields.
const intersectAttributes = (members: ReadonlyArray<Any>): Schema.Struct.Fields => {
  const [first, ...rest] = members;
  if (first === undefined) return {};
  const result: Record<string, Schema.Struct.Fields[string]> = {};
  Array.forEach(Record.toEntries(first.fields.attributes.fields), ([key, schema]) => {
    if (rest.every((member) => key in member.fields.attributes.fields)) result[key] = schema;
  });
  return result;
};

// The types a member's resource objects carry: its own, or a nested family's
// members'.
const wireTypes = (member: Any): ReadonlyArray<string> =>
  Option.match(asFamily(member), {
    onNone: () => [member.type],
    onSome: (nested) => nested.members.flatMap(wireTypes),
  });

/**
 * Whether a value is a {@link Family} (as opposed to a single {@link Resource}
 * or a plain `Schema.Union`).
 *
 * @since 0.4.0
 * @category guards
 */
export const isFamily = (input: unknown): input is AnyFamily =>
  Predicate.hasProperty(input, "members") &&
  Array.isArray(input.members) &&
  "relationships" in input &&
  "identifier" in input;

const asFamily = Option.liftPredicate(isFamily);

/**
 * Defines a polymorphic resource **family** — a synthetic supertype over a set
 * of member resources, usable as primary `data`, as a compound `included`
 * member, and as a relationship target.
 *
 * Two forms:
 *
 *   - `Resource.family("nodes", [Person, Organisation])` — a named family; the
 *     shared `Id` / `relationships` / attributes are synthesised from the
 *     members (id-union, and the by-key intersection of the members').
 *   - `Resource.family(Base, [Person, Organisation])` — a base-anchored family;
 *     the shared `Id` / `relationships` / attributes come from `Base` (the
 *     recommended form when members are `extend(Base, …, { inheritId: true })`,
 *     so the shared id brand anchors "any member id" and dotted `?include=`
 *     paths through the family are meaningful).
 *
 * @example
 * ```ts
 * import { Schema } from "effect"
 * import { Relationship, Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Node = Resource.make("nodes", { attributes: { name: Schema.NonEmptyString } })
 * const Person = Resource.extend(Node, "people", { inheritId: true })
 * const Organisation = Resource.extend(Node, "organisations", { inheritId: true })
 *
 * // A supertype over the two subtypes.
 * const AnyNode = Resource.family(Node, [Person, Organisation])
 *
 * // Use it as a relationship target — linkage decodes for any member.
 * const Edge = Resource.make("edges", {
 *   attributes: { weight: Schema.Finite },
 *   relationships: { to: Relationship.one(() => AnyNode) }
 * })
 *
 * AnyNode.document()   // data: Person | Organisation
 * AnyNode.collection() // data: Array<Person | Organisation>
 * ```
 *
 * @since 0.4.0
 * @category constructors
 */
export function family<const Name extends string, const Members extends ReadonlyArray<Any>>(
  name: Name,
  members: Members,
): Family<Name, Members>;
export function family<
  const BaseType extends string,
  const BaseAttributes extends Schema.Struct.Fields,
  const BaseRels extends Relationships,
  BaseMeta extends Schema.Top,
  BaseId extends Schema.Codec<unknown, string>,
  const Members extends ReadonlyArray<Any>,
>(
  base: Parameter<BaseType, BaseAttributes, BaseRels, BaseMeta, BaseId>,
  members: Members,
): Family<BaseType, Members, Resource<BaseType, BaseAttributes, BaseRels, BaseMeta, BaseId>>;
export function family(nameOrBase: string | Any, members: ReadonlyArray<Any>): AnyFamily {
  if (Array.isReadonlyArrayEmpty(members)) {
    throw declarationError("Resource.family requires at least one member");
  }
  const base = Predicate.isString(nameOrBase) ? undefined : nameOrBase;
  const name = Predicate.isString(nameOrBase) ? nameOrBase : nameOrBase.type;
  validateMemberName("Resource.family", "name", name);

  // Members opted out of naming keep the family inline too.
  const component = members.every((member) => Option.isSome(identifierOf(member)))
    ? componentName(name)
    : Option.none();
  const expected = expectedTypes(members.flatMap(wireTypes));
  const memberUnion = named(Schema.Union(members), component, expected);
  const identifier = named(
    Schema.Union(members.map((member) => member.identifier)),
    suffixed(component, "Identifier"),
    expected,
  );
  const id = base !== undefined ? base.Id : Schema.Union(members.map((member) => member.Id));
  const attributes =
    base !== undefined ? base.fields.attributes : Schema.Struct(intersectAttributes(members));
  // A name-only family's attributes are synthesised, not declared: nothing is
  // filterable or sortable through it (a base-anchored family reads its base's).
  if (base === undefined) nameOnlyFamilyAttributes.add(attributes);

  // The default `included` union: every member's non-`paginated` targets.
  const includedUnion = () => Schema.Union(dedupe(members.flatMap(directTargets)));

  // Not yet a family: `relationships` is defined lazily below.
  const fam = Object.assign(memberUnion, {
    type: name,
    members,
    Id: id,
    identifier,
    fields: { attributes },
    // A family declares no attributes of its own: its declared map *is* its
    // resource-object map (the base's, or the members' intersection).
    declaredAttributes: attributes.fields,
    // A base-anchored family writes through its base's attributes, so it
    // reports undeclared members under its base's cap; a name-only family
    // carries the default the atomic operations would otherwise apply.
    maxUndeclaredMemberErrors: base?.maxUndeclaredMemberErrors ?? defaultMaxUndeclaredMemberErrors,
    document: (opts?: { readonly included?: Schema.Top; readonly meta?: Schema.Top }) =>
      DataDocument(memberUnion, {
        included: opts?.included ?? includedUnion(),
        meta: opts?.meta ?? AnyMeta,
      }),
    collection: (opts?: { readonly included?: Schema.Top; readonly meta?: Schema.Top }) =>
      CollectionDocument(memberUnion, {
        included: opts?.included ?? includedUnion(),
        meta: opts?.meta ?? AnyMeta,
      }),
  });

  // `relationships` is resolved lazily (memoised) so member relationship thunks
  // resolve regardless of declaration order — the no-base intersection walks
  // `descriptor.ref()`, which must not be forced at construction time (the rest
  // of the library is lazy; forcing it here would reintroduce an order dependency).
  let relationships = Option.none<Relationships>();
  Object.defineProperty(fam, "relationships", {
    get: () =>
      Option.getOrElse(relationships, () => {
        const resolved = base !== undefined ? base.relationships : intersectRelationships(members);
        relationships = Option.some(resolved);
        return resolved;
      }),
    enumerable: true,
    configurable: true,
  });

  // Every family member is now defined; the guard names what was built.
  if (!isFamily(fam)) throw declarationError(`Resource.family("${name}") built no family`);
  return fam;
}

// ---------------------------------------------------------------------------
// Client-generated ids
// ---------------------------------------------------------------------------

/**
 * Whether a create payload that accepts a client-generated id makes it
 * optional (the server assigns one when it is absent) or required.
 *
 * @since 0.23.0
 * @category models
 */
export type ClientIdPresence = "optional" | "required";

/**
 * Options for {@link clientIdPayload}.
 *
 * @since 0.23.0
 * @category models
 */
export interface ClientIdOptions<P extends ClientIdPresence, IdSchema extends Schema.Top> {
  /** `"optional"` (the default) or `"required"`. */
  readonly presence?: P;
  /**
   * The schema `data.id` decodes with. Defaults to the resource's own `Id`;
   * pass a narrower one, such as `Schema.UUID` piped into the resource's
   * brand, to hold clients to the specification's "universally unique
   * identifier".
   */
  readonly id?: IdSchema;
}

// The fields of a create payload's `data`, with an `id` member added.
type ClientIdDataFields<
  Data extends Schema.Struct.Fields,
  P extends ClientIdPresence,
  IdSchema extends Schema.Top,
> =
  Types.Simplify<
    Data & { readonly id: P extends "required" ? IdSchema : Schema.optionalKey<IdSchema> }
  > extends infer F extends Schema.Struct.Fields
    ? F
    : never;

/**
 * A create payload that accepts a client-generated id: {@link clientIdPayload}'s
 * result.
 *
 * @since 0.23.0
 * @category models
 */
export interface ClientIdPayload<
  Data extends Schema.Struct.Fields,
  P extends ClientIdPresence,
  IdSchema extends Schema.Top,
> extends Schema.Struct<{
  readonly data: Schema.Struct<ClientIdDataFields<Data, P, IdSchema>>;
}> {}

/**
 * The resource's `createPayload` with a client-generated `data.id` accepted
 * (JSON:API 1.1 §Client-Generated IDs) and decoded with the resource's `Id`
 * schema, or the one `options.id` names. Every other member is the default
 * payload's, so an undeclared attribute or relationship is still a 400.
 * `Endpoint.create(R, { clientId: "optional" })` builds its payload with it.
 *
 * A server that accepts client ids answers one that already exists with 409
 * Conflict; `ApiError.DuplicateId` is that error.
 *
 * @example
 * ```ts
 * import { strictEqual } from "node:assert"
 * import { Schema } from "effect"
 * import { Resource } from "@thomasfosterau/effect-jsonapi"
 *
 * const Article = Resource.make("articles", { attributes: { title: Schema.String } })
 * const payload = Resource.clientIdPayload(Article)
 *
 * const decoded = Schema.decodeUnknownSync(payload)({
 *   data: { type: "articles", id: "a1", attributes: { title: "Hello" } }
 * })
 * strictEqual(decoded.data.id, "a1")
 * ```
 *
 * @since 0.23.0
 * @category constructors
 */
export function clientIdPayload<
  Res extends {
    readonly Id: Schema.Top;
    readonly createPayload: Schema.Struct<{
      readonly data: Schema.Struct<Schema.Struct.Fields>;
    }>;
  },
  const P extends ClientIdPresence = "optional",
  IdSchema extends Schema.Top = Res["Id"],
>(
  resource: Res,
  options?: ClientIdOptions<P, IdSchema>,
): ClientIdPayload<Res["createPayload"]["fields"]["data"]["fields"], P, IdSchema>;
// Erased: the struct is the payload's `data` fields plus `id`, which
// `ClientIdDataFields` spells.
export function clientIdPayload(
  resource: {
    readonly Id: Schema.Top;
    readonly createPayload: Schema.Struct<{
      readonly data: Schema.Struct<Schema.Struct.Fields>;
    }>;
  },
  options?: ClientIdOptions<ClientIdPresence, Schema.Top>,
): Schema.Top {
  const id = options?.id ?? resource.Id;
  return Schema.Struct({
    // A plain struct over the default `data`'s fields: it drops the check
    // that refuses an `id`, and keeps the closed `attributes` and
    // `relationships` members.
    data: Schema.Struct({
      ...resource.createPayload.fields.data.fields,
      id: options?.presence === "required" ? id : Schema.optionalKey(id),
    }),
  });
}
