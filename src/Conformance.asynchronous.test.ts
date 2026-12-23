/**
 * The conformance kit's asynchronous processing rules, each run against canned
 * servers that keep and break it.
 */
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientResponse } from "effect/http";
import { HttpApi } from "effect/http-api";
import { describe, expect } from "vite-plus/test";
import * as Conformance from "./Conformance.js";
import * as Endpoint from "./Endpoint.js";
import * as Group from "./Group.js";
import * as Resource from "./Resource.js";
import { render } from "./internal/json.js";
import { MEDIA_TYPE } from "./internal/media.js";

const Report = Resource.make("reports", { attributes: { title: Schema.String } });
const ExportJob = Resource.job("export-jobs");
const Api = HttpApi.make("reporting")
  .add(Group.make(Report, Endpoint.create(Report, { async: ExportJob }), Endpoint.get(Report)))
  .add(Group.make(ExportJob, Endpoint.get(ExportJob, { completion: Report })));
const Plain = HttpApi.make("plain").add(
  Group.make(Report, Endpoint.create(Report), Endpoint.get(Report)),
);

const ACCEPTED = "profile/async/accepted-content-location";
const SEE_OTHER = "profile/async/see-other-target";

interface Canned {
  readonly status: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly type?: string;
}

const job: Canned = { status: 200, type: "export-jobs" };
const report: Canned = { status: 200, type: "reports" };
const seeOther: Canned = { status: 303, headers: { location: "/reports/1" } };
const accepted: Canned = {
  status: 202,
  type: "export-jobs",
  headers: { "content-location": "/export-jobs/7" },
};

// The rule's outcome over a server that answers each "METHOD /path" as given.
const outcome = (
  only: string,
  routes: Readonly<Record<string, Canned>>,
  api: typeof Api | typeof Plain = Api,
) => {
  const client = HttpClient.make((request) => {
    const { pathname } = new URL(request.url);
    const answer = routes[`${request.method} ${pathname}`] ?? { status: 404 };
    const id = pathname.split("/")[2] ?? "7";
    return Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        new Response(
          answer.type === undefined
            ? null
            : render({ data: { type: answer.type, id, attributes: {} } }),
          { status: answer.status, headers: { "content-type": MEDIA_TYPE, ...answer.headers } },
        ),
      ),
    );
  });
  const options: Parameters<typeof Conformance.verifyWith>[1] = {
    client,
    baseUrl: "http://fixture.test",
    only: [only],
    mutating: true,
    ids: { "export-jobs": "7" },
    writes: {
      reports: {
        create: () => ({ type: "reports", attributes: { title: "Q3" } }),
        cleanup: () => Effect.void,
      },
    },
  };
  const run =
    api === Plain ? Conformance.verifyWith(Plain, options) : Conformance.verifyWith(Api, options);
  return Effect.map(run, ({ outcomes }) => outcomes.find(({ rule }) => rule.id === only));
};

const failed = (...findings: ReadonlyArray<object>) => ({
  _tag: "Failed",
  findings: findings.map((finding) => expect.objectContaining(finding)),
});
const skipped = (reason: string) => ({
  _tag: "Skipped",
  reason: expect.stringContaining(reason),
});

describe(ACCEPTED, () => {
  const cases: ReadonlyArray<readonly [string, Readonly<Record<string, Canned>>, object]> = [
    [
      "passes a 202 whose Content-Location answers with the job",
      { "POST /reports": accepted, "GET /export-jobs/7": job },
      { _tag: "Passed", probes: 2 },
    ],
    [
      "passes one whose job is finished already",
      { "POST /reports": accepted, "GET /export-jobs/7": seeOther },
      { _tag: "Passed" },
    ],
    [
      "fails a 202 that names the job in Location",
      {
        "POST /reports": { ...accepted, headers: { location: "/export-jobs/7" } },
        "GET /export-jobs/7": job,
      },
      failed({ observed: "Location: /export-jobs/7" }, { observed: "no Content-Location" }),
    ],
    [
      "fails a Content-Location that answers 404",
      { "POST /reports": accepted },
      failed({ observed: expect.stringContaining("404") }),
    ],
    [
      "fails a Content-Location that answers with another type",
      { "POST /reports": accepted, "GET /export-jobs/7": report },
      failed({ observed: expect.stringContaining('a "reports" resource') }),
    ],
    [
      "decides nothing of a create that answers 201",
      {
        "POST /reports": { status: 201, type: "reports", headers: { location: "/reports/7" } },
        "GET /reports/7": report,
      },
      skipped("answered 201, not 202"),
    ],
  ];
  it.effect.each(cases)("%s", ([, routes, expected]) =>
    Effect.map(outcome(ACCEPTED, routes), (result) => {
      expect(result).toMatchObject(expected);
    }),
  );
});

describe(SEE_OTHER, () => {
  const cases: ReadonlyArray<readonly [string, Readonly<Record<string, Canned>>, object]> = [
    [
      "passes a 303 to the resource the job produced",
      { "GET /export-jobs/7": seeOther, "GET /reports/1": report },
      { _tag: "Passed", probes: 1 },
    ],
    [
      "fails another redirect status",
      { "GET /export-jobs/7": { ...seeOther, status: 302 }, "GET /reports/1": report },
      failed({ observed: "302 to http://fixture.test/reports/1" }),
    ],
    [
      "fails a 303 with no Location",
      { "GET /export-jobs/7": { status: 303 } },
      failed({ observed: "303 with no Location" }),
    ],
    [
      "fails a 303 to nothing",
      { "GET /export-jobs/7": seeOther },
      failed({ observed: expect.stringContaining("answering 404") }),
    ],
    [
      "fails a 303 to another type",
      { "GET /export-jobs/7": seeOther, "GET /reports/1": job },
      failed({ observed: expect.stringContaining('a "export-jobs" resource') }),
    ],
    [
      "decides nothing of an unfinished job",
      { "GET /export-jobs/7": job },
      skipped("pass the id of a finished one in `ids`"),
    ],
    ["decides nothing of a job that is not there", {}, skipped("answered 404")],
  ];
  it.effect.each(cases)("%s", ([, routes, expected]) =>
    Effect.map(outcome(SEE_OTHER, routes), (result) => {
      expect(result).toMatchObject(expected);
    }),
  );

  it.effect("skips an api that declares no job", () =>
    Effect.gen(function* () {
      expect(yield* outcome(SEE_OTHER, {}, Plain)).toMatchObject(skipped("completion"));
      expect(yield* outcome(ACCEPTED, {}, Plain)).toMatchObject(skipped("async"));
    }),
  );
});
