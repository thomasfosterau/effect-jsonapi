/**
 * The document assembler, pinned against the consuming applications'
 * assembler corpus: the envelope shape, link coercion, the capability meta,
 * sparse fieldsets, the collection's pagination math, the `included` walk
 * with its whitelist / depth guards and its batching, and the §8.4
 * relationship document.
 */
import * as HashSet from "effect/HashSet";
import * as Option from "effect/Option";
import { it } from "@effect/vitest";
import * as Array from "effect/Array";
import * as DateTime from "effect/DateTime";
import { assert, describe, expect } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as ApiError from "./ApiError.js";
import * as Assemble from "./Assemble.js";
import type * as Handlers from "./Handlers.js";
import { unlinkedIncluded } from "./internal/linkage.js";
import * as Query from "./Query.js";
import { definedMember } from "./internal/members.js";

const isoDate = (input: string): Date => DateTime.toDateUtc(DateTime.makeUnsafe(input));

// The walk reads a document as JSON, so a typed one is checked as JSON first.
const onWire = Schema.decodeUnknownSync(Schema.JsonObject);

interface User {
  readonly id: string;
  readonly role: "user" | "editor" | "admin";
}
const ADMIN: User = { id: "u-admin", role: "admin" };
const EDITOR: User = { id: "u-editor", role: "editor" };
const NON_ADMIN: User = { id: "u-user", role: "user" };

/** The reference-data rule: admins write, everyone else reads. */
const adminCapabilities = Assemble.roleCapabilities((viewer?: User) => viewer?.role === "admin");

/** The applications' family rule: political types by role, ingested types never. */
const POLITICAL = HashSet.make("people", "places");
// A resource both the assembler and an include target take.
type Fixture = Assemble.ResourceLike & Handlers.ResourceValue;

const familyCapabilities = (resource: Assemble.ResourceLike, viewer?: User) =>
  HashSet.has(POLITICAL, resource.type)
    ? adminCapabilities(resource, viewer)
    : { canEdit: false, canDelete: false };

const person = (id: string): Fixture => ({
  type: "people",
  id,
  attributes: {
    name: `Person ${id}`,
    slug: `person-${id}`,
    createdAt: isoDate("2026-01-01T00:00:00Z"),
  },
  relationships: {
    birthPlace: {
      data: { type: "places", id: "place-1" },
      links: { related: new URL(`https://example.test/people/${id}/birthPlace`) },
    },
    officeHoldings: {
      data: [],
      links: { related: `https://example.test/people/${id}/officeHoldings` },
    },
  },
  links: { self: new URL(`https://example.test/people/${id}`) },
});

const contest = (id: string): Fixture => ({
  type: "contests",
  id,
  attributes: { name: `Contest ${id}` },
  relationships: {
    election: { data: { type: "elections", id: "election-1" } },
    candidates: {
      data: [
        { type: "candidates", id: "c-1" },
        { type: "candidates", id: "c-2" },
      ],
    },
  },
  links: { self: `https://example.test/contests/${id}` },
});

const place: Fixture = {
  type: "places",
  id: "place-1",
  attributes: { name: "Sydney" },
};
const election: Fixture = {
  type: "elections",
  id: "election-1",
  attributes: { name: "House" },
  relationships: { electionEvent: { data: { type: "election-events", id: "event-1" } } },
};
const event: Fixture = { type: "election-events", id: "event-1", attributes: {} };
const candidate = (id: string, party?: string): Fixture => ({
  type: "candidates",
  id,
  attributes: {},
  ...definedMember(
    "relationships",
    party === undefined ? undefined : { party: { data: { type: "parties", id: party } } },
  ),
});
const party = (id: string): Fixture => ({ type: "parties", id, attributes: {} });

/** A loader registry over a fixed set of resources, recording every call. */
const registry = (known: ReadonlyArray<Fixture>) => {
  const calls: Array<{ type: string; ids: ReadonlyArray<string> }> = [];
  const target =
    (type: string): Handlers.IncludeTarget =>
    (ids) =>
      Effect.sync(() => {
        calls.push({ type, ids });
        return known.filter((fixture) => fixture.type === type && ids.includes(fixture.id));
      });
  const targets = Record.fromEntries(
    Array.dedupe(known.map((fixture) => fixture.type)).map((type) => [type, target(type)]),
  ) satisfies Handlers.IncludeTargets;
  return { calls, targets };
};

// A free-form resource read from JSON text, as a handler gets one from a
// database driver, and the JSON text a value serialises to.
const OpenRecord = Schema.Record(Schema.String, Schema.Unknown);
const parseResource = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.String,
      id: Schema.String,
      attributes: OpenRecord,
      meta: Schema.optionalKey(OpenRecord),
    }),
  ),
);
const toJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const ids = (resources?: ReadonlyArray<Assemble.ResourceLike>) =>
  resources?.map((resource) => `${resource.type}:${resource.id}`);

