/**
 * The partial resource objects a read endpoint that declares
 * `fields` binds by default.
 *
 * JSON:API 1.1 §Sparse Fieldsets: when a client asks for a restricted set of
 * fields for a type, the response MUST NOT include any other field of that
 * type. So the resource objects of every type `?fields[TYPE]=` can name — the
 * primary resources and each type their `included` union admits, the set
 * `Query.FieldsetResources` computes — may carry any subset of their fields,
 * attributes and relationships alike. Their default document is built
 * here from the strict one: each such resource definition becomes a struct
 * whose `attributes` members and `relationships` members are all optional
 * keys, and everything else (`type`, `id`, `links`, `meta`) stays exactly as
 * declared.
 *
 * A `Resource.family` in `data` or `included` is not a resource object of its
 * own: its `type` is a family name, never a wire type, and what the wire
 * carries are its members, each under its own type. So it becomes the union of
 * its members (a member that is itself a family in turn), and each member is
 * made partial when its type is one `types` names, as any other resource is,
 * and kept strict otherwise. A family's name is never looked up in `types`:
 * `sparseMember` replaces a family by its members unconditionally, as
 * `Query.FieldsetResources` does, recursively, declaring no
 * `fields[<family name>]`.
 *
 * @internal
 */
import * as Array from "effect/Array";
import { memoize } from "effect/Function";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";
import { isSurface } from "../Include.js";
import type { Any, IncludeDepth, WireStruct } from "../Resource.js";
import { isFamily, memberNames } from "../Resource.js";
import { expectedTypes, identifierOf, interned, suffixed } from "./components.js";
import { someMember } from "./members.js";
import { wireStruct } from "./schemaExt.js";
import { expandFamilies, includedResources, includePathsFor } from "./includeGraph.js";

// Resolves to `T` for every concrete field map; needed because the mapped
// types below can't be proven to satisfy `Struct.Fields` while generic.
type AsFields<T> = T extends Schema.Struct.Fields ? T : never;

// The schema counterpart of `AsFields`, for a union member computed from a
// still-generic resource.
type AsSchema<T> = T extends Schema.Top ? T : never;

// Each member an optional key; one that already is (`Schema.optionalKey`,
// `Schema.optional`) stays exactly as declared.
type OptionalMembers<A extends Schema.Struct.Fields> = {
  readonly [K in keyof A]: A[K] extends { readonly "~type.optionality": "optional" }
    ? A[K]
    : Schema.optionalKey<A[K]>;
};

// A resource object's (optional) `relationships` struct made partial, its
// members under the wire names `Rels` gives them.
type SparseRelationships<S, Rels> = S extends {
  readonly schema: { readonly fields: infer RF extends Schema.Struct.Fields };
}
  ? Schema.optionalKey<WireStruct<Schema.Struct<OptionalMembers<RF>>, Rels>>
  : S;

// A resource object's field map with its `attributes` and `relationships`
// structs made partial, their members under their wire names.
type SparseFields<Res extends Any, F extends Any["fields"] = Res["fields"]> = {
  readonly [K in keyof F]: K extends "attributes"
    ? WireStruct<
        Schema.Struct<OptionalMembers<F["attributes"]["fields"]>>,
        NonNullable<Res["declaredAttributes"]>
      >
    : K extends "relationships"
      ? SparseRelationships<F[K], Res["relationships"]>
      : F[K];
};

/**
 * A resource definition's resource object with every attribute and every
 * relationship optional.
 */
export interface SparseResource<Res extends Any> extends Schema.Struct<
  AsFields<SparseFields<Res>>
> {}

/**
 * One member of a default document's `data` or `included` union: the
 * {@link SparseResource} of a resource whose type is in `Types`; a family, the
 * {@link SparseUnion} of its members (so a nested family recurses); anything
 * else (a type no fieldset names) as it stands. Distributes over unions.
 */
export type SparseMember<M, Types extends string> = M extends Any
  ? M extends { readonly members: ReadonlyArray<infer F extends Any> }
    ? SparseUnion<F, Types>
    : [M["type"]] extends [Types]
      ? SparseResource<M>
      : M
  : M;

/**
 * A `Schema.Union` over the {@link SparseMember}s of `Members`.
 */
export interface SparseUnion<Members, Types extends string> extends Schema.Union<
  ReadonlyArray<AsSchema<SparseMember<Members, Types>>>
> {}

// ---------------------------------------------------------------------------
// Runtime
// ---------------------------------------------------------------------------

/**
 * What a read endpoint's `include` option is at runtime: off, on, a
 * `Query.IncludeOptions` or a declared `Include.Surface` (whose `paths` it
 * shares).
 */
export type IncludeArgument =
  | boolean
  | { readonly paths?: ReadonlyArray<string>; readonly depth?: IncludeDepth };

/**
 * A resource definition as the struct it is: `Any` declares only the
 * `attributes` member of its fields.
 */
export interface ResourceStruct extends Any {
  readonly fields: Any["fields"] & Schema.Struct.Fields;
}

// A `Schema.Union`, a family among them, carries its members.
const hasMembers = (
  schema: Schema.Top,
): schema is Schema.Top & { readonly members: ReadonlyArray<Schema.Top> } =>
  Predicate.hasProperty(schema, "members") && Array.isArray(schema.members);

