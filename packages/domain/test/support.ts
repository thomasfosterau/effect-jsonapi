// Serves the fixture's api in-process and answers each request as its status, headers and JSON body.
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  Headers,
  HttpClient,
  HttpClientRequest,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import { MEDIA_TYPE } from "@thomasfosterau/effect-jsonapi";
import { AppLive, BackendLive } from "./fixture.js";

const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

export interface Answer {
  readonly status: number;
  readonly location: Option.Option<string>;
  // oxlint-disable-next-line typescript/no-explicit-any -- assertions walk the decoded document
  readonly body: any;
}

export const get = Effect.fnUntraced(function* (path: string) {
  const backend = yield* Layer.build(BackendLive);
  const handler = yield* HttpRouter.toHttpEffect(AppLive);
  const client = HttpClient.make(
    Effect.fnUntraced(function* (request) {
      const response = yield* handler.pipe(
        Effect.provideService(
          HttpServerRequest.HttpServerRequest,
          HttpServerRequest.fromClientRequest(request),
        ),
        Effect.provideContext(backend),
        Effect.orDie,
      );
      return HttpServerResponse.toClientResponse(response);
    }, Effect.scoped),
  );
  const response = yield* client.execute(
    HttpClientRequest.setHeaders(HttpClientRequest.get(`http://localhost${path}`), {
      accept: MEDIA_TYPE,
    }),
  );
  const text = yield* response.text;
  const answer: Answer = {
    status: response.status,
    location: Headers.get(response.headers, "location"),
    body: text === "" ? undefined : decodeJson(text),
  };
  return answer;
}, Effect.scoped);