describe("Assemble.resource", () => {
  it.effect("wraps a resource in a JSON:API document with the jsonapi member and a self link", () =>
    Effect.gen(function* () {
      const document = yield* Assemble.resource(person("p1"));
      expect(document.jsonapi).toEqual({ version: "1.1" });
      expect(document.data.type).toBe("people");
      expect(document.data.id).toBe("p1");
      expect(document.links?.self).toBe("https://example.test/people/p1");
      expect(document.data.attributes["name"]).toBe("Person p1");
    }),
  );

  it.effect("coerces URL `links.self` and relationship `links.related` to wire strings", () =>
    Effect.gen(function* () {
      const document = yield* Assemble.resource(person("p1"));
      expect(Predicate.isString(document.data.links?.self)).toBe(true);
      const rels = document.data.relationships;
      expect(rels).toHaveProperty(
        ["birthPlace", "links", "related"],
        "https://example.test/people/p1/birthPlace",
      );
      expect(rels).toHaveProperty(
        ["officeHoldings", "links", "related"],
        "https://example.test/people/p1/officeHoldings",
      );
    }),
  );

  it.effect(
    "stamps canEdit / canDelete per the hook: true for an admin, false for everyone else",
    () =>
      Effect.gen(function* () {
        const stamped = (viewer?: User) =>
          Assemble.resource(person("p1"), { viewer, capabilities: familyCapabilities });
        expect((yield* stamped(ADMIN)).data.meta).toEqual({ canEdit: true, canDelete: true });
        expect((yield* stamped(NON_ADMIN)).data.meta).toEqual({ canEdit: false, canDelete: false });
        expect((yield* stamped(EDITOR)).data.meta).toEqual({ canEdit: false, canDelete: false });
        expect((yield* stamped()).data.meta).toEqual({ canEdit: false, canDelete: false });
      }),
  );

  it.effect("writes the capability members under the names given", () =>
    Effect.gen(function* () {
      const names = { canEdit: "editable", canDelete: "deletable" };
      const role = Assemble.roleCapabilities((viewer?: User) => viewer?.role === "admin", names);
      const owned = Assemble.ownedCapabilities({
        viewerId: (viewer?: User) => Option.fromUndefinedOr(viewer?.id),
        names: { canDelete: "removable" },
      });
      const stamped = (capabilities: typeof role) =>
        Assemble.resource(
          { ...person("a"), relationships: { owner: { data: { type: "users", id: ADMIN.id } } } },
          { viewer: ADMIN, capabilities },
        );
      expect((yield* stamped(role)).data.meta).toEqual({ editable: true, deletable: true });
      expect((yield* stamped(owned)).data.meta).toEqual({ canEdit: true, removable: true });
    }),
  );

  it.effect("keys the rule off the resource type, so an ingested family is never editable", () =>
    Effect.gen(function* () {
      const document = yield* Assemble.resource(contest("x"), {
        viewer: ADMIN,
        capabilities: familyCapabilities,
      });
      expect(document.data.meta).toEqual({ canEdit: false, canDelete: false });
    }),
  );

  it.effect("stamps no meta without a hook, and drops an empty meta for `noCapabilities`", () =>
    Effect.gen(function* () {
      expect((yield* Assemble.resource(person("p1"))).data).not.toHaveProperty("meta");
      const none = yield* Assemble.resource(person("p1"), {
        viewer: ADMIN,
        capabilities: Assemble.noCapabilities,
      });
      expect(none.data).not.toHaveProperty("meta");
      // …but a resource's own meta survives, merged under the hook's members.
      const own = yield* Assemble.resource(
        { ...person("p1"), meta: { score: 1 } },
        { capabilities: adminCapabilities },
      );
      expect(own.data.meta).toEqual({ score: 1, canEdit: false, canDelete: false });
    }),
  );

  it.effect("applies sparse fieldset projection to attributes, by type", () =>
    Effect.gen(function* () {
      const projected = yield* Assemble.resource(person("p1"), { fields: { people: ["name"] } });
      expect(Record.keys(projected.data.attributes)).toEqual(["name"]);
      const untouched = yield* Assemble.resource(person("p1"), { fields: { places: ["name"] } });
      expect(Record.keys(untouched.data.attributes).length).toBeGreaterThan(1);
    }),
  );

  it.effect("omits top-level links when the resource has no self URL", () =>
    Effect.gen(function* () {
      expect((yield* Assemble.resource(place)).links).toBeUndefined();
    }),
  );

  it.effect("resolves a to-one include into `included`, capability-stamped per type", () =>
    Effect.gen(function* () {
      const { calls, targets } = registry([place]);
      const document = yield* Assemble.resource(person("p1"), {
        viewer: ADMIN,
        capabilities: familyCapabilities,
        include: ["birthPlace"],
        includable: ["birthPlace"],
        targets,
      });
      expect(calls).toEqual([{ type: "places", ids: ["place-1"] }]);
      expect(document.included).toHaveLength(1);
      expect(document.included?.[0]).toMatchObject({ type: "places", id: "place-1" });
      expect(document.included?.[0]?.meta).toEqual({ canEdit: true, canDelete: true });
    }),
  );

  it.effect("stamps included members unless `capabilitiesOnIncluded` is false", () =>
    Effect.gen(function* () {
      const stamped = { canEdit: true, canDelete: true };
      const { targets } = registry([place]);
      const options = {
        viewer: ADMIN,
        capabilities: familyCapabilities,
        include: ["birthPlace"],
        includable: ["birthPlace"],
        targets,
      };
      const both = yield* Assemble.resource(person("p1"), options);
      expect(both.data.meta).toEqual(stamped);
      expect(both.included?.[0]?.meta).toEqual(stamped);
      const explicit = yield* Assemble.resource(person("p1"), {
        ...options,
        capabilitiesOnIncluded: true,
      });
      expect(explicit.included?.[0]?.meta).toEqual(stamped);
      const primaryOnly = yield* Assemble.resource(person("p1"), {
        ...options,
        capabilitiesOnIncluded: false,
      });
      expect(primaryOnly.data.meta).toEqual(stamped);
      expect(primaryOnly.included).toHaveLength(1);
      expect(primaryOnly.included?.[0]).not.toHaveProperty("meta");
    }),
  );

  it.effect("emits members the caller resolved beside the walk's, shaped as they are", () =>
    Effect.gen(function* () {
      const own = {
        ...place,
        attributes: { name: "London", population: 9 },
        links: { self: new URL("https://example.test/places/place-1") },
      };
      const options = {
        viewer: ADMIN,
        capabilities: familyCapabilities,
        fields: { places: ["name"] },
        included: [own],
      };
      const document = yield* Assemble.resource(person("p1"), options);
      expect(document.included).toEqual([
        {
          type: "places",
          id: "place-1",
          attributes: { name: "London" },
          links: { self: "https://example.test/places/place-1" },
          meta: { canEdit: true, canDelete: true },
        },
      ]);
      const unstamped = yield* Assemble.resource(person("p1"), {
        ...options,
        capabilitiesOnIncluded: false,
      });
      expect(unstamped.included?.[0]).not.toHaveProperty("meta");
      // The walk loads the same place; the document holds one.
      const { targets } = registry([place]);
      const walked = yield* Assemble.resource(person("p1"), {
        ...options,
        include: ["birthPlace"],
        includable: ["birthPlace"],
        targets,
      });
      expect(ids(walked.included)).toEqual(["places:place-1"]);
    }),
  );

  it.effect(
    "leaves `included` out when the caller resolved nothing new and none was requested",
    () =>
      Effect.gen(function* () {
        const primary = person("p1");
        expect(yield* Assemble.resource(primary, { included: [] })).not.toHaveProperty("included");
        expect(yield* Assemble.resource(primary, { included: [primary] })).not.toHaveProperty(
          "included",
        );
        const requested = yield* Assemble.resource(primary, {
          included: [primary],
          include: ["birthPlace"],
          includable: ["birthPlace"],
        });
        expect(requested.included).toEqual([]);
      }),
  );

  it.effect("resolves a to-many include in one loader call per level", () =>
    Effect.gen(function* () {
      const { calls, targets } = registry([candidate("c-1"), candidate("c-2")]);
      const document = yield* Assemble.resource(contest("x"), {
        include: ["candidates"],
        includable: ["candidates"],
        targets,
      });
      expect(calls).toEqual([{ type: "candidates", ids: ["c-1", "c-2"] }]);
      expect(document.included?.map((wireResource) => wireResource.id)).toEqual(["c-1", "c-2"]);
    }),
  );

  it.effect("walks a nested path level by level and drops a ref that does not resolve", () =>
    Effect.gen(function* () {
      const { targets } = registry([election, event]);
      const document = yield* Assemble.resource(contest("x"), {
        include: ["election.electionEvent", "candidates"],
        includable: ["election", "election.electionEvent", "candidates"],
        targets,
      });
      expect(ids(document.included)).toEqual(["elections:election-1", "election-events:event-1"]);
    }),
  );

  it.effect("walks a second hop off a to-many head, hoisting the whole level, deduplicated", () =>
    Effect.gen(function* () {
      const { calls, targets } = registry([
        candidate("c-1", "party-1"),
        candidate("c-2", "party-1"),
        party("party-1"),
      ]);
      const document = yield* Assemble.resource(contest("x"), {
        include: ["candidates.party"],
        includable: ["candidates", "candidates.party"],
        targets,
      });
      expect(ids(document.included)).toEqual([
        "candidates:c-1",
        "candidates:c-2",
        "parties:party-1",
      ]);
      // Two candidates sharing one party is one read of that party, not two.
      expect(calls.filter((call) => call.type === "parties")).toEqual([
        { type: "parties", ids: ["party-1"] },
      ]);
    }),
  );

  it.effect("emits no `included` when no include is requested", () =>
    Effect.gen(function* () {
      expect(
        yield* Assemble.resource(person("p1"), { includable: ["birthPlace"] }),
      ).not.toHaveProperty("included");
    }),
  );

  it.effect(
    "emits `included: []` for `?include=` with no paths: the request carried `include`",
    () =>
      Effect.gen(function* () {
        // Presence is the signal: `?include=` decodes to `[]`, and a client that
        // supplied `include`, even empty, gets the compound document's key.
        expect(
          (yield* Assemble.resource(person("p1"), { include: [], includable: ["birthPlace"] }))
            .included,
        ).toEqual([]);
      }),
  );

  it.effect("emits `included: []` when include was requested and nothing resolved", () =>
    Effect.gen(function* () {
      // §Fetching Includes: a response to a request carrying `include` MUST be a
      // compound document with an `included` key, even an empty one.
      const validatedOnly = yield* Assemble.resource(person("p1"), {
        include: ["birthPlace"],
        includable: ["birthPlace"],
      });
      expect(validatedOnly.included).toEqual([]);
      // A registry that cannot resolve the ref: the walk answers `[]`.
      const { calls, targets } = registry([party("party-1")]);
      const unresolved = yield* Assemble.resource(person("p1"), {
        include: ["birthPlace"],
        includable: ["birthPlace"],
        targets,
      });
      expect(calls).toEqual([]);
      expect(unresolved.included).toEqual([]);
    }),
  );

  it.effect("rejects an include path outside the whitelist, naming the allowed paths", () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(
        Assemble.resource(person("p1"), { include: ["candidacies"], includable: ["birthPlace"] }),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      const error = yield* Effect.flip(
        Assemble.resource(person("p1"), { include: ["candidacies"], includable: ["birthPlace"] }),
      );
      assert(error instanceof ApiError.UnsupportedIncludePath);
      expect(error.includablePaths).toEqual(["birthPlace"]);
    }),
  );

  it.effect("rejects a path deeper than the cap as a depth error, before the whitelist", () =>
    Effect.gen(function* () {
      const deep = yield* Effect.flip(
        Assemble.resource(person("p1"), { include: ["a.b.c.d"], includable: ["a"] }),
      );
      expect(deep).toBeInstanceOf(ApiError.UnsupportedIncludeDepth);
      // The 400 names the legal paths, as the membership error does.
      expect(ApiError.toDocument(deep).errors[0]?.meta).toEqual({
        path: "a.b.c.d",
        maxDepth: 3,
        includablePaths: ["a"],
      });
      const shallow = yield* Effect.flip(
        Assemble.resource(person("p1"), { include: ["a.b"], includable: ["a"], depth: 1 }),
      );
      expect(shallow).toBeInstanceOf(ApiError.UnsupportedIncludeDepth);
    }),
  );

  it.effect("matches the whole dotted path, not just its head", () =>
    Effect.gen(function* () {
      const head = yield* Effect.flip(
        Assemble.resource(contest("x"), {
          include: ["election.electionEvent"],
          includable: ["election"],
        }),
      );
      expect(head).toBeInstanceOf(ApiError.UnsupportedIncludePath);
      const { targets } = registry([election, event]);
      const whole = yield* Assemble.resource(contest("x"), {
        include: ["election.electionEvent"],
        includable: ["election", "election.electionEvent"],
        targets,
      });
      expect(ids(whole.included)).toEqual(["elections:election-1", "election-events:event-1"]);
    }),
  );
});

