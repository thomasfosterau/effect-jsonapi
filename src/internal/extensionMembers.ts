/**
 * How a schema says which of its members belong to a JSON:API extension: a
 * key annotation on each namespaced member, which the middleware, the client
 * and the conformance kit read back off an endpoint's schemas.
 *
 * @internal
 */
import * as Array from "effect/Array";
import * as MutableHashSet from "effect/MutableHashSet";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";

/** The extension a namespaced member belongs to. */
const DeclaredExtension = Schema.Struct({ uri: Schema.String, namespace: Schema.String });

export type Declared = typeof DeclaredExtension.Type;

const EXTENSION_KEY = "@thomasfosterau/effect-jsonapi/extension";

const isDeclared = Schema.is(DeclaredExtension);

/**
 * `fields` under their wire names (`version:id`), each optional and annotated
 * with the extension it belongs to.
 */
export const namespaced = (
  { uri, namespace }: Declared,
  fields: Schema.Struct.Fields,
): Schema.Struct.Fields =>
  Record.fromEntries(
    Record.toEntries(fields).map(
      ([name, field]) =>
        [
          `${namespace}:${name}`,
          Schema.optionalKey(field).annotateKey({ [EXTENSION_KEY]: { uri, namespace } }),
        ] as const,
    ),
  );

const declaredOn = (ast: SchemaAST.AST): Option.Option<Declared> =>
  Option.filter(Option.fromUndefinedOr(ast.context?.annotations?.[EXTENSION_KEY]), isDeclared);

// The schemas directly inside `ast`, its encoded side included: a document
// may decode to something that holds the resource object only on the wire.
const within = (ast: SchemaAST.AST): ReadonlyArray<SchemaAST.AST> => [
  ...(SchemaAST.isObjects(ast)
    ? [
        ...ast.propertySignatures.map(({ type }) => type),
        ...ast.indexSignatures.map(({ type }) => type),
      ]
    : []),
  ...(SchemaAST.isArrays(ast) ? [...ast.elements, ...ast.rest] : []),
  ...(SchemaAST.isUnion(ast) ? ast.types : []),
  ...(SchemaAST.isSuspend(ast) ? [ast.thunk()] : []),
  ...(SchemaAST.isDeclaration(ast) ? ast.typeParameters : []),
  ...(ast.encoding ?? []).map(({ to }) => to),
];

/** The extensions whose members `asts` declare anywhere, in order found. */
export const extensionsIn = (asts: ReadonlyArray<SchemaAST.AST>): ReadonlyArray<Declared> => {
  // Resource graphs are cyclic, so each node is visited once.
  const seen = MutableHashSet.empty<SchemaAST.AST>();
  const visit = (ast: SchemaAST.AST): ReadonlyArray<Declared> => {
    if (MutableHashSet.has(seen, ast)) return [];
    MutableHashSet.add(seen, ast);
    return [...Option.toArray(declaredOn(ast)), ...Array.flatMap(within(ast), visit)];
  };
  return Array.dedupeWith(Array.flatMap(asts, visit), (one, other) => one.uri === other.uri);
};
