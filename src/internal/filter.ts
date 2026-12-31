/**
 * The `filter` URL grammar engine: flat `filter[...]` keys ↔ the filter AST,
 * per the filter profile's §2 (surface syntax) and §3 (canonical
 * encoding). `Filter.ts` and `Query.ts` expose it.
 *
 * @internal
 */
import * as MutableHashSet from "effect/MutableHashSet";
import * as MutableHashMap from "effect/MutableHashMap";
import * as Array from "effect/Array";
import * as Cause from "effect/Cause";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import type {
  AnyCustomOperator,
  Compare,
  ConditionSource,
  Dialect,
  DialectContext,
  DialectIssue,
  LiteralCodecs,
  Node,
  WireCondition,
  WireNode,
} from "../Filter.js";
import {
  compareOperators,
  conjunctions,
  listOperators,
  nullOperator,
  operators,
  textOperators,
  isOneOf,
} from "./operators.js";
import { render } from "./json.js";

// ---------------------------------------------------------------------------
// The per-field declaration the engine reads
// ---------------------------------------------------------------------------

/**
 * One filterable field, as the engine needs it: the operators it admits and
 * the codec between a wire string and the decoded literal. Structurally the
 * runtime shape of a `Resource.Filterable` entry.
 */
export interface FieldCodec extends LiteralCodec {
  readonly operators: ReadonlyArray<string>;
}

/** A field's literal codecs: its own, and its custom operators'. */
export interface LiteralCodec {
  readonly literal: Schema.Codec<unknown, string>;
  /** The custom operators the field declares, by name. */
  readonly custom?: ReadonlyArray<AnyCustomOperator>;
}

/** The filterable fields of a resource, keyed by field name. */
export interface FieldCodecs {
  readonly [field: string]: FieldCodec;
}

/**
 * A field, operator, literal or node the engine refuses. A `Schema.TaggedError`
 * is an `Error`, so the callers that turn a throw into a schema issue read its
 * `message` unchanged.
 */
class InvalidFilter extends Schema.TaggedError<InvalidFilter, { readonly brand: unique symbol }>()(
  "InvalidFilter",
  {
    message: Schema.String,
  },
) {}

// A field's declaration, or `undefined` when the field is undeclared. Only an
// own entry counts: the declaration is a plain object (`Resource.filterable`)
// and the field name comes from the request, so `constructor`, `__proto__`,
// `toString`, … must read as undeclared, not as an `Object.prototype` member.
const declaration = <V>(fields: { readonly [field: string]: V }, field: string) =>
  Option.getOrUndefined(Record.get(fields, field));

/**
 * Encodes one literal of a field to its wire string, before escaping. Throws
 * when the field is unknown or the literal does not encode.
 */
export type LiteralEncoder = (field: string, value: Compare["value"], operator?: string) => string;

/**
 * A `LiteralEncoder` over a declaration's literal codecs. A `null` literal is
 * refused here, ahead of the codec, with a pointer at `isnull`: NULL is never a
 * literal (F-NULL-1), and the codec's own type check
 * would only say what it expected.
 */
export const literalEncoder =
  (fields: { readonly [field: string]: LiteralCodec }): LiteralEncoder =>
  (field, value, operator = "eq") => {
    const codec = declaration(fields, field);
    if (codec === undefined) throw new InvalidFilter({ message: unknownField(field) });
    if (value === null) throw new InvalidFilter({ message: nullLiteral(field) });
    return Schema.encodeUnknownSync(literalOf(codec, operator))(value);
  };

/**
 * Whether a field's custom operator takes a literal list. Read when encoding,
 * so a `Custom` node's `value` is checked against the operator's shape.
 */
export type ListCheck = (field: string, operator: string) => boolean;

/** A `ListCheck` over a declaration. */
export const listCheck =
  (fields: { readonly [field: string]: LiteralCodec }): ListCheck =>
  (field, operator) => {
    const codec = declaration(fields, field);
    return codec !== undefined && Option.exists(customOf(codec, operator), (custom) => custom.list);
  };

/**
 * Asserts a node's operator is one the field declares. Throws with the same
 * messages decoding rejects with, so a tree that would not decode does not
 * encode either.
 */
export type OperatorCheck = (field: string, operator: string) => void;

/** An `OperatorCheck` over a declaration. */
export const operatorCheck =
  (fields: { readonly [field: string]: Pick<LiteralCodecs[string], "operators"> }): OperatorCheck =>
  (field, operator) => {
    const codec = declaration(fields, field);
    if (codec === undefined) throw new InvalidFilter({ message: unknownField(field) });
    if (codec.operators !== undefined && !codec.operators.includes(operator)) {
      throw new InvalidFilter({ message: undeclaredOperator(field, operator, codec.operators) });
    }
  };

const unknownField = (field: string): string => `Unknown filter field ${render(field)}`;
const nullLiteral = (field: string): string =>
  `NULL is not a filter literal for field ${render(field)} (use the isnull operator)`;
