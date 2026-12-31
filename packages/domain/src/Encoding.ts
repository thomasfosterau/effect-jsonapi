/**
 * Resource encodings: JSON:API resources derived from an ontology's types
 * (effect-domain ADR-0001). A type's declared fields become attributes, its
 * relationships linkage, the inverses that reach it related links, and a type
 * with subtypes a family over its extent (ADR-0004).
 *
 * @since 0.1.0
 */
import * as Array from "effect/Array";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";
import { FieldRole, OpenStatement } from "@thomasfosterau/effect-domain";
import type { Read, Relationship as DomainRelationship, Type } from "@thomasfosterau/effect-domain";
import {
  Filter,
  Relationship,
  Resource,
  Sort,
  type Document,
} from "@thomasfosterau/effect-jsonapi";

// ---------------------------------------------------------------------------
// What an encoding records about the type it encodes
// ---------------------------------------------------------------------------

/**
 * What a derived resource or family records about the type it encodes, read
 * back with {@link encodingOf}: the services in this package build on it.
 *
 * @category models
 * @since 0.1.0
 */
export interface Encoded {
  readonly ontology: Read.OntologyView;
  /** The type the resource encodes; a family encodes its base's. */
  readonly domainType: Type.Any;
  /** The resource or family itself. */
  readonly resource: Resource.Any;
  /** The type's relationships the resource carries as linkage, by field name. */
  readonly relationships: Record.ReadonlyRecord<string, DomainRelationship.Relationship>;
  /** The inverses the resource carries as related links, by name. */
  readonly inverses: Record.ReadonlyRecord<string, DomainRelationship.Inverse>;
  /** The attribute open statements are served under, when the resource opted in. */
  readonly statements: Option.Option<string>;
  /** A family's members, by their domain type's name; empty for a single resource. */
  readonly members: Record.ReadonlyRecord<string, Resource.Any>;
}

const registry = new WeakMap<object, Encoded>();

/**
 * What `resource` encodes, when {@link resource} or {@link family} built it.
 *
 * @category getters
 * @since 0.1.0
 */
export const encodingOf = (resource: Schema.Top): Option.Option<Encoded> =>
  Option.fromUndefinedOr(registry.get(resource));

/**
 * A definition this package did not build where it needed one it did.
 *
 * @category errors
 * @since 0.1.0
 */
export class EncodingError extends Schema.TaggedError<
  EncodingError,
  { readonly brand: unique symbol }
>()("EncodingError", { type: Schema.String, message: Schema.String }) {}

const fail = (type: string, message: string): never => {
  throw new EncodingError({ type, message });
};

/**
 * The encoding `resource` carries; throws {@link EncodingError} for a
 * definition this package did not build.
 *
 * @category getters
 * @since 0.1.0
 */
export const encodingOrThrow = (resource: Resource.Any): Encoded =>
  Option.getOrElse(encodingOf(resource), () =>
    fail(
      resource.type,
      `${resource.type} was not derived with Encoding.resource or Encoding.family`,
    ),
  );

// ---------------------------------------------------------------------------
// Fields to attributes
// ---------------------------------------------------------------------------

/** A value JSON:API's filter grammar can parse a literal into. */
// oxlint-disable-next-line effect/prefer-option-over-null -- the filter grammar's own literal types, `null` among them
type Scalar = string | number | boolean | null;

/** The operators a field's encoded form admits. */
type OperatorsFor<S extends Schema.Top> = [Exclude<S["Encoded"], null>] extends [string]
  ? Filter.CoreOperator | Filter.TextOperator
  : Filter.CoreOperator;

/** A field schema declared filterable and sortable, when its encoded form is a scalar. */
type Queryable<S extends Schema.Top> = [S["Encoded"]] extends [Scalar]
  ? Sort.Declared<Filter.Declared<S, OperatorsFor<S>>>
  : S;

/** A field's attribute schema, before its role is applied. */
type Wire<S> =
  S extends Schema.optionalKey<infer Inner extends Schema.Top>
    ? Schema.optionalKey<Queryable<Inner>>
    : S extends Schema.Top
      ? Queryable<S>
      : never;

