import { it, layer } from "@effect/vitest";
import { describe, expect, onTestFinished } from "vite-plus/test";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import { Digest } from "effect/crypto";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { TestClock } from "effect/testing";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import type { HttpApiGroup } from "effect/http-api";
import { HttpApi, HttpApiBuilder } from "effect/http-api";
import * as ApiError from "./ApiError.js";
import * as Atomic from "./Atomic.js";
import * as Endpoint from "./Endpoint.js";
import * as Group from "./Group.js";
import * as Idempotency from "./Idempotency.js";
import * as Middleware from "./Middleware.js";
import { layerPlatform } from "./Registry.js";
import { make as Resource } from "./Resource.js";
import { MEDIA_TYPE } from "./internal/media.js";
import { definedMember } from "./internal/members.js";
import { erase } from "./internal/erasedGroup.js";
import { parse, stringify } from "./internal/json.js";

/** A tagged failure standing in for an arbitrary cause. */
class Boom extends Schema.TaggedError<Boom, { readonly brand: unique symbol }>()("Boom", {
  message: Schema.String,
}) {}

const Article = Resource("articles", {
  attributes: { title: Schema.NonEmptyString, body: Schema.String },
});

const sample = {
  type: "articles" as const,
  id: "1",
  attributes: { title: "Hello", body: "World" },
};

const createBody = { data: { type: "articles", attributes: { title: "Hello", body: "World" } } };

// ---------------------------------------------------------------------------
// The key
// ---------------------------------------------------------------------------

describe("Idempotency.Key", () => {
  const decode = Schema.decodeUnknownResult(Idempotency.Key);

  it("accepts a bare token and the RFC 8941 String form, decoding both to the key", () => {
    expect(decode("8e03978e-40d5")).toMatchObject({ _tag: "Success", success: "8e03978e-40d5" });
    expect(decode(`"8e03978e-40d5"`)).toMatchObject({ _tag: "Success", success: "8e03978e-40d5" });
  });

  it("unescapes the String form's escapes", () => {
    expect(decode(`"a\\"b"`)).toMatchObject({ _tag: "Success", success: `a"b` });
  });

  it("rejects an empty key, an over-long key and non-printable characters", () => {
    expect(decode("")._tag).toBe("Failure");
    expect(decode("k".repeat(256))._tag).toBe("Failure");
    expect(decode("key\nwith\nnewlines")._tag).toBe("Failure");
  });

  it("encodes back to the bare form", () => {
    expect(Schema.encodeUnknownSync(Idempotency.Key)("k1")).toBe("k1");
  });
});

// ---------------------------------------------------------------------------
// Fingerprinting
// ---------------------------------------------------------------------------

describe("Idempotency.canonical", () => {
  it("is stable under JSON key order and whitespace", () => {
    const firstCanonicalText = Idempotency.canonical({
      method: "POST",
      url: "/articles",
      body: `{"a":1,"b":{"d":4,"c":3}}`,
    });
    const secondCanonicalText = Idempotency.canonical({
      method: "POST",
      url: "/articles",
      body: `{ "b": { "c": 3, "d": 4 }, "a": 1 }`,
    });
    expect(firstCanonicalText).toBe(secondCanonicalText);
  });

  it("is stable under query parameter order, and normalises the method", () => {
    const firstCanonicalText = Idempotency.canonical({
      method: "post",
      url: "/articles?b=2&a=1",
      body: "",
    });
    const secondCanonicalText = Idempotency.canonical({
      method: "POST",
      url: "/articles?a=1&b=2",
      body: "",
    });
    expect(firstCanonicalText).toBe(secondCanonicalText);
  });

  it("distinguishes method, path, query and body", () => {
    const base = { method: "POST", url: "/articles", body: `{"a":1}` };
    const of = Idempotency.canonical;
    expect(of(base)).not.toBe(of({ ...base, method: "PATCH" }));
    expect(of(base)).not.toBe(of({ ...base, url: "/comments" }));
    expect(of(base)).not.toBe(of({ ...base, url: "/articles?draft=1" }));
    expect(of(base)).not.toBe(of({ ...base, body: `{"a":2}` }));
  });

  it("keeps a non-JSON body as received", () => {
    expect(Idempotency.canonical({ method: "POST", url: "/x", body: "not json" })).toContain(
      "not json",
    );
  });
});

