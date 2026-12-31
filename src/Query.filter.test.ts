import * as Record from "effect/Record";
import * as DateTime from "effect/DateTime";
import { assert, describe, expect, expectTypeOf, it, onTestFinished } from "vite-plus/test";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Match from "effect/Match";
import * as Order from "effect/Order";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";
import * as SchemaIssue from "effect/SchemaIssue";
import * as Types from "effect/Types";
import { HttpRouter } from "effect/http";
import { HttpApi, HttpApiBuilder, OpenApi } from "effect/http-api";
import * as ApiError from "./ApiError.js";
import * as Endpoint from "./Endpoint.js";
import * as Filter from "./Filter.js";
import * as Group from "./Group.js";
import { literalEncoder, operatorCheck } from "./internal/filter.js";
import * as Middleware from "./Middleware.js";
import * as Query from "./Query.js";
import { layerPlatform } from "./Registry.js";
import * as Relationship from "./Relationship.js";
import { attribute, filterable, make as Resource, readOnlyAttribute } from "./Resource.js";
import type { FilterableKeys } from "./Resource.js";
import { definedMember } from "./internal/members.js";
import { parse } from "./internal/json.js";

// An endpoint holds its schemas as `Schema.Top`; `Schema.decodeSync` fails at
// runtime on one that needs services, so a schema is all there is to check.
const isCodec = (schema: unknown): schema is Schema.Codec<unknown, unknown> =>
  Schema.isSchema(schema);

const at = (input: string | number): Date => DateTime.toDateUtc(DateTime.makeUnsafe(input));

// ---------------------------------------------------------------------------
// Fixture: every literal kind the grammar types, plus a filterable relationship
// ---------------------------------------------------------------------------

const Person = Resource("people", { attributes: { name: Schema.NonEmptyString } });

const Article = Resource("articles", {
  attributes: {
    status: attribute(Schema.Literals(["open", "done", "archived"]), { filter: true }),
    age: attribute(Schema.Finite, { filter: true }),
    priority: attribute(Schema.Int, { filter: ["eq", "in", "nin"] }),
    title: attribute(Schema.String, { filter: ["eq", "ne", "in", "nin"] }),
    deletedAt: attribute(Schema.NullOr(Schema.DateFromString), {
      filter: ["isnull", "gte", "lte"],
    }),
    createdAt: readOnlyAttribute(Schema.DateFromString, { filter: ["eq", "gte", "lte"] }),
    flag: attribute(Schema.Boolean, { filter: ["eq"] }),
    limit: attribute(Schema.Finite, { filter: ["eq"] }),
    body: Schema.String, // not filterable
  },
  relationships: {
    author: Relationship.one(() => Person, { filter: true }),
    editor: Relationship.optional(() => Person),
    comments: Relationship.many(() => Person),
  },
});

// Field names a plain-object lookup would find on `Object.prototype`: each
// must read as undeclared, as `Resource.filterable` is a plain object.
const inherited = ["constructor", "__proto__", "toString", "hasOwnProperty", "valueOf"] as const;

const fields = filterable(Article);
const codec = Query.Filter(Article);
type Ast = typeof codec.Type;
// A generated tree is an `Ast` when it holds only this resource's fields.
const isAst = Schema.is(Schema.toType(codec));
const isCompareOperator = Schema.is(Schema.Literals(["eq", "ne", "lt", "lte", "gt", "gte"]));
const decode = (record: Record.ReadonlyRecord<string, unknown>): Ast =>
  Schema.decodeUnknownSync(codec)(record);
const encode = (ast: Ast): Record<string, string> => Schema.encodeSync(codec)(ast);
const canonical = (
  record: Record.ReadonlyRecord<string, unknown>,
): ReadonlyArray<readonly [string, string]> => Record.toEntries(encode(decode(record)));

// The first segment of a Standard Schema issue path, as text: a segment is a
// property key or a `{ key }` object.
const firstKey = (path?: ReadonlyArray<PropertyKey | { readonly key: PropertyKey }>): string => {
  const segment = path?.[0];
  return String(Predicate.isObject(segment) ? segment.key : segment);
};

// The offending keys of a failed decode, in order, with their messages.
const failures = (
  record: Record.ReadonlyRecord<string, unknown>,
): ReadonlyArray<{ readonly key: string; readonly message: string }> => {
  const result = Schema.decodeUnknownResult(codec)(record);
  assert(Result.isFailure(result), "expected the decode to fail");
  return SchemaIssue.makeFormatterStandardSchemaV1()(result.failure.issue).issues.map((issue) => ({
    key: firstKey(issue.path),
    message: issue.message,
  }));
};

const eq = Filter.eq;
const gt = Filter.gt;
const lte = Filter.lte;

// The query-string spelling of a pair list, for reading the design's examples
// side by side with the assertions.
const url = (pairs: ReadonlyArray<readonly [string, string]>): string =>
  pairs.map(([key, value]) => `${key}=${value}`).join("&");

// ---------------------------------------------------------------------------
// §3.4 worked examples
// ---------------------------------------------------------------------------

describe("Query.Filter: the design's worked examples (§3.4)", () => {
  const examples: ReadonlyArray<readonly [string, string, Ast]> = [
    ["filter[status]", "open", eq("status", "open")],
    ["filter[status][ne]", "done", Filter.ne("status", "done")],
    ["filter[age][lt]", "18", Filter.lt("age", 18)],
    ["filter[age][lte]", "18", lte("age", 18)],
    ["filter[age][gt]", "18", gt("age", 18)],
    ["filter[age][gte]", "18", Filter.gte("age", 18)],
    ["filter[priority]", "1,2", Filter.isIn("priority", [1, 2])],
    ["filter[priority][in]", "1", Filter.isIn("priority", [1])],
    ["filter[status][nin]", "archived,done", Filter.notIn("status", ["archived", "done"])],
    ["filter[deletedAt][isnull]", "true", Filter.isNull("deletedAt")],
    ["filter[deletedAt][isnull]", "false", Filter.isNull("deletedAt", true)],
    ["filter[title]", "Hello\\, world", eq("title", "Hello, world")],
  ];

  Array.forEach(examples, ([key, value, ast]) => {
    it(`${key}=${value} decodes and re-encodes canonically`, () => {
      expect(decode({ [key]: value })).toEqual(ast);
      expect(encode(ast)).toEqual({ [key]: value });
      expect(canonical({ [key]: value })).toEqual([[key, value]]);
    });
  });

  it("decodes the two-condition filter written three ways to one tree and one canonical string", () => {
    const tree = Filter.and(gt("age", 18), eq("status", "open"));
    const spellings = [
      { "filter[status]": "open", "filter[age][gt]": "18" },
      { "filter[age][gt]": "18", "filter[status]": "open" },
      {
        "filter[c1][condition][path]": "status",
        "filter[c1][condition][operator]": "eq",
        "filter[c1][condition][value]": "open",
        "filter[x][condition][path]": "age",
        "filter[x][condition][operator]": "gt",
        "filter[x][condition][value]": "18",
      },
    ];
    Array.forEach(spellings, (spelling) => {
      expect(decode(spelling)).toEqual(tree);
      expect(url(canonical(spelling))).toBe("filter[age][gt]=18&filter[status]=open");
    });
  });

  it("decodes and canonicalises the nested OR of two ANDs byte for byte", () => {
    const input = {
      "filter[or][group][conjunction]": "OR",
      "filter[a][group][conjunction]": "AND",
      "filter[a][group][memberOf]": "or",
      "filter[a1][condition][path]": "status",
      "filter[a1][condition][operator]": "eq",
      "filter[a1][condition][value]": "open",
      "filter[a1][condition][memberOf]": "a",
      "filter[a2][condition][path]": "age",
      "filter[a2][condition][operator]": "gt",
      "filter[a2][condition][value]": "18",
      "filter[a2][condition][memberOf]": "a",
      "filter[b][group][conjunction]": "AND",
      "filter[b][group][memberOf]": "or",
      "filter[b1][condition][path]": "status",
      "filter[b1][condition][operator]": "eq",
      "filter[b1][condition][value]": "done",
      "filter[b1][condition][memberOf]": "b",
      "filter[b2][condition][path]": "age",
      "filter[b2][condition][operator]": "lte",
      "filter[b2][condition][value]": "18",
      "filter[b2][condition][memberOf]": "b",
    };
    const tree = Filter.or(
      Filter.and(gt("age", 18), eq("status", "open")),
      Filter.and(lte("age", 18), eq("status", "done")),
    );
    expect(decode(input)).toEqual(tree);
    const expected: ReadonlyArray<readonly [string, string]> = [
      ["filter[g0][group][conjunction]", "OR"],
      ["filter[g1][group][conjunction]", "AND"],
      ["filter[g1][group][memberOf]", "g0"],
      ["filter[c0][condition][path]", "age"],
      ["filter[c0][condition][operator]", "gt"],
      ["filter[c0][condition][value]", "18"],
      ["filter[c0][condition][memberOf]", "g1"],
      ["filter[c1][condition][path]", "status"],
      ["filter[c1][condition][operator]", "eq"],
      ["filter[c1][condition][value]", "open"],
      ["filter[c1][condition][memberOf]", "g1"],
      ["filter[g2][group][conjunction]", "AND"],
      ["filter[g2][group][memberOf]", "g0"],
      ["filter[c2][condition][path]", "age"],
      ["filter[c2][condition][operator]", "lte"],
      ["filter[c2][condition][value]", "18"],
      ["filter[c2][condition][memberOf]", "g2"],
      ["filter[c3][condition][path]", "status"],
      ["filter[c3][condition][operator]", "eq"],
      ["filter[c3][condition][value]", "done"],
      ["filter[c3][condition][memberOf]", "g2"],
    ];
    expect(canonical(input)).toEqual(expected);
    // ids are a function of the tree: a hand-built tree in any member order encodes the same
    expect(
      Record.toEntries(
        encode(
          Filter.or(
            Filter.and(eq("status", "done"), lte("age", 18)),
            Filter.and(eq("status", "open"), gt("age", 18)),
          ),
        ),
      ),
    ).toEqual(expected);
    // and the canonical string decodes to the same tree
    expect(decode(Record.fromEntries(expected))).toEqual(tree);
  });

  it("encodes NOT (status = open) in the group form", () => {
    const pairs = Record.toEntries(encode(Filter.not(eq("status", "open"))));
    expect(pairs).toEqual([
      ["filter[g0][group][conjunction]", "NOT"],
      ["filter[c0][condition][path]", "status"],
      ["filter[c0][condition][operator]", "eq"],
      ["filter[c0][condition][value]", "open"],
      ["filter[c0][condition][memberOf]", "g0"],
    ]);
    expect(decode(Record.fromEntries(pairs))).toEqual(Filter.not(eq("status", "open")));
  });
});

