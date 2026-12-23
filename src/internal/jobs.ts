/**
 * The responses of asynchronous processing (the JSON:API recommendation's
 * 202, 200 and 303), and the annotations that tie the endpoints together.
 *
 * @internal
 */
import * as Context from "effect/Context";
import * as Schema from "effect/Schema";
import { HttpApiSchema } from "effect/http-api";
import type { DataDocument } from "../Document.js";
import type { Any, AnyJob, DefaultIncluded } from "../Resource.js";

/** The `meta` schema a resource's documents carry by default. */
type MetaOf<Res extends Any> = Res extends {
  readonly fields: { readonly meta: Schema.optionalKey<infer Meta extends Schema.Top> };
}
  ? Meta
  : Schema.Top;

/** A resource's own `document()`. @internal */
export type DocumentOf<Res extends Any> = DataDocument<
  Res,
  DefaultIncluded<Res["relationships"]>,
  MetaOf<Res>
>;

const retryAfter = { "retry-after": Schema.optionalKey(Schema.Int) };

const acceptedHeaders = Schema.Struct({ "content-location": Schema.String, ...retryAfter });
const pendingHeaders = Schema.Struct(retryAfter);
const seeOtherHeaders = Schema.Struct({ location: Schema.String });

/**
 * The 202 of a create declared `async`: the job's document, its URL in
 * `Content-Location`, and optionally `Retry-After` in seconds.
 *
 * @since 0.34.0
 * @category schemas
 */
export interface AcceptedResponse<Job extends Any> extends HttpApiSchema.WithHeaders<
  DocumentOf<Job>,
  typeof acceptedHeaders
> {}

/**
 * The 200 of a job's `get` with a `completion`: the job's document while the
 * work is unfinished, optionally with `Retry-After` in seconds. A client that
 * follows the 303 itself (`fetch` does) reads the completed resource's
 * document as this answer, so the body admits both.
 *
 * @since 0.34.0
 * @category schemas
 */
export interface PendingResponse<
  Pending extends Schema.Top,
  Completion extends Any,
> extends HttpApiSchema.WithHeaders<
  Schema.Union<readonly [Pending, DocumentOf<Completion>]>,
  typeof pendingHeaders
> {}

/**
 * The 303 of a finished job: no body, and the completed resource's URL in
 * `Location`.
 *
 * @since 0.34.0
 * @category schemas
 */
export interface SeeOtherResponse extends HttpApiSchema.WithHeaders<
  Schema.Void,
  typeof seeOtherHeaders
> {}

/** @internal */
export const acceptedResponse = (document: Schema.Top) =>
  HttpApiSchema.WithHeaders(
    document.annotate({ description: "Accepted: the job at `Content-Location` does the work." }),
    acceptedHeaders,
  );

/** @internal */
export const pendingResponse = (document: Schema.Top) =>
  HttpApiSchema.WithHeaders(document, pendingHeaders);

/** @internal */
export const seeOther: SeeOtherResponse = HttpApiSchema.WithHeaders(
  HttpApiSchema.Empty(303).annotate({
    description: "Finished: `Location` names the completed resource.",
  }),
  seeOtherHeaders,
);

/** What the kit and the client read off an endpoint about its jobs. @internal */
export interface Asynchronous {
  /** The job resource's type. */
  readonly job: string;
  /** The job resource's document. */
  readonly jobDocument: Schema.Top;
  /** The created or completed resource's type. */
  readonly completion: string;
  /** The document the finished work answers with. */
  readonly document: Schema.Top;
}

/** On a create declared `async`. @internal */
export class Accepts extends Context.Service<Accepts, Asynchronous>()("effect-jsonapi/Accepts") {}

/** On a job's `get` declared with a `completion`. @internal */
export class Completes extends Context.Service<Completes, Asynchronous>()(
  "effect-jsonapi/Completes",
) {}

/** A resource definition that can build its document. @internal */
export interface Documented extends Any {
  document(options: { readonly meta?: Schema.Top; readonly included?: Schema.Top }): Schema.Top;
}

/** @internal */
export type JobSource = AnyJob & Documented;