const undeclaredOperator = (
  field: string,
  operator: string,
  declared: ReadonlyArray<string>,
): string =>
  `Operator ${render(operator)} is not declared on field ${render(field)}; declared operators are ${declared.join(", ")}`;

// The message of a literal codec's failure, for the 400's `detail`.
const issueMessage = (error: Schema.SchemaError): string =>
  SchemaIssue.makeFormatterStandardSchemaV1()(error.issue)
    .issues.map((issue) => issue.message)
    .join("; ");

// ---------------------------------------------------------------------------
// The literal grammar (§2.3)
// ---------------------------------------------------------------------------

/** Escapes a wire literal: `\` → `\\`, `,` → `\,`. */
export const escape = (literal: string): string =>
  literal.replace(/[\\,]/g, (character) => `\\${character}`);

/**
 * Unescapes a wire value, splitting it on unescaped commas in a list position.
 * Returns the items, or the reason the value is malformed.
 */
const unescape = (
  raw: string,
  list: boolean,
): { readonly items: ReadonlyArray<string> } | { readonly error: string } => {
  // One token per escape (a backslash and the character after it, if any), unescaped
  // comma or run of plain characters, in input order.
  const tokens = Array.fromIterable(raw.matchAll(/\\([\s\S]?)|(,)|([^\\,]+)/g));
  const error = Array.findFirst(tokens, (token): Option.Option<string> => {
    if (token[2] !== undefined) {
      return list
        ? Option.none()
        : Option.some(
            "Malformed literal: an unescaped comma in a scalar position (write \\, for a comma)",
          );
    }
    const next = token[1];
    if (next === undefined || next === "," || next === "\\") return Option.none();
    return Option.some(
      next === ""
        ? "Malformed literal: a trailing backslash; only \\, and \\\\ are escapes"
        : `Malformed literal: unknown escape \\${next}; only \\, and \\\\ are escapes`,
    );
  });
  if (Option.isSome(error)) return { error: error.value };
  const items = Array.reduce(tokens, [""], (acc, token) => {
    const [, escape, comma, plain] = token;
    if (comma !== undefined) acc.push("");
    else acc[acc.length - 1] = (acc[acc.length - 1] ?? "") + (plain ?? escape ?? "");
    return acc;
  });
  return { items };
};

// ---------------------------------------------------------------------------
// Keys (§2)
// ---------------------------------------------------------------------------

const FILTER_KEY = /^filter((?:\[[^[\]]*\])+)$/;

/** The bracket segments of a `filter[...]` key, or `None` when malformed. */
export const keySegments = (key: string): Option.Option<ReadonlyArray<string>> => {
  const match = FILTER_KEY.exec(key);
  if (match === null) return Option.none();
  const brackets = match[1] ?? "";
  return Option.some([...brackets.matchAll(/\[([^[\]]*)\]/g)].map((value) => value[1] ?? ""));
};

/**
 * Whether a flat query key belongs to the `filter` family: the bare `filter`
 * or anything starting `filter[`, well formed or not, so a malformed key is
 * rejected rather than ignored.
 */
export const isFilterKey = (key: string): boolean => key === "filter" || key.startsWith("filter[");

const MALFORMED_KEY =
  "Malformed filter key; expected filter[field], filter[field][operator], filter[id][group][member] or filter[id][condition][member]";

const allOperators: ReadonlyArray<string> = operators;
const isListOperator = isOneOf(listOperators);
const isCompareOperator = isOneOf(compareOperators);
const isTextOperator = isOneOf(textOperators);
const isConjunction = isOneOf(conjunctions);

// The `filter[...]` positions that admit a comma list: the shorthand field
// key, `field][operator]`, and a condition's `value` member — where a
// repeated key means what the comma form does. Every other position (a
// group's `conjunction`, any `memberOf`, a condition's `path` / `operator`)
// takes exactly one scalar, so a repeated key there is rejected outright.
const isListPosition = (segments: ReadonlyArray<string>): boolean =>
  segments.length === 1 ||
  segments.length === 2 ||
  (segments.length === 3 && segments[1] === "condition" && segments[2] === "value");

// ---------------------------------------------------------------------------
// The dialect context: field, operator and literal checks
// ---------------------------------------------------------------------------

/**
 * A `filter` family value as the flat query carries it: one string, or the
 * strings of a repeated key (`Query.FilterWireValue`).
 */
export type WireValue = string | ReadonlyArray<string>;

// The custom operator `operator` names on a field, if the field declares one.
const customOf = (codec: LiteralCodec, operator: string): Option.Option<AnyCustomOperator> =>
  Array.findFirst(codec.custom ?? [], (custom) => custom.name === operator);

// The literal codec `operator` decodes and encodes through on a field: a
// custom operator's own, else the field's.
const literalOf = (codec: LiteralCodec, operator: string): Schema.Codec<unknown, string> =>
  Option.getOrElse(
    Option.flatMap(customOf(codec, operator), (custom) => custom.literal),
    () => codec.literal,
  );

