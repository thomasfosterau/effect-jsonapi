import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import * as Effect from "effect/Effect";
import { get, serve } from "./support.js";

const french = { "accept-language": "de, fr-CA;q=0.9, en;q=0.5" };

const titles = (body: {
  readonly data: ReadonlyArray<{ readonly attributes: { readonly title: string } }>;
}) => body.data.map((resource) => resource.attributes.title);

const varies = (header = "") => header.split(",").map((field) => field.trim().toLowerCase());

describe("Accept-Language", () => {
  it.effect("serves the first locale the instance carries, and names it", () =>
    Effect.gen(function* () {
      const answer = yield* get("/works/notes", french);
      expect(answer.body.data.attributes.title).toBe("Annotations");
      expect(answer.headers["content-language"]).toBe("fr");
      expect(varies(answer.headers["vary"])).toEqual(
        expect.arrayContaining(["accept", "accept-language"]),
      );
    }),
  );

  it.effect("falls back to the base locale when none matches, or none is asked for", () =>
    Effect.gen(function* () {
      const unmatched = yield* get("/works/notes", { "accept-language": "ja" });
      expect(unmatched.body.data.attributes.title).toBe("Notes");
      expect(unmatched.headers["content-language"]).toBe("en");
      const unasked = yield* get("/works/notes");
      expect(unasked.body.data.attributes.title).toBe("Notes");
      expect(unasked.headers["content-language"]).toBe("en");
      const anything = yield* get("/works/notes", { "accept-language": "*, fr;q=0.5" });
      expect(anything.headers["content-language"]).toBe("en");
      const refused = yield* get("/works/notes", { "accept-language": "fr;q=0" });
      expect(refused.headers["content-language"]).toBe("en");
    }),
  );

  it.effect("sorts and filters a collection in the locale it serves", () =>
    Effect.gen(function* () {
      const sorted = yield* get("/works?sort=title", french);
      expect(titles(sorted.body)).toEqual(["Annotations", "Ballads", "Machine", "Transactions"]);
      const filtered = yield* get("/works?filter[title]=Machine", french);
      expect(titles(filtered.body)).toEqual(["Machine"]);
    }),
  );

  it.effect("serves included resources in it", () =>
    Effect.gen(function* () {
      const answer = yield* get("/works/transactions?include=cites", french);
      expect(answer.body.included[0].attributes.title).toBe("Machine");
      expect(answer.headers["content-language"]).toBe("fr");
    }),
  );

  it.effect("names every locale a collection's resources fall back to", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const api = yield* serve();
        yield* api.patch(
          "/works/notes",
          { data: { type: "works", id: "notes", attributes: { title: "Notizen" } } },
          { "content-language": "de" },
        );
        const answer = yield* api.get("/works?sort=year", { "accept-language": "de" });
        expect(titles(answer.body)).toEqual(["Transactions", "Ballads", "Engine", "Notizen"]);
        expect(answer.headers["content-language"]).toBe("en, de");
      }),
    ),
  );

  it.effect("doesn't name the locale of a related collection's owner", () =>
    Effect.gen(function* () {
      const answer = yield* get("/works/engine/citedBy", french);
      expect(titles(answer.body)).toHaveLength(2);
      expect(answer.headers["content-language"]).toBeUndefined();
    }),
  );

  it.effect("names no locale for a document without translatable text, or an error", () =>
    Effect.gen(function* () {
      const person = yield* get("/people/ada", french);
      expect(person.headers["content-language"]).toBeUndefined();
      const missing = yield* get("/works/nothing", french);
      expect(missing.status).toBe(404);
      expect(missing.headers["content-language"]).toBeUndefined();
      expect(varies(missing.headers["vary"])).toContain("accept-language");
    }),
  );
});

describe("Content-Language", () => {
  const revised = (title: string) => ({
    data: { type: "works", id: "notes", attributes: { title } },
  });

  it.effect("is the locale an update writes, and answers in", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const api = yield* serve();
        const answer = yield* api.patch("/works/notes", revised("Notizen"), {
          "content-language": "DE",
          "accept-language": "en",
        });
        expect(answer.status).toBe(200);
        expect(answer.body.data.attributes.title).toBe("Notizen");
        expect(answer.headers["content-language"]).toBe("de");
        const english = yield* api.get("/works/notes");
        expect(english.body.data.attributes.title).toBe("Notes");
      }),
    ),
  );

  it.effect("leaves an update without one in the base locale", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const api = yield* serve();
        yield* api.patch("/works/notes", revised("Remarks"));
        expect((yield* api.get("/works/notes")).body.data.attributes.title).toBe("Remarks");
        const unchanged = yield* api.get("/works/notes", french);
        expect(unchanged.body.data.attributes.title).toBe("Annotations");
      }),
    ),
  );

  it.effect("is the base locale of what a create writes", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const api = yield* serve();
        const created = yield* api.post(
          "/works",
          {
            data: {
              type: "works",
              attributes: { title: "Croquis", year: 1842, slug: "croquis" },
              relationships: {
                creator: { data: { type: "people", id: "ada" } },
                cites: { data: [] },
              },
            },
          },
          { "content-language": "fr" },
        );
        expect(created.status).toBe(201);
        expect(created.headers["content-language"]).toBe("fr");
        const read = yield* api.get("/works/croquis", { "accept-language": "en" });
        expect(read.headers["content-language"]).toBe("fr");
      }),
    ),
  );

  it.effect("applies to every operation of an atomic request", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const api = yield* serve();
        const answer = yield* api.post(
          "/operations",
          { "atomic:operations": [{ op: "update", data: revised("Notizen").data }] },
          { "content-language": "de" },
        );
        expect(answer.status).toBe(200);
        expect(answer.body["atomic:results"][0].data.attributes.title).toBe("Notizen");
        expect(answer.headers["content-language"]).toBe("de");
      }),
    ),
  );

  it.effect("answers 400 unless it is one language tag, and writes nothing", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const api = yield* serve();
        const answer = yield* api.patch("/works/notes", revised("Both"), {
          "content-language": "en, fr",
        });
        expect(answer.status).toBe(400);
        expect(answer.body.errors[0].status).toBe("400");
        expect((yield* api.get("/works/notes")).body.data.attributes.title).toBe("Notes");
      }),
    ),
  );
});
