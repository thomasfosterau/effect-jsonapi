import { describe, expect, it } from "vite-plus/test";
import * as Option from "effect/Option";
import * as Query from "@thomasfosterau/effect-ext/Query";
import { Filter } from "@thomasfosterau/effect-jsonapi";
import { Filter as DomainFilter } from "@thomasfosterau/effect-jsonapi-domain";

// Rows whose `year` is missing make every comparison on it UNKNOWN under the filter profile.
const rows = [
  { id: "a", year: 1800, title: "Alpha" },
  { id: "b", year: 1900, title: "Beta" },
  { id: "c", title: "Gamma" },
];

const matching = (node: Filter.Node) =>
  Query.run(Query.where(Query.make(), DomainFilter.toExpr(node)), rows).map((row) => row.id);

describe("toExpr", () => {
  it.each([
    ["a negated comparison", Filter.not(Filter.lt("year", 1850)), ["b"]],
    ["a negated membership", Filter.not(Filter.isIn("year", [1800])), ["b"]],
    [
      "a negated conjunction",
      Filter.not(Filter.and(Filter.eq("year", 1800), Filter.eq("title", "Alpha"))),
      // c: UNKNOWN AND FALSE is FALSE, so its negation is TRUE.
      ["b", "c"],
    ],
    [
      "a negated disjunction",
      Filter.not(Filter.or(Filter.eq("year", 1800), Filter.eq("title", "Gamma"))),
      ["b"],
    ],
    ["a double negation", Filter.not(Filter.not(Filter.gt("year", 1850))), ["b"]],
  ] as const)("holds only where %s is TRUE, never on a missing value", (_, node, ids) => {
    expect(matching(node)).toEqual(ids);
  });

  it("holds a negated text match only on a present value", () => {
    const titled = Query.where(
      Query.make(),
      DomainFilter.toExpr(Filter.not(Filter.contains("title", "et"))),
    );
    expect(Query.run(titled, [...rows, { id: "d" }]).map((row) => row.id)).toEqual(["a", "c"]);
  });

  it("matches a missing value by IS NULL, and a present one by its negation", () => {
    expect(matching(Filter.isNull("year"))).toEqual(["c"]);
    expect(matching(Filter.not(Filter.isNull("year")))).toEqual(["a", "b"]);
    expect(matching(Filter.isNull("year", true))).toEqual(["a", "b"]);
  });

  it("compares a decoded Option literal by its inner value", () => {
    expect(matching(Filter.eq("year", Option.some(1900)))).toEqual(["b"]);
  });

  it("throws UnsupportedOperator for a custom operator", () => {
    const near = Filter.operator("near");
    expect(() => DomainFilter.toExpr(Filter.custom(near, "year", 1800))).toThrow(
      DomainFilter.UnsupportedOperator,
    );
  });
});

describe("toQuery", () => {
  it("breaks sort ties by id and windows by offset and limit", () => {
    const query = DomainFilter.toQuery({
      sort: [{ field: "title", direction: "desc" }],
      page: { offset: 1, limit: 1 },
    });
    expect(query.sort).toEqual([
      { field: "title", direction: "desc" },
      { field: "id", direction: "asc" },
    ]);
    expect(Query.run(query, rows).map((row) => row.id)).toEqual(["b"]);
  });

  it("windows a page number and size", () => {
    const query = DomainFilter.toQuery({ page: { number: 2, size: 2 } });
    expect([query.offset, query.limit]).toEqual([2, Option.some(2)]);
  });
});
