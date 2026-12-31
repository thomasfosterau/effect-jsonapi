import { describe, expect, it } from "vite-plus/test";
import * as Context from "effect/Context";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as Endpoint from "./Endpoint.js";
import * as Group from "./Group.js";
import { EndpointExtensions } from "./internal/extensions.js";
import * as MediaType from "./MediaType.js";
import * as Resource from "./Resource.js";

const Article = Resource.make("articles", { attributes: { title: Schema.String } });

describe("identifier", () => {
  it("names an endpoint, with name as its deprecated alias", () => {
    expect(Endpoint.get(Article, { identifier: "fetch" }).identifier).toBe("fetch");
    expect(Endpoint.get(Article, { name: "legacy" }).identifier).toBe("legacy");
    expect(Endpoint.get(Article).identifier).toBe("get");
    expect(
      Endpoint.collection([Article], { identifier: "search", path: "/search" }).identifier,
    ).toBe("search");
    expect(Endpoint.collection([Article], { name: "find", path: "/find" }).identifier).toBe("find");
  });

  it("is threaded by Group.resource, per endpoint", () => {
    const group = Group.resource(Article, {
      relationships: false,
      endpoints: { get: { identifier: "show" }, delete: { name: "remove" } },
    });
    expect(Record.keys(group.endpoints).toSorted()).toEqual([
      "create",
      "list",
      "remove",
      "show",
      "update",
    ]);
  });
});

describe("data-last combinators", () => {
  it("MediaType.asJsonApi takes its status as an option", () => {
    const body = Article.document().pipe(MediaType.asJsonApi({ status: 201 }));
    expect(body.ast).toStrictEqual(MediaType.asJsonApi(Article.document(), 201).ast);
    expect(body.ast).not.toStrictEqual(MediaType.asJsonApi(Article.document()).ast);
  });

  it("MediaType.asMediaType takes its content type", () => {
    const piped = Schema.String.pipe(MediaType.asMediaType("application/json"));
    expect(piped.ast).toStrictEqual(MediaType.asMediaType(Schema.String, "application/json").ast);
  });

  it("Endpoint.withExtensions takes its URIs", () => {
    const uri = "https://example.com/ext";
    const endpoint = Endpoint.get(Article).pipe(Endpoint.withExtensions([uri]));
    expect(Context.getOrUndefined(endpoint.annotations, EndpointExtensions)).toEqual([uri]);
  });
});

describe("Group.make", () => {
  it("makes an empty group with HttpApiGroup's options, filled through add", () => {
    const group = Group.make(Article, { topLevel: true }).add(Endpoint.get(Article));
    expect(group.identifier).toBe("articles");
    expect(group.topLevel).toBe(true);
    expect(Record.keys(group.endpoints)).toEqual(["get"]);
    expect(Group.make("search").topLevel).toBe(false);
  });
});
