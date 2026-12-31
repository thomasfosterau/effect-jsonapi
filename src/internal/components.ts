/**
 * The schemas `OpenApi.fromApi` lists under `components.schemas`.
 *
 * It names a component after a schema's `identifier` annotation, and tells two
 * components apart by the AST that carries it, so equal schemas built twice
 * become `X` and `X_1`. Everything here keeps one AST per name: a document is
 * built once per combination of its parts ({@link document}), and what a body
 * adds to a shared schema is annotated on a reference to it
 * ({@link reference}).
 *
 * @internal
 */
import * as Array from "effect/Array";
import { memoize } from "effect/Function";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";

/**
 * How a resource's schemas are named in a generated OpenAPI document: `name`
 * in place of the one its type gives, or `false` to write them inline.
 *
 * @internal
 */
export type ComponentOption = false | { readonly name?: string };

// The wire side of an AST: the end of its encoding chain.
const wireOf = (ast: SchemaAST.AST): SchemaAST.AST =>
  ast.encoding === undefined ? ast : wireOf(ast.encoding[ast.encoding.length - 1]?.to ?? ast);

/**
 * The name of the component a schema's wire side is.
 *
 * @internal
 */
export const identifierOf = (schema: Schema.Top): Option.Option<string> =>
  Option.fromUndefinedOr(SchemaAST.resolveIdentifier(wireOf(schema.ast)));

/**
 * The annotations that make an object schema the component `name`. The
 * `message` keeps the text a rejected value reads with: an identifier alone
 * would turn "Expected object" into "Expected ArticleDocument" in a 400.
 *
 * @internal
 */
export const componentAnnotations = (
  name: Option.Option<string>,
  message = "Expected object",
): Schema.Annotations.Annotations =>
  Option.match(name, {
    onNone: () => ({}),
    onSome: (identifier) => ({ identifier, message }),
  });

/**
 * The text a value reads with when it is none of a family's `types`: what
 * effect gives a union told apart by its members' `type`, spelled here for
 * {@link componentAnnotations} to keep.
 *
 * @internal
 */
export const expectedTypes = (types: ReadonlyArray<string>): string =>
  `Expected ${types.map((type) => `{ readonly "type": "${type}", ... }`).join(" | ")}`;

// `schema` over another AST of the same shape.
function rebuilt<S extends Schema.Top>(schema: S, ast: SchemaAST.AST): S;
// Erased: a schema is rebuilt with its own members (`fields`, `members`).
function rebuilt(schema: Schema.Top, ast: SchemaAST.AST): Schema.Top {
  return schema.rebuild(ast);
}

/**
 * An object schema as the component `name`, or as it stands without one. Not
 * for a schema with checks, whose `message` would replace the checks' own
 * issues.
 *
 * @internal
 */
export function named<S extends Schema.Top>(
  schema: S,
  name: Option.Option<string>,
  message?: string,
): S;
// Erased: annotating rebuilds a schema with its own members.
export function named(
  schema: Schema.Top,
  name: Option.Option<string>,
  message?: string,
): Schema.Top {
  return Option.isNone(name) ? schema : schema.annotate(componentAnnotations(name, message));
}

/**
 * A component name with something said about it: `suffixed(Some("Article"),
 * "Document")` is `ArticleDocument`.
 *
 * @internal
 */
export const suffixed = (name: Option.Option<string>, suffix: string): Option.Option<string> =>
  Option.map(name, (base) => `${base}${suffix}`);

// The name of what a document's `data` holds. A union is named after its
// members, unless it has a name of its own (a family): `ArticleOrPerson`, and
// `NullablePerson` for one with a `null`. A suspended schema has none: reading
// it could reach a resource that isn't defined yet.
const dataName = (ast: SchemaAST.AST): Option.Option<string> => {
  const wire = wireOf(ast);
  return Option.orElse(Option.fromUndefinedOr(SchemaAST.resolveIdentifier(wire)), () => {
    if (!SchemaAST.isUnion(wire)) return Option.none();
    const members = Array.filter(wire.types, (type) => !SchemaAST.isNull(type));
    if (Array.isReadonlyArrayEmpty(members)) return Option.none();
    return Option.map(
      Option.all(Array.map(members, dataName)),
      (names) => `${members.length < wire.types.length ? "Nullable" : ""}${names.join("Or")}`,
    );
  });
};

// The ASTs that tell one document from another of the same name. A union is
// its members, since every endpoint builds the same union afresh.
const partsOf = (ast: SchemaAST.AST): ReadonlyArray<SchemaAST.AST> =>
  SchemaAST.isUnion(ast) && ast.annotations === undefined && ast.checks === undefined
    ? ast.types
    : [ast];

interface Built {
  readonly name: string;
  readonly parts: ReadonlyArray<SchemaAST.AST>;
  readonly ast: SchemaAST.AST;
}

// Held by a component's first part, so an api that is dropped takes its
// components with it.
const components = new WeakMap<SchemaAST.AST, Array<Built>>();

const sameParts = Array.makeEquivalence<SchemaAST.AST>((left, right) => left === right);