layer(Digest.layerWebCrypto)("Idempotency.fingerprint", (it) => {
  it.effect("is a 64-character hex digest of the canonical string", () =>
    Effect.gen(function* () {
      const print = yield* Idempotency.fingerprint({
        method: "POST",
        url: "/articles",
        body: stringify(createBody),
      });
      expect(print).toMatch(/^[0-9a-f]{64}$/);
    }),
  );

  it.effect("agrees whenever the canonical strings agree", () =>
    Effect.gen(function* () {
      const firstFingerprintText = yield* Idempotency.fingerprint({
        method: "POST",
        url: "/a",
        body: `{"x":1,"y":2}`,
      });
      const secondFingerprintText = yield* Idempotency.fingerprint({
        method: "POST",
        url: "/a",
        body: `{"y":2,"x":1}`,
      });
      const thirdFingerprintText = yield* Idempotency.fingerprint({
        method: "POST",
        url: "/a",
        body: `{"y":3,"x":1}`,
      });
      expect(firstFingerprintText).toBe(secondFingerprintText);
      expect(firstFingerprintText).not.toBe(thirdFingerprintText);
    }),
  );
});

// ---------------------------------------------------------------------------
// The store contract
// ---------------------------------------------------------------------------

const attempt = (key: string, fingerprint: string): Idempotency.Attempt => ({
  key,
  fingerprint,
  request: HttpServerRequest.fromWeb(new Request("http://localhost/articles")),
});

describe("Idempotency.makeMemory", () => {
  it.effect("claims a fresh key, then reports the in-progress claim", () =>
    Effect.gen(function* () {
      const store = yield* Idempotency.makeMemory();
      const first = yield* store.claim(attempt("k", "fp"));
      const second = yield* store.claim(attempt("k", "fp"));
      expect(first).toEqual({ _tag: "Claimed" });
      expect(second).toEqual({ _tag: "InProgress", fingerprint: "fp" });
    }),
  );

  it.effect("reports a completed claim with the recorded response", () =>
    Effect.gen(function* () {
      const store = yield* Idempotency.makeMemory();
      const recorded = { status: 201, headers: { "content-type": MEDIA_TYPE }, body: "{}" };
      yield* store.claim(attempt("k", "fp"));
      yield* store.complete(attempt("k", "fp"), recorded);
      expect(yield* store.claim(attempt("k", "fp"))).toEqual({
        _tag: "Completed",
        fingerprint: "fp",
        response: recorded,
      });
    }),
  );

  it.effect("makes a released key claimable again", () =>
    Effect.gen(function* () {
      const store = yield* Idempotency.makeMemory();
      yield* store.claim(attempt("k", "fp"));
      yield* store.release(attempt("k", "fp"));
      expect(yield* store.claim(attempt("k", "fp"))).toEqual({ _tag: "Claimed" });
    }),
  );

  it.effect("forgets a recorded response once its retention has passed", () =>
    Effect.gen(function* () {
      const store = yield* Idempotency.makeMemory({ retention: "1 hour" });
      yield* TestClock.adjust("30 minutes");
      yield* store.claim(attempt("k", "fp"));
      yield* store.complete(attempt("k", "fp"), { status: 201, headers: {}, body: "{}" });
      // Counted from the recording, not from when the store was made.
      yield* TestClock.adjust("59 minutes");
      expect(yield* store.claim(attempt("k", "fp"))).toMatchObject({ _tag: "Completed" });
      yield* TestClock.adjust("1 minute");
      expect(yield* store.claim(attempt("k", "other"))).toEqual({ _tag: "Claimed" });
    }),
  );

  it.effect("keeps an attempt that is still running claimed, however long it takes", () =>
    Effect.gen(function* () {
      const store = yield* Idempotency.makeMemory({ retention: "1 hour" });
      yield* store.claim(attempt("k", "fp"));
      yield* TestClock.adjust("3 hours");
      expect(yield* store.claim(attempt("k", "fp"))).toEqual({
        _tag: "InProgress",
        fingerprint: "fp",
      });
    }),
  );
});

// ---------------------------------------------------------------------------
// The errors
// ---------------------------------------------------------------------------