describe("Assemble.collection", () => {
  const page = [person("a"), person("b"), person("c")];
  const baseUrl = "https://example.test/people";
  const at = (offset: number, limit: number, totalCount: number) =>
    Assemble.collection(page, { totalCount, offset, limit, baseUrl });

  it.effect("populates meta.totalCount and the jsonapi member", () =>
    Effect.gen(function* () {
      const document = yield* at(0, 10, 42);
      expect(document.meta.totalCount).toBe(42);
      expect(document.jsonapi).toEqual({ version: "1.1" });
    }),
  );

  it.effect("writes the total under `totalCountName` instead of `totalCount`", () =>
    Effect.gen(function* () {
      const document = yield* Assemble.collection(page, {
        totalCount: 42,
        offset: 0,
        limit: 10,
        baseUrl,
        totalCountName: "total",
      });
      expect(document.meta).toEqual({ total: 42 });
      expect(document.meta.total).toBe(42);
    }),
  );

  it.effect("builds first-page links without prev, with next", () =>
    Effect.gen(function* () {
      const document = yield* at(0, 10, 100);
      expect(document.links.first).toContain("page[offset]=0");
      expect(document.links.next).toContain("page[offset]=10");
      expect(document.links.prev).toBeNull();
    }),
  );

  it.effect("builds last-page links with prev, without next", () =>
    Effect.gen(function* () {
      const document = yield* at(20, 10, 25);
      expect(document.links.prev).toContain("page[offset]=10");
      expect(document.links.next).toBeNull();
      expect(document.links.last).toContain("page[offset]=20");
    }),
  );

  it.effect("handles an empty collection by pointing last at offset 0", () =>
    Effect.gen(function* () {
      const document = yield* Assemble.collection([], {
        totalCount: 0,
        offset: 0,
        limit: 10,
        baseUrl,
      });
      expect(document.links.last).toContain("page[offset]=0");
      expect(document.data).toEqual([]);
    }),
  );

  it.effect("carries the request's other query pairs into every link, cursor last", () =>
    Effect.gen(function* () {
      const document = yield* Assemble.collection(page, {
        totalCount: 3,
        offset: 1,
        limit: 1,
        baseUrl,
        query: [
          ["include", "birthPlace"],
          ["filter[q]", "alpha"],
        ],
      });
      expect(document.links).toEqual({
        self: "https://example.test/people?include=birthPlace&filter[q]=alpha&page[offset]=1&page[limit]=1",
        first:
          "https://example.test/people?include=birthPlace&filter[q]=alpha&page[offset]=0&page[limit]=1",
        prev: "https://example.test/people?include=birthPlace&filter[q]=alpha&page[offset]=0&page[limit]=1",
        next: "https://example.test/people?include=birthPlace&filter[q]=alpha&page[offset]=2&page[limit]=1",
        last: "https://example.test/people?include=birthPlace&filter[q]=alpha&page[offset]=2&page[limit]=1",
      });
    }),
  );

  it.effect("stamps per-viewer meta on every resource in data", () =>
    Effect.gen(function* () {
      const document = yield* Assemble.collection(
        page,
        { totalCount: 3, offset: 0, limit: 10, baseUrl },
        { viewer: ADMIN, capabilities: familyCapabilities },
      );
      Array.forEach(document.data, (resource) => {
        expect(resource.meta).toEqual({ canEdit: true, canDelete: true });
      });
    }),
  );

  it.effect(
    "emits pre-resolved included members, link-coerced, and omits the member when empty and unrequested",
    () =>
      Effect.gen(function* () {
        const withIncluded = yield* Assemble.collection(
          page,
          { totalCount: 3, offset: 0, limit: 10, baseUrl },
          {
            included: [
              { ...place, links: { self: new URL("https://example.test/places/place-1") } },
            ],
          },
        );
        expect(withIncluded.included).toHaveLength(1);
        expect(withIncluded.included?.[0]?.links?.self).toBe("https://example.test/places/place-1");
        expect((yield* at(0, 10, 3)).included).toBeUndefined();
        expect(
          (yield* Assemble.collection(
            page,
            { totalCount: 3, offset: 0, limit: 10, baseUrl },
            { included: [] },
          )).included,
        ).toBeUndefined();
        // Members that are all primary data, with no `include` on the request:
        // the dedupe leaves nothing, and there is no request to answer with `[]`.
        expect(
          yield* Assemble.collection(
            [person("a"), place],
            { totalCount: 2, offset: 0, limit: 10, baseUrl },
            { included: [place] },
          ),
        ).not.toHaveProperty("included");
      }),
  );

  it.effect("does not repeat a page member in `included`", () =>
    Effect.gen(function* () {
      // A heterogeneous page: `place-1` is a hit in its own right and the
      // birthplace of the person beside it. The include walk already skips
      // resources the document holds, so it never loads `place-1`; the repeat
      // comes only from the caller's own pre-resolved `included`, which is what
      // the dedupe against primary data has to drop.
      const { calls, targets } = registry([place]);
      const document = yield* Assemble.collection(
        [person("a"), place],
        { totalCount: 2, offset: 0, limit: 10, baseUrl },
        { included: [place], include: ["birthPlace"], includable: ["birthPlace"], targets },
      );
      expect(calls).toEqual([]);
      expect(ids(document.data)).toEqual(["people:a", "places:place-1"]);
      // Every candidate was a hit, but the request carried `include`, so the
      // compound document keeps its `included` key, empty.
      expect(document.included).toEqual([]);
    }),
  );

  it.effect("emits `included: []` when include was requested and nothing resolved", () =>
    Effect.gen(function* () {
      const { calls, targets } = registry([]);
      const document = yield* Assemble.collection(
        page,
        { totalCount: 3, offset: 0, limit: 10, baseUrl },
        { include: ["birthPlace"], includable: ["birthPlace"], targets },
      );
      expect(calls).toEqual([]);
      expect(document.included).toEqual([]);
      // An empty page answers the same way.
      expect(
        (yield* Assemble.collection(
          [],
          { totalCount: 0, offset: 0, limit: 10, baseUrl },
          { include: ["birthPlace"], includable: ["birthPlace"], targets },
        )).included,
      ).toEqual([]);
    }),
  );

  it.effect("emits `included: []` in validate-only mode: include, no registry", () =>
    Effect.gen(function* () {
      const pagination = { totalCount: 3, offset: 0, limit: 10, baseUrl };
      expect(
        (yield* Assemble.collection(page, pagination, {
          include: ["birthPlace"],
          includable: ["birthPlace"],
        })).included,
      ).toEqual([]);
      // `?include=` with no paths is still a request that carried `include`.
      expect(
        (yield* Assemble.collection(page, pagination, { include: [], includable: [] })).included,
      ).toEqual([]);
    }),
  );

  it.effect("resolves the page's include walk in one batch per target type, deduplicated", () =>
    Effect.gen(function* () {
      const { calls, targets } = registry([place]);
      const document = yield* Assemble.collection(
        page,
        { totalCount: 3, offset: 0, limit: 10, baseUrl },
        {
          viewer: NON_ADMIN,
          capabilities: familyCapabilities,
          include: ["birthPlace"],
          includable: ["birthPlace"],
          targets,
        },
      );
      // Three people share one birthplace: one loader call, one id, one member.
      expect(calls).toEqual([{ type: "places", ids: ["place-1"] }]);
      expect(document.included?.map((wireResource) => wireResource.id)).toEqual(["place-1"]);
      expect(document.included?.[0]?.meta).toEqual({ canEdit: false, canDelete: false });
    }),
  );

  it.effect("stamps the page only when `capabilitiesOnIncluded` is false", () =>
    Effect.gen(function* () {
      const stamped = { canEdit: true, canDelete: true };
      const { targets } = registry([place]);
      const document = yield* Assemble.collection(
        page,
        { totalCount: 3, offset: 0, limit: 10, baseUrl },
        {
          viewer: ADMIN,
          capabilities: familyCapabilities,
          capabilitiesOnIncluded: false,
          include: ["birthPlace"],
          includable: ["birthPlace"],
          targets,
        },
      );
      expect(document.data.map((resource) => resource.meta)).toEqual(page.map(() => stamped));
      expect(document.included?.map((wireResource) => wireResource.id)).toEqual(["place-1"]);
      expect(document.included?.[0]).not.toHaveProperty("meta");
    }),
  );
});

