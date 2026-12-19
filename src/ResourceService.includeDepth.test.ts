import { describe, expect, onTestFinished } from "vite-plus/test";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { HttpRouter } from "effect/http";
import { HttpApi, HttpApiBuilder } from "effect/http-api";
import * as ApiError from "./ApiError.js";
import * as Endpoint from "./Endpoint.js";
import * as Group from "./Group.js";
import * as Include from "./Include.js";
import * as Middleware from "./Middleware.js";
import * as Relationship from "./Relationship.js";
import { make as Resource } from "./Resource.js";
import * as ResourceService from "./ResourceService.js";
import { layerPlatform } from "./Registry.js";
import { MEDIA_TYPE } from "./internal/media.js";
import { definedMember } from "./internal/members.js";

const Country = Resource("countries", { attributes: { name: Schema.String } });
const Company = Resource("companies", {
  attributes: { name: Schema.String },
  relationships: { country: Relationship.one(() => Country) },
});
const Person = Resource("people", {
  attributes: { name: Schema.String },
  relationships: { company: Relationship.one(() => Company) },
});
const Comment = Resource("comments", {
  attributes: { body: Schema.String },
  relationships: { author: Relationship.one(() => Person) },
});
const Article = Resource("articles", {
  attributes: { title: Schema.String },
  relationships: { comments: Relationship.many(() => Comment) },
});

// Four hops, past the walk's old default of three.
const surface = Include.make(Article, {
  comments: Include.nested(Comment, {
    author: Include.nested(Person, {
      company: Include.nested(Company, { country: Country }),
    }),
  }),
});

class NotFound extends ApiError.make<NotFound>()("NotFound", {
  status: 404,
  fields: { id: Schema.String },
}) {}

const Api = HttpApi.make("deep").add(
  Group.make(
    Article,
    Endpoint.get(Article, { include: surface, error: [NotFound, ApiError.DuplicateId] }),
  ),
);

const notFound = (id: string): NotFound | ApiError.DuplicateId => new NotFound({ id });
const conflict = (id: string) => new ApiError.DuplicateId({ id });

const articleLive = (resolve?: { readonly depth: number }) =>
  Effect.gen(function* () {
    const countries = yield* ResourceService.memory(Country, {
      notFound,
      conflict,
      initial: [Country.make({ id: Country.Id.make("au"), attributes: { name: "Australia" } })],
    });
    const companies = yield* ResourceService.memory(Company, {
      notFound,
      conflict,
      initial: [
        Company.make({
          id: Company.Id.make("c1"),
          attributes: { name: "Acme" },
          relationships: { country: { data: Country.ref(Country.Id.make("au")) } },
        }),
      ],
    });
    const people = yield* ResourceService.memory(Person, {
      notFound,
      conflict,
      initial: [
        Person.make({
          id: Person.Id.make("p1"),
          attributes: { name: "Dan" },
          relationships: { company: { data: Company.ref(Company.Id.make("c1")) } },
        }),
      ],
    });
    const comments = yield* ResourceService.memory(Comment, {
      notFound,
      conflict,
      initial: [
        Comment.make({
          id: Comment.Id.make("m1"),
          attributes: { body: "First!" },
          relationships: { author: { data: Person.ref(Person.Id.make("p1")) } },
        }),
      ],
    });
    return ResourceService.layer(
      Api,
      "articles",
      Article,
      ResourceService.memory(Article, {
        notFound,
        conflict,
        initial: [
          Article.make({
            id: Article.Id.make("1"),
            attributes: { title: "Deep" },
            relationships: { comments: { data: [Comment.ref(Comment.Id.make("m1"))] } },
          }),
        ],
      }),
      {
        include: {
          countries: ResourceService.includeTarget(countries),
          companies: ResourceService.includeTarget(companies),
          people: ResourceService.includeTarget(people),
          comments: ResourceService.includeTarget(comments),
        },
        ...definedMember("resolve", resolve),
      },
    );
  });

describe("ResourceService.layer's include walk depth", () => {
  it("walks as deep as the endpoint's deepest legal path", async () => {
    const app = HttpApiBuilder.layer(Api).pipe(
      Layer.provide(Layer.unwrap(articleLive())),
      Layer.provide(Middleware.layer),
      Layer.provide(layerPlatform),
    );
    const { dispose, handler } = HttpRouter.toWebHandler(app);
    onTestFinished(() => dispose());
    const response = await handler(
      new Request("http://localhost/articles/1?include=comments.author.company.country", {
        headers: { accept: MEDIA_TYPE },
      }),
    );
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.included.map((r: { type: string; id: string }) => `${r.type}:${r.id}`)).toEqual([
      "comments:m1",
      "people:p1",
      "companies:c1",
      "countries:au",
    ]);
  });

  it.effect("dies when `resolve.depth` is short of a legal path", () =>
    Effect.map(
      Effect.exit(Layer.build(Layer.unwrap(articleLive({ depth: 3 }))).pipe(Effect.scoped)),
      (exit) => {
        expect(Exit.isFailure(exit)).toBe(true);
        expect(String(exit)).toMatch(/legalises include paths 4 hops deep, past the walk's/);
      },
    ),
  );
});