// ---------------------------------------------------------------------------
// Shorthand (§2.2), literals (§2.3) and the encoder's choice of form (§3.1)
// ---------------------------------------------------------------------------

describe("Query.Filter: shorthand and literals", () => {
  it("keeps `filter[f]=v` as eq and `filter[f]=a,b` as in (unchanged for today's consumers)", () => {
    expect(decode({ "filter[status]": "open" })).toEqual(eq("status", "open"));
    expect(decode({ "filter[priority]": "1,2" })).toEqual(Filter.isIn("priority", [1, 2]));
    // a relationship field, valued by the related id (branded)
    const author = decode({ "filter[author]": "9" });
    expect(author).toEqual(eq("author", "9"));
    expect(decode({ "filter[author]": "9,10" })).toEqual(
      Filter.isIn("author", [Person.Id.make("10"), Person.Id.make("9")]),
    );
  });

  it("accepts the explicit eq spelling and canonicalises it bare", () => {
    expect(decode({ "filter[status][eq]": "open" })).toEqual(eq("status", "open"));
    expect(canonical({ "filter[status][eq]": "open" })).toEqual([["filter[status]", "open"]]);
  });

  it("types every literal through the attribute schema", () => {
    expect(decode({ "filter[age][gt]": "1.5" })).toEqual(gt("age", 1.5));
    expect(decode({ "filter[flag]": "true" })).toEqual(eq("flag", true));
    const when = decode({ "filter[createdAt][gte]": "2026-01-01T00:00:00.000Z" });
    expect(when).toEqual(Filter.gte("createdAt", at("2026-01-01T00:00:00.000Z")));
    // NullOr is stripped: the literal is the Date, never null
    expect(decode({ "filter[deletedAt][gte]": "2026-01-01T00:00:00.000Z" })).toEqual(
      Filter.gte("deletedAt", at("2026-01-01T00:00:00.000Z")),
    );
    expect(decode({ "filter[status]": "done" })).toEqual(eq("status", "done"));
  });

  it("re-encodes literals through the attribute schema (canonical values)", () => {
    expect(canonical({ "filter[limit]": "010" })).toEqual([["filter[limit]", "10"]]);
    expect(canonical({ "filter[createdAt]": "2026-01-01T00:00:00Z" })).toEqual([
      ["filter[createdAt]", "2026-01-01T00:00:00.000Z"],
    ]);
    expect(canonical({ "filter[age][gt]": "+1e1" })).toEqual([["filter[age][gt]", "10"]]);
  });

  it("applies the escape grammar: \\, and \\\\ only", () => {
    expect(decode({ "filter[title]": "a\\\\b" })).toEqual(eq("title", "a\\b"));
    expect(decode({ "filter[title]": "a\\,b,c" })).toEqual(Filter.isIn("title", ["a,b", "c"]));
    expect(decode({ "filter[title][in]": "x\\,y" })).toEqual(Filter.isIn("title", ["x,y"]));
    expect(encode(eq("title", "a,b\\c"))).toEqual({ "filter[title]": "a\\,b\\\\c" });
    expect(encode(Filter.isIn("title", ["b,", "a"]))).toEqual({ "filter[title]": "a,b\\," });
    expect(failures({ "filter[title]": "bad\\x" })).toEqual([
      {
        key: "filter[title]",
        message: "Malformed literal: unknown escape \\x; only \\, and \\\\ are escapes",
      },
    ]);
    expect(failures({ "filter[title]": "trailing\\" })[0]?.message).toMatch(/trailing backslash/);
  });

  it("rejects an unescaped comma in a scalar position", () => {
    expect(failures({ "filter[title][ne]": "a,b" })).toEqual([
      {
        key: "filter[title][ne]",
        message:
          "Malformed literal: an unescaped comma in a scalar position (write \\, for a comma)",
      },
    ]);
    expect(failures({ "filter[age][gt]": "1,2" })[0]?.key).toBe("filter[age][gt]");
  });

  it("treats the empty string as a literal", () => {
    expect(decode({ "filter[title]": "" })).toEqual(eq("title", ""));
    expect(encode(eq("title", ""))).toEqual({ "filter[title]": "" });
    // …which the number literal codec then rejects
    expect(failures({ "filter[age]": "" })[0]).toMatchObject({ key: "filter[age]" });
    // and a list with an empty item is a list
    expect(decode({ "filter[title]": "a," })).toEqual(Filter.isIn("title", ["", "a"]));
  });

  it("rejects an isnull value other than true / false", () => {
    expect(failures({ "filter[deletedAt][isnull]": "yes" })).toEqual([
      { key: "filter[deletedAt][isnull]", message: 'Expected true or false for isnull, got "yes"' },
    ]);
  });

  it("chooses shorthand only when it decodes back to the same tree (§3.1)", () => {
    // single-value In is written [in], so it does not come back as eq
    expect(encode(Filter.isIn("priority", [1]))).toEqual({ "filter[priority][in]": "1" });
    // And with one member is a different tree from the member alone
    expect(Record.keys(encode(Filter.and(eq("status", "open"))))).toEqual([
      "filter[g0][group][conjunction]",
      "filter[c0][condition][path]",
      "filter[c0][condition][operator]",
      "filter[c0][condition][value]",
      "filter[c0][condition][memberOf]",
    ]);
    expect(decode(encode(Filter.and(eq("status", "open"))))).toEqual(
      Filter.and(eq("status", "open")),
    );
    // a repeated (field, operator) pair needs the group form
    const repeated = Filter.and(gt("age", 18), gt("age", 20));
    expect(Record.keys(encode(repeated))[0]).toBe("filter[g0][group][conjunction]");
    expect(decode(encode(repeated))).toEqual(repeated);
    // a bare eq and a bare in on the same field would share a key
    const shared = Filter.and(eq("title", "a"), Filter.isIn("title", ["a", "b"]));
    expect(Record.keys(encode(shared))[0]).toBe("filter[g0][group][conjunction]");
    expect(decode(encode(shared))).toEqual(shared);
    // empty groups are representable, in the group form
    expect(encode(Filter.and())).toEqual({ "filter[g0][group][conjunction]": "AND" });
    expect(encode(Filter.or())).toEqual({ "filter[g0][group][conjunction]": "OR" });
    expect(decode({ "filter[g][group][conjunction]": "OR" })).toEqual(Filter.or());
    // any Or or Not, or a nested group, is the group form
    expect(Record.keys(encode(Filter.or(eq("status", "open"), eq("status", "done"))))[0]).toBe(
      "filter[g0][group][conjunction]",
    );
    expect(Record.keys(encode(Filter.and(eq("status", "open"), Filter.and())))[0]).toBe(
      "filter[g0][group][conjunction]",
    );
  });

  it("sorts shorthand pairs by key, code-point order (§3.3)", () => {
    expect(
      Record.keys(
        encode(
          Filter.and(eq("status", "open"), Filter.isNull("deletedAt"), gt("age", 1), lte("age", 9)),
        ),
      ),
    ).toEqual([
      "filter[age][gt]",
      "filter[age][lte]",
      "filter[deletedAt][isnull]",
      "filter[status]",
    ]);
  });
});

