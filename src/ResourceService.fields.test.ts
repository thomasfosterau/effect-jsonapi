/**
 * `ResourceService.authorize`'s `fields` policy over a real group: per-request
 * field visibility and writability, on reads of every shape (a single
 * resource, a list, `included`, a two-hop include, the related and relationship
 * endpoints, counts) and on writes (create, update, relationship writes, an
 * atomic batch).
 */
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { HttpRouter } from "effect/http";
import { HttpApi, HttpApiBuilder } from "effect/http-api";
import * as ApiError from "./ApiError.js";
import * as Endpoint from "./Endpoint.js";
import * as Group from "./Group.js";
import { parse, stringify } from "./internal/json.js";
import { ATOMIC_MEDIA_TYPE, MEDIA_TYPE } from "./internal/media.js";
import * as Middleware from "./Middleware.js";
import * as Query from "./Query.js";
import * as Relationship from "./Relationship.js";
import { layerPlatform } from "./Registry.js";
import { attribute, make as Resource } from "./Resource.js";
import * as ResourceService from "./ResourceService.js";

// `email` projects optional on the resource object, so a `read` policy may name
// it. `sponsors` / `tags` carry `whenIncluded` linkage and `author` optional
// linkage, so their keys are optional in a resource object too.
const Tag = Resource("tags", { attributes: { name: Schema.String } });
const Company = Resource("companies", {
  attributes: { name: Schema.String },
  relationships: {
    sponsors: Relationship.toMany(() => Tag, {
      linkage: "whenIncluded",
      writable: true,
      countable: true,
    }),
  },
});
const Person = Resource("people", {
  attributes: {
    name: attribute(Schema.String, { filter: ["eq"], sort: true }),
    email: attribute(Schema.String, {
      resource: "optional",
      create: "optional",
      filter: ["eq"],
      sort: true,
    }),
  },
  relationships: {
    employer: Relationship.toOne(() => Company, { nullable: true, linkage: "optional" }),
  },
});
const Article = Resource("articles", {
  attributes: { title: Schema.String },
  relationships: {
    author: Relationship.toOne(() => Person, {
      nullable: true,
      linkage: "optional",
      writable: true,
    }),
    editor: Relationship.toOne(() => Person, { nullable: true, linkage: "optional" }),
    tags: Relationship.toMany(() => Tag, {
      linkage: "whenIncluded",
      writable: true,
      countable: true,
    }),
  },
});

class NotFound extends ApiError.make<NotFound>()("NotFound", {
  status: 404,
  fields: { id: Schema.String },
}) {}
const error = [
  NotFound,
  ApiError.DuplicateId,
  ApiError.ForbiddenField,
  ApiError.HiddenFieldParameter,
] as const;

const people = Group.make(
  Person,
  Endpoint.get(Person, { error, include: true, fields: true }),
  Endpoint.list(Person, {
    error,
    include: true,
    fields: true,
    sort: true,
    filter: true,
    page: Query.Page.Offset,
  }),
  Endpoint.create(Person, { error }),
  Endpoint.update(Person, { error }),
);
const companies = Group.make(
  Company,
  Endpoint.get(Company, { error, include: true, fields: true, withCount: true }),
);
const articles = Group.make(
  Article,
  Endpoint.get(Article, { error, include: true, fields: true, withCount: true }),
  Endpoint.update(Article, { error }),
  Endpoint.related(Article, "author", { error }),
  Endpoint.getRelationship(Article, "author", { error }),
  Endpoint.updateRelationship(Article, "author", { error }),
  Endpoint.related(Article, "tags", { error }),
  Endpoint.getRelationship(Article, "tags", { error }),
  Endpoint.updateRelationship(Article, "tags", { error }),
);
const Api = HttpApi.make("blog")
  .add(people)
  .add(companies)
  .add(articles)
  .add(Group.operations([people, articles]));

const notFound = (id: string): NotFound | ApiError.DuplicateId => new NotFound({ id });
const conflict = (id: string) => new ApiError.DuplicateId({ id });