// The node a condition's decoded literals make: `None` for an operator that
// takes literals but is none of the list, custom or comparison operators.
const literalNode = (
  field: string,
  operator: string,
  literals: ReadonlyArray<unknown>,
  kind: { readonly custom: boolean; readonly list: boolean },
): Option.Option<Node> => {
  if (!Array.isReadonlyArrayNonEmpty(literals)) return Option.none();
  if (operator === "in" || operator === "nin")
    return Option.some({ _tag: operator === "in" ? "In" : "NotIn", field, values: literals });
  if (kind.custom)
    return Option.some({
      _tag: "Custom",
      op: operator,
      field,
      value: kind.list ? literals : literals[0],
    });
  return isCompareOperator(operator)
    ? Option.some({ _tag: "Compare", op: operator, field, value: literals[0] })
    : Option.none();
};

/**
 * The {@link DialectContext} over a declaration: every check a condition
 * goes through, in the order the bracket grammar has always made them —
 * field, operator, `isnull` value, declaration, arity, literals — so every
 * dialect rejects with the same messages.
 */
export const dialectContext = (fields: FieldCodecs): DialectContext => {
  const customs = Array.flatMap(
    Record.values<string, FieldCodec>(fields),
    (codec) => codec.custom ?? [],
  );
  const known = Array.dedupe([...allOperators, ...Array.map(customs, (custom) => custom.name)]);
  const isOperator = (operator: string): boolean => known.includes(operator);
  const isList = (field: string, operator: string): boolean => {
    if (isListOperator(operator)) return true;
    const codec = declaration(fields, field);
    const own = codec === undefined ? Option.none() : customOf(codec, operator);
    return Option.isSome(own)
      ? own.value.list
      : customs.some((custom) => custom.name === operator && custom.list);
  };
  const condition: DialectContext["condition"] = ({ field, operator, values }, source) => {
    const keys = Predicate.isString(source)
      ? { field: source, operator: source, value: source }
      : source;
    const raw = values.join(",");
    const issue = (key: string, message: string, actual: string) =>
      Result.fail({ key, message, actual });
    const codec = declaration(fields, field);
    if (codec === undefined) return issue(keys.field, unknownField(field), field);
    if (!isOperator(operator)) {
      return issue(
        keys.operator,
        `Unknown filter operator ${render(operator)}; expected one of ${known.join(", ")}`,
        operator,
      );
    }
    if (operator === nullOperator && raw !== "true" && raw !== "false")
      return issue(keys.value, `Expected true or false for isnull, got ${render(raw)}`, raw);
    if (!codec.operators.includes(operator))
      return issue(keys.operator, undeclaredOperator(field, operator, codec.operators), operator);
    const list = isList(field, operator);
    if (!Array.isReadonlyArrayNonEmpty(values) || (!list && values.length > 1)) {
      return issue(
        keys.value,
        `Operator ${render(operator)} takes ${list ? "at least" : "exactly"} one literal, got ${values.length}`,
        raw,
      );
    }
    if (operator === nullOperator)
      return Result.succeed({ _tag: "IsNull", field, negated: raw === "false" });
    // A text operator's literal is a fragment of the value, not a value: it is
    // the string itself, never decoded through the field's codec.
    if (isTextOperator(operator))
      return Result.succeed({ _tag: "Text", op: operator, field, value: values[0] });
    const decode = Schema.decodeUnknownResult(literalOf(codec, operator));
    const decoded: Array<unknown> = [];
    const invalid = Array.findFirst(values, (item) => {
      const result = decode(item);
      if (Result.isFailure(result)) return Option.some({ item, failure: result.failure });
      decoded.push(result.success);
      return Option.none();
    });
    if (Option.isSome(invalid)) {
      return issue(
        keys.value,
        `Invalid literal ${render(invalid.value.item)} for field ${render(field)}: ${issueMessage(invalid.value.failure)}`,
        raw,
      );
    }
    return Option.match(
      literalNode(field, operator, decoded, {
        custom: Option.isSome(customOf(codec, operator)),
        list,
      }),
      {
        onSome: Result.succeed,
        onNone: () => issue(keys.operator, `Unknown filter operator ${render(operator)}`, operator),
      },
    );
  };
  return {
    operators: (field) =>
      Option.map(Option.fromUndefinedOr(declaration(fields, field)), (codec) => codec.operators),
    isOperator,
    isList,
    condition,
  };
};

// ---------------------------------------------------------------------------
// Decoding (§2.2, §2.4)
// ---------------------------------------------------------------------------

interface Draft {
  readonly kind: "group" | "condition";
  readonly members: MutableHashMap.MutableHashMap<
    string,
    { readonly key: string; readonly value: string }
  >;
}

/**
 * The bracket dialect's decoder: a record of `filter[...]` keys (each a
 * string, or a repeated key's strings) to one root node, or one issue per
 * offending key.
 */
