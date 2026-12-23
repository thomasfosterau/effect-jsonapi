/** Reads the pagination strategy an endpoint was built with. */
import * as Context from "effect/Context";
import * as Option from "effect/Option";
import type * as Schema from "effect/Schema";
import type { HttpApiEndpoint } from "effect/http-api";
import * as Pagination from "../Pagination.js";
import { EndpointPaging } from "./pagination.js";

/** @internal */
export type AnyStrategy = Pagination.Strategy<Schema.Struct.Fields, unknown, unknown>;

/**
 * The endpoint's pagination strategy, when its `page` option is one.
 *
 * @internal
 */
export const strategyOf = (endpoint: HttpApiEndpoint.Top): Option.Option<AnyStrategy> =>
  Option.filter(
    Option.flatten(Context.getOption(endpoint.annotations, EndpointPaging)),
    Pagination.isStrategy,
  );