const tag = (id: string) => Tag.make({ id: Tag.Id.make(id), attributes: { name: id } });
const company = Company.make({
  id: Company.Id.make("1"),
  attributes: { name: "Acme" },
  relationships: { sponsors: { data: [Tag.ref(Tag.Id.make("a"))] } },
});
const person = (id: string, email: string) =>
  Person.make({
    id: Person.Id.make(id),
    attributes: { name: `Person ${id}`, email },
    relationships: { employer: { data: Company.ref(Company.Id.make("1")) } },
  });
const article = Article.make({
  id: Article.Id.make("1"),
  attributes: { title: "Hello" },
  relationships: {
    author: { data: Person.ref(Person.Id.make("1")) },
    editor: { data: Person.ref(Person.Id.make("2")) },
    tags: { data: [Tag.ref(Tag.Id.make("a")), Tag.ref(Tag.Id.make("b"))] },
  },
});

const serve = () => {
  let admin = false;
  const app = Layer.unwrap(
    Effect.gen(function* () {
      // Non-admins may neither read nor write `email` on people, `sponsors`
      // on companies, or `author` / `tags` on articles. The flag is read per
      // request, so a test can flip it between calls.
      const may = Effect.sync(() => admin);
      const tagsLive = yield* ResourceService.memory(Tag, {
        notFound,
        conflict,
        initial: [tag("a"), tag("b")],
      });
      const companiesLive = yield* ResourceService.authorize(
        Company,
        ResourceService.memory(Company, { notFound, conflict, initial: [company] }),
        { fields: { sponsors: { read: may, write: may } } },
      );
      const peopleLive = yield* ResourceService.authorize(
        Person,
        ResourceService.memory(Person, {
          notFound,
          conflict,
          initial: [person("1", "1@example.com"), person("2", "2@example.com")],
        }),
        { fields: { email: { read: may, write: may } } },
      );
      const articlesLive = yield* ResourceService.authorize(
        Article,
        ResourceService.memory(Article, { notFound, conflict, initial: [article] }),
        {
          fields: {
            author: { read: may, write: may },
            tags: { read: may, write: may },
          },
        },
      );

      return HttpApiBuilder.layer(Api).pipe(
        Layer.provide(ResourceService.layer(Api, "companies", Company, companiesLive)),
        Layer.provide(
          ResourceService.layer(Api, "people", Person, peopleLive, {
            include: { companies: ResourceService.includeTarget(companiesLive) },
          }),
        ),
        Layer.provide(
          ResourceService.layer(Api, "articles", Article, articlesLive, {
            include: {
              people: ResourceService.includeTarget(peopleLive),
              tags: ResourceService.includeTarget(tagsLive),
            },
          }),
        ),
        Layer.provide(
          ResourceService.operationsLayer(Api, "operations", [
            ResourceService.writes(Person, peopleLive),
            ResourceService.writes(Article, articlesLive),
          ]),
        ),
      );
    }),
  ).pipe(Layer.provide(Middleware.layer), Layer.provide(layerPlatform));
  const { dispose, handler } = HttpRouter.toWebHandler(app);
  onTestFinished(() => dispose());
  const send = async (
    method: string,
    path: string,
    body: Schema.Json = null,
    type: string = MEDIA_TYPE,
  ) => {
    const response = await handler(
      new Request(`http://localhost${path}`, {
        method,
        headers: { accept: type, "content-type": type },
        body: body === null ? null : stringify(body),
      }),
    );
    const text = await response.text();
    return {
      status: response.status,
      body: Schema.decodeUnknownSync(Document)(parse(text === "" ? "{}" : text)),
    };
  };
  return {
    get: (path: string) => send("GET", path),
    post: (path: string, body: Schema.Json) => send("POST", path, body),
    patch: (path: string, body: Schema.Json) => send("PATCH", path, body),
    operations: (operations: ReadonlyArray<Schema.Json>) =>
      send("POST", "/operations", { "atomic:operations": operations }, ATOMIC_MEDIA_TYPE),
    setAdmin: (value: boolean) => {
      admin = value;
    },
  };
};