const decodeBracket = (
  input: { readonly [key: string]: WireValue },
  context: DialectContext,
): Result.Result<Node, Array.NonEmptyReadonlyArray<DialectIssue>> => {
  const issues = MutableHashMap.empty<string, DialectIssue>();
  const record = (issue: DialectIssue): void => {
    const key = issue.key ?? "";
    if (!MutableHashMap.has(issues, key)) MutableHashMap.set(issues, key, issue);
  };
  const fail = (key: string, message: string, actual?: WireValue): void => {
    record(actual === undefined ? { key, message } : { key, message, actual });
  };
  // `fail`, as the result of a decode that produced nothing.
  const reject = (key: string, message: string, actual?: WireValue): Option.Option<never> => {
    fail(key, message, actual);
    return Option.none();
  };
  // The decode's failure, once any check has failed.
  const failure = () => {
    const found = Array.fromIterable(MutableHashMap.values(issues));
    return Array.isArrayNonEmpty(found) ? Option.some(Result.fail(found)) : Option.none();
  };
  // One condition, from wherever its members came from: the bracket syntax of
  // its value here, the field, operator and literal checks in the context.
  const condition = (
    keys: ConditionSource,
    field: string,
    given: Option.Option<string>,
    raw: string,
  ): Option.Option<Node> => {
    const settle = (result: Result.Result<Node, DialectIssue>): Option.Option<Node> =>
      Result.match(result, {
        onSuccess: Option.some,
        onFailure: (issue) => {
          record(issue);
          return Option.none();
        },
      });
    // An unknown field or operator is rejected ahead of the value's syntax.
    if (
      Option.isNone(context.operators(field)) ||
      Option.exists(given, (op) => !context.isOperator(op))
    ) {
      return settle(
        context.condition(
          { field, operator: Option.getOrElse(given, () => "eq"), values: [raw] },
          keys,
        ),
      );
    }
    let values: ReadonlyArray<string>;
    let operator: string;
    if (Option.isNone(given)) {
      const parsed = unescape(raw, true);
      if ("error" in parsed) return reject(keys.value, parsed.error, raw);
      values = parsed.items;
      operator = values.length > 1 ? "in" : "eq";
    } else {
      operator = given.value;
      if (operator === nullOperator) {
        values = [raw];
      } else {
        const parsed = unescape(raw, context.isList(field, operator));
        if ("error" in parsed) return reject(keys.value, parsed.error, raw);
        values = parsed.items;
      }
    }
    return settle(context.condition({ field, operator, values }, keys));
  };

  const roots: Array<Node> = [];
  const drafts = MutableHashMap.empty<string, Draft>();
  // Ids seen as both a group and a condition: reported once, at the first key
  // of the second kind.
  const conflicted = MutableHashSet.empty<string>();

  // The raw text of an entry's value, or `None` (after reporting) when a key
  // repeats where no comma list is possible.
  const rawOf = (
    key: string,
    value: string | ReadonlyArray<string>,
    segments: Option.Option<ReadonlyArray<string>>,
  ): Option.Option<string> => {
    if (Predicate.isString(value)) return Option.some(value);
    if (Option.exists(segments, isListPosition)) {
      // The repeated-key spelling of a comma list: `filter[f]=a&filter[f]=b`
      // is `filter[f]=a,b`. Each occurrence's raw value is preserved as-is —
      // one that is itself a comma list, or carries an escaped comma, still
      // means what it would in the single-value spelling; whether the result
      // is legal (a list operator declared, or none at all) is exactly the
      // check the comma form already goes through below.
      return Option.some(value.join(","));
    }
    fail(key, `Repeated filter key ${render(key)}; a filter key may appear once`, value);
    return Option.none();
  };

  // Records one member of a `filter[id][group|condition][member]` draft.
  const draftMember = (
    key: string,
    segments: readonly [string, "group" | "condition", string],
    raw: string,
  ): void => {
    const [id, kind, member] = segments;
    const allowed =
      kind === "group" ? ["conjunction", "memberOf"] : ["path", "operator", "value", "memberOf"];
    if (!allowed.includes(member)) {
      fail(key, `Unknown ${kind} member ${render(member)}; expected one of ${allowed.join(", ")}`);
      return;
    }
    let draft = Option.getOrUndefined(MutableHashMap.get(drafts, id));
    if (draft === undefined) {
      draft = { kind, members: MutableHashMap.empty() };
      MutableHashMap.set(drafts, id, draft);
    } else if (draft.kind !== kind) {
      if (!MutableHashSet.has(conflicted, id)) {
        MutableHashSet.add(conflicted, id);
        fail(key, `Filter id ${render(id)} is used as both a group and a condition`);
      }
      return;
    }
    MutableHashMap.set(draft.members, member, { key, value: raw });
  };

  Array.forEach(Record.toEntries(input), ([key, value]) => {
    if (value === undefined) return;
    const parsed = keySegments(key);
    const raw = rawOf(key, value, parsed);
    if (Option.isNone(raw)) return;
    if (Option.isNone(parsed)) {
      fail(key, MALFORMED_KEY);
      return;
    }
    const segments = parsed.value;
    if (segments.length === 1 || segments.length === 2) {
      const node = condition(
        { field: key, operator: key, value: key },
        segments[0] ?? key,
        Array.get(segments, 1),
        raw.value,
      );
      if (Option.isSome(node)) roots.push(node.value);
    } else if (
      Predicate.isTupleOf(segments, 3) &&
      (segments[1] === "group" || segments[1] === "condition")
    ) {
      draftMember(key, [segments[0], segments[1], segments[2]], raw.value);
    } else {
      fail(key, MALFORMED_KEY);
    }
  });

  // Group form: build every node, then wire them up.
  interface Built {
    readonly kind: "group" | "condition";
    readonly node: Option.Option<Node>;
    readonly conjunction: Option.Option<{ readonly key: string; readonly value: string }>;
    readonly memberOf: Option.Option<{ readonly key: string; readonly value: string }>;
  }
  const built = MutableHashMap.empty<string, Built>();
  Array.forEach(drafts, ([id, draft]) => {
    const memberOf = MutableHashMap.get(draft.members, "memberOf");
    if (draft.kind === "condition") {
      const path = Option.getOrUndefined(MutableHashMap.get(draft.members, "path"));
      const operator = Option.getOrUndefined(MutableHashMap.get(draft.members, "operator"));
      const value = Option.getOrUndefined(MutableHashMap.get(draft.members, "value"));
      const missing = Array.filter(
        [
          ["path", path],
          ["operator", operator],
          ["value", value],
        ] as const,
        ([, present]) => present === undefined,
      );
      Array.forEach(missing, ([member]) => {
        fail(
          `filter[${id}][condition][${member}]`,
          `Missing required condition member ${render(member)}`,
        );
      });
      const node =
        path !== undefined && operator !== undefined && value !== undefined
          ? condition(
              { field: path.key, operator: operator.key, value: value.key },
              path.value,
              Option.some(operator.value),
              value.value,
            )
          : Option.none();
      MutableHashMap.set(built, id, {
        kind: "condition",
        node,
        conjunction: Option.none(),
        memberOf,
      });
    } else {
      const conjunction = MutableHashMap.get(draft.members, "conjunction");
      if (Option.isNone(conjunction)) {
        fail(`filter[${id}][group][conjunction]`, `Missing required group member "conjunction"`);
      } else if (!isConjunction(conjunction.value.value)) {
        fail(
          conjunction.value.key,
          `Unknown conjunction ${render(conjunction.value.value)}; expected AND, OR or NOT`,
          conjunction.value.value,
        );
      }
      MutableHashMap.set(built, id, { kind: "group", node: Option.none(), conjunction, memberOf });
    }
  });

  // Parents must be declared groups, and the parent chain must be acyclic.
  const parentOf = MutableHashMap.empty<string, string>();
  Array.forEach(built, ([id, node]) => {
    if (Option.isNone(node.memberOf)) return;
    const memberOf = node.memberOf.value;
    const target = Option.getOrUndefined(MutableHashMap.get(built, memberOf.value));
    if (target === undefined) {
      fail(
        memberOf.key,
        `memberOf names an unknown group ${render(memberOf.value)}`,
        memberOf.value,
      );
    } else if (target.kind !== "group") {
      fail(
        memberOf.key,
        `memberOf names ${render(memberOf.value)}, which is a condition, not a group`,
        memberOf.value,
      );
    } else {
      MutableHashMap.set(parentOf, id, memberOf.value);
    }
  });
  const cyclic = MutableHashSet.empty<string>();
  const parentOfId = (id: string): Option.Option<string> => MutableHashMap.get(parentOf, id);
  // Follows the parent chain from `id` until it runs out (`None`) or reaches a
  // node already in `seen`, which it returns.
  const follow = (
    id: Option.Option<string>,
    seen: MutableHashSet.MutableHashSet<string>,
  ): Option.Option<string> => {
    if (Option.isNone(id) || MutableHashSet.has(seen, id.value)) return id;
    MutableHashSet.add(seen, id.value);
    return follow(parentOfId(id.value), seen);
  };
  // The members of the cycle that `id` is on.
  const collect = (
    id: string,
    cycle: MutableHashSet.MutableHashSet<string>,
  ): MutableHashSet.MutableHashSet<string> => {
    if (MutableHashSet.has(cycle, id)) return cycle;
    MutableHashSet.add(cycle, id);
    return collect(defined(Option.getOrUndefined(MutableHashMap.get(parentOf, id))), cycle);
  };
  Array.forEach(Array.fromIterable(MutableHashMap.keys(parentOf)), (start) => {
    if (MutableHashSet.has(cyclic, start)) return;
    const current = follow(parentOfId(start), MutableHashSet.make(start));
    if (Option.isNone(current)) return;
    // `current` is on a cycle; report it at the first cycle member in input order.
    const cycle = collect(current.value, MutableHashSet.empty<string>());
    const first = Array.findFirst(built, ([id, node]) =>
      MutableHashSet.has(cycle, id) ? node.memberOf : Option.none(),
    );
    if (Option.isSome(first)) fail(first.value.key, "memberOf forms a cycle");
    Array.forEach(cycle, (id) => {
      MutableHashSet.add(cyclic, id);
    });
  });

  const invalid = failure();
  if (Option.isSome(invalid)) return invalid.value;

  // Assemble the tree from the leaves up.
  const children = MutableHashMap.empty<string, Array<string>>();
  Array.forEach(built, ([id, node]) => {
    if (Option.isNone(node.memberOf)) return;
    const parent = node.memberOf.value.value;
    let list = Option.getOrUndefined(MutableHashMap.get(children, parent));
    if (list === undefined) {
      list = [];
      MutableHashMap.set(children, parent, list);
    }
    list.push(id);
  });
  const build = (id: string): Node => {
    const node = defined(Option.getOrUndefined(MutableHashMap.get(built, id)));
    if (node.kind === "condition") return defined(Option.getOrUndefined(node.node));
    const members = Option.getOrElse(MutableHashMap.get(children, id), (): Array<string> => []).map(
      build,
    );
    const { key: conjunctionKey, value: conjunction } = defined(
      Option.getOrUndefined(node.conjunction),
    );
    if (conjunction === "NOT") {
      if (members.length !== 1) {
        fail(conjunctionKey, `A NOT group must have exactly one member, got ${members.length}`);
        return { _tag: "And", members: [] };
      }
      const only = members[0];
      if (only === undefined) return { _tag: "And", members: [] };
      return { _tag: "Not", member: only };
    }
    return { _tag: conjunction === "AND" ? "And" : "Or", members };
  };
  Array.forEach(built, ([id, node]) => {
    if (Option.isNone(node.memberOf)) roots.push(build(id));
  });
  const unbuilt = failure();
  if (Option.isSome(unbuilt)) return unbuilt.value;

  if (Array.isReadonlyArrayEmpty(roots))
    return Result.fail([{ message: "Expected at least one filter[...] key" }]);
  const first = roots[0];
  return Result.succeed(
    first !== undefined && roots.length === 1 ? first : { _tag: "And", members: roots },
  );
};

