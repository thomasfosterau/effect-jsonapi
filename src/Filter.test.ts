import * as Record from "effect/Record";
import * as Array from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import { describe, expect, expectTypeOf, it } from "vite-plus/test";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";
import * as Filter from "./Filter.js";
import * as Relationship from "./Relationship.js";
import { attribute, filterable, make as Resource } from "./Resource.js";

// `Filter.able` stamps a `Filter.Annotation` under `Filter.AnnotationId`.
const isAnnotation = (input: unknown): input is Filter.Annotation =>
  Predicate.hasProperty(input, "operators") && Array.isArray(input.operators);

const at = (input: string | number): Date => DateTime.toDateUtc(DateTime.makeUnsafe(input));
const now = (): Date => DateTime.toDateUtc(DateTime.nowUnsafe());

describe("Filter", () => {
  it("names the closed operator vocabulary in the grammar's order, as a schema", () => {
    expect(Filter.operators).toEqual([
      "eq",
      "ne",
      "lt",
      "lte",
      "gt",
      "gte",
      "in",
      "nin",
      "isnull",
      "contains",
      "startsWith",
      "endsWith",
    ]);
    expect(Filter.coreOperators).toEqual(Filter.operators.slice(0, 9));
    expect(Filter.textOperators).toEqual(["contains", "startsWith", "endsWith"]);
    // `operators` is derived from the schema, not a second list
    expect(Filter.Operator.literals).toBe(Filter.operators);
    expect(Schema.decodeSync(Filter.Operator)("gt")).toBe("gt");
    expect(() => Schema.decodeUnknownSync(Filter.Operator)("like")).toThrow();
    expectTypeOf<Filter.CoreOperator>().toEqualTypeOf<
      "eq" | "ne" | "lt" | "lte" | "gt" | "gte" | "in" | "nin" | "isnull"
    >();
    expectTypeOf<Filter.Operator>().toEqualTypeOf<Filter.CoreOperator | Filter.TextOperator>();
    expectTypeOf<Filter.Operator>().toEqualTypeOf<Filter.Operator>();
    expectTypeOf<(typeof Filter.operators)[number]>().toEqualTypeOf<Filter.Operator>();
  });

  it("guards operator names", () => {
    Array.forEach(Filter.operators, (operator) => {
      expect(Filter.isOperator(operator)).toBe(true);
    });
    expect(Filter.isOperator("like")).toBe(false);
    expect(Filter.isOperator("between")).toBe(false);
    expect(Filter.isOperator("")).toBe(false);
    expect(Filter.isOperator(1)).toBe(false);
    expect(Filter.isOperator(undefined)).toBe(false);
    expectTypeOf(Filter.isOperator).guards.toEqualTypeOf<Filter.Operator>();
  });

  it("spells the operators as typed constants", () => {
    expect(Record.keys(Filter.Op)).toEqual([...Filter.operators]);
    Array.forEach(Filter.operators, (operator) => {
      expect(Filter.Op[operator]).toBe(operator);
    });
    expect(Object.isFrozen(Filter.Op)).toBe(true);
    expectTypeOf(Filter.Op.eq).toEqualTypeOf<"eq">();
    expectTypeOf(Filter.Op.in).toEqualTypeOf<"in">();
    expectTypeOf<(typeof Filter.Op)[keyof typeof Filter.Op]>().toEqualTypeOf<Filter.Operator>();
    // a typo is a compile error: test/rejected-calls.types.ts
  });

  it("narrows to the relationship subset, itself a schema", () => {
    expect(Relationship.filterOperators).toEqual(["eq", "ne", "in", "nin", "isnull"]);
    expect(Relationship.FilterOperator.literals).toBe(Relationship.filterOperators);
    Array.forEach(Relationship.filterOperators, (operator) => {
      expect(Filter.isOperator(operator)).toBe(true);
    });
    expect(Schema.is(Relationship.FilterOperator)("lt")).toBe(false);
    expectTypeOf<Relationship.FilterOperator>().toEqualTypeOf<
      "eq" | "ne" | "in" | "nin" | "isnull"
    >();
    expectTypeOf<Relationship.FilterOperator>().toMatchTypeOf<Filter.Operator>();
  });

  describe("able", () => {
    const declared = Schema.Int.pipe(Filter.able(["eq", Filter.Op.gt, "eq"]));
    const annotationOf = (schema: Schema.Top) =>
      Option.fromUndefinedOr(Schema.resolveAnnotations(schema)?.[Filter.AnnotationId]).pipe(
        Option.filter(isAnnotation),
      );

    it("stamps the declaration as an annotation under Filter.AnnotationId, duplicates dropped", () => {
      expect(Filter.AnnotationId).toBe("@thomasfosterau/effect-jsonapi/filter");
      expect(annotationOf(declared)).toEqual(
        Option.some({ operators: ["eq", "gt"], literal: undefined }),
      );
      // the schema is otherwise unchanged
      expect(Schema.decodeSync(declared)(3)).toBe(3);
      expect(() => Schema.decodeSync(declared)(3.5)).toThrow();
      expectTypeOf(declared.Type).toEqualTypeOf<number>();
      expectTypeOf(declared).toMatchTypeOf<typeof Schema.Int>();
    });

    it("declares the whole core with no argument or `true`", () => {
      expect(
        Option.map(
          annotationOf(Schema.String.pipe(Filter.able())),
          (annotation) => annotation.operators,
        ),
      ).toEqual(Option.some(Filter.coreOperators));
      expect(
        Option.map(
          annotationOf(Schema.String.pipe(Filter.able(true))),
          (annotation) => annotation.operators,
        ),
      ).toEqual(Option.some(Filter.coreOperators));
    });

    it("carries the declaration at the type level", () => {
      expectTypeOf<(typeof declared)[Filter.MarkerKey]>().toEqualTypeOf<
        Filter.Marker<"eq" | "gt", number>
      >();
      const whole = Schema.String.pipe(Filter.able());
      expectTypeOf<
        (typeof whole)[Filter.MarkerKey]["operators"]
      >().toEqualTypeOf<Filter.CoreOperator>();
      // the literal type is the schema's own, minus null
      const nullable = Schema.NullOr(Schema.Finite).pipe(Filter.able(["isnull"]));
      expectTypeOf<(typeof nullable)[Filter.MarkerKey]["literal"]>().toEqualTypeOf<number>();
      expectTypeOf<Filter.OperatorsIn<true>>().toEqualTypeOf<Filter.CoreOperator>();
      expectTypeOf<Filter.OperatorsIn<readonly ["lt", "lte"]>>().toEqualTypeOf<"lt" | "lte">();
    });

    it("throws at definition time on an empty list or an operator outside the core", () => {
      expect(() => Filter.able([])).toThrow(/Filter\.able declares filter: \[\]/);
      // @ts-expect-error: deliberately ill-typed, to reach the runtime check.
      expect(() => Filter.able(["eq", "like"])).toThrow(
        /declares filter operator "like"; expected one of eq, ne, lt, lte, gt, gte, in, nin, isnull/,
      );
      // also a compile error (test/rejected-calls.types.ts)
      // @ts-expect-error: deliberately ill-typed, to reach the definition-time check.
      expect(() => Filter.able(["between"])).toThrow();
    });

    it("records an explicit literal codec, checked against the schema", () => {
      const Point = Schema.Struct({ x: Schema.Finite, y: Schema.Finite });
      const PointFromString = Schema.String.pipe(
        Schema.decodeTo(Point, {
          decode: SchemaGetter.transform((text: string) => {
            const parts = text.split(":").map(Number);
            return { x: parts[0] ?? Number.NaN, y: parts[1] ?? Number.NaN };
          }),
          encode: SchemaGetter.transform((part: typeof Point.Type) => `${part.x}:${part.y}`),
        }),
      );
      const point = Point.pipe(Filter.able(["eq"], { literal: PointFromString }));
      expect(
        Option.exists(annotationOf(point), (annotation) => annotation.literal === PointFromString),
      ).toBe(true);
      expectTypeOf<(typeof point)[Filter.MarkerKey]>().toEqualTypeOf<
        Filter.Marker<"eq", { readonly x: number; readonly y: number }>
      >();
      // a literal codec for another type does not fit: test/rejected-calls.types.ts
    });
  });
});