// A response document decoded just enough to read in assertions.
const Member = Schema.Struct({
  type: Schema.String,
  id: Schema.String,
  attributes: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  relationships: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
});
const Document = Schema.Struct({
  data: Schema.optionalKey(Schema.Union([Schema.Null, Member, Schema.Array(Member)])),
  included: Schema.optionalKey(Schema.Array(Member)),
  errors: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        status: Schema.String,
        source: Schema.optionalKey(
          Schema.Struct({
            pointer: Schema.optionalKey(Schema.String),
            parameter: Schema.optionalKey(Schema.String),
          }),
        ),
      }),
    ),
  ),
});
type DocumentBody = typeof Document.Type;
type MemberBody = typeof Member.Type;

const isMember = (data: DocumentBody["data"]): data is MemberBody =>
  data !== undefined && data !== null && !Array.isArray(data);
const isMemberArray = (data: DocumentBody["data"]): data is ReadonlyArray<MemberBody> =>
  data !== undefined && Array.isArray(data);

const memberOf = (body: DocumentBody) => {
  const data = body.data;
  return isMember(data) ? data : undefined;
};
const membersOf = (body: DocumentBody) => {
  const data = body.data;
  return isMemberArray(data) ? data : [];
};
const includedOf = (body: DocumentBody) => body.included ?? [];

