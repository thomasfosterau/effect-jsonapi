/**
 * The asynchronous processing rules: what a create declared `async` and a job
 * declared with a `completion` answer, by the JSON:API recommendation.
 *
 * @internal
 */
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import {
  type Context,
  coverageNote,
  describe,
  type Discovered,
  finding,
  type Finding,
  joinNotes,
  jsonApiAccept,
  noProbeReason,
  type Observation,
  probeable,
  type Rule,
  type RuleImpl,
  settle,
  skip,
  statusOf,
} from "./core.js";
import {
  decided,
  onAccepted,
  overTargets,
  primaryIdentity,
  targets,
  undecided,
  type Verdict,
  viaCreateEndpoint,
  withCreated,
  type WriteTarget,
} from "./write.js";

const asynchronousRule = (id: string, level: Rule["level"], requirement: string): Rule => ({
  id,
  tier: "profile",
  section: "recommendations: Asynchronous Processing",
  reference: "https://jsonapi.org/recommendations/#asynchronous-processing",
  level,
  requirement,
});

const typeOf = (observation: Observation): string =>
  Option.match(primaryIdentity(observation), {
    onNone: () => "no resource as primary data",
    onSome: ({ type }) => `a "${type}" resource`,
  });

const holds = (observation: Observation, type: string): boolean =>
  Option.exists(primaryIdentity(observation), (identity) => identity.type === type);

const headerOf = (observation: Observation, name: string): Option.Option<string> =>
  Option.filter(Option.fromUndefinedOr(observation.headers[name]), (value) => value !== "");

// Asks for one address without following where it leads, so a job's 303 is
// read rather than taken.
const ask = (ctx: Context, url: string) =>
  ctx.request({ url, headers: jsonApiAccept, requests: 1 });

const jobOf = (endpoint: Discovered): string =>
  Option.match(endpoint.asynchronous, { onNone: () => "", onSome: ({ job }) => job });

const judgeAccepted = (
  ctx: Context,
  rule: Rule,
  target: WriteTarget,
  observation: Observation,
): Effect.Effect<Verdict> => {
  const write = `creating a "${target.key}" resource through ${target.createEndpoint.path}`;
  if (observation.status !== 202) {
    return Effect.succeed(
      undecided(`${write} answered ${statusOf(observation)}, not 202: it was not deferred`),
    );
  }
  const job = jobOf(target.createEndpoint);
  const misplaced = Array.map(
    Option.toArray(headerOf(observation, "location")),
    (location): Finding =>
      finding(rule, {
        detail: `the 202 ${write} carries \`Location\`, which the recommendation keeps for the job's 303`,
        expected: "the job's URL in `Content-Location`, and no `Location`",
        observed: `Location: ${location}`,
        probe: observation.probe,
      }),
  );
  return Option.match(headerOf(observation, "content-location"), {
    onNone: () =>
      Effect.succeed(
        decided(1, [
          ...misplaced,
          finding(rule, {
            detail: `the 202 ${write} does not say where its job is`,
            expected: `the URL of the "${job}" resource in \`Content-Location\``,
            observed: "no Content-Location",
            probe: observation.probe,
          }),
        ]),
      ),
    onSome: (location) =>
      Effect.map(ask(ctx, location), (answer) => {
        const finished = Option.exists(answer.unfollowed, ({ status }) => status === 303);
        const found = answer.status === 200 && holds(answer, job);
        return decided(2, [
          ...misplaced,
          ...(finished || found
            ? []
            : [
                finding(rule, {
                  detail: `the \`Content-Location\` of the 202 ${write} does not lead to its job`,
                  expected: `${location} answering 200 with the "${job}" resource, or 303 once it is done`,
                  observed: `${statusOf(answer)} · ${typeOf(answer)}`,
                  probe: answer.probe,
                }),
              ]),
        ]);
      }),
  });
};

/**
 * The 202's header placement. Like every write rule it runs on the `writes`
 * fixture under `mutating: true`; a create that answers 201 decides nothing.
 */