describe("Assemble.unpaginatedCollection", () => {
  const whole = [person("a"), person("b"), person("c")];

  it.effect("emits the whole collection with the jsonapi member and no page math", () =>
    Effect.gen(function* () {
      const document = yield* Assemble.unpaginatedCollection(whole);
      expect(ids(document.data)).toEqual(["people:a", "people:b", "people:c"]);
      expect(document.jsonapi).toEqual({ version: "1.1" });
      expect(document).not.toHaveProperty("links");
      expect(document).not.toHaveProperty("meta");
      expect(document).not.toHaveProperty("included");
      expect((yield* Assemble.unpaginatedCollection([])).data).toEqual([]);
    }),
  );

  it.effect("coerces links, stamps per-viewer meta and projects fieldsets on every resource", () =>
    Effect.gen(function* () {
      const document = yield* Assemble.unpaginatedCollection(whole, {
        viewer: ADMIN,
        capabilities: familyCapabilities,
        fields: { people: ["name"] },
      });
      expect(document.data.map((resource) => resource.meta)).toEqual(
        whole.map(() => ({ canEdit: true, canDelete: true })),
      );
      expect(document.data.map((resource) => resource.attributes)).toEqual(
        whole.map((resource) => ({ name: resource.attributes["name"] })),
      );
      expect(document.data.map((resource) => resource.links?.self)).toEqual(
        whole.map((resource) => `https://example.test/people/${resource.id}`),
      );
    }),
  );

  it.effect("resolves the include walk in one batch per target type, deduplicated", () =>
    Effect.gen(function* () {
      const { calls, targets } = registry([place]);
      const document = yield* Assemble.unpaginatedCollection(whole, {
        viewer: NON_ADMIN,
        capabilities: familyCapabilities,
        include: ["birthPlace"],
        includable: ["birthPlace"],
        targets,
      });
      expect(calls).toEqual([{ type: "places", ids: ["place-1"] }]);
      expect(ids(document.included)).toEqual(["places:place-1"]);
      expect(document.included?.[0]?.meta).toEqual({ canEdit: false, canDelete: false });
    }),
  );

  it.effect("leaves included members unstamped when `capabilitiesOnIncluded` is false", () =>
    Effect.gen(function* () {
      const { targets } = registry([place]);
      const document = yield* Assemble.unpaginatedCollection(whole, {
        viewer: ADMIN,
        capabilities: familyCapabilities,
        capabilitiesOnIncluded: false,
        include: ["birthPlace"],
        includable: ["birthPlace"],
        targets,
      });
      expect(document.data.map((resource) => resource.meta)).toEqual(
        whole.map(() => ({ canEdit: true, canDelete: true })),
      );
      expect(ids(document.included)).toEqual(["places:place-1"]);
      expect(document.included?.[0]).not.toHaveProperty("meta");
    }),
  );

  it.effect("walks a nested path level by level", () =>
    Effect.gen(function* () {
      const { targets } = registry([election, event]);
      const document = yield* Assemble.unpaginatedCollection([contest("x"), contest("y")], {
        include: ["election.electionEvent"],
        includable: ["election", "election.electionEvent"],
        targets,
      });
      expect(ids(document.included)).toEqual(["elections:election-1", "election-events:event-1"]);
    }),
  );

  it.effect("rejects an include path outside the whitelist before any loader runs", () =>
    Effect.gen(function* () {
      const { calls, targets } = registry([place]);
      const error = yield* Effect.flip(
        Assemble.unpaginatedCollection(whole, {
          include: ["candidacies"],
          includable: ["birthPlace"],
          targets,
        }),
      );
      expect(error).toBeInstanceOf(ApiError.UnsupportedIncludePath);
      expect(calls).toEqual([]);
    }),
  );

  it.effect("emits pre-resolved included members, deduplicated against the primary data", () =>
    Effect.gen(function* () {
      const withIncluded = yield* Assemble.unpaginatedCollection(whole, {
        included: [{ ...place, links: { self: new URL("https://example.test/places/place-1") } }],
      });
      expect(withIncluded.included?.[0]?.links?.self).toBe("https://example.test/places/place-1");
      // `election-1` is primary data and also in the caller's `included`, beside
      // a candidate the contest links to but the collection doesn't hold. Only
      // the repeat is dropped: the candidate survives, so the assertion fails
      // both when the dedupe is lost and when `included` is dropped wholesale.
      const { calls, targets } = registry([election]);
      const deduped = yield* Assemble.unpaginatedCollection([contest("x"), election], {
        included: [election, candidate("c-1")],
        include: ["election"],
        includable: ["election"],
        targets,
      });
      expect(calls).toEqual([]);
      expect(ids(deduped.data)).toEqual(["contests:x", "elections:election-1"]);
      expect(ids(deduped.included)).toEqual(["candidates:c-1"]);
      expect(yield* Assemble.unpaginatedCollection(whole, { included: [] })).not.toHaveProperty(
        "included",
      );
    }),
  );

  it.effect("emits `included: []` when include was requested and nothing remains", () =>
    Effect.gen(function* () {
      const { calls, targets } = registry([]);
      const unresolved = yield* Assemble.unpaginatedCollection(whole, {
        include: ["birthPlace"],
        includable: ["birthPlace"],
        targets,
      });
      expect(calls).toEqual([]);
      expect(unresolved.included).toEqual([]);
      // Every candidate is already primary data: the dedupe leaves nothing, and
      // the key stays.
      const deduped = yield* Assemble.unpaginatedCollection([contest("x"), election], {
        included: [election],
        include: ["election"],
        includable: ["election"],
        targets,
      });
      expect(ids(deduped.data)).toEqual(["contests:x", "elections:election-1"]);
      expect(deduped.included).toEqual([]);
    }),
  );

  it.effect("emits `included: []` in validate-only mode: include, no registry", () =>
    Effect.gen(function* () {
      expect(
        (yield* Assemble.unpaginatedCollection(whole, {
          include: ["birthPlace"],
          includable: ["birthPlace"],
        })).included,
      ).toEqual([]);
      expect(
        (yield* Assemble.unpaginatedCollection(whole, { include: [], includable: [] })).included,
      ).toEqual([]);
    }),
  );

  it.effect("assembles what `collection` does, less its links and meta", () =>
    Effect.gen(function* () {
      const options = {
        viewer: NON_ADMIN,
        capabilities: familyCapabilities,
        include: ["birthPlace"],
        includable: ["birthPlace"],
        targets: registry([place]).targets,
      };
      const { links, meta, ...paged } = yield* Assemble.collection(
        whole,
        { totalCount: 3, offset: 0, limit: 10, baseUrl: "https://example.test/people" },
        options,
      );
      expect(links.self).toBeDefined();
      expect(meta.totalCount).toBe(3);
      expect(yield* Assemble.unpaginatedCollection(whole, options)).toEqual(paged);
    }),
  );

  describe("with a `self` link", () => {
    const self = "https://example.test/people";
    const query: ReadonlyArray<Query.Pair> = [
      ["include", "birthPlace"],
      ["filter[q]", "Ada Lovelace, & co"],
      ["sort", "-name"],
    ];

    it.effect("emits `links.self` and nothing else at the top level", () =>
      Effect.gen(function* () {
        const document = yield* Assemble.unpaginatedCollection(whole, { self });
        expect(document.links).toEqual({ self });
        expect(document).not.toHaveProperty("meta");
        expect(ids(document.data)).toEqual(["people:a", "people:b", "people:c"]);
        expect(document.jsonapi).toEqual({ version: "1.1" });
      }),
    );

    it.effect("carries the query on `self`, canonicalised as `collection`'s links are", () =>
      Effect.gen(function* () {
        const document = yield* Assemble.unpaginatedCollection(whole, { self, query });
        expect(document.links.self).toBe(
          `${self}?include=birthPlace&filter[q]=Ada%20Lovelace%2C%20%26%20co&sort=-name`,
        );
        expect(document.links.self).toBe(`${self}?${Query.serialise(query)}`);
        // The paginated form serialises the same pairs the same way, its page
        // cursor appended after them.
        const paged = yield* Assemble.collection(whole, {
          totalCount: 3,
          offset: 0,
          limit: 10,
          baseUrl: self,
          query,
        });
        expect(paged.links.first).toBe(`${document.links.self}&page[offset]=0&page[limit]=10`);
        // An empty query leaves `self` as given; a `self` that has a query
        // string of its own is extended rather than given a second `?`.
        expect((yield* Assemble.unpaginatedCollection(whole, { self, query: [] })).links).toEqual({
          self,
        });
        expect(
          (yield* Assemble.unpaginatedCollection(whole, {
            self: `${self}?locale=en`,
            query: [["sort", "name"]],
          })).links.self,
        ).toBe(`${self}?locale=en&sort=name`);
      }),
    );

    it.effect("emits exactly the linkless document when `self` is absent", () =>
      Effect.gen(function* () {
        const options = {
          viewer: NON_ADMIN,
          capabilities: familyCapabilities,
          include: ["birthPlace"],
          includable: ["birthPlace"],
          targets: registry([place]).targets,
        };
        const linkless = yield* Assemble.unpaginatedCollection(whole, options);
        expect(linkless).not.toHaveProperty("links");
        // With `self`, the document is the linkless one plus `links` — the
        // rest is untouched.
        const { links, ...rest } = yield* Assemble.unpaginatedCollection(whole, {
          ...options,
          self,
          query,
        });
        expect(links.self).toBe(`${self}?${Query.serialise(query)}`);
        expect(rest).toStrictEqual(linkless);
      }),
    );
  });

  describe("with a top-level `meta`", () => {
    const self = "https://example.test/people";
    const meta = { generatedAt: "2026-10-08T00:00:00Z", cache: { maxAge: 60 } };
    const options = {
      viewer: NON_ADMIN,
      capabilities: familyCapabilities,
      include: ["birthPlace"],
      includable: ["birthPlace"],
      targets: registry([place]).targets,
    };

    it.effect("emits `meta` as given, beside the per-resource meta it doesn't touch", () =>
      Effect.gen(function* () {
        const document = yield* Assemble.unpaginatedCollection(whole, { ...options, meta });
        expect(document.meta).toStrictEqual(meta);
        expect(document).not.toHaveProperty("links");
        expect(document.data.map((resource) => resource.meta)).toEqual(
          whole.map(() => ({ canEdit: false, canDelete: false })),
        );
        // No page math is added to it: a total is `Assemble.collection`'s.
        expect(document.meta).not.toHaveProperty("totalCount");
      }),
    );

    it.effect("is the meta-less document plus `meta`, with or without `self`", () =>
      Effect.gen(function* () {
        const bare = yield* Assemble.unpaginatedCollection(whole, options);
        const { meta: emitted, ...rest } = yield* Assemble.unpaginatedCollection(whole, {
          ...options,
          meta,
        });
        expect(emitted).toStrictEqual(meta);
        expect(rest).toStrictEqual(bare);

        const query: ReadonlyArray<Query.Pair> = [["sort", "-name"]];
        const linked = yield* Assemble.unpaginatedCollection(whole, { ...options, self, query });
        const { meta: linkedMeta, ...linkedRest } = yield* Assemble.unpaginatedCollection(whole, {
          ...options,
          self,
          query,
          meta,
        });
        expect(linkedMeta).toStrictEqual(meta);
        expect(linkedRest).toStrictEqual(linked);
        expect(linkedRest.links.self).toBe(`${self}?sort=-name`);
      }),
    );

    it.effect("emits exactly the meta-less document when `meta` is absent", () =>
      Effect.gen(function* () {
        const bare = yield* Assemble.unpaginatedCollection(whole, options);
        expect(bare).not.toHaveProperty("meta");
      }),
    );
  });
});