describe("Filter AST", () => {
  it("builds plain data with the constructors", () => {
    expect(Filter.eq("status", "open")).toEqual({
      _tag: "Compare",
      op: "eq",
      field: "status",
      value: "open",
    });
    expect(Filter.ne("a", 1)).toEqual({ _tag: "Compare", op: "ne", field: "a", value: 1 });
    expect(Filter.lt("a", 1).op).toBe("lt");
    expect(Filter.lte("a", 1).op).toBe("lte");
    expect(Filter.gt("a", 1).op).toBe("gt");
    expect(Filter.gte("a", 1).op).toBe("gte");
    expect(Filter.isIn("priority", [1, 2])).toEqual({
      _tag: "In",
      field: "priority",
      values: [1, 2],
    });
    expect(Filter.notIn("priority", [1])).toEqual({
      _tag: "NotIn",
      field: "priority",
      values: [1],
    });
    expect(Filter.isNull("deletedAt")).toEqual({
      _tag: "IsNull",
      field: "deletedAt",
      negated: false,
    });
    expect(Filter.isNull("deletedAt", true).negated).toBe(true);
    expect(Filter.and(Filter.eq("a", 1), Filter.gt("b", 2))).toEqual({
      _tag: "And",
      members: [Filter.eq("a", 1), Filter.gt("b", 2)],
    });
    expect(Filter.or()).toEqual({ _tag: "Or", members: [] });
    expect(Filter.not(Filter.eq("a", 1))).toEqual({ _tag: "Not", member: Filter.eq("a", 1) });
  });

  it("types the constructors over the field names and literals", () => {
    expectTypeOf(Filter.eq("age", 18)).toEqualTypeOf<Filter.Compare<"age", 18>>();
    expectTypeOf(Filter.eq("age", 18)).toMatchTypeOf<Filter.Compare<"age", number>>();
    expectTypeOf(Filter.isIn("status", ["a", "b"])).toEqualTypeOf<Filter.In<"status", "a" | "b">>();
    expectTypeOf(Filter.isNull("deletedAt")).toEqualTypeOf<Filter.IsNull<"deletedAt">>();
    // a typed tree over a field vocabulary
    type Fields = { readonly age: number; readonly status: "open" | "done" };
    const tree: Filter.Ast<Fields> = Filter.and(Filter.gt("age", 18), Filter.eq("status", "open"));
    expectTypeOf(tree).toMatchTypeOf<Filter.Ast<Fields>>();
    expectTypeOf(Filter.not(Filter.or())).toMatchTypeOf<Filter.Not<Fields>>();
    // an undeclared field, or a literal of the wrong type, is not a node of
    // the tree: test/rejected-calls.types.ts
    // the untyped Node admits anything
    expectTypeOf(Filter.eq("anything", now())).toMatchTypeOf<Filter.Node>();
    expectTypeOf<Filter.Node>().toEqualTypeOf<
      Filter.Ast<Filter.FieldTypes, string, Filter.Custom>
    >();
  });

  it("validates a tree's shape with the runtime Ast schema", () => {
    const is = Schema.is(Filter.Ast);
    expect(is({ _tag: "Compare", op: "gt", field: "age", value: 18 })).toBe(true);
    expect(is({ _tag: "In", field: "status", values: ["a"] })).toBe(true);
    expect(
      is({
        _tag: "And",
        members: [{ _tag: "Not", member: { _tag: "IsNull", field: "x", negated: true } }],
      }),
    ).toBe(true);
    expect(is({ _tag: "Or", members: [] })).toBe(true);
    // literals are open: their types come from the resource declaration
    expect(is({ _tag: "Compare", op: "eq", field: "when", value: now() })).toBe(true);
    // …but the shape is closed
    expect(is({ _tag: "Compare", op: "like", field: "age", value: 18 })).toBe(false);
    expect(is({ _tag: "In", field: "status", values: [] })).toBe(false);
    expect(is({ _tag: "Not", member: undefined })).toBe(false);
    expect(is({ _tag: "Between", field: "age" })).toBe(false);
    expect(is({ _tag: "And", members: [{ _tag: "Compare", op: "eq", field: 1, value: 1 }] })).toBe(
      false,
    );
    expect(
      Schema.decodeSync(Filter.Ast)({ _tag: "Compare", op: "gt", field: "age", value: 18 }),
    ).toEqual(Filter.gt("age", 18));
    expectTypeOf<typeof Filter.Ast.Type>().toEqualTypeOf<Filter.Node>();
  });

  describe("normalise", () => {
    const Article = Resource("articles", {
      attributes: {
        status: attribute(Schema.String, { filter: true }),
        age: attribute(Schema.Finite, { filter: true }),
        when: attribute(Schema.DateFromString, { filter: ["eq", "in"] }),
      },
    });
    const fields = filterable(Article);

    it("sorts and deduplicates In values by encoded string, members by the node order", () => {
      expect(Filter.normalise(Filter.isIn("age", [3, 1, 3, 10]), fields)).toEqual(
        Filter.isIn("age", [1, 10, 3]),
      );
      expect(
        Filter.normalise(
          Filter.and(
            Filter.eq("status", "open"),
            Filter.isIn("age", [3, 1, 3]),
            Filter.eq("status", "open"),
          ),
          fields,
        ),
      ).toEqual(Filter.and(Filter.isIn("age", [1, 3]), Filter.eq("status", "open")));
      // dates sort by their ISO encoding
      const firstDate = at("2026-01-01T00:00:00.000Z");
      const secondDate = at("2025-01-01T00:00:00.000Z");
      expect(
        Filter.normalise(Filter.isIn("when", [firstDate, secondDate, firstDate]), fields),
      ).toEqual(Filter.isIn("when", [secondDate, firstDate]));
    });

    it("keeps the type of the tree", () => {
      const tree = Filter.and(Filter.eq("status", "open"));
      expectTypeOf(Filter.normalise(tree, fields)).toEqualTypeOf<typeof tree>();
    });

    it("throws for an unknown field, a refused literal or an empty list", () => {
      expect(() => Filter.normalise(Filter.eq("nope", 1), fields)).toThrow(
        /Unknown filter field "nope"/,
      );
      expect(() => Filter.normalise(Filter.eq("age", "abc"), fields)).toThrow();
      expect(() =>
        // @ts-expect-error: deliberately ill-typed, to reach the runtime check.
        Filter.normalise({ _tag: "In", field: "age", values: [] }, fields),
      ).toThrow(/at least one value/);
    });
  });

  it("fixes the profile URI", () => {
    expect(Filter.PROFILE_URI).toBe(
      "https://thomasfosterau.github.io/effect-jsonapi/profiles/filter-grammar/v1",
    );
  });
});