// A plain resource definition: a `type` name and an `attributes` struct, and
// no members (a family has both).
const isResource = (schema: Schema.Top): schema is ResourceStruct =>
  Predicate.hasProperty(schema, "type") &&
  Predicate.isString(schema.type) &&
  Predicate.hasProperty(schema, "fields") &&
  Predicate.hasProperty(schema.fields, "attributes") &&
  !hasMembers(schema);

// One sparse schema per resource definition, so every document that carries a
// resource shares it — as the strict documents share the definition itself.

// A member as an optional key; one already optional as declared.
const optionalMember = (field: Schema.Struct.Fields[string]) =>
  SchemaAST.isOptional(field.ast) ? field : Schema.optionalKey(field);

// The `fields` of a `Schema.Struct`, which a definition's `relationships`
// member wraps (`Resource.make`): a record of schemas.
const isFields = (input: unknown): input is Schema.Struct.Fields =>
  Predicate.isObject(input) && Array.every(Record.values(input), Schema.isSchema);

// The `relationships` member of a resource object's field map, its struct
// rebuilt with every relationship an optional key; anything else (a
// hand-rolled definition's) as it stands.

const rebuiltRelationships = (
  member: Schema.Struct.Fields[string],
  names: Record.ReadonlyRecord<string, string>,
  component: Option.Option<string>,
) => {
  const inner: unknown = Predicate.hasProperty(member, "schema") ? member.schema : undefined;
  if (!Predicate.hasProperty(inner, "fields") || !isFields(inner.fields))
    return { relationships: member };
  const fields = inner.fields;
  return {
    relationships: Schema.optionalKey(
      wireStruct(
        Record.map(fields, optionalMember),
        names,
        undefined,
        Record.isEmptyReadonlyRecord(fields) ? Option.none() : suffixed(component, "Relationships"),
      ),
    ),
  };
};

const sparseRelationships = (
  fields: Schema.Struct.Fields,
  names: Record.ReadonlyRecord<string, string>,
  component: Option.Option<string>,
) =>
  Option.match(Record.get(fields, "relationships"), {
    onNone: () => ({}),
    onSome: (member) => rebuiltRelationships(member, names, component),
  });

const sparseName = Option.map((name: string) => `Sparse${name}`);

/**
 * The runtime {@link SparseResource}: the definition's own fields, its
 * `attributes` and `relationships` structs rebuilt with every member an
 * optional key. Annotations are carried over, with the OpenAPI component of
 * its own that a strict `Article` gives: `SparseArticle`.
 */
export const sparseResource = memoize((resource: ResourceStruct): Schema.Top => {
  const { identifier: _identifier, ...annotations } = resource.ast.annotations ?? {};
  const component = sparseName(identifierOf(resource));
  const sparse = Schema.Struct({
    ...resource.fields,
    attributes: wireStruct(
      Record.map(resource.fields.attributes.fields, optionalMember),
      memberNames(resource),
    ),
    ...sparseRelationships(resource.fields, memberNames(resource), component),
  }).annotate({
    ...annotations,
    ...someMember("identifier", component),
  });
  return sparse;
});

const sparseFamily = (
  family: Schema.Top & { readonly members: ReadonlyArray<Any> },
  types: ReadonlyArray<string>,
): Schema.Top => {
  const members = family.members.map((member) => sparseMember(member, types));
  return interned(
    Schema.Union(members),
    sparseName(identifierOf(family)),
    members.map((member) => member.ast),
    expectedTypes(expandFamilies(family.members).map((member) => member.type)),
  );
};

/**
 * The runtime {@link SparseMember}.
 */
export const sparseMember = (member: Schema.Top, types: ReadonlyArray<string>): Schema.Top =>
  isFamily(member)
    ? sparseFamily(member, types)
    : isResource(member) && Array.contains(types, member.type)
      ? sparseResource(member)
      : member;

/**
 * The runtime {@link SparseUnion}, over a `Schema.Union`'s members. Anything
 * other than a union is returned as it stands.
 */
export const sparseUnion = (union: Schema.Top, types: ReadonlyArray<string>): Schema.Top =>
  hasMembers(union)
    ? Schema.Union(union.members.map((member) => sparseMember(member, types)))
    : union;

// The include paths an endpoint's `include` option legalises: none while it
// is off.
const includablePaths = (
  resources: ReadonlyArray<Any>,
  include?: IncludeArgument,
): ReadonlyArray<string> =>
  include === true
    ? includePathsFor(resources)
    : Predicate.isObject(include)
      ? includePathsFor(resources, include)
      : [];

/**
 * The runtime mirror of `Query.FieldsetResources`: the resources, then every
 * type their response can carry in `included`, a family replaced by its
 * members (recursively), each once.
 */
export const fieldsetResources = (
  resources: ReadonlyArray<Any>,
  includable: ReadonlyArray<string>,
  include?: IncludeArgument,
): ReadonlyArray<Any> =>
  expandFamilies([...resources, ...includedResources(resources, isSurface(include), includable)]);

/**
 * The wire types `?fields[TYPE]=` can name on an endpoint over `resources`
 * with the `include` option `include`.
 */
export const fieldsetTypes = (
  resources: ReadonlyArray<Any>,
  include?: IncludeArgument,
): ReadonlyArray<string> =>
  fieldsetResources(resources, includablePaths(resources, include), include).map(
    (fieldsetResource) => fieldsetResource.type,
  );
