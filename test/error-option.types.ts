/**
 * Type-level tests for the endpoint constructors' `error` option: one error
 * schema or a list, `ApiError.make` classes or any other error schema, as
 * `HttpApiEndpoint` takes them; `errors` still names the same list. A
 * handler fails with any declared error and no other.
 *
 * This file is type-checked by `test/typecheck.ts`; the `// rejects`
 * annotations are the assertions.
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HttpApi, HttpApiBuilder, HttpApiError } from "effect/http-api";
import { ApiError, Endpoint, Group, Resource } from "@thomasfosterau/effect-jsonapi";

const Article = Resource.make("articles", { attributes: { title: Schema.String } });

class ArticleNotFound extends ApiError.make<ArticleNotFound>()("ArticleNotFound", {
  status: 404,
}) {}

type Equals<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;

type ErrorOf<E> = E extends { readonly "~Error": infer S extends Schema.Top } ? S["Type"] : never;

const single = Endpoint.get(Article, { error: ArticleNotFound });
const list = Endpoint.get(Article, { error: [ArticleNotFound, HttpApiError.Forbidden] });
const legacy = Endpoint.get(Article, { error: [ArticleNotFound] });
const paged = Endpoint.list(Article, { error: HttpApiError.Forbidden });

const none = Endpoint.get(Article);

export const singleError: Equals<ErrorOf<typeof single>, ArticleNotFound> = true;
export const listError: Equals<
  ErrorOf<typeof list>,
  ArticleNotFound | HttpApiError.Forbidden
> = true;
export const legacyError: Equals<ErrorOf<typeof legacy>, ArticleNotFound> = true;
export const pagedError: Equals<ErrorOf<typeof paged>, HttpApiError.Forbidden> = true;
export const noError: Equals<ErrorOf<typeof none>, never> = true;

export const resourceGroup = Group.resource(Article, { error: HttpApiError.Forbidden });

const Api = HttpApi.make("errors").add(
  Group.make(Article, Endpoint.get(Article, { error: [ArticleNotFound, HttpApiError.Forbidden] })),
);

export const handled = HttpApiBuilder.group(Api, "articles", (handlers) =>
  handlers.handle("get", () =>
    Effect.fail(new HttpApiError.Forbidden({})).pipe(
      Effect.andThen(Effect.fail(new ArticleNotFound({}))),
    ),
  ),
);

export const undeclared = HttpApiBuilder.group(Api, "articles", (handlers) =>
  // rejects: a failure the endpoint doesn't declare
  handlers.handle("get", () => Effect.fail(new HttpApiError.NotFound({}))),
);
