import { describe, expect, it } from "vite-plus/test";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { HttpApi, OpenApi } from "effect/http-api";
import * as Endpoint from "./Endpoint.js";
import * as Filter from "./Filter.js";
import * as Group from "./Group.js";
import * as Relationship from "./Relationship.js";
import * as Resource from "./Resource.js";

const Person = Resource.make("people", { attributes: { name: Schema.String } });
const Tag = Resource.make("tags", { attributes: { label: Schema.String } });
const Article = Resource.make("articles", {
  description: "Something to read.",
  attributes: { title: Schema.String, wordCount: Schema.Int },
  relationships: {
    author: Relationship.one(() => Person),
    tags: Relationship.many(() => Tag),
  },
  memberNames: { wordCount: "word-count" },
});

describe("an operation's text", () => {
  const spec = OpenApi.fromApi(
    HttpApi.make("text").add(
      Group.make(
        Article,
        Endpoint.get(Article),
        Endpoint.list(Article, { openApi: { summary: "Browse", description: "Newest first." } }),
        Endpoint.create(Article),
        Endpoint.update(Article),
        Endpoint.delete(Article, { openApi: { deprecated: true } }),
        Endpoint.related(Article, "author"),
        Endpoint.getRelationship(Article, "tags"),
        Endpoint.addRelationship(Article, "tags"),
        Endpoint.collection([Article, Person], {
          identifier: "search",
          path: "/search",
          openApi: { description: "Everything." },
        }),
      ),
    ),
  );

  it("derives a summary from the operation and the resource", () => {
    const summaries = Record.map(spec.paths, ({ delete: remove, get, patch, post }) =>
      Record.map(
        Record.filter({ get, post, patch, delete: remove }, Predicate.isNotUndefined),
        (operation) => operation.summary,
      ),
    );
    expect(summaries).toMatchInlineSnapshot(`
      {
        "/articles": {
          "get": "Browse",
          "post": "Create an article",
        },
        "/articles/{id}": {
          "delete": "Delete an article",
          "get": "Fetch an article",
          "patch": "Update an article",
        },
        "/articles/{id}/author": {
          "get": "Fetch the author of an article",
        },
        "/articles/{id}/relationships/tags": {
          "get": "Fetch the linkage of the tags of an article",
          "post": "Add to the tags of an article",
        },
        "/search": {
          "get": "Search",
        },
      }
    `);
  });

  it("takes what `openApi` says over it", () => {
    expect(spec.paths["/articles"]?.get).toMatchObject({
      summary: "Browse",
      description: "Newest first.",
    });
    expect(spec.paths["/articles/{id}"]?.delete).toMatchObject({ deprecated: true });
    expect(spec.paths["/search"]?.get).toMatchObject({ description: "Everything." });
  });

  it("carries a resource's description to its component", () => {
    expect(spec.components.schemas["Article"]).toMatchObject({ description: "Something to read." });
  });
});

