/**
 * The flat group presets, pinned against the consuming applications' group
 * factory corpus: the endpoint set each emits, the verbs and paths, the 409
 * on `update` alone, the wire query the endpoints decode, the `listQuery`
 * handed back beside the group, and — the wire contract itself — the exact
 * `METHOD /path -> statuses` list `OpenApi.fromApi` renders, which is what a
 * consuming application's contract snapshot pins.
 */
import * as Record from "effect/Record";
import { assert, describe, expect, it } from "vite-plus/test";
import * as Array from "effect/Array";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpApi, HttpApiEndpoint, OpenApi } from "effect/http-api";
import * as Endpoint from "./Endpoint.js";
import * as FlatQuery from "./FlatQuery.js";
import * as Group from "./Group.js";
import * as Include from "./Include.js";
import * as Query from "./Query.js";
import * as Relationship from "./Relationship.js";
import * as Resource from "./Resource.js";

// An endpoint holds its schemas as `Schema.Top`; `Schema.decodeSync` fails at
// runtime on one that needs services, so a schema is all there is to check.
const isCodec = (schema: unknown): schema is Schema.Codec<unknown, unknown> =>
  Schema.isSchema(schema);

const decode = <S extends Schema.Codec<unknown, unknown>>(schema: S) =>
  Schema.decodeUnknownSync(schema);

/** A built group's endpoints, structurally. */
interface GroupLike {
  readonly identifier: string;
  readonly endpoints: Record.ReadonlyRecord<string, unknown>;
}
const endpointOf = (group: GroupLike, name: string): HttpApiEndpoint.Top => {
  const endpoint = group.endpoints[name];
  assert(HttpApiEndpoint.isHttpApiEndpoint(endpoint), `no '${name}' endpoint`);
  return endpoint;
};
// A flat query decodes from a record of strings; `canonicalPairs` encodes
// through it, failing at runtime on any other.
const isFlatQuery = (schema: unknown): schema is Query.FlatQuerySchema => Schema.isSchema(schema);
const flatQueryOf = (group: GroupLike, name: string): Query.FlatQuerySchema => {
  const query = endpointOf(group, name).query;
  assert(isFlatQuery(query));
  return query;
};
const queryOf = (group: GroupLike, name: string): Schema.Codec<unknown, unknown> => {
  const query = endpointOf(group, name).query;
  assert(isCodec(query), `${name} declares no query`);
  return query;
};

const WidgetId = Schema.String.check(Schema.isUUID()).pipe(Schema.brand("WidgetId"));
const Gadget = Resource.make("gadgets", { attributes: { name: Schema.String } });
const Widget = Resource.make("widgets", {
  id: WidgetId,
  attributes: { name: Resource.attribute(Schema.String) },
  relationships: { maker: Relationship.one(() => Gadget) },
});
const WIDGET_INCLUDE = Include.make(Widget, { maker: Gadget });

const Create = Schema.Struct({ name: Schema.String });
const Update = Schema.Struct({ id: WidgetId, name: Schema.optionalKey(Schema.String) });
const ListWidgets = FlatQuery.listInput(
  { maxLimit: 100 },
  { owner: Schema.optionalKey(Schema.String) },
);

describe("Group.flat", () => {
  const { group } = Group.flat({
    resource: Widget,
    create: Create,
    update: Update,
    list: ListWidgets,
    include: WIDGET_INCLUDE,
  });

  it("emits exactly the five CRUD endpoints, and no relationship endpoints", () => {
    expect(Record.keys(group.endpoints).toSorted()).toEqual([
      "create",
      "delete",
      "get",
      "list",
      "update",
    ]);
  });

  it("maps the endpoints onto the JSON:API verbs and paths", () => {
    const route = (name: string) =>
      `${endpointOf(group, name).method} ${endpointOf(group, name).path}`;
    expect(route("list")).toBe("GET /widgets");
    expect(route("get")).toBe("GET /widgets/:id");
    expect(route("create")).toBe("POST /widgets");
    expect(route("update")).toBe("PATCH /widgets/:id");
    expect(route("delete")).toBe("DELETE /widgets/:id");
  });

  it("declares the 409 on `update` and nowhere else", () => {
    expect(endpointOf(group, "update").error.size).toBe(1);
    expect(endpointOf(group, "create").error.size).toBe(0);
    expect(endpointOf(group, "delete").error.size).toBe(0);
  });

  it("keeps the family's branded id as the `:id` path param", () => {
    expect(Widget.Id).toBe(WidgetId);
  });
});