// ---------------------------------------------------------------------------
// Normal form and the node order (§3.2)
// ---------------------------------------------------------------------------

/** A node with its wire strings alongside, so ordering and encoding are pure. */
export type Prepared = PreparedCondition | PreparedGroup;

export interface PreparedCondition {
  readonly kind: "condition";
  readonly node: Node;
  readonly field: string;
  readonly op: string;
  /** The wire literals, unescaped, in normal-form order. */
  readonly values: Array.NonEmptyReadonlyArray<string>;
  /** The escaped wire value: one literal, or the joined list. */
  readonly value: string;
  /** How many list items the value carries (1 for a scalar). */
  readonly arity: number;
}

export interface PreparedGroup {
  readonly kind: "group";
  readonly node: Node;
  readonly conjunction: "AND" | "OR" | "NOT";
  readonly members: ReadonlyArray<Prepared>;
}

const SURROGATE = /[\uD800-\uDFFF]/;

/**
 * A value an invariant guarantees is present. An absent one is a defect in
 * this module, so reading it throws rather than letting `undefined` flow on.
 */
const defined = <A>(value: A): NonNullable<A> =>
  Option.getOrThrowWith(
    Option.fromNullishOr(value),
    () => new Cause.NoSuchElementError("An invariant guaranteed a value that is absent"),
  );