// ---------------------------------------------------------------------------
// Normal form (§3.2)
// ---------------------------------------------------------------------------

describe("Query.Filter: normal form", () => {
  it("sorts and deduplicates In / NotIn values by encoded string", () => {
    expect(decode({ "filter[priority]": "3,1,3,10,2" })).toEqual(
      Filter.isIn("priority", [1, 10, 2, 3]),
    );
    expect(canonical({ "filter[status][nin]": "open,done,open" })).toEqual([
      ["filter[status][nin]", "done,open"],
    ]);
    expect(Filter.normalise(Filter.isIn("priority", [3, 1, 3]), fields)).toEqual(
      Filter.isIn("priority", [1, 3]),
    );
  });

  it("sorts And / Or members by the node order and deduplicates them", () => {
    // conditions before groups; conditions by field, operator, value; groups by conjunction then members
    const tree = Filter.or(
      Filter.not(eq("status", "open")),
      Filter.and(),
      Filter.or(),
      eq("status", "open"),
      gt("age", 2),
      gt("age", 1),
      eq("age", 5),
      eq("status", "open"),
    );
    expect(Filter.normalise(tree, fields)).toEqual(
      Filter.or(
        eq("age", 5),
        gt("age", 1),
        gt("age", 2),
        eq("status", "open"),
        Filter.and(),
        Filter.not(eq("status", "open")),
        Filter.or(),
      ),
    );
    // `filter[f]=v` and `filter[f][eq]=v` are two keys that decode to one member
    expect(decode({ "filter[status]": "open", "filter[status][eq]": "open" })).toEqual(
      Filter.and(eq("status", "open")),
    );
  });

  it("orders groups by their members pairwise, a shorter list first on a tie", () => {
    const short = Filter.and(gt("age", 1));
    const long = Filter.and(gt("age", 1), gt("age", 2));
    expect(Filter.normalise(Filter.or(long, short), fields)).toEqual(Filter.or(short, long));
    expect(
      Filter.normalise(Filter.or(Filter.and(gt("age", 2)), Filter.and(gt("age", 1))), fields),
    ).toEqual(Filter.or(Filter.and(gt("age", 1)), Filter.and(gt("age", 2))));
  });

  it("compares strings by code point, not code unit", () => {
    // U+FF01 (one code unit, 0xFF01) sorts before U+1F600 (code units 0xD83D 0xDE00) by code point,
    // after it by code unit
    expect(decode({ "filter[title][in]": "\u{1F600},！" })).toEqual(
      Filter.isIn("title", ["！", "\u{1F600}"]),
    );
    expect(Array.sort(["\u{1F600}", "！"], Order.String)).toEqual(["\u{1F600}", "！"]);
  });

  it("decode returns normal form, and encode normalises a hand-built tree", () => {
    const messy = Filter.and(
      eq("status", "open"),
      Filter.isIn("age", [2, 1, 2]),
      eq("status", "open"),
    );
    expect(encode(messy)).toEqual({ "filter[age]": "1,2", "filter[status]": "open" });
    expect(decode(encode(messy))).toEqual(Filter.normalise(messy, fields));
  });
});

// ---------------------------------------------------------------------------
// §6 semantics: the rules the codec itself enforces
//
// The evaluation rules (the truth tables) are not behaviour this package has —
// they are checked for coherence in `Filter.semantics.test.ts` and against a
// server by the conformance kit. What the codec is answerable for is the shape
// of a literal: that NULL never becomes one, that each field's literals live in
// the JSON domain §6.2 compares them in, and that a bad literal is a 400 rather
// than a filter that silently matches nothing.
// ---------------------------------------------------------------------------

describe("Query.Filter: §6 semantics — the literal rules the codec enforces", () => {
  it('F-NULL-2: `null` in a literal position is the string "null", or a 400 — never NULL', () => {
    // a string-typed field: an ordinary literal, four characters long
    expect(decode({ "filter[title]": "null" })).toEqual(eq("title", "null"));
    // a number- or boolean-typed field: a 400 naming the key, not a no-match
    expect(failures({ "filter[age]": "null" })).toEqual([
      {
        key: "filter[age]",
        message:
          'Invalid literal "null" for field "age": Expected a number filter literal, got "null"',
      },
    ]);
    expect(failures({ "filter[flag]": "null" })[0]?.key).toBe("filter[flag]");
  });

  it("F-NULL-1: a null literal has no wire spelling and does not encode", () => {
    // there is no list item that decodes to NULL either — "null" stays a string
    expect(decode({ "filter[title][in]": "a,null" })).toEqual(Filter.isIn("title", ["a", "null"]));
    // and a hand-built tree holding one is not encodable, with a pointer at isnull
    const hint = (field: string) =>
      `NULL is not a filter literal for field "${field}" (use the isnull operator)`;
    // @ts-expect-error: a deliberately ill-typed literal — the case under test is a tree built around the types, which the runtime must still refuse.
    const NULL: never = null;
    expect(() => encode(eq("title", NULL))).toThrow(hint("title"));
    // (`gte`: `eq` is not declared on deletedAt, which would fail for that instead)
    expect(() => encode(Filter.gte("deletedAt", NULL))).toThrow(hint("deletedAt"));
    expect(() => encode(Filter.isIn("title", ["a", NULL]))).toThrow(hint("title"));
  });

  it("F-NULL-1: an explicit literal codec that decodes a wire string to null is a 400", () => {
    // a codec that spells NULL as "none" — legal as a codec, but it would put a
    // NULL in a literal position, which no tree may hold
    const NoneAsNull = Schema.String.pipe(
      Schema.decodeTo(Schema.NullOr(Schema.String), {
        decode: SchemaGetter.transform((text: string) => (text === "none" ? null : text)),
        encode: SchemaGetter.transform((value) => value ?? "none"),
      }),
    );
    expect(Schema.decodeSync(NoneAsNull)("none")).toBeNull();
    const Legacy = Resource("legacy", {
      attributes: {
        code: attribute(Schema.NullOr(Schema.String), {
          filter: ["eq", "in"],
          filterLiteral: NoneAsNull,
        }),
      },
    });
    const legacy = Schema.decodeUnknownSync(Query.Filter(Legacy));
    const hint = 'NULL is not a filter literal for field "code" (use the isnull operator)';
    // refused on decode, scalar or list item, rather than read as Compare(eq, code, null)
    expect(() => legacy({ "filter[code]": "none" })).toThrow(hint);
    expect(() => legacy({ "filter[code][in]": "a,none" })).toThrow(hint);
    // every other literal still decodes through the codec
    expect(legacy({ "filter[code]": "a" })).toEqual(eq("code", "a"));
  });

  it("F-ORD-1: every field's literals are a JSON scalar of the domain §6.2 compares in", () => {
    // string domain: the literal union and the relationship id
    expect(Schema.encodeUnknownSync(fields.status.literal)("open")).toBe("open");
    expect(Schema.encodeUnknownSync(fields.author.literal)("9")).toBe("9");
    // number domain
    expect(Schema.encodeUnknownSync(fields.age.literal)(1.5)).toBe("1.5");
    // boolean domain
    expect(Schema.encodeUnknownSync(fields.flag.literal)(true)).toBe("true");
    // F-ORD-3: a Date's JSON form is fixed-width ISO-8601 UTC, so text order is instant order
    const encoded = Schema.encodeUnknownSync(fields.createdAt.literal)(
      at("2026-01-01T00:00:00.000Z"),
    );
    expect(encoded).toBe("2026-01-01T00:00:00.000Z");
    expect(encoded).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  });

  it("F-COERCE-4: one spelling per value, so equal filters share a canonical string", () => {
    Array.forEach(["010", "+1e1", "10.0", "1.0e1"], (spelling) => {
      expect(canonical({ "filter[age]": spelling })).toEqual([["filter[age]", "10"]]);
    });
    expect(canonical({ "filter[age]": "-0" })).toEqual([["filter[age]", "0"]]);
    // a date literal canonicalises to its full ISO-8601 UTC form
    expect(canonical({ "filter[deletedAt][gte]": "2026-01-01" })).toEqual([
      ["filter[deletedAt][gte]", "2026-01-01T00:00:00.000Z"],
    ]);
  });

  it("F-ISNULL-4: isnull is legal on a field that can never be NULL", () => {
    // `status` is a non-nullable literal union declared with the whole core
    expect(decode({ "filter[status][isnull]": "true" })).toEqual(Filter.isNull("status"));
    expect(decode({ "filter[status][isnull]": "false" })).toEqual(Filter.isNull("status", true));
  });

  it("F-ERR-1 / F-ERR-3: filterability is a property of the definition, and absent is not And([])", () => {
    // decided from the declaration alone, before any resource is looked at
    expect(failures({ "filter[body]": "x" })[0]?.message).toBe('Unknown filter field "body"');
    // an absent filter is no constraint; the codec never synthesises a node for it
    expect(Schema.decodeResult(codec)({})._tag).toBe("Failure");
    // And([]) is representable, and is a different thing entirely
    expect(decode({ "filter[g][group][conjunction]": "AND" })).toEqual({
      _tag: "And",
      members: [],
    });
  });
});

