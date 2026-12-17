import { describe, expect, onTestFinished } from "vite-plus/test";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpRouter } from "effect/http";
import { HttpApi, HttpApiBuilder } from "effect/http-api";
import * as ApiError from "./ApiError.js";
import * as Endpoint from "./Endpoint.js";
import * as Group from "./Group.js";
import * as Middleware from "./Middleware.js";
import * as Relationship from "./Relationship.js";
import { make as Resource } from "./Resource.js";
import * as ResourceService from "./ResourceService.js";
import { layerPlatform } from "./Registry.js";
import { MEDIA_TYPE } from "./internal/media.js";

const Person = Resource("people", {
  attributes: { name: Schema.String, email: Schema.String, private: Schema.Boolean },
});
const Article = Resource("articles", {
  attributes: { title: Schema.String },
  relationships: { author: Relationship.one(() => Person) },
});

class NotFound extends ApiError.make<NotFound>()("NotFound", {
  status: 404,
  fields: { id: Schema.String },
}) {}
class Forbidden extends ApiError.make<Forbidden>()("Forbidden", { status: 403 }) {}

const Api = HttpApi.make("blog")
  .add(
    Group.make(
      Article,
      Endpoint.get(Article, { error: [NotFound, ApiError.DuplicateId], include: true }),
    ),
  )
  .add(
    Group.make(
      Person,
      Endpoint.get(Person, { error: [NotFound, Forbidden, ApiError.DuplicateId] }),
      Endpoint.list(Person, { error: [NotFound, Forbidden, ApiError.DuplicateId] }),
      Endpoint.update(Person, { error: [NotFound, Forbidden, ApiError.DuplicateId] }),
    ),
  );

const notFound = (id: string): NotFound | ApiError.DuplicateId => new NotFound({ id });
const conflict = (id: string) => new ApiError.DuplicateId({ id });
const person = (id: string, isPrivate: boolean) =>
  Person.make({
    id: Person.Id.make(id),
    attributes: { name: `Person ${id}`, email: `${id}@example.com`, private: isPrivate },
  });
const people = [person("1", false), person("2", true)];
const articles = [
  Article.make({
    id: Article.Id.make("1"),
    attributes: { title: "Public author" },
    relationships: { author: { data: Person.ref(Person.Id.make("1")) } },
  }),
  Article.make({
    id: Article.Id.make("2"),
    attributes: { title: "Private author" },
    relationships: { author: { data: Person.ref(Person.Id.make("2")) } },
  }),
];

type PersonValue = ResourceService.ValueOf<typeof Person>;

// Private people are hidden; everyone else's email is redacted.
const visible = (value: PersonValue) =>
  Effect.succeed(
    value.attributes.private
      ? Option.none()
      : Option.some({ ...value, attributes: { ...value.attributes, email: "" } }),
  );

const serve = (
  wrap: (
    service: ResourceService.Complete<typeof Person, NotFound | ApiError.DuplicateId>,
  ) => ResourceService.Service<typeof Person, NotFound | Forbidden | ApiError.DuplicateId>,
) => {
  const app = Layer.unwrap(
    Effect.gen(function* () {
      const peopleLive = wrap(
        yield* ResourceService.memory(Person, { notFound, conflict, initial: people }),
      );
      return HttpApiBuilder.layer(Api).pipe(
        Layer.provide(
          ResourceService.layer(
            Api,
            "articles",
            Article,
            ResourceService.memory(Article, { notFound, conflict, initial: articles }),
            { include: { people: ResourceService.includeTarget(peopleLive) } },
          ),
        ),
        Layer.provide(ResourceService.layer(Api, "people", Person, peopleLive)),
      );
    }),
  ).pipe(Layer.provide(Middleware.layer), Layer.provide(layerPlatform));
  const { dispose, handler } = HttpRouter.toWebHandler(app);
  onTestFinished(() => dispose());
  return async (method: string, path: string) => {
    const response = await handler(
      new Request(`http://localhost${path}`, { method, headers: { accept: MEDIA_TYPE } }),
    );
    return {
      status: response.status,
      body: response.status === 204 ? null : ((await response.json()) as Schema.Json),
    };
  };
};

const policy = ResourceService.authorize(
  Person,
  ResourceService.memory(Person, { notFound, conflict, initial: people }),
  {
    read: { visible, hidden: notFound },
    write: (request) =>
      Match.value(request).pipe(
        Match.when({ _tag: "update", id: "1" }, () => true),
        Match.orElse(() => false),
      )
        ? Effect.fail(new Forbidden())
        : Effect.void,
  },
);