/** Code-point order on strings (`<` on strings is code-unit order). */
export const compareCodePoints = (left: string, right: string): number => {
  if (left === right) return 0;
  // Without a surrogate, code-unit order is code-point order.
  if (!SURROGATE.test(left) && !SURROGATE.test(right)) return left < right ? -1 : 1;
  const cpsA = Array.fromIterable(left);
  const cpsB = Array.fromIterable(right);
  return Option.getOrElse(
    Array.findFirst(cpsA, (cp, index) => {
      const other = cpsB[index];
      if (other === undefined || cp === other) return Option.none();
      return Option.some(defined(cp.codePointAt(0)) < defined(other.codePointAt(0)) ? -1 : 1);
    }),
    () => (cpsA.length > cpsB.length ? 1 : cpsA.length < cpsB.length ? -1 : 0),
  );
};

/** The total node order of §3.2. */
const compareNodes = (left: Prepared, right: Prepared): number => {
  if (left.kind !== right.kind) return left.kind === "condition" ? -1 : 1;
  if (left.kind === "condition" && right.kind === "condition") {
    return (
      compareCodePoints(left.field, right.field) ||
      compareCodePoints(left.op, right.op) ||
      compareCodePoints(left.value, right.value)
    );
  }
  if (left.kind === "group" && right.kind === "group") {
    const byConjunction = compareCodePoints(left.conjunction, right.conjunction);
    if (byConjunction !== 0) return byConjunction;
    return Option.getOrElse(
      Array.findFirst(left.members, (member, index) => {
        const other = right.members[index];
        if (other === undefined) return Option.none();
        const compareNodesValue = compareNodes(member, other);
        return compareNodesValue === 0 ? Option.none() : Option.some(compareNodesValue);
      }),
      () => left.members.length - right.members.length,
    );
  }
  return 0;
};

