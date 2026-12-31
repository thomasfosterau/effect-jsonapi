/**
 * The query parameter families JSON:API defines, and the closed vocabulary a
 * family's codec admits, published on the codec's schema.
 *
 * A closed vocabulary — the include paths an endpoint supports, the fields a
 * resource sorts on, the fields a sparse fieldset selects, the fields the
 * filter grammar filters on — is derived once, at schema-build time, and the
 * schema that enforces it is the only place that knows the whole set. This
 * annotation lets that schema publish it, so two readers can use it without
 * knowing how any family's codec is built:
 *
 * - the schema-error renderer (`internal/errorMeta.ts`) copies an `include`
 *   or `sort` vocabulary onto a rejected value's error object as `meta`
 *   (`meta.includablePaths`, `meta.sortableFields`), so a caller learns the
 *   legal set;
 * - `Middleware`'s support check ({@link admitsNoValue}) treats a parameter
 *   whose vocabulary is empty as one the endpoint does not support.
 *
 * @internal
 */
import * as Array from "effect/Array";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Result from "effect/Result";
import type * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";
import { declaredNames } from "./declaredQuery.js";
import { wireProperties } from "./wireNames.js";
import { MEMBER_NAME } from "./memberName.js";

/** The annotation key. Namespaced so it can never collide with a consumer's. */
const VOCABULARY_ANNOTATION = "~@thomasfosterau/effect-jsonapi/vocabulary";

/**
 * The query parameter families JSON:API 1.1 defines, in the order the
 * specification introduces them: the base names reserved to it that an
 * endpoint supports only by declaring them (`Middleware`'s support check,
 * and the `allowedQueryParameters` entries it refuses).
 *
 * @internal
 */
export const FAMILIES = ["include", "fields", "sort", "page", "filter"] as const;

/**
 * A JSON:API query parameter family.
 *
 * @internal
 */
export type Family = (typeof FAMILIES)[number];

/**
 * Whether a parameter's family base name is one JSON:API defines.
 *
 * @internal
 */
export const isFamily = (base: string): base is Family =>
  FAMILIES.some((family) => family === base);

/**
 * Whether JSON:API defines bracketed members of a family: `fields[TYPE]` per
 * resource type, and the `page[…]` / `filter[…]` members an endpoint's
 * strategy or filter map declares. `include` and `sort` are one bare
 * parameter each, so a bracketed `include[…]` / `sort[…]` is a parameter the
 * specification does not define. Every family is supported member by
 * member all the same (`declaresName`): a name is supported only when the
 * endpoint declares that very name or a prefix that opens it.
 *
 * @internal
 */
export const definesMembers = (family: Family): boolean =>
  family === "fields" || family === "page" || family === "filter";

const MEMBER_SUFFIX = new RegExp(String.raw`^(?:\[(?:${MEMBER_NAME})?\])+$`, "u");

/**
 * Whether a parameter name is a bracketed member of a family under JSON:API
 * 1.1 §Query Parameter Families: the base name "followed by zero or more
 * instances of empty square brackets (i.e. `[]`) or square-bracketed legal
 * member names", at least one of them (`include[]`, `sort[x][y]`,
 * `page[size]`). A suffix that breaks that grammar — `page[`, `page[size`,
 * `filter[_]` — is malformed, not a member.
 *
 * @internal
 */
export const isFamilyMember = (name: string, family: Family): boolean =>
  name.startsWith(family) && MEMBER_SUFFIX.test(name.slice(family.length));

/**
 * The implementation-specific parameter that asks for relationship counts:
 * not a specification family, so its name is the endpoint's to choose, but it
 * publishes its vocabulary as they do.
 *
 * @internal
 */
export type CountFamily = "withCount";

/**
 * A closed vocabulary: every value one JSON:API query parameter family's
 * codec admits. `include`, `sort`, the per-type `fields[TYPE]` and the
 * `filter: true` grammar publish one; `page` is spelled here so a codec can
 * publish its own under the same annotation.
 *
 * @internal
 */
export type Vocabulary =
  | {
      /** The family whose values these are: one parameter, unbracketed or bracketed. */
      readonly family: Exclude<Family, "fields"> | CountFamily;
      /** Every value the codec admits: include paths, sortable fields, member names. */
      readonly values: ReadonlyArray<string>;
      /** The operators each field admits, where the filter grammar spells them. */
      readonly operators?: Record.ReadonlyRecord<string, ReadonlyArray<string>>;
    }
  | {
      /** A sparse fieldset, whose parameter is bracketed per resource type. */
      readonly family: "fields";
      /** The resource type of the `fields[TYPE]` parameter it governs. */
      readonly type: string;
      /** Every field name the fieldset admits. */
      readonly values: ReadonlyArray<string>;
    };