describe("Assemble.relationship", () => {
  it("answers the linkage as data, the extras as included, and the related link", () => {
    const document = Assemble.relationship({
      parent: contest("x"),
      key: "candidates",
      included: [candidate("c-1"), candidate("c-1")],
    });
    expect(document.data).toEqual([
      { type: "candidates", id: "c-1" },
      { type: "candidates", id: "c-2" },
    ]);
    expect(ids(document.included)).toEqual(["candidates:c-1"]);
    expect(document.links).toBeUndefined();
    expect(document.jsonapi).toEqual({ version: "1.1" });
    const withLink = Assemble.relationship({ parent: person("p1"), key: "birthPlace" });
    expect(withLink.data).toEqual({ type: "places", id: "place-1" });
    expect(withLink.links).toEqual({ related: "https://example.test/people/p1/birthPlace" });
  });

  // The primary data names the children, so the parent in `included`
  // was reachable only through a child linking back to it.
  it("leaves the parent out of included, so the document passes the full-linkage walk", () => {
    const parent = contest("x");
    const document = Assemble.relationship({ parent, key: "candidates" });
    expect(document.included).toEqual([]);
    expect(unlinkedIncluded(onWire(document))).toEqual([]);
    const toOne = Assemble.relationship({ parent: person("p1"), key: "birthPlace" });
    expect(toOne.included).toEqual([]);
    expect(unlinkedIncluded(onWire(toOne))).toEqual([]);
    // The children the identifiers name are reachable from them.
    const withChildren = Assemble.relationship({
      parent,
      key: "candidates",
      included: [candidate("c-1"), candidate("c-2")],
    });
    expect(ids(withChildren.included)).toEqual(["candidates:c-1", "candidates:c-2"]);
    expect(unlinkedIncluded(onWire(withChildren))).toEqual([]);
  });

  // Full linkage is checked from the identifiers, as `Handlers.linkage`
  // checks it — with the sparse-fieldset exemption.
  it("throws on an `included` member the identifiers do not reach", () => {
    expect(() =>
      Assemble.relationship({ parent: contest("x"), key: "candidates", included: [place] }),
    ).toThrow(/full linkage violation: included resource "places:place-1"/);
    // Empty linkage reaches nothing.
    expect(() =>
      Assemble.relationship({
        parent: { type: "t", id: "1", attributes: {}, relationships: { one: { data: null } } },
        key: "one",
        included: [place],
      }),
    ).toThrow(/full linkage/);
  });

  it("follows the members' relationships, and exempts the ones `fields` excludes", () => {
    // `GET /contests/x/relationships/election?include=election.electionEvent`:
    // the identifier reaches the election, whose `electionEvent` reaches the event.
    const event = { type: "election-events", id: "event-1", attributes: { name: "2026" } };
    const linked = Assemble.relationship({
      parent: contest("x"),
      key: "election",
      included: [election, event],
    });
    expect(ids(linked.included)).toEqual(["elections:election-1", "election-events:event-1"]);
    // `fields[elections]=name` excludes `electionEvent`: the event is exempt.
    const sparse = Assemble.relationship({
      parent: contest("x"),
      key: "election",
      included: [election, event],
      fields: { elections: ["name"] },
    });
    expect(sparse.included[0]).toEqual({
      type: "elections",
      id: "election-1",
      attributes: { name: "House" },
    });
    expect(ids(sparse.included)).toEqual(["elections:election-1", "election-events:event-1"]);
    // An unrelated member is still refused.
    expect(() =>
      Assemble.relationship({
        parent: contest("x"),
        key: "election",
        included: [election, place],
        fields: { elections: ["name"] },
      }),
    ).toThrow(/"places:place-1"/);
  });

  it("spells an empty to-one as `data: null`", () => {
    const parent: Assemble.ResourceLike = {
      type: "t",
      id: "1",
      attributes: {},
      relationships: { one: { data: null } },
    };
    expect(Assemble.relationship({ parent, key: "one" }).data).toBeNull();
    expect(Assemble.relationship({ parent, key: "missing" }).data).toBeNull();
  });
});

