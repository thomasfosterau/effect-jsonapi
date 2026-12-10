/**
 * `Resource.make(type, { clientId })`: a resource's own client-generated id
 * policy, which its `createPayload`, `Endpoint.create` / `Group.resource` and
 * the atomic `add` operation follow unless an endpoint overrides it.
 * Integration level: requests through the HTTP stack, so the 403 for a
 * refused id comes from `Middleware.SchemaErrors`. The handlers type-check
 * only if the payload types follow the policy too.
 */
import { describe, expect, it } from "vite-plus/test";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { HttpRouter } from "effect/http";
import { HttpApi, HttpApiBuilder } from "effect/http-api";
import * as Atomic from "./Atomic.js";
import * as Endpoint from "./Endpoint.js";
import * as Group from "./Group.js";
import * as Handlers from "./Handlers.js";
import { MEDIA_TYPE } from "./internal/media.js";
import { Operation } from "./internal/operation.js";
import * as Middleware from "./Middleware.js";
import { layerPlatform } from "./Registry.js";
import * as Resource from "./Resource.js";

const Card = Resource.make("cards", { attributes: { text: Schema.String }, clientId: "optional" });
const Note = Resource.make("notes", { attributes: { text: Schema.String } });

const Api = HttpApi.make("resource-client-id")
  .add(
    Group.resource(Card, {
      endpoints: { get: false, list: false, update: false, delete: false },
      relationships: false,
    }),
  )
  .add(Group.make("refusing", Endpoint.create(Card, { clientId: false, path: "/refusing/cards" })))
  .add(Group.make("operations", Endpoint.operations([Card, Note])));

const Live = Layer.mergeAll(
  HttpApiBuilder.group(Api, "cards", (handlers) =>
    handlers.handle("create", ({ payload }) =>
      Effect.succeed(
        Handlers.data(
          Card.make({
            id: payload.data.id ?? Card.Id.make("server-1"),
            attributes: payload.data.attributes,
          }),
        ),
      ),
    ),
  ),
  HttpApiBuilder.group(Api, "refusing", (handlers) =>
    handlers.handle("create", ({ payload }) =>
      Effect.succeed(
        Handlers.data(
          Card.make({ id: Card.Id.make("server-1"), attributes: payload.data.attributes }),
        ),
      ),
    ),
  ),
  HttpApiBuilder.group(Api, "operations", (handlers) =>
    handlers.handle("operations", ({ payload }) =>
      Effect.succeed({
        "atomic:results": payload["atomic:operations"].map(() => ({})),
      }),
    ),
  ),
);

const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Any));
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Any));

const post = async (path: string, contentType: string, body: Schema.Json) => {
  const appLayer = HttpApiBuilder.layer(Api).pipe(
    Layer.provide(Live),
    Layer.provide(Middleware.layerWith({ extensions: [Atomic.EXTENSION_URI] })),
    Layer.provide(layerPlatform),
  );
  const { dispose, handler } = HttpRouter.toWebHandler(appLayer);
  const response = await handler(
    new Request(`http://localhost${path}`, {
      method: "POST",
      headers: { "content-type": contentType, accept: contentType },
      body: encodeJson(body),
    }),
  ).finally(dispose);
  const text = await response.text();
  return { status: response.status, body: text === "" ? undefined : decodeJson(text) };
};

const create = (path: string, data: Schema.Json) => post(path, MEDIA_TYPE, { data });

const add = (data: Schema.Json) =>
  post("/operations", Atomic.MEDIA_TYPE, { "atomic:operations": [{ op: "add", data }] });

describe("Resource.make clientId", () => {
  it("is the resource's createPayload policy, and false by default", () => {
    const data = { type: "cards", id: "c1", attributes: { text: "x" } };
    expect(Schema.decodeUnknownSync(Card.createPayload)({ data }).data.id).toBe("c1");
    expect(Card.clientId).toBe("optional");
    expect(Note.clientId).toBe(false);
    expect(() =>
      Schema.decodeSync(Note.createPayload)({ data: { ...data, type: "notes" } }),
    ).toThrow();
  });

  it("is followed by Group.resource's create", async () => {
    const withId = await create("/cards", { type: "cards", id: "c1", attributes: { text: "x" } });
    expect(withId.status).toBe(201);
    expect(withId.body.data.id).toBe("c1");
    const without = await create("/cards", { type: "cards", attributes: { text: "x" } });
    expect(without.body.data.id).toBe("server-1");
  });

  it("is overridden by create's own clientId", async () => {
    const response = await create("/refusing/cards", {
      type: "cards",
      id: "c1",
      attributes: { text: "x" },
    });
    expect(response.status).toBe(403);
    expect(response.body.errors[0].source).toEqual({ pointer: "/data/id" });
  });

  it("is each resource's own on an atomic add", async () => {
    expect((await add({ type: "cards", id: "c1", attributes: { text: "x" } })).status).toBe(200);
    const refused = await add({ type: "notes", id: "n1", attributes: { text: "x" } });
    expect(refused.status).toBe(403);
    expect(refused.body.errors[0].source).toEqual({ pointer: "/atomic:operations/0/data/id" });
  });

  it("is the policy a create declares to the conformance kit", () => {
    const declared = (endpoint: { readonly annotations: Context.Context<never> }) =>
      Context.getOption(endpoint.annotations, Operation);
    expect(declared(Endpoint.create(Card))).toMatchObject({
      value: { _tag: "create", clientId: "optional" },
    });
    expect(declared(Endpoint.create(Card, { clientId: false }))).toMatchObject({
      value: { clientId: false },
    });
  });
});
