/**
 * Type-level tests for asynchronous creation: what an `async` create and a
 * `completion` get answer, and what `Client.awaitCompletion` leaves of them.
 *
 * Type-checked by `test/typecheck.ts`; the `// rejects` annotations are the
 * assertions.
 */
import type * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { HttpApi } from "effect/http-api";
import { Client, Endpoint, Group, Handlers, Resource } from "@thomasfosterau/effect-jsonapi";

type Equals<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const assertTrue = <T extends true>(): T[] => [];

const Report = Resource.make("reports", { attributes: { title: Schema.String } });
const ExportJob = Resource.job("export-jobs", { attributes: { progress: Schema.Finite } });

export const status =
  assertTrue<
    Equals<
      (typeof ExportJob.Type)["attributes"]["status"],
      "pending" | "running" | "succeeded" | "failed"
    >
  >();

const Api = HttpApi.make("reporting").add(
  Group.make(Report, Endpoint.create(Report, { async: ExportJob }), Endpoint.get(Report)),
  Group.make(ExportJob, Endpoint.get(ExportJob, { completion: Report })),
);

type ReportsClient = Effect.Success<ReturnType<typeof makeClient>>["reports"];
const makeClient = () => Client.make(Api);

export const awaited = (reports: ReportsClient) =>
  Client.awaitCompletion(
    reports.create({ payload: { data: { type: "reports", attributes: { title: "Q3" } } } }),
    { schedule: Schedule.recurs(3) },
  );
type Awaited = ReturnType<typeof awaited>;
// The 202 is gone, and the timeout carries the job as this api declares it.
export const title =
  assertTrue<Equals<Effect.Success<Awaited>["data"]["attributes"]["title"], string>>();
type Timeout = Extract<Effect.Error<Awaited>, Client.CompletionTimeout>;
export const progress =
  assertTrue<Equals<Timeout["job"]["data"]["attributes"]["progress"], number>>();

// rejects: a job has a `status`, which `Report` lacks
Endpoint.create(Report, { async: Report });
// rejects: `status` is the job's own attribute
Resource.job("import-jobs", { attributes: { status: Schema.String } });
// rejects: an accepted answer carries the job's URL
export const headers: Handlers.AcceptedHeaders = { "retry-after": 1 };