describe("Group.flat: hiddenWrites", () => {
  const options = { resource: Widget, create: Create, update: Update, list: ListWidgets };
  const hiding = Group.flat({ ...options, hiddenWrites: true }).group;
  const plain = Group.flat(options).group;
  // Every endpoint of a flat group declares exactly one success schema.
  const successOf = (group: GroupLike, name: string): Schema.Codec<unknown> =>
    Option.match(Array.head(Array.fromIterable(endpointOf(group, name).success)), {
      onNone: () => expect.fail(`${name} declares no success schema`),
      onSome: (success) => {
        assert(isCodec(success));
        return success;
      },
    });
  const encode = (group: GroupLike, name: string) =>
    Schema.encodeUnknownExit(successOf(group, name));

  const id = "6ba7b810-9dad-41d1-80b4-00c04fd430c8";
  const committed = { data: { type: "widgets", id, meta: { version: 3 } } };
  const full = { data: { type: "widgets", id, attributes: { name: "Sprocket" } } };

  it.each(["create", "update"])("lets %s answer the committed identifier document", (name) => {
    expect(encode(hiding, name)(committed)).toEqual(Exit.succeed(committed));
    expect(decode(successOf(hiding, name))(committed)).toEqual(committed);
  });

  it.each(["create", "update"])("still lets %s answer, and decode, the full document", (name) => {
    expect(encode(hiding, name)(full)).toEqual(Exit.succeed(full));
    expect(decode(successOf(hiding, name))(full)).toEqual(full);
  });

  // The identifier member is closed: a full document that fails the resource
  // schema must not fall through to it, stripped to `{ type, id }`.
  it.each(["create", "update"])(
    "rejects a full %s document that fails the resource's schema, encoding and decoding",
    (name) => {
      const invalid = { data: { type: "widgets", id, attributes: { name: 42 } } };
      expect(Exit.isFailure(encode(hiding, name)(invalid))).toBe(true);
      expect(Exit.isFailure(Schema.decodeExit(successOf(hiding, name))(invalid))).toBe(true);
    },
  );

  it("leaves get declaring the full document alone", () => {
    expect(Exit.isFailure(encode(hiding, "get")(committed))).toBe(true);
  });

  it.each(["create", "update", "get"])(
    "leaves %s of a group without the option declaring the full document alone",
    (name) => {
      expect(Exit.isFailure(encode(plain, name)(committed))).toBe(true);
    },
  );
});

describe("Group.flatReadOnly", () => {
  const { group, listQuery } = Group.flatReadOnly({
    resource: Widget,
    list: ListWidgets,
    filters: ["owner"],
    include: WIDGET_INCLUDE,
  });

  it("emits `list` and `get` only", () => {
    expect(Record.keys(group.endpoints).toSorted()).toEqual(["get", "list"]);
  });

  it("decodes the bracket-keyed pagination input, defaulting absent keys", () => {
    const query = queryOf(group, "list");
    expect(decode(query)({})).toEqual({ limit: 50, offset: 0 });
    expect(
      decode(query)({ "page[limit]": "5", "page[offset]": "10", "filter[owner]": "ada" }),
    ).toEqual({
      limit: 5,
      offset: 10,
      owner: "ada",
    });
  });

  it("`get` takes the include parameter and nothing else", () => {
    const query = queryOf(group, "get");
    expect(decode(query)({})).toEqual({});
    expect(decode(query)({ include: "maker" })).toEqual({ include: ["maker"] });
  });

  it("hands back the list query the endpoint decodes with, spelling the same pairs", () => {
    const query = { limit: 5, offset: 10, owner: "ada", include: ["maker"] };
    expect(Query.canonicalPairs(listQuery)(query)).toEqual(
      Query.canonicalPairs(flatQueryOf(group, "list"))(query),
    );
    expect(Query.canonicalPairs(listQuery)(query)).toEqual([
      ["include", "maker"],
      ["filter[owner]", "ada"],
      ["page[offset]", "10"],
      ["page[limit]", "5"],
    ]);
  });

  it("round-trips a serialised link back through the endpoint", () => {
    const query = { limit: 10, offset: 20, owner: "ada", include: ["maker"] };
    const serialised = Query.serialise(Query.canonicalPairs(listQuery)(query));
    const wire = Record.fromEntries(new URLSearchParams(serialised).entries());
    expect(decode(queryOf(group, "list"))(wire)).toEqual(query);
  });
});