/** A field as an attribute: read-only when kernel-managed, create-only when write-once. */
type AttributeOf<S> =
  S extends FieldRole.Roled<"managed">
    ? Wire<S> extends infer W extends Schema.Top
      ? Resource.ReadOnlyAttribute<W>
      : never
    : S extends FieldRole.Roled<"writeOnce">
      ? Wire<S> extends infer W extends Schema.Top
        ? Resource.Attribute<W, true, "required", false>
        : never
      : Wire<S>;

/**
 * An attribute override: a schema in place of the derived one, or `false` to
 * leave the field off the resource.
 *
 * @category models
 * @since 0.1.0
 */
export type AttributeOverride = Schema.Top | false;

/** Keys that are a relationship, a sensitive field or an override that leaves the field off. */
type Excluded<T extends Type.Any, RelationshipKeys, Overrides> =
  | RelationshipKeys
  | FieldRole.KeysWith<T["fields"], "sensitive">
  | { [K in keyof Overrides]: Overrides[K] extends false ? K : never }[keyof Overrides];

/**
 * The attributes {@link resource} derives from `T`: every field it declares or
 * inherits but the sensitive ones and the relationships (`RelationshipKeys`),
 * each override in place, and the open statements when `S` is true.
 *
 * @category type-level
 * @since 0.1.0
 */
export type Attributes<T extends Type.Any, RelationshipKeys, Overrides, S extends boolean> = {
  readonly [
    K in Exclude<keyof T["fields"], Excluded<T, RelationshipKeys, Overrides>>
  ]: K extends keyof Overrides
    ? Overrides[K] extends Schema.Top
      ? Overrides[K]
      : never
    : AttributeOf<T["fields"][K]>;
} & (S extends true
  ? { readonly statements: Resource.ReadOnlyAttribute<typeof OpenStatement.Statements> }
  : Record<never, never>);

// ---------------------------------------------------------------------------
// Relationships
// ---------------------------------------------------------------------------

/**
 * The resource a relationship's targets are encoded as, or `false` to leave
 * the relationship off the resource.
 *
 * @category models
 * @since 0.1.0
 */
export type Target = (() => Resource.Any) | false;

type Ref<Thunk> = Thunk extends () => infer Res ? (Res extends Resource.Any ? Res : never) : never;

type InnerOf<S> = S extends Schema.optionalKey<infer Inner extends Schema.Top> ? Inner : S;

/**
 * The descriptor a to-one relationship becomes: linkage that is never null,
 * filterable by the target's id.
 *
 * @category type-level
 * @since 0.1.0
 */
export type One<Res extends Resource.Any> = Relationship.One<
  Res,
  true,
  never,
  typeof Document.AnyMeta,
  false,
  Relationship.Inline
>;

/**
 * The descriptor an optional to-one relationship (`Schema.optionalKey`)
 * becomes: linkage that may be null, filterable by the target's id.
 *
 * @category type-level
 * @since 0.1.0
 */
export type Optional<Res extends Resource.Any> = Relationship.Optional<
  Res,
  true,
  never,
  typeof Document.AnyMeta,
  false,
  Relationship.Inline
>;

/**
 * The descriptor a to-many relationship becomes: inline linkage.
 *
 * @category type-level
 * @since 0.1.0
 */
export type Many<Res extends Resource.Any> = Relationship.Many<
  Res,
  typeof Document.AnyMeta,
  Relationship.Inline
>;

/**
 * The descriptor an inverse becomes: a links-only relationship whose related
 * endpoint lists the subjects.
 *
 * @category type-level
 * @since 0.1.0
 */
export type Related<Res extends Resource.Any> = Relationship.Paginated<
  Res,
  never,
  typeof Document.AnyMeta
>;

/** The descriptor a relationship field becomes, by its cardinality and optionality. */
type DescriptorOf<S, Res extends Resource.Any> =
  InnerOf<S> extends Schema.Top
    ? InnerOf<S>["Type"] extends ReadonlyArray<unknown>
      ? Many<Res>
      : S extends Schema.optionalKey<Schema.Top>
        ? Optional<Res>
        : One<Res>
    : never;

/**
 * The relationships {@link resource} derives from thunks: each domain
 * relationship in `Rels` as linkage ({@link One}, {@link Optional} or
 * {@link Many}) and each inverse in `Inverses` as {@link Related}, leaving
 * out those given as `false`.
 *
 * @category type-level
 * @since 0.1.0
 */