describe("ResourceService.includeTarget", () => {
  it.effect("loads through a replaced `find`, not the built-in `findMany` beside it", () =>
    Effect.gen(function* () {
      const raw = yield* ResourceService.memory(Person, { notFound, conflict, initial: people });
      const wrapped = {
        ...raw,
        find: (id: ResourceService.IdOf<typeof Person>, query: ResourceService.ReadQuery) =>
          Effect.flatMap(raw.find(id, query), (value) =>
            Effect.flatMap(visible(value), (seen) =>
              Option.match(seen, {
                onNone: () => Effect.fail(notFound(id)),
                onSome: Effect.succeed,
              }),
            ),
          ),
      };
      const loaded = yield* ResourceService.includeTarget(wrapped)(["1", "2"]);
      expect(loaded).toEqual([
        { ...people[0], attributes: { ...people[0]?.attributes, email: "" } },
      ]);
      expect(yield* ResourceService.includeTarget(raw)(["1", "2"])).toEqual(people);
    }),
  );

  it("keeps the include walk behind a wrapped `find` over HTTP", async () => {
    const request = serve((raw) => ({
      ...raw,
      find: (id, query) =>
        Effect.flatMap(raw.find(id, query), (value) =>
          value.attributes.private ? Effect.fail(notFound(id)) : Effect.succeed(value),
        ),
    }));
    expect((await request("GET", "/people/2")).status).toBe(404);
    const included = await request("GET", "/articles/2?include=author");
    expect(included.status).toBe(200);
    expect(included.body).toMatchObject({ included: [] });
  });
});

describe("ResourceService.authorize", () => {
  it.effect("governs find, findMany and list with one read policy", () =>
    Effect.gen(function* () {
      const service = yield* policy;
      expect(yield* Effect.flip(service.find(Person.Id.make("2"), {}))).toEqual(notFound("2"));
      const found = yield* service.find(Person.Id.make("1"), {});
      expect(found.attributes.email).toBe("");
      const loaded = yield* ResourceService.includeTarget(service)(["1", "2"]);
      expect(loaded.map((value) => value.id)).toEqual(["1"]);
      const page = yield* (service.list ?? (() => Effect.die("no list")))({});
      expect(page.items.map((value) => value.id)).toEqual(["1"]);
    }),
  );

  it.effect("refuses a write the policy refuses, and one to a hidden resource", () =>
    Effect.gen(function* () {
      const service = yield* policy;
      const update = service.update ?? (() => Effect.die("no update"));
      const data = (id: string) => ({
        type: "people" as const,
        id: Person.Id.make(id),
        attributes: { name: "Renamed" },
      });
      expect(yield* Effect.flip(update(Person.Id.make("1"), data("1")))).toBeInstanceOf(Forbidden);
      expect(yield* Effect.flip(update(Person.Id.make("2"), data("2")))).toEqual(notFound("2"));
      const visibleAgain = yield* service.find(Person.Id.make("1"), {});
      expect(visibleAgain.attributes.name).toBe("Person 1");
    }),
  );

  it("keeps hidden and redacted fields out of `included` over HTTP", async () => {
    const request = serve((raw) =>
      ResourceService.authorize(Person, raw, { read: { visible, hidden: notFound } }),
    );
    expect((await request("GET", "/people/2")).status).toBe(404);
    const hidden = await request("GET", "/articles/2?include=author");
    expect(hidden.status).toBe(200);
    expect(hidden.body).toMatchObject({ included: [] });
    const redacted = await request("GET", "/articles/1?include=author");
    expect(redacted.body).toMatchObject({
      included: [{ type: "people", id: "1", attributes: { email: "" } }],
    });
    const listed = await request("GET", "/people");
    expect(listed.body).toMatchObject({ data: [{ id: "1" }] });
  });

  it.effect("filters a related page and checks its owner", () =>
    Effect.gen(function* () {
      const related = yield* ResourceService.memory(Person, {
        notFound,
        conflict,
        initial: people,
      });
      const owner = {
        ...related,
        related: () => Effect.succeed({ items: people, total: 2 }),
      };
      const service = ResourceService.authorize(Person, owner, {
        read: { visible, hidden: notFound },
        related: (value) => Effect.succeed(value.id === "2" ? Option.none() : Option.some(value)),
      });
      const relatedOf = service.related ?? (() => Effect.die("no related"));
      const page = yield* relatedOf(Person.Id.make("1"), "friends", {});
      expect(page.items.map((value) => value.id)).toEqual(["1"]);
      expect(yield* Effect.flip(relatedOf(Person.Id.make("2"), "friends", {}))).toEqual(
        notFound("2"),
      );
    }),
  );
});