describe("Endpoint.flatRelated", () => {
  it("names the endpoint `related_<key>` at `/:id/<key>`, paginated for a to-many", () => {
    const many = Endpoint.flatRelated({
      key: "items",
      cardinality: "many",
      idSchema: WidgetId,
      target: Gadget,
    });
    expect(many.identifier).toBe("related_items");
    expect(many.path).toBe("/:id/items");
    const manyQuery = many.query;
    assert(isCodec(manyQuery));
    expect(decode(manyQuery)({ "page[limit]": "5" })).toEqual({
      limit: 5,
      offset: 0,
    });
    const one = Endpoint.flatRelated({
      key: "maker",
      cardinality: "one",
      idSchema: WidgetId,
      target: Gadget,
    });
    expect(one.query).toBeUndefined();
    const included = Endpoint.flatRelated({
      key: "maker",
      cardinality: "one",
      idSchema: WidgetId,
      target: Gadget,
      included: Gadget,
    });
    const includedQuery = included.query;
    assert(isCodec(includedQuery));
    expect(decode(includedQuery)({ include: "a,b" })).toEqual({
      include: ["a", "b"],
    });
  });
});

/**
 * The wire contract a consuming application pins: every operation's method,
 * path and declared statuses, rendered through `OpenApi.fromApi` and sorted.
 * The read-only and CRUD lines below are byte-for-byte the lines
 * preferenceflow's `packages/api/tests/contract-snapshot.test.ts` expects of
 * its `readOnlyResourceGroup` / `resourceGroup` families.
 */
describe("the wire contract", () => {
  const OpenApiPaths = Schema.Struct({
    paths: Schema.Record(
      Schema.String,
      Schema.Record(
        Schema.String,
        Schema.Struct({ responses: Schema.Record(Schema.String, Schema.Unknown) }),
      ),
    ),
  });
  const render = (api: HttpApi.Constraint): ReadonlyArray<string> => {
    assert(HttpApi.isHttpApi(api));
    const spec = Schema.decodeUnknownSync(OpenApiPaths)(OpenApi.fromApi(api));
    return Record.toEntries(spec.paths)
      .flatMap(([path, operations]) =>
        Record.toEntries(operations).map(
          ([method, operation]) =>
            `${method.toUpperCase()} ${path} -> ${Record.keys(operation.responses).join(", ")}`,
        ),
      )
      .toSorted();
  };

  it("is exactly the pinned endpoint list (method, path, declared statuses)", () => {
    const Api = HttpApi.make("contract")
      .add(Group.flatReadOnly({ resource: Gadget, list: ListWidgets }).group)
      .add(
        Group.flat({
          resource: Widget,
          list: ListWidgets,
          create: Create,
          update: Update,
          include: WIDGET_INCLUDE,
        }).group,
      );
    expect(render(Api)).toEqual(
      [
        "GET /gadgets -> 200, 400, 406, 415",
        "GET /gadgets/{id} -> 200, 400, 406, 415",
        "DELETE /widgets/{id} -> 204, 400, 406, 415",
        "GET /widgets -> 200, 400, 406, 415",
        "GET /widgets/{id} -> 200, 400, 406, 415",
        "PATCH /widgets/{id} -> 200, 400, 406, 409, 415",
        "POST /widgets -> 201, 400, 406, 415",
      ].toSorted(),
    );
  });

  it("is unchanged in its statuses by hiddenWrites", () => {
    const api = (hiddenWrites: boolean) =>
      HttpApi.make("contract").add(
        Group.flat({
          resource: Widget,
          list: ListWidgets,
          create: Create,
          update: Update,
          hiddenWrites,
        }).group,
      );
    expect(render(api(true))).toEqual(render(api(false)));
  });
});