export type Relationships<T extends Type.Any, Rels, Inverses> = {
  readonly [K in keyof Rels as Rels[K] extends () => Resource.Any ? K : never]: DescriptorOf<
    K extends keyof T["fields"] ? T["fields"][K] : never,
    Ref<Rels[K]>
  >;
} & {
  readonly [K in keyof Inverses as Inverses[K] extends () => Resource.Any ? K : never]: Related<
    Ref<Inverses[K]>
  >;
};

/**
 * The id schema every derived resource shares: the instance's encoded id, a
 * string, filterable by `eq` and `in`. One schema for every type keeps a
 * family's members' ids interchangeable, as an instance's id is.
 *
 * @category schemas
 * @since 0.1.0
 */
export const Id = Schema.String.pipe(Filter.able(["eq", "ne", "in", "nin"]));

/**
 * The type of {@link Id}.
 *
 * @category schemas
 * @since 0.1.0
 */
export type Id = typeof Id;

/**
 * The resource {@link resource} derives for `T` under the JSON:API type
 * `Name`, with the relationships `Rels` ({@link One}, {@link Optional},
 * {@link Many} and {@link Related} descriptors), the attribute overrides
 * `Overrides`, open statements when `S` is true, and `Omitted` the
 * relationship fields left off. Name it in an interface to annotate
 * resources whose relationships form a cycle, as `Resource.make`'s mutually
 * recursive resources are:
 *
 * ```ts skip-type-checking
 * interface Works extends Encoding.ResourceOf<typeof Work, "works", { readonly cites: Encoding.Many<Works> }> {}
 * const Works: Works = Encoding.resource(ontology, Work, {
 *   type: "works",
 *   relationships: { cites: () => Works },
 * })
 * ```
 *
 * @category type-level
 * @since 0.1.0
 */
export type ResourceOf<
  T extends Type.Any,
  Name extends string,
  Rels extends Relationship.Relationships = Record<never, never>,
  Overrides = Record<never, never>,
  S extends boolean = false,
  Omitted = never,
> = Resource.Resource<
  Name,
  Attributes<T, keyof Rels | Omitted, Overrides, S>,
  Rels,
  typeof Document.AnyMeta,
  Id,
  false
>;

/**
 * The family {@link family} derives, anchored on `Base`, over `Members`.
 *
 * @category type-level
 * @since 0.1.0
 */
export type FamilyOf<
  Base extends Resource.Any,
  Members extends ReadonlyArray<Resource.Any>,
> = Resource.Family<Base["type"], Members, Base>;

/**
 * How {@link resource} encodes a type.
 *
 * @category models
 * @since 0.1.0
 */
export interface Options<
  T extends Type.Any,
  Name extends string,
  Rels extends Partial<Record<keyof T["fields"], Target>>,
  Inverses extends Record<string, Target>,
  Overrides extends Partial<Record<keyof T["fields"], AttributeOverride>>,
  S extends boolean,
> {
  /** The resource's JSON:API `type`, the first path segment of its address. */
  readonly type: Name;
  /**
   * The resource each relationship's targets are, by field name: a family for
   * a range with subtypes. Every relationship of the type is named, or `false`
   * to leave it off.
   */
  readonly relationships?: Rels;
  /**
   * The resource each inverse reaching the type is read from, by inverse name;
   * served as a links-only relationship (`Relationship.paginated`) whose
   * related endpoint lists the subjects. Every inverse is named, or `false`.
   */
  readonly inverses?: Inverses;
  /** Per-field attribute overrides: a schema in place of the derived one, or `false`. */
  readonly attributes?: Overrides;
  /** Serve each instance's open statements as a read-only `statements` attribute. */
  readonly statements?: S;
}

/** A field's schema as a schema value; `Type.fields` types its members as constraints. */
const asSchema = (field: Schema.Constraint): Schema.Top =>
  Schema.isSchema(field) ? field : Schema.make<Schema.Top>(field.ast);

/** Whether a field schema is optional (`Schema.optionalKey`). */
const isOptional = (schema: Schema.Top): boolean => schema.ast.context?.isOptional === true;

const innerOf = (schema: Schema.Top): Schema.Top =>
  isOptional(schema) && Predicate.hasProperty(schema, "schema") && Schema.isSchema(schema.schema)
    ? schema.schema
    : schema;