// ---------------------------------------------------------------------------
// Rejections (§2, §2.4, §7): one issue per offending key
// ---------------------------------------------------------------------------

describe("Query.Filter: rejections name the offending key", () => {
  it("rejects an unknown field", () => {
    expect(failures({ "filter[body]": "x" })).toEqual([
      { key: "filter[body]", message: 'Unknown filter field "body"' },
    ]);
    expect(failures({ "filter[editor]": "1" })[0]?.key).toBe("filter[editor]");
    expect(failures({ "filter[nope][gt]": "1" })).toEqual([
      { key: "filter[nope][gt]", message: 'Unknown filter field "nope"' },
    ]);
  });

  it("rejects an operator outside the closed core, and one the field does not declare", () => {
    expect(failures({ "filter[title][like]": "x" })).toEqual([
      {
        key: "filter[title][like]",
        message:
          'Unknown filter operator "like"; expected one of eq, ne, lt, lte, gt, gte, in, nin, isnull, contains, startsWith, endsWith',
      },
    ]);
    expect(failures({ "filter[title][gt]": "x" })).toEqual([
      {
        key: "filter[title][gt]",
        message:
          'Operator "gt" is not declared on field "title"; declared operators are eq, ne, in, nin',
      },
    ]);
    // the bare list spelling is `in`, which must be declared too
    expect(failures({ "filter[flag]": "true,false" })[0]?.message).toMatch(
      /Operator "in" is not declared/,
    );
  });

  it("rejects a literal the attribute schema refuses", () => {
    expect(failures({ "filter[age][gt]": "abc" })).toEqual([
      {
        key: "filter[age][gt]",
        message:
          'Invalid literal "abc" for field "age": Expected a number filter literal, got "abc"',
      },
    ]);
    expect(failures({ "filter[status]": "bogus" })[0]).toMatchObject({ key: "filter[status]" });
    expect(failures({ "filter[priority]": "1,1.5" })[0]?.message).toMatch(/Invalid literal "1.5"/);
    expect(failures({ "filter[flag]": "1" })[0]?.key).toBe("filter[flag]");
  });

  it("accepts a repeated key at a list-valued position, decoding like the comma form", () => {
    // shorthand field key
    expect(decode({ "filter[status]": ["open", "done"] })).toEqual(
      decode({ "filter[status]": "open,done" }),
    );
    // field + explicit operator
    expect(decode({ "filter[priority][in]": ["1", "2"] })).toEqual(
      decode({ "filter[priority][in]": "1,2" }),
    );
    // a group form condition's `value` member
    expect(
      decode({
        "filter[c][condition][path]": "priority",
        "filter[c][condition][operator]": "in",
        "filter[c][condition][value]": ["1", "2"],
      }),
    ).toEqual(decode({ "filter[priority][in]": "1,2" }));
  });

  it("round-trips a repeated key through encode to the canonical comma form", () => {
    expect(encode(decode({ "filter[priority]": ["1", "2"] }))).toEqual({
      "filter[priority]": "1,2",
    });
  });

  it("rejects a repeated key where no list operator is declared, the same as the comma form", () => {
    expect(failures({ "filter[flag]": ["true", "false"] })).toEqual(
      failures({ "filter[flag]": "true,false" }),
    );
    expect(failures({ "filter[flag]": ["true", "false"] })[0]?.message).toMatch(
      /Operator "in" is not declared/,
    );
  });

  it("rejects a repeated key at a scalar-only position (a condition's path, not its value)", () => {
    expect(
      failures({
        "filter[c][condition][path]": ["age", "status"],
        "filter[c][condition][operator]": "eq",
        "filter[c][condition][value]": "1",
      }),
    ).toEqual([
      {
        key: "filter[c][condition][path]",
        message: 'Repeated filter key "filter[c][condition][path]"; a filter key may appear once',
      },
    ]);
  });

  it("rejects malformed keys", () => {
    Array.forEach(
      [
        "filter[a][b][c]",
        "filter[a][b][c][d]",
        "filter[a][group][conjunction][x]",
        "filter[",
        "filter",
      ],
      (key) => {
        const [failure] = failures({ [key]: "x" });
        expect(failure?.key).toBe(key);
        expect(failure?.message).toMatch(/^Malformed filter key/);
      },
    );
  });

  it("reports one issue per offending key, in key order", () => {
    expect(
      failures({ "filter[body]": "x", "filter[age][gt]": "abc", "filter[status]": "open" }).map(
        (failure) => failure.key,
      ),
    ).toEqual(["filter[body]", "filter[age][gt]"]);
  });

  it("rejects on encode what it would reject on decode: an unknown field or undeclared operator", () => {
    const encoded = (ast: Filter.Node) => Schema.encodeUnknownResult(codec)(ast);
    // `title` declares eq ne in nin; `flag` declares eq only; `deletedAt` declares isnull gte lte
    Array.forEach(
      [
        [Filter.lt("title", "x"), /Operator "lt" is not declared on field "title"/],
        [Filter.isIn("flag", [true]), /Operator "in" is not declared on field "flag"/],
        [Filter.notIn("flag", [true]), /Operator "nin" is not declared on field "flag"/],
        [Filter.isNull("title"), /Operator "isnull" is not declared on field "title"/],
        [
          Filter.and(eq("status", "open"), Filter.not(gt("title", "x"))),
          /Operator "gt" is not declared/,
        ],
        [eq("body", "x"), /Unknown filter field "body"/],
      ] as const,
      ([tree, message]) => {
        const result = encoded(tree);
        assert(Result.isFailure(result));
        expect(result.failure.message).toMatch(message);
      },
    );
    // …so a URL the codec emits always decodes back
    expect(decode(encode(Filter.isNull("deletedAt", true)))).toEqual(
      Filter.isNull("deletedAt", true),
    );
  });

  it.each(inherited)(
    "rejects a field named %s, an Object.prototype member, in every spelling",
    (name) => {
      const message = `Unknown filter field "${name}"`;
      expect(failures({ [`filter[${name}]`]: "x" })).toEqual([{ key: `filter[${name}]`, message }]);
      expect(failures({ [`filter[${name}][eq]`]: "x" })).toEqual([
        { key: `filter[${name}][eq]`, message },
      ]);
      expect(
        failures({
          "filter[c][condition][path]": name,
          "filter[c][condition][operator]": "eq",
          "filter[c][condition][value]": "x",
        }),
      ).toEqual([{ key: "filter[c][condition][path]", message }]);
    },
  );

  it.each(inherited)("refuses on encode a field named %s, an Object.prototype member", (name) => {
    const message = `Unknown filter field "${name}"`;
    const invalid = expect.objectContaining({ _tag: "InvalidFilter", message });
    const refused = expect.objectContaining({ message });
    const encode = Schema.encodeUnknownSync(codec);
    expect(() => encode(eq(name, "x"))).toThrow(refused);
    expect(() => encode(Filter.isIn(name, ["x"]))).toThrow(refused);
    expect(() => encode(Filter.isNull(name))).toThrow(refused);
    expect(() => Filter.normalise(eq(name, "x"), fields)).toThrow(invalid);
    expect(() => Filter.normalise(Filter.isIn(name, ["x"]), fields)).toThrow(invalid);
    expect(() => Filter.normalise(Filter.isNull(name), fields)).toThrow(invalid);
    // each guard on its own, since `prepare` runs the operator check first
    expect(() => literalEncoder(fields)(name, "x")).toThrow(invalid);
    expect(() => operatorCheck(fields)(name, "eq")).toThrow(invalid);
  });

  it("rejects an empty record: an absent filter is Query.schema's concern", () => {
    const result = Schema.decodeResult(codec)({});
    expect(result._tag).toBe("Failure");
  });

  describe("group form", () => {
    const condition = (
      id: string,
      path: string,
      operator: string,
      value: string,
      memberOf?: string,
    ) => ({
      [`filter[${id}][condition][path]`]: path,
      [`filter[${id}][condition][operator]`]: operator,
      [`filter[${id}][condition][value]`]: value,
      ...definedMember(`filter[${id}][condition][memberOf]`, memberOf),
    });
    const group = (id: string, conjunction: string, memberOf?: string) => ({
      [`filter[${id}][group][conjunction]`]: conjunction,
      ...definedMember(`filter[${id}][group][memberOf]`, memberOf),
    });

    it("names the member's own key for a bad path, operator or value", () => {
      expect(failures(condition("c", "body", "eq", "x"))).toEqual([
        { key: "filter[c][condition][path]", message: 'Unknown filter field "body"' },
      ]);
      expect(failures(condition("c", "title", "gt", "x"))[0]?.key).toBe(
        "filter[c][condition][operator]",
      );
      expect(failures(condition("c", "title", "like", "x"))[0]?.key).toBe(
        "filter[c][condition][operator]",
      );
      expect(failures(condition("c", "age", "gt", "x"))[0]?.key).toBe(
        "filter[c][condition][value]",
      );
      expect(failures(condition("c", "deletedAt", "isnull", "maybe"))[0]?.key).toBe(
        "filter[c][condition][value]",
      );
      expect(failures(condition("c", "title", "ne", "a,b"))[0]?.key).toBe(
        "filter[c][condition][value]",
      );
    });

    it("rejects an id used as both a group and a condition", () => {
      expect(failures({ ...group("x", "AND"), ...condition("x", "age", "gt", "1") })).toEqual([
        {
          key: "filter[x][condition][path]",
          message: 'Filter id "x" is used as both a group and a condition',
        },
      ]);
    });

    it("rejects an unknown member name", () => {
      expect(
        failures({ "filter[g][group][conjunction]": "AND", "filter[g][group][mode]": "x" }),
      ).toEqual([
        {
          key: "filter[g][group][mode]",
          message: 'Unknown group member "mode"; expected one of conjunction, memberOf',
        },
      ]);
      expect(
        failures({ ...condition("c", "age", "gt", "1"), "filter[c][condition][op]": "x" }),
      ).toEqual([
        {
          key: "filter[c][condition][op]",
          message: 'Unknown condition member "op"; expected one of path, operator, value, memberOf',
        },
      ]);
    });

    it("rejects an unknown conjunction", () => {
      expect(failures(group("g", "XOR"))).toEqual([
        {
          key: "filter[g][group][conjunction]",
          message: 'Unknown conjunction "XOR"; expected AND, OR or NOT',
        },
      ]);
    });

    it("names the missing key for a missing required member", () => {
      expect(failures({ "filter[g][group][memberOf]": "h", ...group("h", "AND") })).toEqual([
        {
          key: "filter[g][group][conjunction]",
          message: 'Missing required group member "conjunction"',
        },
      ]);
      expect(
        failures({ "filter[c][condition][path]": "age", "filter[c][condition][value]": "1" }).map(
          (failure) => failure.key,
        ),
      ).toEqual(["filter[c][condition][operator]"]);
      expect(
        failures({ "filter[c][condition][path]": "age" }).map((failure) => failure.key),
      ).toEqual(["filter[c][condition][operator]", "filter[c][condition][value]"]);
    });

    it("rejects a dangling or non-group memberOf at the memberOf key", () => {
      expect(failures(condition("c", "age", "gt", "1", "nowhere"))).toEqual([
        {
          key: "filter[c][condition][memberOf]",
          message: 'memberOf names an unknown group "nowhere"',
        },
      ]);
      expect(
        failures({ ...condition("a", "age", "gt", "1"), ...condition("b", "age", "gt", "2", "a") }),
      ).toEqual([
        {
          key: "filter[b][condition][memberOf]",
          message: 'memberOf names "a", which is a condition, not a group',
        },
      ]);
      expect(failures(group("g", "AND", "h"))[0]?.key).toBe("filter[g][group][memberOf]");
    });

    it("rejects a memberOf cycle at the first cycle member's memberOf key", () => {
      expect(failures({ ...group("a", "AND", "b"), ...group("b", "AND", "a") })).toEqual([
        { key: "filter[a][group][memberOf]", message: "memberOf forms a cycle" },
      ]);
      expect(failures(group("self", "AND", "self"))).toEqual([
        { key: "filter[self][group][memberOf]", message: "memberOf forms a cycle" },
      ]);
      // a cycle reached from outside is still one issue, at the cycle
      expect(
        failures({
          ...group("root", "AND"),
          ...group("a", "AND", "b"),
          ...group("b", "OR", "a"),
          ...group("c", "AND", "a"),
        }),
      ).toEqual([{ key: "filter[a][group][memberOf]", message: "memberOf forms a cycle" }]);
    });

    it("rejects a NOT group without exactly one member", () => {
      expect(failures(group("n", "NOT"))).toEqual([
        {
          key: "filter[n][group][conjunction]",
          message: "A NOT group must have exactly one member, got 0",
        },
      ]);
      expect(
        failures({
          ...group("n", "NOT"),
          ...condition("a", "age", "gt", "1", "n"),
          ...condition("b", "age", "gt", "2", "n"),
        }),
      ).toEqual([
        {
          key: "filter[n][group][conjunction]",
          message: "A NOT group must have exactly one member, got 2",
        },
      ]);
    });

    it("mixes shorthand and group keys: shorthand keys are root conditions", () => {
      expect(
        decode({
          "filter[status]": "open",
          ...group("g", "OR"),
          ...condition("c", "age", "gt", "1", "g"),
        }),
      ).toEqual(Filter.and(eq("status", "open"), Filter.or(gt("age", 1))));
      // several root members become an implicit root And; one root member is the root
      expect(decode({ ...group("g", "OR"), ...condition("c", "age", "gt", "1", "g") })).toEqual(
        Filter.or(gt("age", 1)),
      );
      expect(decode(condition("c", "age", "gt", "1"))).toEqual(gt("age", 1));
    });

    it("decodes list and isnull values in the group form", () => {
      expect(decode(condition("c", "priority", "in", "2,1"))).toEqual(
        Filter.isIn("priority", [1, 2]),
      );
      expect(decode(condition("c", "priority", "in", "2"))).toEqual(Filter.isIn("priority", [2]));
      expect(decode(condition("c", "deletedAt", "isnull", "false"))).toEqual(
        Filter.isNull("deletedAt", true),
      );
      // a bare group-form value is the operator's, never inferred from commas
      expect(failures(condition("c", "age", "gt", "1,2"))[0]?.key).toBe(
        "filter[c][condition][value]",
      );
    });
  });
});