/**
 * {@link named}, once per name and `parts`: a schema built afresh for each
 * endpoint is the same component wherever its parts are the same.
 *
 * @internal
 */
export const interned = <S extends Schema.Top>(
  schema: S,
  name: Option.Option<string>,
  parts: ReadonlyArray<SchemaAST.AST>,
  message?: string,
): S => {
  if (Option.isNone(name) || !Array.isReadonlyArrayNonEmpty(parts)) return schema;
  const built = components.get(parts[0]) ?? [];
  components.set(parts[0], built);
  return Option.match(
    Array.findFirst(built, (other) => other.name === name.value && sameParts(other.parts, parts)),
    {
      onNone: () => {
        const component = named(schema, name, message);
        built.push({ name: name.value, parts, ast: component.ast });
        return component;
      },
      onSome: ({ ast }) => rebuilt(schema, ast),
    },
  );
};

/**
 * A document schema as the component its `data` names: `ArticleDocument`
 * over an `Article`, `NullablePersonDocument` over one that may be `null`. A
 * document over data with no name stays inline. Two documents of the same
 * parts are one component.
 *
 * @internal
 */
export const document = <S extends Schema.Top>(
  schema: S,
  options: {
    readonly data: SchemaAST.AST;
    readonly suffix: string;
    readonly parts: ReadonlyArray<Schema.Top>;
  },
): S =>
  interned(
    schema,
    // Linkage is identifiers: `TagLinkageDocument`, not `TagIdentifierLinkageDocument`.
    Option.map(
      dataName(options.data),
      (name) => `${name.replaceAll(/Identifier(?=Or|$)/g, "")}${options.suffix}`,
    ),
    [...partsOf(options.data), ...Array.flatMap(options.parts, (part) => partsOf(part.ast))],
  );

// What a linkage document or payload is named: after the identifiers it
// carries, and whether it carries many.
const linkage = (data: SchemaAST.AST, compound: boolean, suffix: string) => ({
  data: Option.getOrElse(
    SchemaAST.isArrays(data) ? Array.head(data.rest) : Option.none(),
    () => data,
  ),
  suffix: `${compound ? "Compound" : ""}${SchemaAST.isArrays(data) ? "Collection" : ""}Linkage${suffix}`,
});

/**
 * A linkage document as a component: `TagCollectionLinkageDocument` over tag
 * identifiers, `TagCompoundCollectionLinkageDocument` when it has an
 * `included` member too.
 *
 * @internal
 */
export const linkageDocument = <S extends Schema.Top>(
  schema: S,
  data: Schema.Top,
  included: Option.Option<Schema.Top>,
  meta: Schema.Top,
): S =>
  document(schema, {
    ...linkage(data.ast, Option.isSome(included), "Document"),
    parts: [...Option.toArray(included), meta],
  });

/**
 * The payload of a relationship write, as the component
 * `TagCollectionLinkagePayload`.
 *
 * @internal
 */
export const linkagePayload = <Data extends Schema.Top>(data: Data) =>
  document(Schema.Struct({ data }), { ...linkage(data.ast, false, "Payload"), parts: [] });

// One reference per component, so bodies built from it compare equal.
const referenceTo = memoize((ast: SchemaAST.AST): SchemaAST.Suspend => {
  const description = SchemaAST.resolveDescription(ast);
  return new SchemaAST.Suspend(() => ast, description === undefined ? {} : { description });
});

/**
 * A component as one body of an operation: a reference that can be annotated
 * with a media type or status without copying the component under a second
 * name. A schema with no name is returned as it stands.
 *
 * @internal
 */
export const reference = <S extends Schema.Top>(schema: S): S =>
  schema.ast.encoding !== undefined || SchemaAST.resolveIdentifier(schema.ast) === undefined
    ? schema
    : rebuilt(schema, referenceTo(schema.ast));

/**
 * A schema built when it is first read: decoded or encoded with, asked for one
 * of its `members`, or walked for a generated document. A schema annotated from
 * it is as lazy. An api declares a document per operation, and a program that
 * calls one operation never builds the others'.
 *
 * `members` names the properties the schema has beside `Schema.Top`'s, such as
 * a struct's `fields`.
 *
 * @internal
 */
export function lazy<S extends Schema.Top>(
  build: () => S,
  members: ReadonlyArray<Exclude<keyof S, keyof Schema.Top>>,
): S;
// Erased: the getters put back the members `S` declares.
export function lazy<S extends Schema.Top>(
  build: () => S,
  members: ReadonlyArray<keyof S>,
): Schema.Top {
  let schema = Option.none<S>();
  const built = (): S => {
    const value = Option.getOrElse(schema, build);
    schema = Option.some(value);
    return value;
  };
  const getters = Record.fromIterableWith(members, (member) => [
    String(member),
    { enumerable: true, get: () => built()[member] },
  ]);
  const over = (ast: SchemaAST.AST): Schema.Top =>
    Object.defineProperties(Schema.make<Schema.Top>(ast), { ...getters, rebuild: { value: over } });
  return over(new SchemaAST.Suspend(() => built().ast));
}
