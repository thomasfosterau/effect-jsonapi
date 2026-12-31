/**
 * `sparseResource`: the partial-attributes resource object a read endpoint
 * that declares `fields` binds by default. Its contract beyond the
 * attributes being optional: an attribute already optional is the declared
 * schema itself, the definition's annotations carry over to the partial
 * schema, and its `identifier` does not — that names the strict definition,
 * so the two would collide as one OpenAPI component.
 *
 * `sparseMember`: a resource whose type `types` names becomes partial; one
 * whose type it does not name stays strict, alone or as a family's member.
 */
import { describe, expect, it } from "vite-plus/test";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import { HttpApi, OpenApi } from "effect/http-api";
import * as Endpoint from "../Endpoint.js";
import * as Group from "../Group.js";
import * as Resource from "../Resource.js";
import { sparseMember, sparseResource } from "./sparse.js";
import type { NoMembers } from "../Document.js";

const subtitle = Schema.optionalKey(Schema.String);
const Article = Resource.make("articles", {
  attributes: { title: Schema.String, subtitle },
  annotations: { description: "An article", identifier: "Article" },
});

// Whether attribute `key` of a resource object struct is the schema `expected`.
const attributeIs = (schema: Schema.Top, key: string, expected: Schema.Top): boolean =>
  Predicate.hasProperty(schema, "fields") &&
  Predicate.hasProperty(schema.fields, "attributes") &&
  Predicate.hasProperty(schema.fields.attributes, "fields") &&
  Predicate.hasProperty(schema.fields.attributes.fields, key) &&
  schema.fields.attributes.fields[key] === expected;

// The OpenAPI document of an api serving `Article` strict (`list`) and
// partial (`get`).
const openApi = () =>
  OpenApi.fromApi(
    HttpApi.make("sparse").add(
      Group.make(
        Article,
        Endpoint.get(Article, { fields: true }),
        Endpoint.list(Article, { fields: false }),
      ),
    ),
  );

describe("sparseResource", () => {
  it("is built once per definition", () => {
    expect(sparseResource(Article)).toBe(sparseResource(Article));
  });

  it("keeps an already-optional attribute as declared and wraps the rest", () => {
    const sparse = sparseResource(Article);
    expect(attributeIs(sparse, "subtitle", subtitle)).toBe(true);
    expect(attributeIs(sparse, "title", Article.fields.attributes.fields.title)).toBe(false);
    // Positive control: the strict definition carries its declared `title`.
    expect(attributeIs(Article, "title", Article.fields.attributes.fields.title)).toBe(true);
  });

  it("is a component of its own, beside the strict one", () => {
    const { schemas } = openApi().components;
    expect(
      Record.keys(schemas)
        .filter((name) => name.includes("Article"))
        .toSorted(),
    ).toEqual(["Article", "ArticleCollectionDocument", "SparseArticle", "SparseArticleDocument"]);
    expect(schemas).toMatchObject({
      Article: { properties: { attributes: { required: ["title"] } } },
      SparseArticle: {
        // The definition's own annotations are carried over.
        description: "An article",
        properties: { attributes: expect.not.objectContaining({ required: expect.anything() }) },
      },
      SparseArticleDocument: {
        properties: { data: { $ref: "#/components/schemas/SparseArticle" } },
      },
    });
  });
});

describe("sparseMember", () => {
  const Photo = Resource.make("photos", { attributes: { url: Schema.String } });
  const Media = Resource.family("media", [Article, Photo]);
  // A resource object with no attributes: only a partial schema admits it.
  interface Bare {
    readonly type: string;
    readonly id: string;
    readonly attributes: NoMembers;
  }
  const decodes = (schema: Schema.Top, object: Bare): boolean =>
    Schema.is(Schema.toType(schema))(object);
  const article: Bare = { type: "articles", id: "1", attributes: {} };
  const photo: Bare = { type: "photos", id: "2", attributes: {} };

  it("keeps a resource whose type `types` does not name strict", () => {
    expect(sparseMember(Article, ["photos"])).toBe(Article);
    expect(decodes(sparseMember(Article, ["photos"]), article)).toBe(false);
    // Positive control: named, it is the partial schema.
    expect(sparseMember(Article, ["articles"])).toBe(sparseResource(Article));
    expect(decodes(sparseMember(Article, ["articles"]), article)).toBe(true);
  });

  it("keeps a family member whose type `types` does not name strict", () => {
    const sparse = sparseMember(Media, ["photos"]);
    expect(decodes(sparse, photo)).toBe(true);
    expect(decodes(sparse, article)).toBe(false);
  });
});