describe("Assemble.collection linkTotal / lastUnknown", () => {
  const page = [person("a"), person("b"), person("c")];
  const baseUrl = "https://example.test/people";
  const at = (offset: number, extra: { linkTotal?: number; lastUnknown?: boolean }, total = 42) =>
    Assemble.collection(page, { totalCount: total, offset, limit: 3, baseUrl, ...extra });

  it.effect("leaves the default unchanged", () =>
    Effect.gen(function* () {
      const document = yield* at(0, {});
      expect(document.links.last).toBe(`${baseUrl}?page[offset]=39&page[limit]=3`);
      expect(document.links.next).toBe(`${baseUrl}?page[offset]=3&page[limit]=3`);
    }),
  );

  it.effect("computes next / last from linkTotal while meta.totalCount keeps totalCount", () =>
    Effect.gen(function* () {
      const document = yield* at(3, { linkTotal: 6 });
      expect(document.meta.totalCount).toBe(42);
      expect(document.links.next).toBeNull();
      expect(document.links.last).toBe(`${baseUrl}?page[offset]=3&page[limit]=3`);
    }),
  );

  it.effect("omits last when lastUnknown, keeping the other links exact", () =>
    Effect.gen(function* () {
      const document = yield* at(3, { lastUnknown: true });
      expect("last" in document.links).toBe(false);
      expect(document.links.self).toBe(`${baseUrl}?page[offset]=3&page[limit]=3`);
      expect(document.links.first).toBe(`${baseUrl}?page[offset]=0&page[limit]=3`);
      expect(document.links.prev).toBe(`${baseUrl}?page[offset]=0&page[limit]=3`);
      expect(document.links.next).toBe(`${baseUrl}?page[offset]=6&page[limit]=3`);
    }),
  );

  it.effect("keeps last when lastUnknown is false", () =>
    Effect.gen(function* () {
      expect("last" in (yield* at(0, { lastUnknown: false })).links).toBe(true);
    }),
  );

  it.effect("omits last on an unpageable window too", () =>
    Effect.gen(function* () {
      const document = yield* Assemble.collection(page, {
        totalCount: 5,
        offset: 0,
        limit: 0,
        baseUrl,
        lastUnknown: true,
      });
      expect("last" in document.links).toBe(false);
    }),
  );

  it.effect.each([
    { hasMore: true, next: true },
    { hasMore: false, next: false },
  ])("serves the search formula (hasMore $hasMore)", ({ hasMore, next }) =>
    Effect.gen(function* () {
      const offset = 3;
      const document = yield* at(
        offset,
        { linkTotal: offset + page.length + (hasMore ? 1 : 0), lastUnknown: true },
        page.length,
      );
      expect(document.links.next).toBe(next ? `${baseUrl}?page[offset]=6&page[limit]=3` : null);
      expect("last" in document.links).toBe(false);
      expect(document.meta.totalCount).toBe(3);
    }),
  );

  it.effect("carries both through edgePage", () =>
    Effect.gen(function* () {
      const document = yield* Assemble.edgePage(
        "contributions",
        { items: [person("a")], totalCount: 100 },
        { limit: 1, offset: 0, linkTotal: 1, lastUnknown: true },
        "https://example.test",
      );
      expect(document.meta.totalCount).toBe(100);
      expect(document.links.next).toBeNull();
      expect("last" in document.links).toBe(false);
    }),
  );
});