// ---------------------------------------------------------------------------
// Generated round trips (§3.2 invariants)
// ---------------------------------------------------------------------------

// A small deterministic PRNG (mulberry32), so a failure reproduces from the seed.
const mulberry32 = (seed: number) => (): number => {
  seed = (seed + 0x6d2b79f5) | 0;
  let product = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  product = (product + Math.imul(product ^ (product >>> 7), 61 | product)) ^ product;
  return ((product ^ (product >>> 14)) >>> 0) / 4294967296;
};

const SEED = 20260903;
const CASES = 400;

// A seeded generator of filter trees over the fixture, shared by the codec's
// round trips and the canonical query string's.
const filterGenerator = (seed: number) => {
  const random = mulberry32(seed);
  const int = (max: number): number => Math.floor(random() * max);
  const pick = <A>(items: ReadonlyArray<A>): A => {
    const item = items[int(items.length)];
    assert(item !== undefined, "pick: empty");
    return item;
  };

  // One random literal generator per filterable attribute.
  type LiteralGenerators = {
    readonly [K in FilterableKeys<typeof Article>]: () => string | number | boolean | Date;
  };
  const literal: LiteralGenerators = {
    status: () => pick(["open", "done", "archived"]),
    age: () => int(2001) - 1000 + pick([0, 0.5, 0.25, 0.125]),
    priority: () => int(21) - 10,
    title: () =>
      globalThis.Array.from({ length: int(4) }, () =>
        pick(["a", "b", ",", "\\", " ", "é", "\u{1F600}", "！", "x,y", "\\,"]),
      ).join(""),
    deletedAt: () => at(int(2_000_000_000) * 1000),
    createdAt: () => at(int(2_000_000_000) * 1000),
    flag: () => random() < 0.5,
    limit: () => int(100),
    author: () => Person.Id.make(String(int(50))),
  };
  const fieldNames: ReadonlyArray<FilterableKeys<typeof Article>> = Record.keys(literal);

  const condition = (): Filter.Node => {
    const field = pick(fieldNames);
    const operators: ReadonlyArray<string> = fields[field].operators;
    const op = pick(operators);
    const values = (): [unknown, ...Array<unknown>] => [
      literal[field](),
      ...globalThis.Array.from({ length: int(4) }, literal[field]),
    ];
    return Match.value(op).pipe(
      Match.when("in", (): Filter.Node => ({ _tag: "In", field, values: values() })),
      Match.when("nin", (): Filter.Node => ({ _tag: "NotIn", field, values: values() })),
      Match.when("isnull", (): Filter.Node => ({ _tag: "IsNull", field, negated: random() < 0.5 })),
      Match.when(isCompareOperator, (op): Filter.Node => ({
        _tag: "Compare",
        op,
        field,
        value: literal[field](),
      })),
      Match.orElse((op) => expect.fail(`no node for the operator "${op}"`)),
    );
  };

  const node = (depth: number): Filter.Node => {
    if (depth >= 4 || random() < 0.45) return condition();
    const kind = int(3);
    if (kind === 2) return { _tag: "Not", member: node(depth + 1) };
    const members = globalThis.Array.from({ length: int(5) }, () => node(depth + 1));
    return { _tag: kind === 0 ? "And" : "Or", members };
  };

  return { random, int, pick, node };
};