/**
 * The annotation object `schema.annotate(...)` takes to publish a
 * vocabulary, with nothing else.
 *
 * @internal
 */
export const vocabularyAnnotation = (vocabulary: Vocabulary) =>
  ({ [VOCABULARY_ANNOTATION]: vocabulary }) satisfies Schema.Annotations.Annotations;

/**
 * The annotations of a closed vocabulary's literal schema: its whole set as
 * the family's vocabulary, which the 400 for a rejected value renders as
 * error `meta` and the support check reads, and, when the set is empty, a
 * `message` saying so — `Schema.Literals([])` is `never`, whose rejection
 * would otherwise read "Expected never".
 *
 * @internal
 */
export const vocabularyAnnotations = (
  vocabulary: Vocabulary,
  emptyMessage: string,
): Schema.Annotations.Annotations =>
  Array.match(vocabulary.values, {
    onEmpty: () => ({ ...vocabularyAnnotation(vocabulary), message: emptyMessage }),
    onNonEmpty: () => vocabularyAnnotation(vocabulary),
  });

const isVocabulary = (value: unknown): value is Vocabulary =>
  Predicate.hasProperty(value, "family") && Predicate.hasProperty(value, "values");

/**
 * The vocabulary a schema node publishes through its annotations, if any.
 *
 * @internal
 */
export const vocabularyOf = (
  annotations: Schema.Annotations.Annotations,
): Option.Option<Vocabulary> =>
  Option.liftPredicate(annotations[VOCABULARY_ANNOTATION], isVocabulary);

// The suspended schemas on the way down to a node, so a recursive schema
// cannot loop a walk: a `Suspend` already on the path is not followed again.
type Visiting = ReadonlyArray<SchemaAST.AST>;

const enter = (visiting: Visiting, ast: SchemaAST.Suspend): Option.Option<Visiting> =>
  visiting.includes(ast) ? Option.none() : Option.some([...visiting, ast]);

// One wire parameter whose vocabulary a walk reads: its family, and for a
// `fields[TYPE]` the resource type, whose fieldset alone it draws on. A
// `fields` parameter of any other shape (`fields`, `fields[a][b]`) has none,
// and draws on any fieldset.
interface Parameter {
  readonly family: Family | CountFamily;
  readonly type: Option.Option<string>;
}

// The `TYPE` of a `fields[TYPE]` parameter name.
const FIELDSET = /^fields\[([^[\]]*)\]$/;

// The parameter's own vocabulary a node publishes, if it publishes one: its
// family's, and for a `fields[TYPE]` that type's fieldset, so a neighbouring
// type's fieldset never counts.
const ownVocabulary = (ast: SchemaAST.AST, parameter: Parameter): Option.Option<Vocabulary> =>
  Option.filter(
    Option.flatMap(Option.fromNullishOr(ast.annotations), vocabularyOf),
    (vocabulary) =>
      vocabulary.family === parameter.family &&
      (vocabulary.family !== "fields" ||
        Option.match(parameter.type, {
          onNone: () => true,
          onSome: (type) => vocabulary.type === type,
        })),
  );

// Whether every value `ast` decodes draws its values for `parameter` from an
// empty vocabulary. A node publishing the parameter's vocabulary decides it;
// a union does when all its members do (an `undefined` member carries no
// value); a struct or an array does when any member does, a value of it
// carrying that member's values; anything else publishes no vocabulary, so
// it admits values this walk cannot see. A `Suspend` already on the path
// admits them too: it adds nothing the path has not already been asked.
const drawsOnlyFromEmpty = (
  ast: SchemaAST.AST,
  parameter: Parameter,
  visiting: Visiting,
): boolean =>
  Option.match(ownVocabulary(ast, parameter), {
    onSome: (vocabulary) => Array.isReadonlyArrayEmpty(vocabulary.values),
    onNone: () => {
      const within = (child: SchemaAST.AST) => drawsOnlyFromEmpty(child, parameter, visiting);
      if (SchemaAST.isUnion(ast)) {
        const members = Array.filter(ast.types, (member) => !SchemaAST.isUndefined(member));
        return Array.isReadonlyArrayNonEmpty(members) && Array.every(members, within);
      }
      if (SchemaAST.isObjects(ast)) {
        return Array.some([...ast.propertySignatures, ...ast.indexSignatures], ({ type }) =>
          within(type),
        );
      }
      if (SchemaAST.isArrays(ast)) return Array.some([...ast.elements, ...ast.rest], within);
      if (SchemaAST.isSuspend(ast)) {
        return Option.exists(enter(visiting, ast), (next) =>
          drawsOnlyFromEmpty(ast.thunk(), parameter, next),
        );
      }
      return false;
    },
  });

