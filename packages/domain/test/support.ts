// Serves the fixture's api in-process and answers each request as its status, headers and JSON body.
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import {
  Headers,
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
  HttpEffect,
  HttpRouter,
} from "effect/http";
import { Atomic, MEDIA_TYPE } from "@thomasfosterau/effect-jsonapi";
import { AppLive, BackendLive } from "./fixture.js";

const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

interface Answer {
  readonly status: number;
  readonly location: Option.Option<string>;
  readonly headers: Headers.Headers;
  // oxlint-disable-next-line typescript/no-explicit-any -- assertions walk the decoded document
  readonly body: any;
}

/** A request document. */
type Body = Record.ReadonlyRecord<string, unknown>;

const atomicMediaType = `${MEDIA_TYPE};ext="${Atomic.EXTENSION_URI}"`;

/** One in-memory backend and the server over it, for a test's sequence of requests. */
export const serve = Effect.fn("serve")(function* () {
  const backend = yield* Layer.build(BackendLive);
  // A web handler, so that headers set as the response leaves are on it.
  const app = yield* HttpRouter.toHttpEffect(AppLive);

  const handle = HttpEffect.toWebHandler(Effect.provideContext(app, backend));
  const client = HttpClient.make((request) =>
    Effect.map(
      Effect.flatMap(Effect.orDie(HttpClientRequest.toWeb(request)), (sent) =>
        Effect.promise(() => handle(sent)),
      ),
      (response) => HttpClientResponse.fromWeb(request, response),
    ),
  );
  const send = Effect.fnUntraced(function* (
    method: "GET" | "POST" | "PATCH" | "DELETE",
    path: string,
    headers: Record.ReadonlyRecord<string, string> = {},
    body: Option.Option<Body> = Option.none(),
  ) {
    const mediaType = path === "/operations" ? atomicMediaType : MEDIA_TYPE;
    const bare = HttpClientRequest.make(method)(`http://localhost${path}`);
    const request = Option.match(body, {
      onNone: () => bare,
      onSome: (value) => HttpClientRequest.bodyText(bare, encodeJson(value), mediaType),
    });
    const response = yield* client.execute(
      HttpClientRequest.setHeaders(request, { accept: mediaType, ...headers }),
    );
    const text = yield* response.text;

    const answer: Answer = {
      status: response.status,
      location: Headers.get(response.headers, "location"),
      headers: response.headers,
      body: text === "" ? undefined : decodeJson(text),
    };
    return answer;
  });
  return {
    get: (path: string, headers: Record.ReadonlyRecord<string, string> = {}) =>
      send("GET", path, headers),
    post: (path: string, body: Body, headers: Record.ReadonlyRecord<string, string> = {}) =>
      send("POST", path, headers, Option.some(body)),
    patch: (path: string, body: Body, headers: Record.ReadonlyRecord<string, string> = {}) =>
      send("PATCH", path, headers, Option.some(body)),
    delete: (path: string) => send("DELETE", path),
  };
});

/** A GET against a fresh backend. */
export const get = (path: string, headers: Record.ReadonlyRecord<string, string> = {}) =>
  Effect.scoped(Effect.flatMap(serve(), (api) => api.get(path, headers)));