describe("Idempotency errors", () => {
  it("KeyMismatch is a 422 error document sourced at the header", () => {
    expect(ApiError.toDocument(new Idempotency.KeyMismatch())).toEqual({
      errors: [
        {
          status: "422",
          code: "idempotency_key_mismatch",
          title: "Idempotency-Key Mismatch",
          detail: expect.stringContaining("already been used"),
          source: { header: "idempotency-key" },
        },
      ],
    });
  });

  it("KeyInProgress is a 409 error document sourced at the header", () => {
    expect(ApiError.toDocument(new Idempotency.KeyInProgress())).toEqual({
      errors: [
        {
          status: "409",
          code: "idempotency_key_in_progress",
          title: "Idempotency-Key In Progress",
          detail: expect.stringContaining("still being processed"),
          source: { header: "idempotency-key" },
        },
      ],
    });
  });

  it("advertises the profile in a jsonapi object", () => {
    expect(Idempotency.jsonapi).toEqual({ version: "1.1", profile: [Idempotency.PROFILE_URI] });
    expect(Idempotency.PROFILE_URI).toBe(
      "https://thomasfosterau.github.io/effect-jsonapi/profiles/idempotency/v1",
    );
  });
});

// ---------------------------------------------------------------------------
// The middleware, end to end
// ---------------------------------------------------------------------------

// The handlers these tests register answer with minimal documents,
// deliberately looser than each endpoint's declared success type, so their
// group is built over the erased api — keyed by an index signature, as the
// erased group's endpoint map is.
interface LooseHandlers {
  readonly [endpoint: string]: () => Effect.Effect<unknown, unknown>;
}

// A group layer over the erased api. The erased endpoint leaves its middleware
// untyped, so the layer names the middleware `server` provides.
type LiveGroup = Layer.Layer<
  HttpApiGroup.Service<string, string>,
  never,
  Layer.Success<typeof Middleware.layer> | Idempotency.Middleware
>;

const liveGroup = (api: HttpApi.Constraint, group: string, handlers: LooseHandlers): LiveGroup =>
  HttpApiBuilder.group(erase(api), group, (builder) => builder.handleAll(handlers));

const storeLayer = (store?: Idempotency.Store["Service"]): Layer.Layer<Idempotency.Store> =>
  store === undefined ? Idempotency.layerMemory() : Layer.succeed(Idempotency.Store, store);

// One server per test, over a store the test may own, so replays and conflicts are
// observed on the wire — status, headers and body — rather than in a decoder.
const server = (options: {
  readonly api: HttpApi.Constraint;
  readonly live: LiveGroup;
  readonly store?: Idempotency.Store["Service"];
  readonly idempotency?: Idempotency.LayerOptions;
}) => {
  const appLayer = HttpApiBuilder.layer(erase(options.api)).pipe(
    Layer.provide(options.live),
    Layer.provide(Middleware.layerWith({ extensions: [Atomic.EXTENSION_URI] })),
    Layer.provide(Idempotency.layer(options.idempotency)),
    Layer.provide(storeLayer(options.store)),
    Layer.provide(layerPlatform),
  );
  const { dispose, handler } = HttpRouter.toWebHandler(appLayer);
  return {
    dispose,
    request: async (init: {
      readonly method?: string;
      readonly url?: string;
      readonly key?: string;
      readonly body?: unknown;
      readonly contentType?: string;
      readonly headers?: Record<string, string>;
    }) => {
      const response = await handler(
        new Request(init.url ?? "http://localhost/articles", {
          method: init.method ?? "POST",
          headers: {
            "content-type": init.contentType ?? MEDIA_TYPE,
            ...definedMember("idempotency-key", init.key),
            ...init.headers,
          },
          ...definedMember("body", init.body === undefined ? undefined : stringify(init.body)),
        }),
      );
      return {
        status: response.status,
        replayed: response.headers.get(Idempotency.REPLAY_HEADER),
        headers: response.headers,
        body: await response.text(),
      };
    },
  };
};

const articlesApi = (idempotency: Idempotency.Option) =>
  HttpApi.make("blog").add(Group.make(Article, Endpoint.create(Article, { idempotency })));

const articlesLive = (api: HttpApi.Constraint, handle: () => Effect.Effect<unknown, unknown>) =>
  liveGroup(api, "articles", { create: handle });

