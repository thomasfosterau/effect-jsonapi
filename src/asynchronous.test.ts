/**
 * Integration tests of asynchronous creation: `Resource.job`, the `async` and
 * `completion` options, their handlers' answers and `Client.awaitCompletion`,
 * over an api served in process.
 */
import * as Array from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import {
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import { HttpApi, HttpApiBuilder, OpenApi } from "effect/http-api";
import { McpProtocol, McpTest } from "effect/ai";
import { TestClock } from "effect/testing";
import { expect, it } from "@effect/vitest";
import { describe } from "vite-plus/test";
import * as ApiError from "./ApiError.js";
import * as Client from "./Client.js";
import * as Document from "./Document.js";
import * as Endpoint from "./Endpoint.js";
import * as Group from "./Group.js";
import * as Handlers from "./Handlers.js";
import * as McpTools from "./McpTools.js";
import * as Middleware from "./Middleware.js";
import { layerPlatform } from "./Registry.js";
import * as Resource from "./Resource.js";
import * as ResourceService from "./ResourceService.js";

const Report = Resource.make("reports", { attributes: { title: Schema.String } });
const ExportJob = Resource.job("export-jobs", { attributes: { progress: Schema.Finite } });

class NotFound extends ApiError.make<NotFound>()("NotFound", { status: 404 }) {}

const reports = Group.make(
  Report,
  Endpoint.create(Report, { async: ExportJob }),
  Endpoint.get(Report),
);
const jobs = Group.make(
  ExportJob,
  Endpoint.get(ExportJob, { completion: Report, error: [NotFound] }),
);
const Api = HttpApi.make("reporting").add(reports).add(jobs);

const job = (status: Resource.JobStatus, progress = 0) =>
  ExportJob.make({
    id: ExportJob.Id.make("7"),
    attributes: { progress, status, createdAt: DateTime.makeUnsafe(0) },
  });
const report = Report.make({ id: Report.Id.make("1"), attributes: { title: "Q3" } });
const payload = { data: { type: "reports" as const, attributes: { title: "Q3" } } };

type Poll = "pending" | "failed" | "done";

interface Script {
  /** What the job answers to each request in turn; the last repeats. */
  readonly polls: ReadonlyArray<Poll>;
  readonly retryAfter?: Duration.Input;
  readonly base?: string;
  /** Answers the create itself, instead of accepting it. */
  readonly immediate?: boolean;
}

// The api answering by `script`.
const live = Effect.fnUntraced(function* (script: Script) {
  const asked = yield* Ref.make(0);

  const retryAfter = script.retryAfter === undefined ? {} : { retryAfter: script.retryAfter };
  const base = script.base === undefined ? {} : { base: script.base };
  const handlers = Layer.mergeAll(
    HttpApiBuilder.group(Api, "reports", (handlers) =>
      handlers
        .handle("create", () =>
          Effect.succeed(
            script.immediate === true
              ? Handlers.data(report)
              : Handlers.accepted(job("pending"), {
                  ...retryAfter,
                  ...base,
                  jsonapi: Document.v1_1,
                }),
          ),
        )
        .handle("get", () => Effect.succeed(Handlers.data(report))),
    ),
    HttpApiBuilder.group(Api, "export-jobs", (handlers) =>
      handlers.handle("get", () =>
        Effect.gen(function* () {
          const count = yield* Ref.getAndUpdate(asked, (total) => total + 1);

          const poll = script.polls[Math.min(count, script.polls.length - 1)];
          return poll === "done"
            ? Handlers.completed(Report, "1", base)
            : Handlers.pending(job(poll === "failed" ? "failed" : "running", 0.5), retryAfter);
        }),
      ),
    ),
  );
  return HttpApiBuilder.layer(Api).pipe(
    Layer.provide(handlers),
    Layer.provide(Middleware.layer),
    Layer.provide(layerPlatform),
  );
});

// The api answering by `script`, as a transport under `origin`, and the
// requests it was sent.
const served = Effect.fnUntraced(function* (script: Script, origin = "http://api.test") {
  const requests = yield* Ref.make<ReadonlyArray<HttpClientRequest.HttpClientRequest>>([]);
  const handler = yield* HttpRouter.toHttpEffect(yield* live(script));

  const client = HttpClient.make((request) =>
    Effect.gen(function* () {
      yield* Ref.update(requests, Array.append(request));
      const { pathname, origin: sentTo } = new URL(request.url);
      if (sentTo !== origin)
        return HttpClientResponse.fromWeb(request, new Response(null, { status: 502 }));
      const local = HttpClientRequest.setUrl(
        request,
        `http://localhost${pathname.replace(script.base ?? "", "")}`,
      );
      const response = yield* handler.pipe(
        Effect.provideService(
          HttpServerRequest.HttpServerRequest,
          HttpServerRequest.fromClientRequest(local),
        ),
        Effect.orDie,
      );

      return HttpServerResponse.toClientResponse(response, { request });
    }).pipe(Effect.scoped),
  );
  const sent = Effect.map(
    Ref.get(requests),
    Array.map(({ method, url }) => `${method} ${new URL(url).pathname}`),
  );
  return { client, requests, sent };
});

const every = (delay: Duration.Input, times = 10) =>
  Schedule.spaced(delay).pipe(Schedule.upTo({ times }));

describe("the declared answers", () => {
  it.effect("a 202 names the job in Content-Location, a finished job redirects", () =>
    Effect.gen(function* () {
      const { client } = yield* served({ polls: ["pending", "done"], retryAfter: "1500 millis" });
      const raw = yield* Client.makeWith(Api, { httpClient: client, baseUrl: "http://api.test" });
      const created = yield* raw.reports.create({ payload, responseMode: "response-only" });
      expect(created.status).toBe(202);
      expect(created.headers["content-type"]).toBe("application/vnd.api+json");
      expect(created.headers["content-location"]).toBe("/export-jobs/7");
      expect(created.headers["retry-after"]).toBe("2");
      expect(created.headers["location"]).toBeUndefined();
      expect(yield* created.json).toStrictEqual({
        jsonapi: { version: "1.1" },
        data: {
          type: "export-jobs",
          id: "7",
          attributes: { progress: 0, status: "pending", createdAt: "1970-01-01T00:00:00.000Z" },
        },
      });

      const read = client.pipe(
        HttpClient.mapRequest(HttpClientRequest.accept("application/vnd.api+json")),
      );
      const waiting = yield* read.get("http://api.test/export-jobs/7");
      expect([waiting.status, waiting.headers["retry-after"]]).toStrictEqual([200, "2"]);
      const done = yield* read.get("http://api.test/export-jobs/7");
      expect([done.status, done.headers["location"], yield* done.text]).toStrictEqual([
        303,
        "/reports/1",
        "",
      ]);
    }).pipe(Effect.scoped),
  );

  it("OpenAPI declares the 202, 200 and 303 with their headers", () => {
    const { paths } = OpenApi.fromApi(Api);
    const create = paths["/reports"]?.post?.responses;
    expect(create).toHaveProperty("201");
    expect(create?.["202"]).toMatchObject({ headers: { "content-location": { required: true } } });
    const get = paths["/export-jobs/{id}"]?.get?.responses;
    expect(get?.["200"]).toMatchObject({ headers: { "retry-after": {} } });
    expect(get?.["303"]).toMatchObject({ headers: { location: { required: true } } });
    expect(get?.["303"]).not.toHaveProperty("content");
  });

  it("an async create is no atomic operation", () => {
    expect(() => Group.operations([reports])).toThrow();
  });

  it.effect("an MCP read of a finished job answers with what it produced", () =>
    Effect.gen(function* () {
      const app = yield* live({ polls: ["pending", "done"], base: "http://api.test" });
      const client = yield* McpTest.makeClient(McpTools.fromApi(Api, app).layer, {
        protocols: [McpProtocol.v2025_11_25],
      });
      const read = client.callTool({
        name: "get_resource",
        arguments: { type: "export-jobs", id: "7" },
      });
      expect(yield* read).toHaveProperty("structuredContent.document.data.type", "export-jobs");
      expect(yield* read).toHaveProperty("structuredContent.document.data.type", "reports");
    }).pipe(Effect.scoped),
  );

  it.effect("ResourceService.layer leaves a completion to the handlers option", () =>
    Effect.gen(function* () {
      const service = ResourceService.memory<typeof ExportJob, NotFound>(ExportJob, {
        notFound: () => new NotFound(),
        conflict: () => new NotFound(),
      });
      const exit = yield* Effect.exit(
        Layer.build(
          ResourceService.layer(
            HttpApi.make("jobs").add(jobs),
            "export-jobs",
            ExportJob,
            service,
          ).pipe(Layer.provide(HttpRouter.layer)),
        ),
      );
      expect(String(Exit.isFailure(exit) ? exit.cause : "")).toContain("Handlers.completed");
    }).pipe(Effect.scoped),
  );
});

describe("Client.awaitCompletion", () => {
  it.effect("returns a 201 as it is", () =>
    Effect.gen(function* () {
      const { client, sent } = yield* served({ polls: ["done"], immediate: true });
      const api = yield* Client.makeWith(Api, { httpClient: client, baseUrl: "http://api.test" });
      const document = yield* Client.awaitCompletion(api.reports.create({ payload }), {
        schedule: every("1 second"),
      });
      expect(document.data).toStrictEqual(report);
      expect(yield* sent).toStrictEqual(["POST /reports"]);
    }).pipe(Effect.scoped),
  );

  it.effect("asks the job on the schedule until it redirects", () =>
    Effect.gen(function* () {
      const { client, requests, sent } = yield* served({ polls: ["pending", "done"] });
      const api = yield* Client.makeWith(Api, {
        httpClient: client.pipe(HttpClient.mapRequest(HttpClientRequest.bearerToken("secret"))),
        baseUrl: "http://api.test",
      });
      const fiber = yield* Effect.forkChild(
        Client.awaitCompletion(api.reports.create({ payload }), { schedule: every("1 second") }),
      );
      yield* TestClock.adjust("999 millis");
      expect(yield* sent).toStrictEqual(["POST /reports"]);
      yield* TestClock.adjust("1 millis");
      expect(yield* sent).toStrictEqual(["POST /reports", "GET /export-jobs/7"]);
      yield* TestClock.adjust("1 second");
      const document = yield* Fiber.join(fiber);
      expect(document.data.attributes.title).toBe("Q3");
      expect(yield* sent).toStrictEqual([
        "POST /reports",
        "GET /export-jobs/7",
        "GET /export-jobs/7",
        "GET /reports/1",
      ]);
      const poll = (yield* Ref.get(requests))[1];
      expect(poll?.headers).toMatchObject({
        accept: "application/vnd.api+json",
        authorization: "Bearer secret",
      });
      expect(poll?.headers).not.toHaveProperty("content-type");
    }).pipe(Effect.scoped),
  );

  it.effect("waits out a Retry-After longer than the schedule's delay", () =>
    Effect.gen(function* () {
      const { client, sent } = yield* served({ polls: ["done"], retryAfter: "10 seconds" });
      const api = yield* Client.makeWith(Api, { httpClient: client, baseUrl: "http://api.test" });
      const fiber = yield* Effect.forkChild(
        Client.awaitCompletion(api.reports.create({ payload }), { schedule: every("1 second") }),
      );
      yield* TestClock.adjust("9 seconds");
      expect(yield* sent).toStrictEqual(["POST /reports"]);
      yield* TestClock.adjust("1 second");
      expect((yield* Fiber.join(fiber)).data.id).toBe("1");
    }).pipe(Effect.scoped),
  );

  it.effect("fails with the job when the schedule ends first", () =>
    Effect.gen(function* () {
      const { client } = yield* served({ polls: ["pending"] });
      const api = yield* Client.makeWith(Api, { httpClient: client, baseUrl: "http://api.test" });
      const fiber = yield* Effect.forkChild(
        Client.awaitCompletion(api.reports.create({ payload }), {
          schedule: every("1 second", 2),
        }).pipe(
          Effect.catchTag("Client.CompletionTimeout", ({ job: { data }, location }) =>
            Effect.succeed([location, data.attributes.progress]),
          ),
        ),
      );
      yield* TestClock.adjust("1 minute");
      expect(yield* Fiber.join(fiber)).toStrictEqual(["/export-jobs/7", 0.5]);
    }).pipe(Effect.scoped),
  );

  it.effect("fails at once when the job has failed", () =>
    Effect.gen(function* () {
      const { client, sent } = yield* served({ polls: ["failed"] });
      const api = yield* Client.makeWith(Api, { httpClient: client, baseUrl: "http://api.test" });
      const fiber = yield* Effect.forkChild(
        Effect.flip(
          Client.awaitCompletion(api.reports.create({ payload }), { schedule: every("1 second") }),
        ),
      );
      yield* TestClock.adjust("1 second");
      expect(yield* Fiber.join(fiber)).toBeInstanceOf(Client.JobFailed);
      expect(yield* sent).toHaveLength(2);
    }).pipe(Effect.scoped),
  );

  it.effect("asks through a client that prepends its own base", () =>
    Effect.gen(function* () {
      const { client, sent } = yield* served({ polls: ["done"], base: "/v1" });
      const api = yield* Client.makeWith(Api, {
        httpClient: client.pipe(
          HttpClient.mapRequest(HttpClientRequest.prependUrl("http://api.test/v1")),
        ),
      });
      const fiber = yield* Effect.forkChild(
        Client.awaitCompletion(api.reports.create({ payload }), { schedule: every("1 second") }),
      );
      yield* TestClock.adjust("1 second");
      expect((yield* Fiber.join(fiber)).data.id).toBe("1");
      expect((yield* sent).slice(0, 2)).toStrictEqual([
        "POST /v1/reports",
        "GET /v1/export-jobs/7",
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("sends another origin none of the create's headers", () =>
    Effect.gen(function* () {
      const { client, requests } = yield* served({ polls: ["done"], base: "http://jobs.test" });
      const api = yield* Client.group(Api, {
        group: "reports",
        httpClient: client.pipe(HttpClient.mapRequest(HttpClientRequest.bearerToken("secret"))),
        baseUrl: "http://api.test",
      });
      const create = api.create({ payload });
      const fiber = yield* Effect.forkChild(
        Effect.flip(Client.awaitCompletion(create, { schedule: every("1 second") })),
      );
      yield* TestClock.adjust("1 second");
      expect(yield* Fiber.join(fiber)).toHaveProperty("_tag", "HttpClientError");
      const poll = (yield* Ref.get(requests))[1];
      expect(poll?.url).toBe("http://jobs.test/export-jobs/7");
      expect(poll?.headers).toHaveProperty("accept", "application/vnd.api+json");
      expect(poll?.headers).not.toHaveProperty("authorization");
    }).pipe(Effect.scoped),
  );
});