/** The AST kinds JSON:API's filter grammar parses a literal into. */
const isScalarAst = (ast: SchemaAST.AST): boolean =>
  SchemaAST.isString(ast) ||
  SchemaAST.isNumber(ast) ||
  SchemaAST.isBoolean(ast) ||
  SchemaAST.isNull(ast) ||
  (SchemaAST.isLiteral(ast) && !Predicate.isBigInt(ast.literal)) ||
  SchemaAST.isTemplateLiteral(ast) ||
  (SchemaAST.isUnion(ast) && Array.every(ast.types, isScalarAst));

const isStringAst = (ast: SchemaAST.AST): boolean =>
  SchemaAST.isString(ast) ||
  SchemaAST.isTemplateLiteral(ast) ||
  (SchemaAST.isLiteral(ast) && Predicate.isString(ast.literal)) ||
  (SchemaAST.isUnion(ast) &&
    Array.every(ast.types, (member) => SchemaAST.isNull(member) || isStringAst(member)) &&
    Array.some(ast.types, (member) => !SchemaAST.isNull(member)));

/** `schema` declared filterable and sortable when its encoded form is a scalar. */
const queryable = (schema: Schema.Top): Schema.Top => {
  const encoded = SchemaAST.toEncoded(schema.ast);
  if (!isScalarAst(encoded)) {
    return schema;
  }
  const operators: ReadonlyArray<Filter.Operator> = isStringAst(encoded)
    ? [...Filter.coreOperators, ...Filter.textOperators]
    : Filter.coreOperators;
  return schema.pipe(Filter.able(operators), Sort.able());
};

const wire = (field: Schema.Top): Schema.Top =>
  isOptional(field) ? Schema.optionalKey(queryable(innerOf(field))) : queryable(field);

const attributeOf = (field: Schema.Top): Schema.Top =>
  FieldRole.has(field, "managed")
    ? Resource.readOnlyAttribute(wire(field))
    : FieldRole.has(field, "writeOnce")
      ? Resource.attribute(wire(field), { update: false })
      : wire(field);

const unknownKeys = (
  type: string,
  what: string,
  given: Record.ReadonlyRecord<string, unknown>,
  known: ReadonlyArray<string>,
): void =>
  Option.match(
    Array.findFirst(Record.keys(given), (key) => !Array.contains(known, key)),
    {
      onNone: () => undefined,
      onSome: (key) => fail(type, `${type} has no ${what} named ${key}`),
    },
  );

const missingKeys = (
  type: string,
  what: string,
  given: Record.ReadonlyRecord<string, unknown>,
  known: ReadonlyArray<string>,
): void =>
  Option.match(
    Array.findFirst(known, (key) => !Record.has(given, key)),
    {
      onNone: () => undefined,
      onSome: (key) =>
        fail(
          type,
          `${type}'s ${what} ${key} is not encoded; name its resource, or false to leave it off`,
        ),
    },
  );

const descriptorOf = (
  relationship: DomainRelationship.Relationship,
  field: Schema.Top,
  target: () => Resource.Any,
): Relationship.Descriptor =>
  relationship.cardinality === "many"
    ? Relationship.many(target)
    : isOptional(field)
      ? Relationship.optional(target, { filter: true, writable: true })
      : Relationship.one(target, { filter: true, writable: true });

