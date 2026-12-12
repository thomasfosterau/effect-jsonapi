import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import * as Effect from "effect/Effect";
import { serve } from "./support.js";

const work = (slug: string, year: number, cites: ReadonlyArray<string> = []) => ({
  type: "works",
  attributes: { title: slug.toUpperCase(), year, slug },
  relationships: {
    creator: { data: { type: "people", id: "ada" } },
    cites: { data: cites.map((id) => ({ type: "works", id })) },
  },
});

describe("create", () => {
  it.effect("runs the creating command and answers the stored resource", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const api = yield* serve();
        const created = yield* api.post("/works", { data: work("sketch", 1842, ["notes"]) });
        expect(created.status).toBe(201);
        expect(created.body.data).toMatchObject({
          type: "works",
          id: "sketch",
          attributes: { title: "SKETCH", year: 1842, slug: "sketch", views: 0 },
          relationships: {
            creator: { data: { type: "people", id: "ada" } },
            cites: { data: [{ type: "works", id: "notes" }] },
          },
        });
        const citing = (yield* api.get("/works/notes/citedBy")).body.data;
        expect(citing.map((resource: { id: string }) => resource.id)).toContain("sketch");
      }),
    ),
  );

  it.effect("answers 409 for an id that is taken", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const api = yield* serve();
        const answer = yield* api.post("/works", { data: work("notes", 1843) });
        expect(answer.status).toBe(409);
      }),
    ),
  );

  it.effect("answers the aggregate's rejection as the mapped error", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const api = yield* serve();
        const answer = yield* api.post("/works", { data: work("future", 3000) });
        expect(answer.status).toBe(422);
        expect(answer.body.errors[0].detail).toBe("3000 is in the future");
        expect((yield* api.get("/works/future")).status).toBe(404);
      }),
    ),
  );
});

describe("update", () => {
  it.effect("runs the command for the changed fields", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const api = yield* serve();
        const answer = yield* api.patch("/works/notes", {
          data: { type: "works", id: "notes", attributes: { title: "Sketch of the Engine" } },
        });
        expect(answer.status).toBe(200);
        expect(answer.body.data.attributes).toMatchObject({
          title: "Sketch of the Engine",
          year: 1843,
        });
      }),
    ),
  );

  it.effect("answers 404 for an id no instance has", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const api = yield* serve();
        const answer = yield* api.patch("/works/nowhere", {
          data: { type: "works", id: "nowhere", attributes: { title: "Nothing" } },
        });
        expect(answer.status).toBe(404);
      }),
    ),
  );
});

describe("delete", () => {
  it.effect("archives the instance, which then takes no other command", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const api = yield* serve();
        expect((yield* api.delete("/works/ballads")).status).toBe(204);
        const archived = yield* api.get("/works/ballads");
        expect(archived.body.data.attributes.archivedAt).not.toBeNull();
        const answer = yield* api.patch("/works/ballads", {
          data: { type: "works", id: "ballads", attributes: { title: "Ballads" } },
        });
        expect(answer.status).toBe(409);
      }),
    ),
  );
});

describe("an atomic request", () => {
  it.effect("commits every operation in one transaction", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const api = yield* serve();
        const answer = yield* api.post("/operations", {
          "atomic:operations": [
            { op: "add", data: work("first", 1850) },
            { op: "add", data: work("second", 1851, ["first"]) },
            {
              op: "update",
              data: { type: "works", id: "notes", attributes: { year: 1844 } },
            },
          ],
        });
        expect(answer.status).toBe(200);
        expect(answer.body["atomic:results"]).toHaveLength(3);
        expect((yield* api.get("/works/second")).body.data.relationships.cites.data).toEqual([
          { type: "works", id: "first" },
        ]);
        expect((yield* api.get("/works/notes")).body.data.attributes.year).toBe(1844);
      }),
    ),
  );

  it.effect("rolls every operation back when one is rejected", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const api = yield* serve();
        const answer = yield* api.post("/operations", {
          "atomic:operations": [
            { op: "add", data: work("first", 1850) },
            {
              op: "update",
              data: { type: "works", id: "notes", attributes: { title: "Revised" } },
            },
            {
              op: "update",
              data: { type: "works", id: "engine", attributes: { year: 3000 } },
            },
          ],
        });
        expect(answer.status).toBe(422);
        expect((yield* api.get("/works/first")).status).toBe(404);
        expect((yield* api.get("/works/notes")).body.data.attributes.title).toBe("Notes");
      }),
    ),
  );
});