describe("Idempotency.layer", () => {
  it("replays the original response verbatim, marking it with the replay header", async () => {
    let calls = 0;
    const api = articlesApi(true);
    const live = articlesLive(api, () =>
      Effect.sync(() => {
        calls += 1;
        return { data: { ...sample, id: String(calls) } };
      }),
    );
    const { dispose, request } = server({ api, live });
    onTestFinished(() => dispose());
    const first = await request({ key: "k1", body: createBody });
    const second = await request({ key: "k1", body: createBody });

    expect(calls).toBe(1);
    expect(first.status).toBe(201);
    expect(first.replayed).toBeNull();
    expect(second.status).toBe(201);
    expect(second.body).toBe(first.body);
    expect(second.replayed).toBe("true");
  });

  it("accepts the RFC 8941 String spelling of the same key as the same key", async () => {
    let calls = 0;
    const api = articlesApi(true);
    const live = articlesLive(api, () =>
      Effect.sync(() => {
        calls += 1;
        return { data: sample };
      }),
    );
    const { dispose, request } = server({ api, live });
    onTestFinished(() => dispose());
    await request({ key: "k1", body: createBody });
    const replay = await request({ key: `"k1"`, body: createBody });
    expect(calls).toBe(1);
    expect(replay.replayed).toBe("true");
  });

  it("rejects the same key carrying a different body with a 422, without running the handler", async () => {
    let calls = 0;
    const api = articlesApi(true);
    const live = articlesLive(api, () =>
      Effect.sync(() => {
        calls += 1;
        return { data: sample };
      }),
    );
    const { dispose, request } = server({ api, live });
    onTestFinished(() => dispose());
    await request({ key: "k1", body: createBody });
    const conflicting = await request({
      key: "k1",
      body: { data: { type: "articles", attributes: { title: "Different", body: "World" } } },
    });

    expect(calls).toBe(1);
    expect(conflicting.status).toBe(422);
    expect(parse(conflicting.body)).toEqual(ApiError.toDocument(new Idempotency.KeyMismatch()));
  });

  it("treats the same key on a different target as a mismatch, not a fresh slot", async () => {
    const api = HttpApi.make("blog").add(
      Group.make(
        Article,
        Endpoint.create(Article, { idempotency: true }),
        Endpoint.create(Article, { name: "draft", path: "/drafts", idempotency: true }),
      ),
    );
    const live = liveGroup(api, "articles", {
      create: () => Effect.succeed({ data: sample }),
      draft: () => Effect.succeed({ data: sample }),
    });
    const { dispose, request } = server({ api, live });
    onTestFinished(() => dispose());
    await request({ key: "k1", body: createBody });
    const elsewhere = await request({
      key: "k1",
      url: "http://localhost/drafts",
      body: createBody,
    });
    expect(elsewhere.status).toBe(422);
  });

  it("answers 409 while an attempt with the same key and body is still in flight", async () => {
    const store: Idempotency.Store["Service"] = {
      claim: (value) => Effect.succeed({ _tag: "InProgress", fingerprint: value.fingerprint }),
      complete: () => Effect.void,
      release: () => Effect.void,
    };
    const api = articlesApi(true);
    const live = articlesLive(api, () => Effect.succeed({ data: sample }));
    const { dispose, request } = server({ api, live, store });
    onTestFinished(() => dispose());
    const inFlight = await request({ key: "k1", body: createBody });
    expect(inFlight.status).toBe(409);
    expect(parse(inFlight.body)).toEqual(ApiError.toDocument(new Idempotency.KeyInProgress()));
  });

  it("prefers the mismatch over the in-flight conflict", async () => {
    const store: Idempotency.Store["Service"] = {
      claim: () => Effect.succeed({ _tag: "InProgress", fingerprint: "some-other-request" }),
      complete: () => Effect.void,
      release: () => Effect.void,
    };
    const api = articlesApi(true);
    const live = articlesLive(api, () => Effect.succeed({ data: sample }));
    const { dispose, request } = server({ api, live, store });
    onTestFinished(() => dispose());
    expect((await request({ key: "k1", body: createBody })).status).toBe(422);
  });

  it.effect("records nothing for a request carrying no key", () =>
    Effect.gen(function* () {
      let calls = 0;
      const api = articlesApi(true);
      const live = articlesLive(api, () =>
        Effect.sync(() => {
          calls += 1;
          return { data: sample };
        }),
      );
      const store = yield* Idempotency.makeMemory();
      const { dispose, request } = server({ api, live, store });
      yield* Effect.addFinalizer(() =>
        Effect.orDie(
          Effect.tryPromise({
            try: () => dispose(),
            catch: (cause) => new Cause.UnknownError(cause),
          }),
        ),
      );
      yield* Effect.tryPromise({
        try: () => request({ body: createBody }),
        catch: (cause) => new Cause.UnknownError(cause),
      });
      yield* Effect.tryPromise({
        try: () => request({ body: createBody }),
        catch: (cause) => new Cause.UnknownError(cause),
      });
      expect(calls).toBe(2);
      expect(yield* store.claim(attempt("k1", "fp"))).toEqual({ _tag: "Claimed" });
    }),
  );

  it("releases the key when the handler fails, so the write may be attempted again", async () => {
    class TitleTaken extends ApiError.make<TitleTaken>()("TitleTaken", { status: 409 }) {}
    let calls = 0;
    const api = HttpApi.make("blog").add(
      Group.make(Article, Endpoint.create(Article, { idempotency: true, error: [TitleTaken] })),
    );
    const live = articlesLive(api, () =>
      Effect.sync(() => {
        calls += 1;
      }).pipe(Effect.andThen(Effect.fail(new TitleTaken()))),
    );
    const { dispose, request } = server({ api, live });
    onTestFinished(() => dispose());
    const first = await request({ key: "k1", body: createBody });
    const second = await request({ key: "k1", body: createBody });
    // A declared failure is not a completed write: the handler ran again and
    // answered the same way, rather than the key being burned on a 409.
    expect(calls).toBe(2);
    expect(first.status).toBe(409);
    expect(second.status).toBe(409);
    expect(second.replayed).toBeNull();
  });

  it("records a rejection rendered before the handler, so a corrected retry must use a new key", async () => {
    let calls = 0;
    const api = articlesApi(true);
    const live = articlesLive(api, () =>
      Effect.sync(() => {
        calls += 1;
        return { data: sample };
      }),
    );
    const { dispose, request } = server({ api, live });
    onTestFinished(() => dispose());
    const malformed = await request({
      key: "k1",
      body: { data: { type: "articles", attributes: {} } },
    });
    const corrected = await request({ key: "k1", body: createBody });

    expect(calls).toBe(0);
    expect(malformed.status).toBe(400);
    // The client changed the request under a key that already named another
    // one — a mismatch, not a second chance at the same key.
    expect(corrected.status).toBe(422);
  });

  it("releases the key on a 5xx, so the client may retry it", async () => {
    let calls = 0;
    const api = articlesApi(true);
    const live = articlesLive(api, () =>
      Effect.sync(() => {
        calls += 1;
        if (calls === 1) throw new Boom({ message: "boom" });
        return { data: sample };
      }),
    );
    const { dispose, request } = server({ api, live });
    onTestFinished(() => dispose());
    const failed = await request({ key: "k1", body: createBody });
    const retried = await request({ key: "k1", body: createBody });
    expect(failed.status).toBe(500);
    expect(retried.status).toBe(201);
    expect(retried.replayed).toBeNull();
    expect(calls).toBe(2);
  });

  it("answers a missing required key with the standard 400 naming the header", async () => {
    const api = articlesApi("required");
    const live = articlesLive(api, () => Effect.succeed({ data: sample }));
    const { dispose, request } = server({ api, live });
    onTestFinished(() => dispose());
    const missing = await request({ body: createBody });
    expect(missing.status).toBe(400);
    expect(parse(missing.body)).toMatchObject({
      errors: [{ source: { header: "idempotency-key" } }],
    });
  });

  it("replays a bodyless 204 as a 204", async () => {
    let calls = 0;
    const api = HttpApi.make("blog").add(
      Group.make(Article, Endpoint.delete(Article, { idempotency: true })),
    );
    const live = liveGroup(api, "articles", {
      delete: () =>
        Effect.sync(() => {
          calls += 1;
        }),
    });
    const { dispose, request } = server({ api, live });
    onTestFinished(() => dispose());
    const first = await request({
      method: "DELETE",
      url: "http://localhost/articles/1",
      key: "k1",
    });
    const second = await request({
      method: "DELETE",
      url: "http://localhost/articles/1",
      key: "k1",
    });

    expect(calls).toBe(1);
    expect(first.status).toBe(204);
    expect(second.status).toBe(204);
    expect(second.body).toBe("");
    expect(second.replayed).toBe("true");
  });

  it.effect("leaves safe methods alone", () =>
    Effect.gen(function* () {
      const api = HttpApi.make("blog").add(
        Group.make(Article, Endpoint.get(Article).middleware(Idempotency.Middleware)),
      );
      const live = liveGroup(api, "articles", { get: () => Effect.succeed({ data: sample }) });
      const store = yield* Idempotency.makeMemory();
      const { dispose, request } = server({ api, live, store });
      yield* Effect.addFinalizer(() =>
        Effect.orDie(
          Effect.tryPromise({
            try: () => dispose(),
            catch: (cause) => new Cause.UnknownError(cause),
          }),
        ),
      );
      const read = yield* Effect.tryPromise({
        try: () => request({ method: "GET", url: "http://localhost/articles/1", key: "k1" }),
        catch: (cause) => new Cause.UnknownError(cause),
      });
      expect(read.status).toBe(200);
      expect(yield* store.claim(attempt("k1", "fp"))).toEqual({ _tag: "Claimed" });
    }),
  );
});