describe("a query parameter", () => {
  const Post = Resource.make("posts", {
    attributes: {
      title: Resource.attribute(Schema.String, { filter: ["eq", "in", "contains"] }),
      wordCount: Resource.attribute(Schema.NullOr(Schema.Int), { filter: ["gt", "isnull"] }),
      secret: Schema.String,
    },
    relationships: { author: Relationship.one(() => Person) },
    memberNames: { wordCount: "word-count" },
  });
  const parametersOf = (endpoint: ReturnType<typeof listing>) =>
    Record.fromIterableWith(
      OpenApi.fromApi(HttpApi.make("query").add(Group.make(Post, endpoint))).paths["/posts"]?.get
        ?.parameters ?? [],
      (parameter) => [parameter.name, parameter],
    );
  const listing = (filter: boolean | Filter.Dialect) =>
    Endpoint.list(Post, { include: true, fields: true, sort: true, filter });

  it("lists the values `include`, `sort` and `fields` admit, under their wire names", () => {
    const parameters = parametersOf(listing(false));
    const list = (values: ReadonlyArray<string>) => ({
      style: "form",
      explode: false,
      schema: { type: "array", items: { type: "string", enum: values } },
    });
    expect(parameters["include"]).toMatchObject(list(["author"]));
    expect(parameters["sort"]).toMatchObject(
      list(["title", "-title", "word-count", "-word-count", "secret", "-secret"]),
    );
    expect(parameters["fields[posts]"]).toMatchObject(
      list(["title", "word-count", "secret", "author"]),
    );
    expect(parameters["fields[people]"]).toMatchObject(list(["name"]));
  });

  it("spells out each condition the filter grammar admits", () => {
    const filters = Record.filter(parametersOf(listing(true)), (_, name) =>
      name.startsWith("filter"),
    );
    expect(
      Record.map(filters, ({ schema }) => ("type" in schema ? schema.type : undefined)),
    ).toEqual({
      "filter[title]": "string",
      "filter[title][eq]": "string",
      "filter[title][in]": "string",
      "filter[title][contains]": "string",
      "filter[word-count][gt]": "string",
      "filter[word-count][isnull]": "boolean",
      filter: "object",
    });
  });

  it("names the fields of another dialect without claiming the grammar's keys", () => {
    const colon = Filter.dialect({
      name: "colon",
      decode: () => Result.fail([{ key: "filter", message: "unused" }]),
      encode: () => ({}),
    });
    const filters = Record.filter(parametersOf(listing(colon)), (_, name) =>
      name.startsWith("filter"),
    );
    expect(Record.keys(filters)).toEqual(["filter"]);
    expect(filters["filter"]).toMatchObject({
      description: expect.stringContaining("`title`, `word-count`"),
    });
  });
});

describe("a component", () => {
  const componentsOf = (first: Resource.Any, ...rest: ReadonlyArray<Resource.Any>) =>
    Record.keys(
      OpenApi.fromApi(
        HttpApi.make("names").add(
          Group.make(
            "names",
            Endpoint.collection([first, ...rest], {
              identifier: "all",
              path: "/all",
            }),
          ),
        ),
      ).components.schemas,
    );

  it("is named after the type, once however many operations use it", () => {
    const names = componentsOf(Article);
    expect(names).toEqual(expect.arrayContaining(["Article", "PersonIdentifier", "ErrorDocument"]));
    expect(names.filter((name) => /_\d+$/.test(name))).toEqual([]);
  });

  it("takes `openApi.name`, and is inlined with `openApi: false`", () => {
    const attributes = { name: Schema.String };
    const Named = Resource.make("staff", { attributes, openApi: { name: "Employee" } });
    const Inlined = Resource.make("guests", { attributes, openApi: false });
    expect(componentsOf(Named)).toContain("Employee");
    expect(componentsOf(Named)).not.toContain("Staff");
    expect(componentsOf(Inlined).filter((name) => /guest/i.test(name))).toEqual([]);
  });

  it("isn't shared by a resource and one that extends it", () => {
    const Base = Resource.make("staff", {
      attributes: { name: Schema.String },
      openApi: { name: "Employee" },
    });
    const Extended = Resource.extend(Base, "managers", {});
    expect(componentsOf(Base, Extended)).toEqual(expect.arrayContaining(["Employee", "Manager"]));
  });
});

describe("a component's name", () => {
  const messageOf = (schema: Schema.Codec<unknown, unknown>, input: Schema.Json) =>
    Result.match(Schema.decodeResult(Schema.toCodecJson(schema))(input), {
      onFailure: (error) => String(error),
      onSuccess: () => "decoded",
    });

  it("stays out of what a decode failure says", () => {
    const Agent = Resource.family("agents", [Person, Tag]);
    expect(messageOf(Article, 1)).toContain("Expected object");
    expect(messageOf(Agent, 1)).toContain(
      'Expected { readonly "type": "people", ... } | { readonly "type": "tags", ... }',
    );
  });
});