describe("ResourceService.authorize fields policy", () => {
  describe("reads (non-admin)", () => {
    it("leaves a hidden attribute out of a single resource, and asking for it in fields[TYPE] is not an error", async () => {
      const { get } = serve();
      const one = await get("/people/1");
      expect(one.status).toBe(200);
      expect(one.body).toMatchObject({
        data: { type: "people", id: "1", attributes: { name: "Person 1" } },
      });
      expect(memberOf(one.body)?.attributes).not.toHaveProperty("email");
      const asked = await get("/people/1?fields[people]=name,email");
      expect(asked.status).toBe(200);
      expect(memberOf(asked.body)?.attributes).not.toHaveProperty("email");
    });

    it("leaves a hidden attribute out of a list", async () => {
      const { get } = serve();
      const listed = await get("/people");
      expect(listed.status).toBe(200);
      const items = membersOf(listed.body);
      expect(items).toHaveLength(2);
      Array.forEach(items, (item) => expect(item.attributes).not.toHaveProperty("email"));
    });

    it("leaves a hidden attribute out of `included`", async () => {
      const { get } = serve();
      // `editor` is visible, so the include loads the person — without email.
      const included = await get("/articles/1?include=editor");
      expect(included.status).toBe(200);
      const members = includedOf(included.body);
      expect(members).toHaveLength(1);
      expect(members[0]?.attributes).toMatchObject({ name: "Person 2" });
      expect(members[0]?.attributes).not.toHaveProperty("email");
    });

    it("covers a two-hop include whose second hop is a hidden relationship", async () => {
      const { get } = serve();
      // `employer` is visible; the company's `sponsors` is hidden, so the
      // second hop reaches nothing and full linkage still passes.
      const twoHop = await get("/people/1?include=employer.sponsors");
      expect(twoHop.status).toBe(200);
      expect(includedOf(twoHop.body).map((member) => `${member.type}:${member.id}`)).toEqual([
        "companies:1",
      ]);
      const oneHop = await get("/people/1?include=employer");
      expect(oneHop.status).toBe(200);
      expect(includedOf(oneHop.body).map((member) => `${member.type}:${member.id}`)).toEqual([
        "companies:1",
      ]);
    });

    it("empties a hidden to-many relationship: its object, its related endpoint, its linkage endpoint and its count", async () => {
      const { get } = serve();
      const one = await get("/articles/1");
      expect(one.status).toBe(200);
      expect(memberOf(one.body)?.relationships).toMatchObject({ tags: { data: [] } });
      expect(memberOf(one.body)?.relationships).not.toHaveProperty("author");
      const related = await get("/articles/1/tags");
      expect(related.status).toBe(200);
      expect(related.body?.data).toEqual([]);
      const linkage = await get("/articles/1/relationships/tags");
      expect(linkage.status).toBe(200);
      expect(linkage.body?.data).toEqual([]);
      const counted = await get("/articles/1?withCount=tags");
      expect(counted.status).toBe(200);
      expect(counted.body?.data).toMatchObject({
        relationships: { tags: { data: [], meta: { count: 0 } } },
      });
      // `include=tags` reaches nothing through the empty linkage.
      const included = await get("/articles/1?include=tags");
      expect(included.status).toBe(200);
      expect(included.body?.included).toEqual([]);
    });

    it("hides a to-one relationship whole, and its related and linkage endpoints answer null", async () => {
      const { get } = serve();
      const one = await get("/articles/1");
      expect(one.status).toBe(200);
      expect(memberOf(one.body)?.relationships).not.toHaveProperty("author");
      const related = await get("/articles/1/author");
      expect(related.status).toBe(200);
      expect(related.body?.data).toBeNull();
      const linkage = await get("/articles/1/relationships/author");
      expect(linkage.status).toBe(200);
      expect(linkage.body?.data).toBeNull();
      const included = await get("/articles/1?include=author");
      expect(included.status).toBe(200);
      expect(included.body?.included).toEqual([]);
    });

    it("refuses filter and sort by a hidden field with a 400 naming the parameter", async () => {
      const { get } = serve();
      const filtered = await get("/people?filter[email]=1@example.com");
      expect(filtered.status).toBe(400);
      expect(filtered.body).toMatchObject({
        errors: [{ status: "400", source: { parameter: "filter[email]" } }],
      });
      const sorted = await get("/people?sort=email");
      expect(sorted.status).toBe(400);
      expect(sorted.body).toMatchObject({
        errors: [{ status: "400", source: { parameter: "sort" } }],
      });
      // A visible field is still fine.
      expect((await get("/people?sort=name&filter[name]=Person 1")).status).toBe(200);
    });
  });

  describe("reads (admin)", () => {
    it("shows everything a non-admin does not", async () => {
      const { get, setAdmin } = serve();
      setAdmin(true);
      const one = await get("/people/1");
      expect(one.body).toMatchObject({
        data: { attributes: { name: "Person 1", email: "1@example.com" } },
      });
      const article = await get("/articles/1?withCount=tags&include=author,tags");
      expect(article.status).toBe(200);
      expect(article.body?.data).toMatchObject({
        relationships: {
          author: { data: { type: "people", id: "1" } },
          tags: {
            data: [
              { type: "tags", id: "a" },
              { type: "tags", id: "b" },
            ],
            meta: { count: 2 },
          },
        },
      });
      const included = includedOf(article.body);
      expect(included.map((member) => `${member.type}:${member.id}`)).toEqual([
        "people:1",
        "tags:a",
        "tags:b",
      ]);
      expect(included[0]?.attributes).toMatchObject({ email: "1@example.com" });
    });
  });

  describe("writes (non-admin)", () => {
    it("refuses a create carrying a hidden field, 403 with the member's pointer, before the service runs", async () => {
      const { post, get } = serve();
      const denied = await post("/people", {
        data: { type: "people", attributes: { name: "New", email: "new@example.com" } },
      });
      expect(denied.status).toBe(403);
      expect(denied.body).toMatchObject({
        errors: [{ status: "403", source: { pointer: "/data/attributes/email" } }],
      });
      // Nothing was stored.
      const listed = await get("/people");
      expect(membersOf(listed.body).map((member) => member.id)).toEqual(["1", "2"]);
      const allowed = await post("/people", {
        data: { type: "people", attributes: { name: "New" } },
      });
      expect(allowed.status).toBe(201);
    });

    it("refuses an update carrying a hidden field, and a visible one goes through redacted", async () => {
      const { patch, get, setAdmin } = serve();
      const denied = await patch("/people/1", {
        data: { type: "people", id: "1", attributes: { email: "changed@example.com" } },
      });
      expect(denied.status).toBe(403);
      expect(denied.body).toMatchObject({
        errors: [{ status: "403", source: { pointer: "/data/attributes/email" } }],
      });
      // The check runs before the service: a hidden field on a missing
      // resource is still the 403, not the service's 404.
      const beforeService = await patch("/people/999", {
        data: { type: "people", id: "999", attributes: { email: "changed@example.com" } },
      });
      expect(beforeService.status).toBe(403);
      expect(beforeService.body).toMatchObject({
        errors: [{ status: "403", source: { pointer: "/data/attributes/email" } }],
      });
      const allowed = await patch("/people/1", {
        data: { type: "people", id: "1", attributes: { name: "Renamed" } },
      });
      expect(allowed.status).toBe(200);
      expect(allowed.body?.data).toMatchObject({ attributes: { name: "Renamed" } });
      expect(memberOf(allowed.body)?.attributes).not.toHaveProperty("email");
      // The refused write did not change the stored email.
      setAdmin(true);
      const admin = await get("/people/1");
      expect(admin.body?.data).toMatchObject({
        attributes: { email: "1@example.com", name: "Renamed" },
      });
      setAdmin(false);
    });

    it("refuses a write naming a hidden relationship in a payload, and on the relationship endpoint", async () => {
      const { patch } = serve();
      const inPayload = await patch("/articles/1", {
        data: {
          type: "articles",
          id: "1",
          relationships: { tags: { data: [{ type: "tags", id: "a" }] } },
        },
      });
      expect(inPayload.status).toBe(403);
      expect(inPayload.body).toMatchObject({
        errors: [{ status: "403", source: { pointer: "/data/relationships/tags" } }],
      });
      const onEndpoint = await patch("/articles/1/relationships/tags", {
        data: [{ type: "tags", id: "a" }],
      });
      expect(onEndpoint.status).toBe(403);
      expect(onEndpoint.body).toMatchObject({
        errors: [{ status: "403", source: { pointer: "/data" } }],
      });
      const toOne = await patch("/articles/1/relationships/author", {
        data: { type: "people", id: "2" },
      });
      expect(toOne.status).toBe(403);
      expect(toOne.body).toMatchObject({
        errors: [{ status: "403", source: { pointer: "/data" } }],
      });
    });

    it("refuses an atomic operation carrying a hidden field, with the operation's index in the pointer", async () => {
      const { operations, get, setAdmin } = serve();
      const denied = await operations([
        { op: "add", data: { type: "people", lid: "new", attributes: { name: "Added" } } },
        {
          op: "update",
          ref: { type: "people", id: "1" },
          data: { type: "people", id: "1", attributes: { email: "atomic@example.com" } },
        },
      ]);
      expect(denied.status).toBe(403);
      expect(denied.body).toMatchObject({
        errors: [
          { status: "403", source: { pointer: "/atomic:operations/1/data/attributes/email" } },
        ],
      });
      // The denied operation did not touch the store.
      setAdmin(true);
      const admin = await get("/people/1");
      expect(admin.body?.data).toMatchObject({ attributes: { email: "1@example.com" } });
      setAdmin(false);
      const allowed = await operations([
        {
          op: "update",
          ref: { type: "people", id: "1" },
          data: { type: "people", id: "1", attributes: { name: "Atomically renamed" } },
        },
      ]);
      expect(allowed.status).toBe(200);
    });
  });

  describe("writes (admin)", () => {
    it("allows a write to a field the viewer may read and write", async () => {
      const { patch, get, setAdmin } = serve();
      setAdmin(true);
      const allowed = await patch("/people/1", {
        data: { type: "people", id: "1", attributes: { email: "admin@example.com" } },
      });
      expect(allowed.status).toBe(200);
      expect(allowed.body?.data).toMatchObject({
        attributes: { email: "admin@example.com" },
      });
      const seen = await get("/people/1");
      expect(seen.body?.data).toMatchObject({ attributes: { email: "admin@example.com" } });
      const relationship = await patch("/articles/1/relationships/tags", {
        data: [{ type: "tags", id: "b" }],
      });
      expect(relationship.status).toBe(200);
    });
  });
});