describe("Assemble.edgePage", () => {
  it.effect("assembles a capability-free page under <base>/<segment>", () =>
    Effect.gen(function* () {
      const document = yield* Assemble.edgePage(
        "contributions",
        { items: [person("a")], totalCount: 7 },
        { limit: 1, offset: 0 },
        "https://example.test",
        ADMIN,
      );
      expect(document.links.self).toBe(
        "https://example.test/contributions?page[offset]=0&page[limit]=1",
      );
      expect(document.data[0]).not.toHaveProperty("meta");
      expect(document.meta.totalCount).toBe(7);
    }),
  );
  it.effect("carries the request's other query pairs on every link", () =>
    Effect.gen(function* () {
      const document = yield* Assemble.edgePage(
        "contributions",
        { items: [person("a")], totalCount: 3 },
        {
          limit: 1,
          offset: 1,
          query: [
            ["filter[role]", "author"],
            ["sort", "-createdAt"],
          ],
        },
        "https://example.test",
      );
      const tail = "filter[role]=author&sort=-createdAt";
      expect(document.links.self).toBe(
        `https://example.test/contributions?${tail}&page[offset]=1&page[limit]=1`,
      );
      expect(document.links.next).toBe(
        `https://example.test/contributions?${tail}&page[offset]=2&page[limit]=1`,
      );
      expect(document.links.prev).toBe(
        `https://example.test/contributions?${tail}&page[offset]=0&page[limit]=1`,
      );
    }),
  );
});

