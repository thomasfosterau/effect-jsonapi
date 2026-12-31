/**
 * Benchmarks for the document pipeline, over this example's resources
 * (issue #823). Run with `vp run bench` from the repo root (or
 * `vp test bench` here); see docs/performance.md for baselines and how to
 * compare a branch against them. Not a gate.
 *
 * Vitest v5 runs benchmarks through the `bench` test fixture.
 */
import { test } from "vite-plus/test";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  Atomic,
  Filter,
  FlatQuery,
  Handlers,
  Query,
  Resource,
} from "@thomasfosterau/effect-jsonapi";
import { beverages, exotic, tokyo } from "../handlers.js";
import { Category, Product, Supplier } from "../resources.js";

// 100 products, each linked to a category and a supplier.
const categories = [
  beverages,
  Category.make({
    id: Category.Id.make("c2"),
    attributes: { name: "Condiments", description: "" },
  }),
];
const suppliers = [exotic, tokyo];
const products: Array<Product> = Array.map(Array.range(1, 100), (count) =>
  Product.make({
    id: Product.Id.make(`p${count}`),
    attributes: {
      name: `Product ${count}`,
      unitPrice: count,
      unitsInStock: count % 20,
      discontinued: count % 7 === 0,
    },
    relationships: {
      category: { data: Category.ref(Category.Id.make(count % 2 === 0 ? "1" : "c2")) },
      supplier: { data: Supplier.ref(Supplier.Id.make(count % 2 === 0 ? "1" : "2")) },
    },
  }),
);

const targets = {
  categories: () => Effect.succeed(categories),
  suppliers: () => Effect.succeed(suppliers),
};

// oxlint-disable-next-line effect/effect-run-in-body -- a bench callback is synchronous; this file is the test harness
const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);

test("include walk, two hops over 100 resources", async ({ bench }) => {
  await bench("resolveIncluded category+supplier x100", () => {
    run(Handlers.resolveIncluded(products, Option.some(["category", "supplier"]), targets));
  }).run();
});

test("collection document encode + serialise, 100 resources with included", async ({ bench }) => {
  const included = run(
    Handlers.resolveIncluded(products, Option.some(["category", "supplier"]), targets),
  );
  await bench("collection + stringify", () => {
    const document = Handlers.collection(products, {
      included: Option.getOrElse(included, () => []),
      self: "/products",
    });
    // oxlint-disable-next-line effect/avoid-direct-json -- the bench measures raw serialisation cost
    JSON.stringify(document);
  }).run();
});

// A bench-local resource whose `name` is filterable (the grammar is what is
// benched, not the example's schema).
const BenchProduct = Resource.make("benchProducts", {
  attributes: { name: Resource.attribute(Schema.String, { filter: true }) },
});

test("filter grammar: a 50-condition tree encodes and decodes", async ({ bench }) => {
  const tree = Filter.and(
    ...Array.map(Array.range(1, 50), (count) => Filter.eq("name", `Product ${count}`)),
  );
  const codec = Query.Filter(BenchProduct);
  await bench("encode+decode", () => {
    const wire = Schema.encodeSync(codec)(tree);
    Schema.decodeSync(codec)(wire);
  }).run();
});

test("Query.canonical on a large query", async ({ bench }) => {
  const schema = FlatQuery.listInput({ maxLimit: 100 });
  const canonical = Query.canonical(schema);
  await bench("canonical", () => {
    canonical({
      offset: 0,
      limit: 25,
      sort: [
        { field: "name", direction: "asc" },
        { field: "unitPrice", direction: "desc" },
        { field: "id", direction: "desc" },
      ],
    });
  }).run();
});

test("sparse fieldsets: a fields[products] value decodes and encodes", async ({ bench }) => {
  const fieldset = Query.Fieldset(Product);
  await bench("decode+encode", () => {
    const decoded = Schema.decodeSync(fieldset)("name,unitPrice,category");
    Schema.encodeSync(fieldset)(decoded);
  }).run();
});

test("atomic request: 50 operations encode + decode", async ({ bench }) => {
  const Request = Atomic.RequestDocument([Product]);
  const operations = Array.map(Array.range(1, 50), (count) =>
    Atomic.add(Product, {
      lid: `op${count}`,
      attributes: {
        name: `Product ${count}`,
        unitPrice: count,
        unitsInStock: count % 20,
        discontinued: count % 7 === 0,
      },
      relationships: {
        category: { data: Category.ref(Category.Id.make(count % 2 === 0 ? "1" : "c2")) },
        supplier: { data: Supplier.ref(Supplier.Id.make(count % 2 === 0 ? "1" : "2")) },
      },
    }),
  );
  await bench("encode+decode", () => {
    const wire = Schema.encodeSync(Request)({ "atomic:operations": operations });
    Schema.decodeSync(Request)(wire);
  }).run();
});