/**
 * Derive the JSON:API resource that encodes `type`. Every field `type`
 * declares or inherits becomes an attribute (a kernel-managed one read-only,
 * a write-once one create-only), except a sensitive field, which never leaves
 * the server (`FIELD-003`), and the relationships. An attribute whose encoded
 * form is a string, number or boolean is filterable with every core operator
 * (and the text operators, for a string) and sortable, so `filter: true` on a
 * collection reaches it. `attributes` overrides a field's attribute, or leaves
 * it off with `false`.
 *
 * Each relationship becomes linkage to the resource `relationships` names for
 * it (a to-one one filterable by the target's id); each inverse reaching the
 * type becomes a links-only relationship to the subjects' resource named in
 * `inverses`. The id is {@link Id}. With `statements: true` the instance's
 * open statements are a read-only `statements` attribute.
 *
 * Throws {@link EncodingError} when `type` is not in `ontology`, a
 * relationship or inverse is not named, a name is not one of the type's, or
 * an override names a field the type does not have. A target's range is
 * checked when a service is built over the resource, once every thunk resolves.
 *
 * @example
 * ```ts
 * import { Ontology, Relationship, Type } from "@thomasfosterau/effect-domain"
 * import { Encoding } from "@thomasfosterau/effect-jsonapi-domain"
 * import { Resource } from "@thomasfosterau/effect-jsonapi"
 * import * as Schema from "effect/Schema"
 * import { deepStrictEqual } from "node:assert"
 *
 * const Person = Type.make("Person", { fields: { name: Schema.String } })
 * const Post = Type.make("Post", {
 *   fields: { title: Schema.String, author: Relationship.one("Person", { inverse: "posts" }) },
 * })
 * const ontology = Ontology.make([Person, Post])
 *
 * // Resources that reach each other are annotated, as mutually recursive
 * // `Resource.make` definitions are.
 * interface People
 *   extends Encoding.ResourceOf<typeof Person, "people", { readonly posts: Encoding.Related<Posts> }> {}
 * interface Posts
 *   extends Encoding.ResourceOf<typeof Post, "posts", { readonly author: Encoding.One<People> }> {}
 *
 * const People: People = Encoding.resource(ontology, Person, {
 *   type: "people",
 *   inverses: { posts: () => Posts },
 * })
 * const Posts: Posts = Encoding.resource(ontology, Post, {
 *   type: "posts",
 *   relationships: { author: () => People },
 * })
 *
 * deepStrictEqual(Resource.attributeKeys(Posts), ["title"])
 * deepStrictEqual(Resource.relationshipKeys(People), ["posts"])
 * ```
 *
 * @category constructors
 * @since 0.1.0
 */
export function resource<
  T extends Type.Any,
  const Name extends string,
  const Rels extends Partial<Record<keyof T["fields"], Target>> = Record<never, never>,
  const Inverses extends Record<string, Target> = Record<never, never>,
  const Overrides extends Partial<Record<keyof T["fields"], AttributeOverride>> = Record<
    never,
    never
  >,
  const S extends boolean = false,
>(
  ontology: Read.OntologyView,
  type: T,
  options: Options<T, Name, Rels, Inverses, Overrides, S>,
): ResourceOf<
  T,
  Name,
  Relationships<T, Rels, Inverses>,
  Overrides,
  S,
  { [K in keyof Rels]-?: [Rels[K]] extends [false] ? K : never }[keyof Rels]
>;
export function resource(
  ontology: Read.OntologyView,
  type: Type.Any,
  options: {
    readonly type: string;
    readonly relationships?: Record.ReadonlyRecord<string, Target>;
    readonly inverses?: Record.ReadonlyRecord<string, Target>;
    readonly attributes?: Record.ReadonlyRecord<string, AttributeOverride>;
    readonly statements?: boolean;
  },
): Resource.Any {
  const name = type.name;
  if (!Option.exists(ontology.get(name), (found) => found === type)) {
    fail(name, `${name} is not in the ontology`);
  }
  const relationships = ontology.relationships(type);
  const inverses = ontology.inverses(type);
  const givenRels = options.relationships ?? {};
  const givenInverses = options.inverses ?? {};
  const overrides = options.attributes ?? {};
  const relationshipNames = Array.map(relationships, (relationship) => relationship.name);
  unknownKeys(name, "relationship", givenRels, relationshipNames);
  missingKeys(name, "relationship", givenRels, relationshipNames);
  const inverseNames = Array.map(inverses, (inverse) => inverse.name);
  unknownKeys(name, "inverse", givenInverses, inverseNames);
  missingKeys(name, "inverse", givenInverses, inverseNames);
  const fields = Record.map(type.fields, asSchema);
  const plain = Record.filter(
    fields,
    (field, key) => !Array.contains(relationshipNames, key) && !FieldRole.has(field, "sensitive"),
  );
  unknownKeys(name, "attribute", overrides, Record.keys(plain));
  const statements = options.statements === true ? Option.some("statements") : Option.none();
  if (Option.isSome(statements) && Record.has(type.fields, statements.value)) {
    fail(
      name,
      `${name} declares a field named statements, which its open statements would replace`,
    );
  }
  const attributes: Schema.Struct.Fields = {
    ...Record.filterMap(plain, (field, key) => {
      const override = Record.get(overrides, key);
      return Option.match(override, {
        onNone: () => Result.succeed(attributeOf(field)),
        onSome: (given) => (given === false ? Result.failVoid : Result.succeed(given)),
      });
    }),
    ...Record.fromEntries(
      Option.toArray(
        Option.map(
          statements,
          (key) => [key, Resource.readOnlyAttribute(OpenStatement.Statements)] as const,
        ),
      ),
    ),
  };
  const linked = Array.filterMap(relationships, (relationship) => {
    const target = givenRels[relationship.name];
    return target === undefined || target === false
      ? Result.failVoid
      : Result.succeed([relationship, target] as const);
  });
  const related = Array.filterMap(inverses, (inverse) => {
    const target = givenInverses[inverse.name];
    return target === undefined || target === false
      ? Result.failVoid
      : Result.succeed([inverse, target] as const);
  });
  const derived = Resource.make(options.type, {
    id: Id,
    attributes,
    relationships: {
      ...Record.fromEntries(
        Array.map(
          linked,
          ([relationship, target]) =>
            [
              relationship.name,
              descriptorOf(relationship, fields[relationship.name] ?? Schema.String, target),
            ] as const,
        ),
      ),
      ...Record.fromEntries(
        Array.map(
          related,
          ([inverse, target]) => [inverse.name, Relationship.paginated(target)] as const,
        ),
      ),
    },
  });
  registry.set(derived, {
    ontology,
    domainType: type,
    resource: derived,
    relationships: Record.fromEntries(
      Array.map(linked, ([relationship]) => [relationship.name, relationship] as const),
    ),
    inverses: Record.fromEntries(
      Array.map(related, ([inverse]) => [inverse.name, inverse] as const),
    ),
    statements,
    members: {},
  });
  return derived;
}