// ---------------------------------------------------------------------------
// Scoping: records are per-principal by default
// ---------------------------------------------------------------------------

describe("Idempotency scoping", () => {
  it("replays the same key and body for the same caller, by default", async () => {
    let calls = 0;
    const api = articlesApi(true);
    const live = articlesLive(api, () =>
      Effect.sync(() => {
        calls += 1;
        return { data: sample };
      }),
    );
    const { dispose, request } = server({ api, live });
    onTestFinished(() => dispose());
    const auth = { authorization: "Bearer alice" };
    const first = await request({ key: "k1", body: createBody, headers: auth });
    const second = await request({ key: "k1", body: createBody, headers: auth });
    expect(calls).toBe(1);
    expect(second.replayed).toBe("true");
    expect(second.body).toBe(first.body);
  });

  it("does not serve one caller's recorded response to another caller sending the same key", async () => {
    let calls = 0;
    const api = articlesApi(true);
    const live = articlesLive(api, () =>
      Effect.sync(() => {
        calls += 1;
        return { data: { ...sample, id: `article-${calls}` } };
      }),
    );
    const { dispose, request } = server({ api, live });
    onTestFinished(() => dispose());
    const first = await request({
      key: "k1",
      body: createBody,
      headers: { authorization: "Bearer alice" },
    });
    const second = await request({
      key: "k1",
      body: createBody,
      headers: { authorization: "Bearer bob" },
    });
    // Bob's write ran as a fresh one — his own resource, not Alice's replay.
    expect(calls).toBe(2);
    expect(first.status).toBe(201);
    expect(first.replayed).toBeNull();
    expect(second.status).toBe(201);
    expect(second.replayed).toBeNull();
    expect(second.body).not.toBe(first.body);
  });

  it("scopes by the Cookie header too, so cookie-authenticated callers are separated", async () => {
    let calls = 0;
    const api = articlesApi(true);
    const live = articlesLive(api, () =>
      Effect.sync(() => {
        calls += 1;
        return { data: sample };
      }),
    );
    const { dispose, request } = server({ api, live });
    onTestFinished(() => dispose());
    await request({ key: "k1", body: createBody, headers: { cookie: "session=alice" } });
    const other = await request({
      key: "k1",
      body: createBody,
      headers: { cookie: "session=bob" },
    });
    expect(calls).toBe(2);
    expect(other.replayed).toBeNull();
  });

  it('opts back into one global key space with scope: "global"', async () => {
    let calls = 0;
    const api = articlesApi(true);
    const live = articlesLive(api, () =>
      Effect.sync(() => {
        calls += 1;
        return { data: sample };
      }),
    );
    const { dispose, request } = server({
      api,
      live,
      idempotency: { scope: "global" },
    });
    onTestFinished(() => dispose());
    await request({ key: "k1", body: createBody, headers: { authorization: "Bearer alice" } });
    const replay = await request({
      key: "k1",
      body: createBody,
      headers: { authorization: "Bearer bob" },
    });
    expect(calls).toBe(1);
    expect(replay.replayed).toBe("true");
  });

  it("accepts a custom scope function, folding its identifier into the stored key", async () => {
    let calls = 0;
    const api = articlesApi(true);
    const live = articlesLive(api, () =>
      Effect.sync(() => {
        calls += 1;
        return { data: sample };
      }),
    );
    const tenant = (request: HttpServerRequest.HttpServerRequest) =>
      Effect.sync(() => request.headers["x-tenant"] ?? "anonymous");
    const { dispose, request } = server({
      api,
      live,
      idempotency: { scope: tenant },
    });
    onTestFinished(() => dispose());
    await request({ key: "k1", body: createBody, headers: { "x-tenant": "acme" } });
    const sameTenant = await request({
      key: "k1",
      body: createBody,
      headers: { "x-tenant": "acme" },
    });
    const otherTenant = await request({
      key: "k1",
      body: createBody,
      headers: { "x-tenant": "globex" },
    });
    expect(calls).toBe(2);
    expect(sameTenant.replayed).toBe("true");
    expect(otherTenant.replayed).toBeNull();
  });

  it("strips set-cookie and hop-by-hop headers before recording, so a replay never carries them", async () => {
    const api = articlesApi(true);
    const live = articlesLive(api, () =>
      Effect.succeed(
        HttpServerResponse.text(stringify({ data: sample }), {
          status: 201,
          contentType: MEDIA_TYPE,
          headers: { "set-cookie": "session=secret", connection: "keep-alive" },
        }),
      ),
    );
    const { dispose, request } = server({ api, live });
    onTestFinished(() => dispose());
    const first = await request({ key: "k1", body: createBody });
    const replay = await request({ key: "k1", body: createBody });
    expect(first.headers.get("set-cookie")).toBe("session=secret");
    expect(replay.replayed).toBe("true");
    expect(replay.headers.get("set-cookie")).toBeNull();
    expect(replay.headers.get("connection")).toBeNull();
    expect(replay.body).toBe(first.body);
  });
});

