import { describe, expect, it } from "vite-plus/test";
import * as Option from "effect/Option";
import { HttpApiError } from "effect/http-api";
import * as ApiError from "./ApiError.js";
import * as ServerErrors from "./ServerErrors.js";

// Each `HttpApiError` class beside the `ApiError` class of the same name.
const catalogue = [
  [HttpApiError.BadRequest, ApiError.BadRequest],
  [HttpApiError.Unauthorized, ApiError.Unauthorized],
  [HttpApiError.Forbidden, ApiError.Forbidden],
  [HttpApiError.NotFound, ApiError.NotFound],
  [HttpApiError.MethodNotAllowed, ApiError.MethodNotAllowed],
  [HttpApiError.NotAcceptable, ApiError.NotAcceptable],
  [HttpApiError.RequestTimeout, ApiError.RequestTimeout],
  [HttpApiError.Conflict, ApiError.Conflict],
  [HttpApiError.Gone, ApiError.Gone],
  [HttpApiError.UnprocessableEntity, ApiError.UnprocessableEntity],
  [HttpApiError.InternalServerError, ApiError.InternalServerError],
  [HttpApiError.NotImplemented, ApiError.NotImplemented],
  [HttpApiError.ServiceUnavailable, ApiError.ServiceUnavailable],
] as const;

describe("ApiError status catalogue", () => {
  it.each(catalogue)("%o has an ApiError counterpart with its name and status", (effect, own) => {
    expect(own.name).toBe(effect.name);
    expect(own.status).toBe(effect.ast.annotations?.["httpApiStatus"]);
  });

  it.each(catalogue)("ServerErrors.fromTaggedError maps %o with its detail", (_, own) => {
    const mapped = ServerErrors.fromTaggedError(new own({ detail: "why" }));
    expect(Option.map(mapped, (error) => [error.status, error.errors[0]?.detail])).toEqual(
      Option.some([own.status, "why"]),
    );
  });
});