describe(`Query.Filter: generated round trips (seed ${SEED}, ${CASES} cases)`, () => {
  const { node } = filterGenerator(SEED);

  const cases = globalThis.Array.from({ length: CASES }, (_, index) => [index, node(0)] as const);

  it.each(cases)(
    "case %i: decode ∘ encode is identity on normal form, and encode ∘ decode ∘ encode is encode",
    (_, tree) => {
      assert(isAst(tree));
      const normal = Filter.normalise(tree, fields);
      const encoded = encode(normal);
      const decoded = decode(encoded);
      expect(decoded).toEqual(normal);
      expect(Record.toEntries(encode(decoded))).toEqual(Record.toEntries(encoded));
      // encoding never depends on the input's order or duplicates
      expect(Record.toEntries(encode(tree))).toEqual(Record.toEntries(encoded));
    },
  );

  it("covers the shapes the invariants are meant to stress", () => {
    const trees = cases.map(([, tree]) => tree);
    const has = (predicate: (n: Filter.Node) => boolean): boolean => {
      const visit = (value: Filter.Node): boolean =>
        predicate(value) ||
        (Predicate.isTagged(value, "And") || Predicate.isTagged(value, "Or")
          ? value.members.some(visit)
          : Predicate.isTagged(value, "Not")
            ? visit(value.member)
            : false);
      return trees.some(visit);
    };
    expect(
      has(
        (value) =>
          (Predicate.isTagged(value, "And") || Predicate.isTagged(value, "Or")) &&
          value.members.length === 1,
      ),
    ).toBe(true);
    expect(
      has((value) => Predicate.isTagged(value, "Not") && Predicate.isTagged(value.member, "Not")),
    ).toBe(true);
    expect(
      has(
        (value) =>
          (Predicate.isTagged(value, "And") || Predicate.isTagged(value, "Or")) &&
          Array.isReadonlyArrayEmpty(value.members),
      ),
    ).toBe(true);
    expect(
      has(
        (value) =>
          (Predicate.isTagged(value, "And") || Predicate.isTagged(value, "Or")) &&
          Array.dedupe(
            value.members
              .filter((member) => Predicate.isTagged(member, "Compare"))
              .map((member) => `${member.field}/${member.op}`),
          ).length < value.members.filter((member) => Predicate.isTagged(member, "Compare")).length,
      ),
    ).toBe(true);
    expect(
      has(
        (value) =>
          (Predicate.isTagged(value, "In") || Predicate.isTagged(value, "NotIn")) &&
          value.values.some(
            (innerValue) => Predicate.isString(innerValue) && /[,\\]/.test(innerValue),
          ),
      ),
    ).toBe(true);
    expect(
      has(
        (value) =>
          Predicate.isTagged(value, "Not") &&
          Predicate.isTagged(value.member, "Or") &&
          value.member.members.some((member) => Predicate.isTagged(member, "And")),
      ),
    ).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// The canonical query string over the grammar
// ---------------------------------------------------------------------------

const CANONICAL_SEED = 20260985;
const CANONICAL_CASES = 300;

describe("Query.canonical with filter: true", () => {
  const query = Query.schema(Article, {
    include: true,
    fields: true,
    sort: true,
    page: Query.Page.Offset,
    filter: true,
  });
  type Decoded = typeof query.Type;
  const decodeQuery: (input: Record.ReadonlyRecord<string, unknown>) => Decoded =
    Schema.decodeUnknownSync(query);
  const canonical = Query.canonical(query);
  const parse = (text: string): Record<string, string> =>
    Record.fromEntries(new URLSearchParams(text));

  it("places the grammar's pairs between fields and sort, in the encoder's order", () => {
    expect(
      canonical({
        page: { limit: 10, offset: 0 },
        sort: [{ field: "age", direction: "desc" }],
        filter: Filter.and(eq("status", "open"), gt("age", 18), eq("title", "Hello, world")),
        include: ["author"],
        fields: { articles: ["title"] },
      }),
    ).toBe(
      "include=author&fields[articles]=title&filter[age][gt]=18&filter[status]=open&filter[title]=Hello%5C%2C%20world&sort=-age&page[offset]=0&page[limit]=10",
    );
    // the group form keeps its pre-order: ids are meaningful
    expect(
      canonical({
        filter: Filter.or(eq("status", "open"), Filter.isNull("deletedAt")),
        page: { limit: 1 },
      }),
    ).toBe(
      "filter[g0][group][conjunction]=OR" +
        "&filter[c0][condition][path]=deletedAt&filter[c0][condition][operator]=isnull&filter[c0][condition][value]=true&filter[c0][condition][memberOf]=g0" +
        "&filter[c1][condition][path]=status&filter[c1][condition][operator]=eq&filter[c1][condition][value]=open&filter[c1][condition][memberOf]=g0" +
        "&page[limit]=1",
    );
  });

  it("is byte-identical for the two-condition filter written three ways, in any key order", () => {
    const spellings: ReadonlyArray<Record.ReadonlyRecord<string, unknown>> = [
      { "filter[status]": "open", "filter[age][gt]": "18", sort: "title", include: "author" },
      { include: ["author"], "filter[age][gt]": "18", sort: "title", "filter[status][eq]": "open" },
      {
        sort: "title",
        "filter[c1][condition][path]": "status",
        "filter[c1][condition][operator]": "eq",
        "filter[c1][condition][value]": "open",
        include: "author",
        "filter[x][condition][path]": "age",
        "filter[x][condition][operator]": "gt",
        "filter[x][condition][value]": "18",
      },
    ];
    const strings = spellings.map((spelling) => canonical(decodeQuery(spelling)));
    expect(Array.dedupe(strings).length).toBe(1);
    expect(strings[0]).toBe("include=author&filter[age][gt]=18&filter[status]=open&sort=title");
  });

  describe(`generated round trips (seed ${CANONICAL_SEED}, ${CANONICAL_CASES} cases)`, () => {
    const { random, int, pick, node } = filterGenerator(CANONICAL_SEED);
    const subset = <A>(items: ReadonlyArray<A>): Array<A> => items.filter(() => random() < 0.5);
    const attributes = [
      "status",
      "age",
      "priority",
      "title",
      "deletedAt",
      "createdAt",
      "flag",
      "limit",
      "body",
    ] as const;

    // A decoded query with any combination of the families; `fields` and
    // `page` are never empty objects (an empty group has no wire form and
    // decodes as absent).
    const decodedQuery = (): Decoded => {
      const mutable: Types.Mutable<Record.ReadonlyRecord<string, unknown>> = {};
      if (random() < 0.7) mutable.include = subset(["author", "editor", "comments"] as const);
      if (random() < 0.7) {
        const fields: Types.Mutable<Record.ReadonlyRecord<string, unknown>> = {};
        if (random() < 0.7) fields.articles = subset(attributes);
        if (random() < 0.5 || Array.isReadonlyArrayEmpty(Record.keys(fields)))
          fields.people = subset(["name"] as const);
        mutable.fields = fields;
      }
      if (random() < 0.7) {
        mutable.sort = subset(attributes).map((field) => ({
          field,
          direction: pick(["asc", "desc"] as const),
        }));
      }
      if (random() < 0.7) {
        const page: Record<string, number> = {};
        if (random() < 0.7) page.offset = int(1000);
        if (random() < 0.7 || Array.isReadonlyArrayEmpty(Record.keys(page))) page.limit = int(100);
        mutable.page = page;
      }
      if (random() < 0.8) {
        const tree = node(0);
        assert(isAst(tree));
        mutable.filter = Filter.normalise(tree, fields);
      }
      return mutable;
    };

    const cases = globalThis.Array.from(
      { length: CANONICAL_CASES },
      (_, index) => [index, decodedQuery()] as const,
    );

    it.each(cases)(
      "case %i: decode ∘ parse ∘ canonical is identity, and canonical is idempotent",
      (_, value) => {
        const canonicalText = canonical(value);
        const params = new URLSearchParams(canonicalText);
        // canonical output never repeats a key, so a record parse is lossless
        expect([...params.keys()].length).toBe(Array.dedupe(params.keys()).length);
        const back = decodeQuery(parse(canonicalText));
        expect(back).toEqual(value);
        expect(canonical(back)).toBe(canonicalText);
      },
    );

    it("covers every family, both filter forms, and a value that needs escaping", () => {
      const queries = cases.map(([, value]) => value);
      const strings = cases.map(([, value]) => canonical(value));
      expect(
        queries.some(
          (value) => value.include !== undefined && Array.isReadonlyArrayNonEmpty(value.include),
        ),
      ).toBe(true);
      expect(
        queries.some(
          (value) => value.fields?.articles !== undefined && value.fields.people !== undefined,
        ),
      ).toBe(true);
      expect(queries.some((value) => value.sort !== undefined && value.sort.length > 1)).toBe(true);
      expect(
        queries.some((value) => value.page?.offset !== undefined && value.page.limit !== undefined),
      ).toBe(true);
      expect(queries.some((value) => value.filter !== undefined)).toBe(true);
      expect(strings.some((text) => text.includes("[group][conjunction]"))).toBe(true);
      expect(
        strings.some((text) => /&filter\[[a-zA-Z]+\]=/.test(text) && !text.includes("[condition]")),
      ).toBe(true);
      expect(strings.some((text) => text.includes("%5C%2C"))).toBe(true);
      expect(
        queries.some(
          (value) =>
            Record.keys<string, unknown>(value).length === 5 &&
            Array.isReadonlyArrayNonEmpty(value.include ?? []) &&
            Array.isReadonlyArrayNonEmpty(value.sort ?? []),
        ),
      ).toBe(true);
    });
  });
});

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

describe("Query.Filter: types", () => {
  it("narrows `field` to the declared names and each literal to its field's type", () => {
    type Keys = FilterableKeys<typeof Article>;
    expectTypeOf<Keys>().toEqualTypeOf<
      | "status"
      | "age"
      | "priority"
      | "title"
      | "deletedAt"
      | "createdAt"
      | "flag"
      | "limit"
      | "author"
    >();
    type Condition = Extract<Ast, { readonly _tag: "Compare" }>;
    expectTypeOf<Condition["field"]>().toEqualTypeOf<Keys>();
    expectTypeOf<Extract<Condition, { readonly field: "age" }>["value"]>().toEqualTypeOf<number>();
    expectTypeOf<Extract<Condition, { readonly field: "status" }>["value"]>().toEqualTypeOf<
      "open" | "done" | "archived"
    >();
    expectTypeOf<
      Extract<Condition, { readonly field: "deletedAt" }>["value"]
    >().toEqualTypeOf<Date>();
    expectTypeOf<Extract<Condition, { readonly field: "author" }>["value"]>().toEqualTypeOf<
      typeof Person.Id.Type
    >();
    expectTypeOf<Extract<Ast, { readonly _tag: "In" }>["values"]>().toEqualTypeOf<
      Extract<Ast, { readonly _tag: "In"; readonly field: Keys }>["values"]
    >();
    expectTypeOf<Extract<Ast, { readonly _tag: "And" }>["members"]>().toEqualTypeOf<
      ReadonlyArray<Ast>
    >();
    expectTypeOf<typeof codec.Encoded>().toEqualTypeOf<{ readonly [key: string]: string }>();
    expectTypeOf<Ast>().toEqualTypeOf<Query.FilterAst<typeof Article>>();
    // a resource declaring nothing has no condition nodes
    const Plain = Resource("plains", { attributes: { n: Schema.Finite } });
    expectTypeOf<
      Extract<Query.FilterAst<typeof Plain>, { readonly _tag: "Compare" }>
    >().toEqualTypeOf<never>();
  });

  it("types `filter: true` as the AST in Query.schema and leaves the escape hatch unchanged", () => {
    const grammar = Query.schema(Article, { filter: true, page: Query.Page.Offset });
    expectTypeOf<typeof grammar.Type>().toEqualTypeOf<{
      readonly page?: { readonly offset?: number; readonly limit?: number };
      readonly filter?: Query.FilterAst<typeof Article>;
    }>();
    expectTypeOf<typeof grammar.Encoded>().toMatchTypeOf<{
      readonly [key: `filter[${string}]`]: string | ReadonlyArray<string>;
    }>();
    const hatch = Query.schema(Article, { filter: { q: Schema.String } });
    expectTypeOf<typeof hatch.Type>().toEqualTypeOf<{ readonly filter?: { readonly q: string } }>();
    expectTypeOf<typeof hatch.Encoded>().toEqualTypeOf<{ readonly "filter[q]"?: string }>();
    const off = Query.schema(Article, { filter: false, sort: true });
    expectTypeOf<keyof typeof off.Type>().toEqualTypeOf<"sort">();
  });
});

// ---------------------------------------------------------------------------
// Query.schema wiring and the end-to-end 400 documents
// ---------------------------------------------------------------------------

describe("Query.schema with filter: true", () => {
  const query = Query.schema(Article, {
    filter: true,
    page: Query.Page.Offset,
    sort: true,
    fields: true,
  });
  const decodeQuery = Schema.decodeUnknownSync(query);

  it("routes filter keys to the grammar and leaves page / fields / sort to the reshaper", () => {
    expect(
      decodeQuery({
        "filter[status]": "open",
        "filter[age][gt]": "18",
        "page[limit]": "10",
        "fields[articles]": "title",
        sort: "-title",
      }),
    ).toEqual({
      filter: Filter.and(gt("age", 18), eq("status", "open")),
      page: { limit: 10 },
      fields: { articles: ["title"] },
      sort: [{ field: "title", direction: "desc" }],
    });
  });

  it("decodes an absent filter as absent", () => {
    expect(decodeQuery({})).toEqual({});
    expect(decodeQuery({ "page[limit]": "5" })).toEqual({ page: { limit: 5 } });
  });

  // The decode splits the flat record into the filter keys and the rest
  // before either is read; a key named after an `Object.prototype`
  // member must land on its own side as an ordinary name.
  it.each(inherited)(
    "routes filter[%s] to the grammar and a bare key of that name nowhere",
    (name) => {
      const result = Schema.decodeResult(query)({
        [`filter[${name}]`]: "x",
        "page[limit]": "5",
      });
      assert(Result.isFailure(result), "expected the decode to fail");
      expect(
        SchemaIssue.makeFormatterStandardSchemaV1()(result.failure.issue).issues.map((issue) => ({
          key: firstKey(issue.path),
          message: issue.message,
        })),
      ).toEqual([{ key: `filter[${name}]`, message: `Unknown filter field "${name}"` }]);
      // An own `__proto__` key, as `UrlParams.toRecord` writes one.
      const wire = parse(
        `{"${name}": "x", "${name}[polluted]": "yes", "filter[status]": "open", "page[limit]": "5"}`,
      );
      expect(decodeQuery(wire)).toEqual({ filter: eq("status", "open"), page: { limit: 5 } });
      expect(Object.hasOwn(Object.prototype, "polluted")).toBe(false);
    },
  );

  it("encodes the nested shape back to canonical flat keys", () => {
    const encoded = Schema.encodeSync(query)({
      filter: Filter.or(eq("status", "open"), Filter.isNull("deletedAt")),
      page: { offset: 0, limit: 10 },
    });
    expect(Record.toEntries<string, unknown>(encoded)).toEqual([
      ["page[offset]", "0"],
      ["page[limit]", "10"],
      ["filter[g0][group][conjunction]", "OR"],
      ["filter[c0][condition][path]", "deletedAt"],
      ["filter[c0][condition][operator]", "isnull"],
      ["filter[c0][condition][value]", "true"],
      ["filter[c0][condition][memberOf]", "g0"],
      ["filter[c1][condition][path]", "status"],
      ["filter[c1][condition][operator]", "eq"],
      ["filter[c1][condition][value]", "open"],
      ["filter[c1][condition][memberOf]", "g0"],
    ]);
    expect(Schema.encodeSync(query)({ page: { limit: 1 } })).toEqual({ "page[limit]": "1" });
  });

  it("fails closed on a resource declaring nothing filterable", () => {
    const Plain = Resource("plains", { attributes: { n: Schema.Finite } });
    const plain = Query.schema(Plain, { filter: true });
    expect(Schema.decodeSync(plain)({})).toEqual({});
    const result = Schema.decodeResult(plain)({ "filter[n]": "1" });
    expect(result._tag).toBe("Failure");
  });

  it("keeps the issue path at the flat key through the combined schema", () => {
    const result = Schema.decodeResult(query)({
      "filter[age][gt]": "abc",
      "page[limit]": "1",
    });
    assert(Result.isFailure(result));
    expect(
      SchemaIssue.makeFormatterStandardSchemaV1()(result.failure.issue).issues.map(
        (issue) => issue.path,
      ),
    ).toEqual([["filter[age][gt]"]]);
  });

  it("rejects a malformed or bare filter key instead of dropping it", () => {
    Array.forEach(["filter[status]x", "filter[", "filter"], (key) => {
      const result = Schema.decodeResult(query)({ [key]: "open", "page[limit]": "1" });
      assert(Result.isFailure(result));
      const [issue] = SchemaIssue.makeFormatterStandardSchemaV1()(result.failure.issue).issues;
      expect(issue?.path).toEqual([key]);
      expect(issue?.message).toMatch(/^Malformed filter key/);
    });
    // a parameter that merely starts with "filter" is not the family
    expect(decodeQuery({ filters: "x", filtering: "y" })).toEqual({});
  });

  it("throws for a heterogeneous endpoint", () => {
    expect(() => Query.schema([Article, Person], { filter: true })).toThrow(/heterogeneous/);
    // the escape hatch stays available there
    expect(() => Query.schema([Article, Person], { filter: { q: Schema.String } })).not.toThrow();
  });

  it("re-exports the profile URI", () => {
    expect(Query.FILTER_PROFILE_URI).toBe(Filter.PROFILE_URI);
    expect(Filter.PROFILE_URI).toBe(
      "https://thomasfosterau.github.io/effect-jsonapi/profiles/filter-grammar/v1",
    );
  });
});

describe("Endpoint.list with filter: true, end to end", () => {
  const received: Array<unknown> = [];
  const list = Endpoint.list(Article, { filter: true, page: Query.Page.Offset });
  const Api = HttpApi.make("filtered").add(Group.make(Article, list));
  const ArticlesLive = HttpApiBuilder.group(Api, "articles", (handlers) =>
    handlers.handle("list", ({ query }) => {
      received.push(query.filter);
      expectTypeOf<Pick<typeof query, "filter">>().toEqualTypeOf<{
        readonly filter?: Query.FilterAst<typeof Article>;
      }>();
      return Effect.succeed({ data: [] });
    }),
  );

  const request = async (url: string) => {
    const appLayer = HttpApiBuilder.layer(Api).pipe(
      Layer.provide(ArticlesLive),
      Layer.provide(Middleware.layer),
      Layer.provide(layerPlatform),
    );
    const { dispose, handler } = HttpRouter.toWebHandler(appLayer);
    onTestFinished(() => dispose());
    const response = await handler(new Request(url));
    return {
      status: response.status,
      contentType: response.headers.get("content-type"),
      body: await response.json(),
    };
  };

  const error = (detail: string, parameter: string) => ({
    status: "400",
    code: "bad_request",
    title: "Bad Request",
    detail,
    source: { parameter },
  });

  it("answers 200 and hands the handler the decoded tree", async () => {
    received.length = 0;
    const response = await request(
      "http://localhost/articles?filter[status]=open&filter[age][gt]=18&page[limit]=5",
    );
    expect(response.status).toBe(200);
    expect(received).toEqual([Filter.and(gt("age", 18), eq("status", "open"))]);
  });

  it("answers 200 with no filter when none is sent", async () => {
    received.length = 0;
    expect((await request("http://localhost/articles?page[limit]=5")).status).toBe(200);
    expect(received).toEqual([undefined]);
  });

  it("answers 400 with source.parameter for an unknown field", async () => {
    const response = await request("http://localhost/articles?filter[body]=x");
    expect(response.status).toBe(400);
    expect(response.contentType).toBe("application/vnd.api+json");
    expect(response.body).toEqual({
      errors: [error('Unknown filter field "body"', "filter[body]")],
    });
  });

  it("answers 400 with source.parameter for an undeclared operator", async () => {
    const response = await request("http://localhost/articles?filter[title][gt]=x");
    expect(response.body).toEqual({
      errors: [
        error(
          'Operator "gt" is not declared on field "title"; declared operators are eq, ne, in, nin',
          "filter[title][gt]",
        ),
      ],
    });
  });

  it("answers 400 with source.parameter for a bad literal", async () => {
    const response = await request("http://localhost/articles?filter[age][gt]=abc");
    expect(response.body).toEqual({
      errors: [
        error(
          'Invalid literal "abc" for field "age": Expected a number filter literal, got "abc"',
          "filter[age][gt]",
        ),
      ],
    });
  });

  it("answers 400 with source.parameter for a malformed group form", async () => {
    const response = await request(
      "http://localhost/articles?filter[c][condition][path]=age&filter[c][condition][operator]=gt&filter[c][condition][value]=1&filter[c][condition][memberOf]=g",
    );
    expect(response.body).toEqual({
      errors: [error('memberOf names an unknown group "g"', "filter[c][condition][memberOf]")],
    });
  });

  it("accepts a repeated filter key at a list-valued position (200, decoding to `in`)", async () => {
    const response = await request(
      "http://localhost/articles?filter[status]=open&filter[status]=done",
    );
    expect(response.status).toBe(200);
    // `In` values are normalised (sorted, deduplicated) on decode — see `prepare`
    expect(received.at(-1)).toEqual(Filter.isIn("status", ["done", "open"]));
  });

  it("still answers 400 with source.parameter for a repeated key at a scalar-only position", async () => {
    const response = await request(
      "http://localhost/articles?filter[c][condition][path]=age&filter[c][condition][path]=status" +
        "&filter[c][condition][operator]=gt&filter[c][condition][value]=1",
    );
    expect(response.body).toEqual({
      errors: [
        error(
          'Repeated filter key "filter[c][condition][path]"; a filter key may appear once',
          "filter[c][condition][path]",
        ),
      ],
    });
  });

  it("answers 400 with source.parameter for a malformed or bare filter key", async () => {
    const check = async (key: string) => {
      const response = await request(`http://localhost/articles?${key}=open`);
      expect(response.status).toBe(400);
      expect(response.body.errors).toHaveLength(1);
      expect(response.body.errors[0].source).toEqual({ parameter: key });
      expect(response.body.errors[0].detail).toMatch(/^Malformed filter key/);
    };
    // One request after another, in order.
    await Array.reduce(["filter[status]x", "filter"], Promise.resolve(), (previous, key) =>
      previous.then(() => check(key)),
    );
  });

  it("decodes through BadRequest.wire with the detail (client side)", async () => {
    const response = await request("http://localhost/articles?filter[body]=x");
    const decoded = Schema.decodeUnknownSync(ApiError.BadRequest.wire)(response.body);
    expect(decoded).toBeInstanceOf(ApiError.BadRequest);
    expect(decoded.detail).toBe('Unknown filter field "body"');
  });

  it.each(
    inherited.flatMap((name) => [
      [name, `filter[${name}]=x`, `filter[${name}]`],
      [name, `filter[${name}][gt]=1`, `filter[${name}][gt]`],
      [
        name,
        `filter[c][condition][path]=${name}&filter[c][condition][operator]=eq&filter[c][condition][value]=x`,
        "filter[c][condition][path]",
      ],
    ]),
  )(
    "answers 400, not 500, for the Object.prototype member %s (?%s)",
    async (name, query, parameter) => {
      const response = await request(`http://localhost/articles?${query}`);
      expect(response.status).toBe(400);
      expect(response.body).toEqual({
        errors: [error(`Unknown filter field "${name}"`, parameter)],
      });
    },
  );

  it("answers one error object per offending key", async () => {
    const response = await request("http://localhost/articles?filter[body]=x&filter[age][gt]=abc");
    expect(
      response.body.errors.map(
        (entry: { readonly source: { readonly parameter: string } }) => entry.source.parameter,
      ),
    ).toEqual(["filter[body]", "filter[age][gt]"]);
  });

  it("still documents the endpoint in OpenAPI", () => {
    const spec = OpenApi.fromApi(Api);
    expect(spec.paths["/articles"]?.get).toBeDefined();
  });

  it("decodes through the endpoint's query schema directly", () => {
    const listQuery = list.query;
    assert(isCodec(listQuery));
    expect(Schema.decodeSync(listQuery)({ "filter[priority]": "2,1" })).toEqual({
      filter: Filter.isIn("priority", [1, 2]),
    });
    expect(() => Schema.decodeSync(listQuery)({ "filter[body]": "x" })).toThrow();
  });
});