// ---------------------------------------------------------------------------
// Families
// ---------------------------------------------------------------------------

/**
 * Derive the family that encodes `type`'s extent (ADR-0004): `members` are the
 * resources {@link resource} derived for every type in the extent, `type`'s
 * own first, and the family is anchored on that one, so it shares its
 * type name, id and attributes. Its collection lists the whole extent, each
 * resource object under its own instance type; a member's address at the
 * family's redirects to the member's own.
 *
 * Throws {@link EncodingError} when a member was not derived by
 * {@link resource}, the first does not encode `type`, two members encode one
 * type, or the members are not exactly the extent.
 *
 * @category constructors
 * @since 0.1.0
 */
export function family<
  const Members extends readonly [Resource.Any, ...ReadonlyArray<Resource.Any>],
>(ontology: Read.OntologyView, type: Type.Any, members: Members): FamilyOf<Members[0], Members>;
export function family(
  ontology: Read.OntologyView,
  type: Type.Any,
  members: ReadonlyArray<Resource.Any>,
): Resource.Any {
  const encodings = Array.map(members, encodingOrThrow);
  const byType = Record.fromEntries(
    Array.map(encodings, (encoding) => [encoding.domainType.name, encoding] as const),
  );
  if (Record.size(byType) !== encodings.length) {
    fail(type.name, `two members of ${type.name}'s family encode the same type`);
  }
  const extent = Array.map(ontology.extent(type), (member) => member.name);
  const stray = Array.findFirst(Record.keys(byType), (name) => !Array.contains(extent, name));
  if (Option.isSome(stray)) {
    fail(type.name, `${stray.value} is not in ${type.name}'s extent`);
  }
  const absent = Array.findFirst(extent, (name) => !Record.has(byType, name));
  if (Option.isSome(absent)) {
    fail(type.name, `${type.name}'s family has no member for ${absent.value}`);
  }
  const base = encodings[0];
  if (base === undefined || base.domainType !== type) {
    return fail(type.name, `the first member of ${type.name}'s family must encode ${type.name}`);
  }
  // SAFETY: the overload types a family from its literal members; here they
  // are only known to be derived resources.
  const anchored = Resource.family as (
    base: Resource.Any,
    members: ReadonlyArray<Resource.Any>,
  ) => Resource.Any;
  const derived = anchored(base.resource, members);
  registry.set(derived, {
    ...base,
    resource: derived,
    members: Record.map(byType, (encoding) => encoding.resource),
  });
  return derived;
}