const acceptedLocation: RuleImpl = {
  creates: true,
  // A finished job's 303 is an answer here, not one lost to a redirect.
  ownsRedirects: true,
  rule: asynchronousRule(
    "profile/async/accepted-content-location",
    "SHOULD",
    "A create that is accepted to finish later answers 202 Accepted with the job's URL in `Content-Location`, not in `Location`, and that URL answers with the job.",
  ),
  run: (ctx) =>
    Effect.fn("profile/async/accepted-content-location")(function* () {
      return yield* overTargets(
        ctx,
        acceptedLocation.rule,
        targets(ctx, "create", ({ asynchronous }) => Option.isSome(asynchronous)),
        "create endpoint declared `async`",
        (target) =>
          withCreated(
            ctx,
            acceptedLocation.rule,
            target,
            viaCreateEndpoint(ctx, target),
            onAccepted(target, ({ observation }) =>
              judgeAccepted(ctx, acceptedLocation.rule, target, observation),
            ),
          ),
      );
    })(),
};

const judgeFinished = (
  ctx: Context,
  rule: Rule,
  path: string,
  completion: string,
  answer: Observation,
): Effect.Effect<Result.Result<ReadonlyArray<Finding>, string>> => {
  const wrong = (observed: string, observation: Observation) =>
    Result.succeed([
      finding(rule, {
        detail: `the finished job at ${path} does not lead to a "${completion}" resource`,
        expected: `303 See Other, its \`Location\` answering 200 with a "${completion}" resource`,
        observed,
        probe: observation.probe,
      }),
    ]);
  if (Option.isSome(answer.unfollowed)) {
    const { location, status } = answer.unfollowed.value;
    if (status !== 303) return Effect.succeed(wrong(`${status} to ${location}`, answer));
    return Effect.map(ask(ctx, location), (target) =>
      target.status === 200 && holds(target, completion)
        ? Result.succeed([])
        : wrong(`303 to ${location}, answering ${statusOf(target)} · ${typeOf(target)}`, target),
    );
  }
  if (answer.status === 303) return Effect.succeed(wrong("303 with no Location", answer));
  return Effect.succeed(
    Result.fail(
      answer.status === 200
        ? `the job at ${path} is unfinished — pass the id of a finished one in \`ids\``
        : `${path} answered ${statusOf(answer)} (${describe(answer)})`,
    ),
  );
};

/** Where a finished job's 303 leads, for the job `ids` (or the api's own data) names. */
const seeOtherTarget: RuleImpl = {
  // It reads the redirect itself, so one left unfollowed is no lost answer.
  ownsRedirects: true,
  rule: asynchronousRule(
    "profile/async/see-other-target",
    "SHOULD",
    "A request for a finished job answers 303 See Other, with a `Location` that answers with the resource the job produced.",
  ),
  run: (ctx) =>
    Effect.fn("profile/async/see-other-target")(function* () {
      const { rule } = seeOtherTarget;
      const { resolved, unresolved } = probeable(
        {
          ...ctx,
          endpoints: Array.filter(ctx.endpoints, ({ asynchronous }) => Option.isSome(asynchronous)),
        },
        ["resource"],
      );
      if (Array.isReadonlyArrayEmpty(resolved)) {
        return skip(rule, noProbeReason("job declared with a `completion`", unresolved));
      }
      const answers = yield* Effect.forEach(
        resolved,
        ({ endpoint, path }) =>
          Effect.flatMap(ask(ctx, path), (answer) =>
            judgeFinished(
              ctx,
              rule,
              path,
              Option.match(endpoint.asynchronous, {
                onNone: () => "",
                onSome: ({ completion }) => completion,
              }),
              answer,
            ),
          ),
        { concurrency: 1 },
      );

      const [findings, undecidedFor] = Array.separate(answers);
      return Array.match(findings, {
        onEmpty: () => skip(rule, undecidedFor.join("; ")),
        onNonEmpty: (settled) =>
          settle(
            rule,
            settled.length,
            Array.flatten(settled),
            joinNotes([...undecidedFor, ...Option.toArray(coverageNote(unresolved))]),
          ),
      });
    })(),
};

/** The asynchronous processing rules, in report order. */
export const rules: ReadonlyArray<RuleImpl> = [acceptedLocation, seeOtherTarget];
