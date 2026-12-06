/**
 * The public annotation keys are the ones the constructors set and the
 * middleware, `Handlers.links` and `ResourceService` read.
 */
import { describe, expect, it } from "vite-plus/test";
import * as Context from "effect/Context";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Annotations from "./Annotations.js";
import * as Endpoint from "./Endpoint.js";
import * as Query from "./Query.js";
import * as Resource from "./Resource.js";

const Article = Resource.make("articles", {
  attributes: { title: Schema.String },
  relationships: {},
});

describe("Annotations", () => {
  it("names what the Endpoint constructors annotate", () => {
    const get = Endpoint.get(Article);
    expect(Context.getOrUndefined(get.annotations, Annotations.Operation)).toEqual({
      _tag: "get",
      type: "articles",
    });
    expect(Context.getOrUndefined(get.annotations, Annotations.LinkRoute)).toBe(
      Annotations.resourceSelf("articles"),
    );
    const update = Endpoint.update(Article);
    expect(Context.getOrUndefined(update.annotations, Annotations.ServedTypes)).toEqual([
      "articles",
    ]);
    expect(Context.getOrUndefined(update.annotations, Annotations.PathIdentified)).toBe("id");
    const list = Endpoint.list(Article, { page: Query.Page.Offset });
    expect(Context.getOrUndefined(list.annotations, Annotations.Paging)).toEqual(Option.none());
    const extended = Endpoint.withExtensions(get, ["https://example.com/ext"]);
    expect(Context.getOrUndefined(extended.annotations, Annotations.Extensions)).toEqual([
      "https://example.com/ext",
    ]);
  });
});