describe("Group.flat / flatReadOnly `toManyMeta`", () => {
  const Count = Schema.Struct({ totalCount: Schema.Finite });
  const Part = Resource.make("parts", { attributes: { name: Schema.String } });
  const Kit = Resource.make("kits", {
    attributes: { name: Schema.String },
    relationships: { parts: Relationship.many(() => Part) },
  });
  const kit = (meta: Schema.Json) => ({
    type: "kits",
    id: "1",
    attributes: { name: "k" },
    relationships: { parts: { data: [], meta } },
  });
  const successOf = (group: GroupLike, name: string): Schema.Codec<unknown> => {
    const [success] = endpointOf(group, name).success;
    assert(isCodec(success), `${name} declares a success schema`);
    return success;
  };

  it("narrows the to-many meta in every document the group declares", () => {
    const { group } = Group.flat({
      resource: Kit,
      list: ListWidgets,
      create: Create,
      update: Schema.Struct({ id: Kit.Id }),
      toManyMeta: Count,
    });
    Array.forEach(["get", "create", "update"], (name) => {
      const success = successOf(group, name);
      const decoded = decode(success)({ data: kit({ totalCount: 2 }) });
      expect(decoded).toMatchObject({
        data: { relationships: { parts: { meta: { totalCount: 2 } } } },
      });
      expect(() => decode(success)({ data: kit({ totalCount: "2" }) })).toThrow(/totalCount/);
    });
    const list = successOf(group, "list");
    const page = (meta: Schema.Json) => ({
      data: [kit(meta)],
      links: { first: "/kits", last: "/kits", prev: null, next: null, self: "/kits" },
      meta: { totalCount: 1 },
    });
    const listed = decode(list)(page({ totalCount: 2 }));
    expect(listed).toMatchObject({
      data: [{ relationships: { parts: { meta: { totalCount: 2 } } } }],
    });
    expect(() => decode(list)(page({ totalCount: "2" }))).toThrow(/totalCount/);
  });

  it("does the same for a read-only group, and leaves the meta open without it", () => {
    const narrowed = Group.flatReadOnly({ resource: Kit, list: ListWidgets, toManyMeta: Count });
    expect(() =>
      decode(successOf(narrowed.group, "get"))({ data: kit({ totalCount: "2" }) }),
    ).toThrow(/totalCount/);
    const open = Group.flatReadOnly({ resource: Kit, list: ListWidgets });
    expect(decode(successOf(open.group, "get"))({ data: kit({ totalCount: "2" }) })).toBeDefined();
  });
});

describe("the flat documents", () => {
  it("are built when first read, not when an endpoint declares them", () => {
    let reads = 0;
    const document = Endpoint.CommittedDocument({
      get identifier() {
        reads += 1;
        return Widget.identifier;
      },
    });
    const annotated = document.annotate({ description: "A widget only its writer can't read." });
    HttpApiEndpoint.post("create", "/widgets", { payload: document, success: annotated });
    expect(reads).toBe(0);

    const wire = {
      data: { type: "widgets", id: "0b2f6c5e-3f0f-4c57-8f0e-3d1f3ea0f1a7" },
    };
    expect(decode(annotated)(wire).data.type).toBe("widgets");
    expect(Record.keys(annotated.fields)).toContain("data");
    expect(document.fields.data).toBe(annotated.fields.data);
    expect(reads).toBe(1);
  });
});