describe("helpers", () => {
  it("reads the refs a relationship's data carries, tolerating bare shapes", () => {
    expect(Assemble.relationshipRefs(contest("x"), "candidates")).toEqual([
      { type: "candidates", id: "c-1" },
      { type: "candidates", id: "c-2" },
    ]);
    expect(Assemble.relationshipRefs(contest("x"), "election")).toEqual([
      { type: "elections", id: "election-1" },
    ]);
    expect(Assemble.relationshipRefs(contest("x"), "missing")).toEqual([]);
    const bare: Assemble.ResourceLike = {
      type: "t",
      id: "1",
      attributes: {},
      relationships: { one: { type: "u", id: "2" }, many: [{ type: "u", id: "3" }], none: null },
    };
    expect(Assemble.relationshipRefs(bare, "one")).toEqual([{ type: "u", id: "2" }]);
    expect(Assemble.relationshipRefs(bare, "many")).toEqual([{ type: "u", id: "3" }]);
    expect(Assemble.relationshipRefs(bare, "none")).toEqual([]);
  });

  it("skips malformed identifiers and linkage when reading refs", () => {
    const malformed: Assemble.ResourceLike = {
      type: "t",
      id: "1",
      attributes: {},
      relationships: {
        many: [{ type: "u", id: "3" }, { type: "u" }, "u-4"],
        data: { data: { type: "u", id: 5 } },
        bare: { type: "u", id: 6 },
      },
    };
    expect(Assemble.relationshipRefs(malformed, "many")).toEqual([{ type: "u", id: "3" }]);
    expect(Assemble.relationshipRefs(malformed, "data")).toEqual([]);
    expect(Assemble.relationshipRefs(malformed, "bare")).toEqual([]);
  });

  it("stringifies a relationship's links, leaving members it can't read", () => {
    const wired = Assemble.stringifyLinks({
      type: "t",
      id: "1",
      attributes: {},
      relationships: {
        home: { links: { related: new URL("https://example.test/t/1/home"), self: 42 } },
        bare: [{ type: "u", id: "2" }],
      },
    });
    expect(wired.relationships).toEqual({
      home: { links: { related: "https://example.test/t/1/home", self: 42 } },
      bare: [{ type: "u", id: "2" }],
    });
  });

  it.effect("refuses a relationship whose data is not resource linkage", () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(
        Assemble.resource({
          type: "t",
          id: "1",
          attributes: {},
          relationships: { owner: { data: "u-2" } },
        }),
      );
      expect(Exit.hasDies(exit)).toBe(true);
    }),
  );

  it("deep-coerces Dates and URLs and drops undefined members", () => {
    const coerced = Assemble.toWireSafeResource({
      type: "t",
      id: "1",
      attributes: { at: isoDate("2026-01-01T00:00:00Z"), gone: undefined, list: [undefined, 1] },
      links: { self: new URL("https://example.test/t/1") },
    });
    expect(coerced.attributes).toEqual({ at: "2026-01-01T00:00:00.000Z", list: [null, 1] });
    expect(coerced.links?.self).toBe("https://example.test/t/1");
  });

  // A value parsed from JSON (or read by a database driver) can carry
  // `__proto__` as an own key; a copy that assigned it would run the
  // prototype setter, dropping the member and re-parenting the copy onto its
  // value.
  it("keeps a member keyed __proto__ as an own data member, coerced like any other", () => {
    const json =
      '{"type":"things","id":"1","attributes":{"settings":{"kept":1,"__proto__":{"inner":2}}},' +
      '"meta":{"__proto__":{"source":"driver"}}}';
    const coerced = Assemble.toWireSafeResource(parseResource(json));
    const settings = coerced.attributes["settings"];
    expect(Object.getPrototypeOf(settings)).toBe(Object.prototype);
    expect(Object.getOwnPropertyNames(settings)).toEqual(["kept", "__proto__"]);
    expect(Object.getOwnPropertyDescriptor(settings, "__proto__")?.value).toEqual({ inner: 2 });
    expect(Object.getPrototypeOf(coerced.meta)).toBe(Object.prototype);
    expect(Object.getOwnPropertyNames(coerced.meta)).toEqual(["__proto__"]);
    // The wire form is the input's, byte for byte.
    expect(toJson(coerced)).toBe(json);
    expect(Object.hasOwn(Object.prototype, "inner")).toBe(false);
    expect(Object.hasOwn(Object.prototype, "source")).toBe(false);

    // A value under the member is still deep-coerced.
    const linked = Assemble.toWireSafeResource({
      type: "things",
      id: "2",
      attributes: Record.fromEntries([["__proto__", { at: new URL("https://example.test/a") }]]),
    });
    expect(toJson(linked.attributes)).toBe('{"__proto__":{"at":"https://example.test/a"}}');
  });

  it.effect("carries a __proto__ member through an assembled document's attributes and meta", () =>
    Effect.gen(function* () {
      const document = yield* Assemble.resource(
        Assemble.toWireSafeResource(
          parseResource(
            '{"type":"things","id":"1","attributes":{"__proto__":{"inner":2},"title":"T","hidden":0},' +
              '"meta":{"__proto__":{"source":"driver"}}}',
          ),
        ),
        { fields: { things: ["__proto__", "title"] } },
      );
      const { attributes, meta } = document.data;
      expect(Object.getPrototypeOf(attributes)).toBe(Object.prototype);
      expect(Object.getOwnPropertyNames(attributes)).toEqual(["__proto__", "title"]);
      expect(Object.getPrototypeOf(meta)).toBe(Object.prototype);
      expect(toJson(document.data)).toBe(
        '{"type":"things","id":"1","attributes":{"__proto__":{"inner":2},"title":"T"},' +
          '"meta":{"__proto__":{"source":"driver"}}}',
      );
      expect(Object.hasOwn(Object.prototype, "inner")).toBe(false);
    }),
  );

  // The copy defines `__proto__` and assigns every other key; a name that
  // `Object.prototype` carries (or that a function does) is still an own
  // member of the copy, not a write to anything inherited.
  it.each(["constructor", "prototype", "toString", "__proto__"])(
    "keeps a member keyed %s as an own data member",
    (key) => {
      const coerced = Assemble.toWireSafeResource({
        type: "things",
        id: "1",
        attributes: Record.fromEntries([
          [key, { at: new URL("https://example.test/a") }],
          ["title", "T"],
        ]),
        meta: Record.fromEntries([[key, 1]]),
      });
      const { attributes, meta } = coerced;
      expect(Object.getPrototypeOf(attributes)).toBe(Object.prototype);
      expect(Object.getOwnPropertyNames(attributes)).toEqual([key, "title"]);
      expect(Object.getOwnPropertyDescriptor(attributes, key)).toEqual({
        value: { at: "https://example.test/a" },
        enumerable: true,
        writable: true,
        configurable: true,
      });
      expect(Object.getPrototypeOf(meta)).toBe(Object.prototype);
      expect(Object.getOwnPropertyNames(meta)).toEqual([key]);
      expect(toJson(coerced)).toBe(
        `{"type":"things","id":"1","attributes":{"${key}":{"at":"https://example.test/a"},` +
          `"title":"T"},"meta":{"${key}":1}}`,
      );
      expect(Object.hasOwn(Object.prototype, "at")).toBe(false);
      expect(Object.prototype.toString.call(attributes)).toBe("[object Object]");
    },
  );

  it("stringifies a link object's href too", () => {
    const wired = Assemble.stringifyLinks({
      type: "t",
      id: "1",
      attributes: {},
      links: { self: { href: new URL("https://example.test/t/1") } },
    });
    expect(wired.links?.self).toBe("https://example.test/t/1");
  });

  it("ownedCapabilities: the owner and a moderator may write, a stranger may not", () => {
    const owned = Assemble.ownedCapabilities({
      viewerId: (viewer?: User) => Option.fromUndefinedOr(viewer?.id),
      canModerate: (viewer) => viewer?.role === "admin",
    });
    const garden: Assemble.ResourceLike = {
      type: "gardens",
      id: "g1",
      attributes: {},
      relationships: { owner: { data: { type: "users", id: "u-user" } } },
    };
    expect(owned(garden, NON_ADMIN)).toEqual({ canEdit: true, canDelete: true });
    expect(owned(garden, ADMIN)).toEqual({ canEdit: true, canDelete: true });
    expect(owned(garden, EDITOR)).toEqual({ canEdit: false, canDelete: false });
    expect(owned(garden, undefined)).toEqual({ canEdit: false, canDelete: false });
    expect(owned(place, NON_ADMIN)).toEqual({ canEdit: false, canDelete: false });
  });
});