// The schemas a query decodes its wire parameter `name` with, each read on
// its decoded side. On a struct that is the property its encoding sends
// under `name` (`wireProperties`), whatever its decoded name. Where the
// encoding does not settle that, it is among the properties the encoding
// does not settle: the one of that name, or of the family's name
// (`Query.schema` nests every `fields[TYPE]` under `fields`), or, when it has
// neither but its encoded side declares `name`, every such property whose
// name that side does not declare, one of which the struct's encoding
// renamed to `name`. Read on every member of a union and through a
// suspended schema.
const propertiesFor = (
  ast: SchemaAST.AST,
  name: string,
  family: Parameter["family"],
  visiting: Visiting,
): ReadonlyArray<SchemaAST.AST> => {
  if (SchemaAST.isObjects(ast)) {
    const decoded = (signatures: ReadonlyArray<SchemaAST.PropertySignature>) =>
      Array.map(signatures, (signature) => SchemaAST.toType(signature.type));
    const settled = wireProperties(ast);
    const sent = Array.filter(settled, (property) => property.wire === name);
    if (Array.isReadonlyArrayNonEmpty(sent)) {
      return decoded(Array.map(sent, ({ property }) => property));
    }
    const unsettled = Array.filter(
      ast.propertySignatures,
      (signature) => !Array.some(settled, ({ property }) => property === signature),
    );
    const named = Array.filter(
      unsettled,
      (signature) => signature.name === name || signature.name === family,
    );
    if (Array.isReadonlyArrayNonEmpty(named)) return decoded(named);
    const wire = Option.getOrElse(declaredNames(ast), (): ReadonlyArray<string> => []);
    return wire.includes(name)
      ? decoded(Array.filter(unsettled, (signature) => !wire.includes(String(signature.name))))
      : [];
  }
  if (SchemaAST.isUnion(ast)) {
    return Array.flatMap(ast.types, (member) => propertiesFor(member, name, family, visiting));
  }
  if (SchemaAST.isSuspend(ast)) {
    return Option.match(enter(visiting, ast), {
      onNone: () => [],
      onSome: (next) => propertiesFor(ast.thunk(), name, family, next),
    });
  }
  return [];
};

/**
 * Whether a query schema declares the wire parameter `name` only with an
 * empty vocabulary, so that no value of it can decode: `include: { paths: []
 * }`, `include: true` over no relationships, `sort: true` over no
 * attributes, `filter: true` over no filterable field, and a `fields[TYPE]`
 * whose resource type has no attribute. Always false for a name outside the
 * specification's families. `fields` is per resource type: `fields[TYPE]`
 * reads only TYPE's fieldset, so a neighbouring type's never counts; every
 * other family is read whole.
 *
 * Reads the property the wire parameter decodes into and nothing else, so a
 * vocabulary under another parameter never counts: the property the query's
 * encoding sends under the wire name (`wireProperties`), whatever its
 * decoded name. Where the encoding does not settle that, it reads, among the
 * properties it does not settle, the one named after the wire parameter or
 * its family, or, where the encoded side declares the wire name, every one
 * the wire does not name. True only when every such property, in every
 * member of a union query, draws its values from empty vocabularies alone;
 * a property that publishes no vocabulary (`Query.IncludeList`, a custom
 * codec) or a non-empty one anywhere admits a value, and so does an endpoint
 * whose decoded query has no such property.
 *
 * @internal
 */
export const admitsNoValue = (query: SchemaAST.AST, name: string): boolean => {
  const bracket = name.indexOf("[");
  const family = bracket === -1 ? name : name.slice(0, bracket);
  if (!isFamily(family)) return false;
  const type =
    family === "fields" ? Option.fromNullishOr(FIELDSET.exec(name)?.[1]) : Option.none<string>();
  const parameter: Parameter = { family, type };
  const properties = propertiesFor(query, family === "fields" ? name : family, family, []);
  return (
    Array.isReadonlyArrayNonEmpty(properties) &&
    Array.every(properties, (property) => drawsOnlyFromEmpty(property, parameter, []))
  );
};

// Every vocabulary of `parameter` under `ast`, through unions, structs,
// arrays and suspended schemas.
const vocabularyValues = (
  ast: SchemaAST.AST,
  parameter: Parameter,
  visiting: Visiting,
): ReadonlyArray<string> =>
  Option.match(ownVocabulary(ast, parameter), {
    onSome: (vocabulary) => vocabulary.values,
    onNone: () => {
      const within = (child: SchemaAST.AST) => vocabularyValues(child, parameter, visiting);
      if (SchemaAST.isUnion(ast)) return Array.flatMap(ast.types, within);
      if (SchemaAST.isObjects(ast)) {
        return Array.flatMap([...ast.propertySignatures, ...ast.indexSignatures], ({ type }) =>
          within(type),
        );
      }
      if (SchemaAST.isArrays(ast)) return Array.flatMap([...ast.elements, ...ast.rest], within);
      if (SchemaAST.isSuspend(ast)) {
        return Option.match(enter(visiting, ast), {
          onNone: () => [],
          onSome: (next) => vocabularyValues(ast.thunk(), parameter, next),
        });
      }
      return [];
    },
  });