/**
 * The {@link Order.Order} of a numeric comparator (negative, zero or
 * positive), for `Array.sort`.
 */
export const orderOf = <A>(compare: (a: A, b: A) => number): Order.Order<A> =>
  Order.make((left, right) => {
    const compareValue = compare(left, right);
    return compareValue < 0 ? -1 : compareValue > 0 ? 1 : 0;
  });

const sortedUnique = <A>(items: ReadonlyArray<A>, compare: (a: A, b: A) => number): Array<A> => {
  const sorted = Array.sort(items, orderOf(compare));
  return sorted.filter(
    (item, index) => index === 0 || compare(sorted[index - 1] ?? item, item) !== 0,
  );
};

// A prepared condition over its unescaped wire literals.
const preparedCondition = (
  node: Node,
  field: string,
  op: string,
  values: Array.NonEmptyReadonlyArray<string>,
): Prepared => ({
  kind: "condition",
  node,
  field,
  op,
  values,
  value: values.map(escape).join(","),
  arity: values.length,
});

// A list of literals sorted by encoded wire string and deduplicated (§3.2).
const sortedLiterals = (
  node: { readonly _tag: string; readonly field: string },
  values: ReadonlyArray<Compare["value"]>,
  encode: (value: Compare["value"]) => string,
) => {
  const items = sortedUnique(
    values.map((value) => ({ wire: encode(value), value })),
    (left, right) => compareCodePoints(left.wire, right.wire),
  );
  if (!Array.isArrayNonEmpty(items))
    throw new InvalidFilter({ message: `A ${node._tag} node needs at least one value` });
  return {
    values: Array.map(items, (item) => item.value),
    wires: Array.map(items, (item) => item.wire),
  };
};

/**
 * Normalises a tree (§3.2), computing each node's wire strings on the way:
 * `In` / `NotIn` (and list `Custom`) values sorted by encoded string and
 * deduplicated, `And` / `Or` members sorted by the node order and
 * deduplicated. `check` asserts each condition's operator against its field's
 * declaration, so a tree the codec would reject on decode is rejected on
 * encode too; `isList` says which custom operators take a literal list.
 */
export const prepare = (
  node: Node,
  encode: LiteralEncoder,
  check: OperatorCheck = () => {},
  isList: ListCheck = () => false,
): Prepared =>
  Match.value(node).pipe(
    Match.tag("Compare", (node): Prepared => {
      check(node.field, node.op);
      return preparedCondition(node, node.field, node.op, [encode(node.field, node.value)]);
    }),
    Match.tag("In", "NotIn", (node): Prepared => {
      const op = Predicate.isTagged(node, "In") ? "in" : "nin";
      check(node.field, op);
      const { values, wires } = sortedLiterals(node, node.values, (value) =>
        encode(node.field, value),
      );
      return preparedCondition(
        { _tag: node._tag, field: node.field, values },
        node.field,
        op,
        wires,
      );
    }),
    Match.tag("Custom", (node): Prepared => {
      check(node.field, node.op);
      if (!isList(node.field, node.op))
        return preparedCondition(node, node.field, node.op, [
          encode(node.field, node.value, node.op),
        ]);
      if (!globalThis.Array.isArray(node.value)) {
        throw new InvalidFilter({
          message: `Operator ${render(node.op)} takes a list of literals, got ${render(node.value)}`,
        });
      }
      const { values, wires } = sortedLiterals(node, node.value, (value) =>
        encode(node.field, value, node.op),
      );
      return preparedCondition({ ...node, value: values }, node.field, node.op, wires);
    }),
    Match.tag("Text", (node): Prepared => {
      check(node.field, node.op);
      if (!Predicate.isString(node.value)) {
        throw new InvalidFilter({
          message: `A Text node's value must be a string, got ${render(node.value)}`,
        });
      }
      return preparedCondition(node, node.field, node.op, [node.value]);
    }),
    Match.tag("IsNull", (node): Prepared => {
      check(node.field, nullOperator);
      return preparedCondition(node, node.field, nullOperator, [node.negated ? "false" : "true"]);
    }),
    Match.tag("And", "Or", (node): Prepared => {
      const members = sortedUnique(
        node.members.map((member) => prepare(member, encode, check, isList)),
        compareNodes,
      );
      return {
        kind: "group",
        node: { _tag: node._tag, members: members.map((member) => member.node) },
        conjunction: Predicate.isTagged(node, "And") ? "AND" : "OR",
        members,
      };
    }),
    Match.tag("Not", (node): Prepared => {
      const member = prepare(node.member, encode, check, isList);
      return {
        kind: "group",
        node: { _tag: "Not", member: member.node },
        conjunction: "NOT",
        members: [member],
      };
    }),
    // An untyped caller can still hand over a node outside the union.
    Match.orElse((other: { readonly _tag?: unknown }): never => {
      throw new InvalidFilter({
        message: `Unknown filter node ${render(other._tag)}`,
      });
    }),
  );

