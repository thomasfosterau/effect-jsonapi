/**
 * The conformance kit's extension rules, each run against canned servers that
 * keep and break it.
 */
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientResponse } from "effect/http";
import { HttpApi } from "effect/http-api";
import { describe, expect } from "vite-plus/test";
import * as Conformance from "./Conformance.js";
import * as Endpoint from "./Endpoint.js";
import * as Extension from "./Extension.js";
import * as Group from "./Group.js";
import * as Resource from "./Resource.js";
import { render } from "./internal/json.js";
import { MEDIA_TYPE } from "./internal/media.js";

const VERSION = "https://example.com/ext/version";
const Versioning = Extension.make({
  uri: VERSION,
  namespace: "version",
  members: { resource: { id: Schema.String } },
});
const Report = Resource.make("reports", {
  attributes: { title: Schema.String },
  extensions: [Versioning],
});
const Note = Resource.make("notes", { attributes: { title: Schema.String } });
const Api = HttpApi.make("reporting")
  .add(Group.make(Report, Endpoint.get(Report), Endpoint.create(Report)))
  .add(Group.make(Note, Endpoint.get(Note)));

const APPLIED = "spec/content-negotiation/applied-extension-named";
const CONTENT_TYPE = "spec/content-negotiation/unsupported-content-type-extension";
const named = `${MEDIA_TYPE};ext="${VERSION}"`;

interface Canned {
  readonly status?: number;
  readonly type?: string;
  readonly member?: boolean;
}

// The rule's outcome over a server answering by what the request negotiates.
const outcome = (
  only: string,
  answer: (request: { readonly accept: string; readonly contentType: string }) => Canned,
) => {
  const client = HttpClient.make((request) => {
    const {
      member,
      status = 200,
      type = MEDIA_TYPE,
    } = answer({
      accept: request.headers["accept"] ?? "",
      contentType: request.headers["content-type"] ?? "",
    });
    const data = { type: "reports", id: "1", attributes: { title: "Q3" } };
    const body = { data: member === true ? { ...data, "version:id": "v1" } : data };
    return Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        new Response(render(body), { status, headers: { "content-type": type } }),
      ),
    );
  });
  return Conformance.verifyWith(Api, {
    client,
    baseUrl: "http://fixture.test",
    only: [only],
    ids: { reports: "1", notes: "1" },
  }).pipe(Effect.map(({ outcomes }) => outcomes.find(({ rule }) => rule.id === only)));
};

const failed = (...findings: ReadonlyArray<object>) => ({
  _tag: "Failed",
  findings: findings.map((finding) => expect.objectContaining(finding)),
});

describe(APPLIED, () => {
  it.effect("passes a server that applies the extension only when asked", () =>
    Effect.gen(function* () {
      const result = yield* outcome(APPLIED, ({ accept }) =>
        accept.includes(VERSION) ? { type: named, member: true } : {},
      );
      expect(result).toMatchObject({ _tag: "Passed" });
    }),
  );

  it.effect("fails one that ignores or refuses an extension its endpoint declares", () =>
    Effect.gen(function* () {
      const detail = expect.stringContaining("did not apply it");
      expect(yield* outcome(APPLIED, () => ({}))).toMatchObject(failed({ detail }));
      const refusing = yield* outcome(APPLIED, ({ accept }) =>
        accept.includes(VERSION) ? { status: 406 } : {},
      );
      expect(refusing).toMatchObject(failed({ detail }));
    }),
  );

  it.effect("fails one that sends the extension's members without naming it", () =>
    Effect.gen(function* () {
      const result = yield* outcome(APPLIED, ({ accept }) => ({
        member: true,
        type: accept.includes(VERSION) ? named : MEDIA_TYPE,
      }));
      expect(result).toMatchObject(failed({ observed: "/data/version:id" }));
    }),
  );
});

describe(CONTENT_TYPE, () => {
  it.effect("decides on the 415 for an unsupported ext", () =>
    Effect.gen(function* () {
      const kept = yield* outcome(CONTENT_TYPE, ({ contentType }) =>
        contentType.includes("ext=") ? { status: 415 } : {},
      );
      expect(kept).toMatchObject({ _tag: "Passed" });
      expect(yield* outcome(CONTENT_TYPE, () => ({ status: 400 }))).toMatchObject(
        failed({ expected: "415 Unsupported Media Type" }),
      );
    }),
  );
});