// ---------------------------------------------------------------------------
// Atomic operations: one key covers the whole request
// ---------------------------------------------------------------------------

describe("Idempotency and the atomic operations extension", () => {
  const operationsBody = {
    "atomic:operations": [
      {
        op: "add",
        data: { type: "articles", lid: "a1", attributes: { title: "Hello", body: "World" } },
      },
    ],
  };

  const operationsApi = HttpApi.make("ops").add(
    Group.make("operations", Endpoint.operations([Article], { idempotency: true })),
  );

  it("replays the whole atomic:results document, so a replayed lid keeps its assigned id", async () => {
    let calls = 0;
    const live = liveGroup(operationsApi, "operations", {
      operations: () =>
        Effect.sync(() => {
          calls += 1;
          return { "atomic:results": [{ data: { ...sample, id: String(calls) } }] };
        }),
    });
    const { dispose, request } = server({
      api: operationsApi,
      live,
    });
    onTestFinished(() => dispose());
    const first = await request({
      key: "k1",
      url: "http://localhost/operations",
      body: operationsBody,
    });
    const second = await request({
      key: "k1",
      url: "http://localhost/operations",
      body: operationsBody,
    });

    expect(calls).toBe(1);
    expect(parse(first.body)).toMatchObject({ "atomic:results": [{ data: { id: "1" } }] });
    expect(second.body).toBe(first.body);
    expect(second.replayed).toBe("true");
  });

  it("rejects the same key carrying a different operations list", async () => {
    const live = liveGroup(operationsApi, "operations", {
      operations: () => Effect.succeed({ "atomic:results": [{ data: sample }] }),
    });
    const { dispose, request } = server({
      api: operationsApi,
      live,
    });
    onTestFinished(() => dispose());
    await request({ key: "k1", url: "http://localhost/operations", body: operationsBody });
    const changed = await request({
      key: "k1",
      url: "http://localhost/operations",
      body: {
        "atomic:operations": [
          ...operationsBody["atomic:operations"],
          {
            op: "add",
            data: { type: "articles", lid: "a2", attributes: { title: "Second", body: "!" } },
          },
        ],
      },
    });
    expect(changed.status).toBe(422);
  });
});