/** The wire tree a dialect encodes: a prepared tree's wire strings alone. */
export const toWire = (node: Prepared): WireNode =>
  node.kind === "condition"
    ? { _tag: "Condition", field: node.field, operator: node.op, values: node.values }
    : { _tag: "Group", conjunction: node.conjunction, members: node.members.map(toWire) };

// ---------------------------------------------------------------------------
// Canonical encoding (§3.1, §3.3)
// ---------------------------------------------------------------------------

// A wire condition's escaped value: one literal, or the joined list.
const wireValue = (condition: WireCondition): string => condition.values.map(escape).join(",");

const shorthandPair = (condition: WireCondition): readonly [string, string] => {
  const value = wireValue(condition);
  if (condition.operator === "eq") return [`filter[${condition.field}]`, value];
  if (condition.operator === "in" && condition.values.length >= 2)
    return [`filter[${condition.field}]`, value];
  return [`filter[${condition.field}][${condition.operator}]`, value];
};

// The shorthand pairs of a wire tree, when shorthand decodes back to the
// same tree (§3.1); `None` otherwise.
const shorthand = (root: WireNode): Option.Option<ReadonlyArray<readonly [string, string]>> => {
  let conditions: ReadonlyArray<WireCondition>;
  if (Predicate.isTagged(root, "Condition")) {
    conditions = [root];
  } else if (root.conjunction === "AND" && root.members.length >= 2) {
    if (!root.members.every((member) => Predicate.isTagged(member, "Condition")))
      return Option.none();
    conditions = root.members;
  } else {
    return Option.none();
  }
  const pairs = conditions.map(shorthandPair);
  // A key names one condition; two conditions on the same key (the same field
  // and operator, or a bare `eq` next to a bare `in`) need the group form.
  if (Array.dedupe(pairs.map(([key]) => key)).length !== pairs.length) return Option.none();
  return Option.some(
    Array.sort(
      pairs,
      orderOf<(typeof pairs)[number]>(([left], [right]) => compareCodePoints(left, right)),
    ),
  );
};

/**
 * The bracket dialect's encoder: the canonical flat pairs of a normal-form
 * wire tree, in canonical order — the shorthand when it round-trips, the group
 * form with pre-order ids otherwise.
 */
const encodeBracket = (root: WireNode): Record<string, string> => {
  const pairs: Array<readonly [string, string]> = [];
  const short = shorthand(root);
  if (Option.isSome(short)) {
    pairs.push(...short.value);
  } else {
    let groups = 0;
    let conditions = 0;
    // `parent` is the enclosing group's id; the root has none. A group wraps
    // its own id once, for all its members, so the walk allocates per group
    // (as the id itself does), not per member.
    const visit = (node: WireNode, parent: Option.Option<string>): void => {
      if (Predicate.isTagged(node, "Group")) {
        const id = `g${groups++}`;
        pairs.push([`filter[${id}][group][conjunction]`, node.conjunction]);
        if (Option.isSome(parent)) pairs.push([`filter[${id}][group][memberOf]`, parent.value]);
        const self = Option.some(id);
        Array.forEach(node.members, (member) => {
          visit(member, self);
        });
      } else {
        const id = `c${conditions++}`;
        pairs.push([`filter[${id}][condition][path]`, node.field]);
        pairs.push([`filter[${id}][condition][operator]`, node.operator]);
        pairs.push([`filter[${id}][condition][value]`, wireValue(node)]);
        if (Option.isSome(parent)) pairs.push([`filter[${id}][condition][memberOf]`, parent.value]);
      }
    };
    visit(root, Option.none());
  }
  return Record.fromEntries(pairs);
};

// ---------------------------------------------------------------------------
// Dialects
// ---------------------------------------------------------------------------

/** The `Filter.Dialect` brand. */
export const DialectTypeId = "~@thomasfosterau/effect-jsonapi/Filter/Dialect";

/** Builds a dialect from its codec halves. */
export const dialectFrom = (definition: Omit<Dialect, typeof DialectTypeId>): Dialect => ({
  [DialectTypeId]: DialectTypeId,
  ...definition,
});

/** The bracket grammar of the filter profile, the default dialect. */
export const bracket: Dialect = dialectFrom({
  name: "bracket",
  decode: decodeBracket,
  encode: encodeBracket,
});

/**
 * `node` with every condition's field renamed by `rename`: the wire names a
 * resource's `memberNames` gives its fields, or back to their keys.
 */
export const renameFields = (node: Node, rename: (field: string) => string): Node =>
  Match.value(node).pipe(
    Match.tag("And", "Or", (group): Node => ({
      ...group,
      members: group.members.map((member) => renameFields(member, rename)),
    })),
    Match.tag("Not", (not): Node => ({ ...not, member: renameFields(not.member, rename) })),
    Match.orElse((condition): Node => ({ ...condition, field: rename(condition.field) })),
  );
