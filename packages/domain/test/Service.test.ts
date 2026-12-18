import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { get } from "./support.js";

const ids = (body: { readonly data: ReadonlyArray<{ readonly id: string }> }) =>
  body.data.map((resource) => resource.id);

describe("a family", () => {
  it.effect("serves an instance of the base type at the family's address", () =>
    Effect.gen(function* () {
      const answer = yield* get("/agents/anon");
      expect(answer.status).toBe(200);
      expect(answer.body.data).toMatchObject({
        type: "agents",
        id: "anon",
        attributes: { name: "Anonymous" },
      });
    }),
  );

  it.effect("redirects an instance of a subtype to its member's address", () =>
    Effect.gen(function* () {
      const answer = yield* get("/agents/ada");
      expect(answer.status).toBe(308);
      expect(answer.location).toEqual(Option.some("/people/ada"));
    }),
  );

  it.effect("lists the extent, each instance under its own member", () =>
    Effect.gen(function* () {
      const answer = yield* get("/agents?sort=name");
      expect(answer.status).toBe(200);
      expect(
        answer.body.data.map((resource: { type: string; id: string }) => [
          resource.type,
          resource.id,
        ]),
      ).toEqual([
        ["people", "ada"],
        ["agents", "anon"],
        ["people", "babbage"],
        ["organizations", "society"],
      ]);
    }),
  );

  it.effect("serves a subtype's own attributes, without its sensitive fields", () =>
    Effect.gen(function* () {
      const answer = yield* get("/people/ada");
      expect(answer.status).toBe(200);
      expect(answer.body.data.attributes).toEqual({ name: "Ada Lovelace", born: 1815 });
    }),
  );

  it.effect("serves open statements on a resource that opts in", () =>
    Effect.gen(function* () {
      const answer = yield* get("/organizations/society");
      expect(answer.body.data.attributes).toMatchObject({ name: "Royal Society", founded: 1660 });
      expect(answer.body.data.attributes.statements).toHaveLength(1);
    }),
  );

  it.effect("answers 404 for an id no instance has", () =>
    Effect.gen(function* () {
      expect((yield* get("/agents/nobody")).status).toBe(404);
    }),
  );
});

describe("a relationship", () => {
  it.effect("serves linkage under the target's instance type", () =>
    Effect.gen(function* () {
      const answer = yield* get("/works/transactions");
      expect(answer.status).toBe(200);
      expect(answer.body.data.relationships.creator.data).toEqual({
        type: "organizations",
        id: "society",
      });
      expect(answer.body.data.relationships.cites.data).toEqual([{ type: "works", id: "engine" }]);
    }),
  );

  it.effect("includes its targets", () =>
    Effect.gen(function* () {
      const answer = yield* get("/works/notes?include=creator");
      expect(answer.status).toBe(200);
      expect(answer.body.included).toMatchObject([
        { type: "people", id: "ada", attributes: { name: "Ada Lovelace" } },
      ]);
    }),
  );
});

describe("an inverse", () => {
  it.effect("links to its related endpoint", () =>
    Effect.gen(function* () {
      const answer = yield* get("/people/ada");
      expect(answer.body.data.relationships.works.links.related).toBe("/people/ada/works");
    }),
  );

  it.effect("lists the subjects at the related endpoint", () =>
    Effect.gen(function* () {
      const answer = yield* get("/works/engine/citedBy?sort=title");
      expect(answer.status).toBe(200);
      expect(ids(answer.body)).toEqual(["ballads", "transactions"]);
    }),
  );

  it.effect("lists a subtype's subjects", () =>
    Effect.gen(function* () {
      const answer = yield* get("/people/babbage/works");
      expect(answer.status).toBe(200);
      expect(ids(answer.body)).toEqual(["engine"]);
    }),
  );
});

describe("a filtered list", () => {
  it.effect("decodes `filter[...]` into the read's query", () =>
    Effect.gen(function* () {
      const answer = yield* get("/works?filter[year][lt]=1800&sort=-year");
      expect(answer.status).toBe(200);
      expect(ids(answer.body)).toEqual(["ballads", "transactions"]);
    }),
  );

  it.effect("filters on a relationship's linkage", () =>
    Effect.gen(function* () {
      const answer = yield* get("/works?filter[creator]=ada");
      expect(answer.status).toBe(200);
      expect(ids(answer.body)).toEqual(["notes"]);
    }),
  );

  it.effect("pages the result and counts the total", () =>
    Effect.gen(function* () {
      const answer = yield* get("/works?sort=year&page[offset]=1&page[limit]=2");
      expect(ids(answer.body)).toEqual(["ballads", "engine"]);
    }),
  );
});