// The vocabulary of `parameter` a list codec's schema, or an optional one,
// publishes on its items.
const publishedVocabulary = (ast: SchemaAST.AST, parameter: Parameter): Option.Option<Vocabulary> =>
  Option.orElse(ownVocabulary(ast, parameter), () =>
    SchemaAST.isArrays(ast)
      ? Array.head(
          Array.getSomes(
            Array.map([...ast.elements, ...ast.rest], (item) => ownVocabulary(item, parameter)),
          ),
        )
      : Option.none(),
  );

// The values the wire parameter `name` admits, read off the vocabularies of
// `parameter` its property publishes; none when it publishes none.
const parameterValues = (
  query: SchemaAST.AST,
  name: string,
  parameter: Parameter,
): Option.Option<ReadonlyArray<string>> => {
  const values = Array.flatMap(propertiesFor(query, name, parameter.family, []), (property) =>
    vocabularyValues(property, parameter, []),
  );
  return Array.isReadonlyArrayNonEmpty(values) ? Option.some(Array.dedupe(values)) : Option.none();
};

/**
 * The wire field names a query schema's `fields[TYPE]` admits, read off the
 * fieldset vocabularies its property publishes; none when the property
 * publishes no vocabulary (a hand-built codec), so its values can't be
 * known.
 *
 * @internal
 */
export const fieldsetValues = (
  query: SchemaAST.AST,
  type: string,
): Option.Option<ReadonlyArray<string>> =>
  parameterValues(query, `fields[${type}]`, { family: "fields", type: Option.some(type) });

/**
 * The include paths a query schema's `include` admits, read off the
 * vocabularies its property publishes; none when it publishes none
 * (`Query.IncludeList`, a hand-built codec) or admits no path.
 *
 * @internal
 */
export const includeValues = (query: SchemaAST.AST): Option.Option<ReadonlyArray<string>> =>
  parameterValues(query, "include", { family: "include", type: Option.none() });

/**
 * The fields a query schema's `sort` admits, read off the vocabularies its
 * property publishes, as {@link includeValues} reads the include paths.
 *
 * @internal
 */
export const sortValues = (query: SchemaAST.AST): Option.Option<ReadonlyArray<string>> =>
  parameterValues(query, "sort", { family: "sort", type: Option.none() });

/**
 * The parameter that asks for relationship counts on an endpoint, and the
 * relationships it admits.
 *
 * @internal
 */
export interface CountParameter {
  /** The parameter's name, on the wire and in the decoded query. */
  readonly name: string;
  /** The relationships it admits, by their wire names. */
  readonly values: ReadonlyArray<string>;
}

/**
 * The count parameter a query schema declares (`Query.schema`'s `withCount`
 * option), found by the vocabulary it publishes, since its name is the
 * endpoint's; none when the query declares none.
 *
 * @internal
 */
export const countParameter = (query: SchemaAST.AST): Option.Option<CountParameter> =>
  SchemaAST.isObjects(query)
    ? Array.head(
        Array.filterMap(query.propertySignatures, ({ name, type }) =>
          Result.fromOption(
            Option.map(
              publishedVocabulary(SchemaAST.toType(type), {
                family: "withCount",
                type: Option.none(),
              }),
              ({ values }): CountParameter => ({ name: String(name), values }),
            ),
            () => name,
          ),
        ),
      )
    : Option.none();

/**
 * The filter vocabulary a query schema's `filter` publishes: `Query.schema`'s,
 * for the filter grammar or another dialect over a resource's declaration.
 *
 * @internal
 */
export const filterVocabulary = (
  query: SchemaAST.AST,
): Option.Option<Exclude<Vocabulary, { readonly family: "fields" }>> =>
  Array.head(
    Array.filterMap(propertiesFor(query, "filter", "filter", []), (property) =>
      Result.fromOption(
        Option.filter(
          ownVocabulary(property, { family: "filter", type: Option.none() }),
          (vocabulary) => vocabulary.family !== "fields",
        ),
        () => property,
      ),
    ),
  );

/**
 * The `TYPE` of a `fields[TYPE]` parameter name, if it is one.
 *
 * @internal
 */
export const fieldsetType = (name: string): Option.Option<string> =>
  Option.fromNullishOr(FIELDSET.exec(name)?.[1]);
