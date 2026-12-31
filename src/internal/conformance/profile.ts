/**
 * This package's own profile rules — what a server must do *beyond* JSON:API
 * v1.1 to implement the conventions this library bakes in.
 *
 * The groups:
 *
 *   - **The filter grammar profile** (published at `Filter.PROFILE_URI`). Its §2 surface syntax, §3 canonical encoding, §4
 *     closed operator core, §5 advertisement and §7 error pointers are all
 *     normative today and mechanically checkable over the wire. Its §6
 *     *evaluation* semantics are checked by `./evaluation.ts`, with the kit's
 *     own oracle (`./semantics.ts`) over the collection the server serves
 *     unfiltered.
 *   - **The Idempotency-Key profile** (published at `Idempotency.PROFILE_URI`). Only its advertisement (§1) is checked, on
 *     the 2xx a create or update probe gets from the `writes` fixture; delete
 *     and atomic writes, and what a *retried* write does, are declared as a
 *     coverage gap.
 *   - **The Cursor Pagination profile** (`CursorPagination.PROFILE_URI`):
 *     required `prev` / `next`, the page size honoured, and the `page[size]`
 *     errors, on every collection declaring the profile's parameters
 *     (`./cursorPagination.ts`).
 *   - **Conditional requests**: an unchanged read revalidates to a bodyless
 *     304 with its validator and `Vary`, and a declared update or delete
 *     rejects a non-current strong `If-Match` with 412. Rules skip when no
 *     endpoint declares the relevant header or no usable validator is emitted.
 *   - **Asynchronous processing** (`./asynchronous.ts`): a create declared
 *     `async` names its job in `Content-Location`, and a finished job answers
 *     303 to what it produced.
 *   - **Library conventions** that the spec leaves optional but this package
 *     takes a position on: advertising `jsonapi`, and accepting the
 *     repeated-key spelling of every comma-separated query family.
 *
 * Kept in a separate suite so a consumer can run the spec tier without
 * adopting any of it.
 *
 * @since 0.15.0
 * @internal
 */
import * as Record from "effect/Record";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { PROFILE_URI } from "../../Filter.js";
import { PROFILE_URI as IDEMPOTENCY_PROFILE_URI } from "../../Idempotency.js";
import {
  type Context,
  coverageNote,
  describe,
  type Discovered,
  finding,
  type Finding,
  documentOf,
  firstResourceOf,
  isJsonObject,
  eachSuccessfulRead,
  jsonApiAccept,
  joinNotes,
  noProbeReason,
  type Observation,
  parseMediaType,
  probeable,
  type Rule,
  type RuleImpl,
  settle,
  skip,
  sourceParametersOf,
  statusOf,
  topLevel,
  withQuery,
} from "./core.js";
import {
  accepted,
  buildUpdate,
  decided,
  idempotencyHeaders,
  onAccepted,
  onOwnId,
  overTargets,
  overTargetsAll,
  ownId,
  pathFor,
  readEndpointFor,
  sendUpdate,
  type Targets,
  targets,
  undecided,
  type Verdict,
  viaCreateEndpoint,
  withCreated,
  type WriteTarget,
} from "./write.js";
import { quote } from "./crawl.js";
import { rules as asynchronousRules } from "./asynchronous.js";
import { rules as cursorPaginationRules } from "./cursorPagination.js";
import { evaluation } from "./evaluation.js";
import { render } from "../json.js";

const SPEC = "https://jsonapi.org/format/1.1/";

const filterRule = (
  id: string,
  section: string,
  anchor: string,
  level: Rule["level"],
  requirement: string,
): Rule => ({
  id,
  tier: "profile",
  section: `filter-grammar/v1 ${section}`,
  reference: `${SPEC}#${anchor}`,
  level,
  requirement,
});

const conventionRule = (
  id: string,
  section: string,
  level: Rule["level"],
  requirement: string,
): Rule => ({
  id,
  tier: "profile",
  section,
  reference: "https://github.com/thomasfosterau/effect-jsonapi#readme",
  level,
  requirement,
});

const readable = (ctx: Context) =>
  probeable(ctx, ["collection", "resource", "related", "relationship"]);

/**
 * Endpoints that speak the filter grammar — `filter: true`, which admits
 * arbitrary `filter[…]` keys. An endpoint using the per-key escape hatch
 * (`filter: { q: Schema.String }`) does **not** implement the profile, so the
 * grammar rules skip rather than fail against it.
 */
const grammarEndpoints = (
  ctx: Context,
): ReadonlyArray<{ readonly endpoint: Discovered; readonly path: string }> =>
  readable(ctx).resolved.filter(({ endpoint }) => endpoint.filterGrammar);

const NO_GRAMMAR =
  "no endpoint declares the filter grammar (`filter: true`); endpoints using the per-key `filter: { … }` escape hatch do not implement the profile";

/**
 * A field name the target is known to accept in a filter position, learned from
 * the attributes it actually returns: the first attribute of the first resource
 * whose value `accepts` admits (any, by default). Guessing would make every
 * rejection rule pass for the wrong reason (an undeclared field is also a 400).
 */
const learnField = (
  ctx: Context,
  path: string,
  accepts: Predicate.Predicate<Schema.Json> = () => true,
) =>
  Effect.gen(function* () {
    const observation = yield* ctx.request({ url: path, headers: jsonApiAccept });

    const attributes = Option.flatMap(firstResourceOf(observation.body), (first) =>
      Option.filter(Option.some(first["attributes"]), isJsonObject),
    );
    return Option.getOrUndefined(
      Option.flatMap(attributes, (members) =>
        Array.findFirst(Record.toEntries(members), ([, value]) => accepts(value)).pipe(
          Option.map(([field, value]) => ({ field, value })),
        ),
      ),
    );
  });

// ---------------------------------------------------------------------------
// The filter grammar profile
// ---------------------------------------------------------------------------

const advertisesProfile: RuleImpl = {
  rule: filterRule(
    "profile/filter/advertises-profile-uri",
    "§5 Profile URI",
    "profiles",
    "MUST",
    `A server implementing the filter grammar MUST advertise it on the media type of responses from the endpoints that implement it: \`profile="${PROFILE_URI}"\`.`,
  ),
  run: (ctx) =>
    Effect.fn("profile/filter/advertises-profile-uri")(function* () {
      const targets = grammarEndpoints(ctx);
      if (Array.isReadonlyArrayEmpty(targets)) return skip(advertisesProfile.rule, NO_GRAMMAR);
      const findings: Array<Finding> = [];
      yield* eachSuccessfulRead(ctx, targets, (path, observation) => {
        const profiles = mediaTypeProfiles(observation);
        if (!profiles.includes(PROFILE_URI)) {
          findings.push(
            finding(advertisesProfile.rule, {
              detail: `${path} speaks the filter grammar but does not advertise the profile`,
              expected: `a \`profile\` parameter containing ${PROFILE_URI}`,
              observed: Option.getOrElse(observation.contentType, () => "no Content-Type"),
              probe: observation.probe,
            }),
          );
        }
      });

      return settle(advertisesProfile.rule, targets.length, findings);
    })(),
};

/**
 * The three distinct rejections §2 requires, each probed against a field the
 * target is known to accept, and each checked for the `source.parameter` §7
 * mandates.
 */
const rejections: RuleImpl = {
  rule: filterRule(
    "profile/filter/rejections",
    "§2 Surface syntax, §4 Closed operator core, §7 Error pointers",
    "fetching-filtering",
    "MUST",
    "An operator outside the closed core, an undeclared field, a malformed key depth, a repeated `filter[…]` key and a literal that fails the attribute's codec MUST each be rejected with 400 Bad Request and one error object whose `source.parameter` names the offending flat key.",
  ),
  run: (ctx) =>
    Effect.fn("profile/filter/rejections")(function* () {
      const target = grammarEndpoints(ctx)[0];
      if (target === undefined) return skip(rejections.rule, NO_GRAMMAR);
      const learned = yield* learnField(ctx, target.path);
      if (learned === undefined) {
        return skip(
          rejections.rule,
          `${target.path} returned no resource with attributes, so no field is known to be declared filterable`,
        );
      }
      const probes: ReadonlyArray<{
        readonly key: string;
        readonly value: string;
        readonly why: string;
        readonly repeat?: boolean;
      }> = [
        {
          key: `filter[${learned.field}][definitelyNotAnOperator]`,
          value: "1",
          why: "an operator outside the core",
        },
        { key: "filter[definitelyNotAField]", value: "1", why: "an undeclared field" },
        {
          key: `filter[${learned.field}][gt][extra]`,
          value: "1",
          why: "a key deeper than the grammar admits",
        },
        { key: `filter[${learned.field}]`, value: "a", why: "a repeated filter key", repeat: true },
      ];
      const findings: Array<Finding> = [];
      yield* Effect.forEach(
        probes,
        (probe) =>
          Effect.gen(function* () {
            const pairs: ReadonlyArray<readonly [string, string]> =
              probe.repeat === true
                ? [
                    [probe.key, probe.value],
                    [probe.key, "b"],
                  ]
                : [[probe.key, probe.value]];
            const observation = yield* ctx.request({
              url: withQuery(target.path, pairs),
              headers: jsonApiAccept,
            });
            if (observation.status !== 400) {
              findings.push(
                finding(rejections.rule, {
                  detail: `${probe.why} (\`${probe.key}\`) was not rejected`,
                  expected: "400 Bad Request",
                  observed: describe(observation),
                  probe: observation.probe,
                }),
              );
              return;
            }
            const parameters = sourceParametersOf(observation);
            if (!parameters.includes(probe.key)) {
              findings.push(
                finding(rejections.rule, {
                  detail: `the 400 for ${probe.why} does not name \`${probe.key}\` in \`source.parameter\``,
                  expected: `source: { parameter: "${probe.key}" }`,
                  observed: Array.match(parameters, {
                    onEmpty: () => "no error object carried `source.parameter`",
                    onNonEmpty: (named) =>
                      `source.parameter: ${named.map((path) => render(path)).join(", ")}`,
                  }),
                  probe: observation.probe,
                }),
              );
            }
          }),
        { concurrency: 1, discard: true },
      );

      return settle(rejections.rule, probes.length, findings);
    })(),
};

const spellingEquivalence: RuleImpl = {
  rule: filterRule(
    "profile/filter/spelling-equivalence",
    "§2.2 Shorthand, §3 Canonical encoding",
    "fetching-filtering",
    "MUST",
    "Shorthand is the desugared spelling of the group form and the canonical string is a function of the AST alone, so every URL that decodes to the same tree — whatever its key order, ids or `[eq]`/bare spelling — MUST produce the same response.",
  ),
  run: (ctx) =>
    Effect.fn("profile/filter/spelling-equivalence")(function* () {
      const target = grammarEndpoints(ctx)[0];
      if (target === undefined) return skip(spellingEquivalence.rule, NO_GRAMMAR);
      // The first string attribute, not the first attribute: a resource that
      // leads with a number (`number` on an issue) still has one to spell.
      const learned = yield* learnField(ctx, target.path, Predicate.isString);
      if (learned === undefined || !Predicate.isString(learned.value)) {
        return skip(
          spellingEquivalence.rule,
          `${target.path} returned no resource with a string attribute to build equivalent filters from`,
        );
      }
      const field = learned.field;
      // §2.3: a comma or backslash in the literal is escaped, or the bare
      // shorthand reads a list and the scalar positions a malformed literal.
      const value = learned.value.replace(/[\\,]/g, (character) => `\\${character}`);
      const spellings: ReadonlyArray<readonly [string, ReadonlyArray<readonly [string, string]>]> =
        [
          ["bare shorthand", [[`filter[${field}]`, value]]],
          ["explicit `[eq]` shorthand", [[`filter[${field}][eq]`, value]]],
          [
            "group form",
            [
              [`filter[c0][condition][path]`, field],
              [`filter[c0][condition][operator]`, "eq"],
              [`filter[c0][condition][value]`, value],
            ],
          ],
          [
            "group form, keys permuted",
            [
              [`filter[x][condition][value]`, value],
              [`filter[x][condition][path]`, field],
              [`filter[x][condition][operator]`, "eq"],
            ],
          ],
        ];
      const findings: Array<Finding> = [];
      const observations: Array<{
        readonly label: string;
        readonly status: number;
        readonly body: string;
      }> = [];
      yield* Effect.forEach(
        spellings,
        ([label, pairs]) =>
          Effect.gen(function* () {
            const observation = yield* ctx.request({
              url: withQuery(target.path, pairs),
              headers: jsonApiAccept,
            });
            observations.push({ label, status: observation.status, body: observation.text });
            if (observation.status !== 200) {
              findings.push(
                finding(spellingEquivalence.rule, {
                  detail: `the ${label} spelling of \`${field} eq ${render(learned.value)}\` was not accepted`,
                  expected: "200 OK — every spelling decodes to the same tree",
                  observed: describe(observation),
                  probe: observation.probe,
                }),
              );
            }
          }),
        { concurrency: 1, discard: true },
      );

      const accepted = observations.filter((observation) => observation.status === 200);
      const reference = accepted[0];
      if (reference !== undefined) {
        Array.forEach(accepted.slice(1), (observation) => {
          if (observation.body !== reference.body) {
            findings.push(
              finding(spellingEquivalence.rule, {
                detail: `the ${observation.label} spelling answered a different document from the ${reference.label}`,
                expected: "byte-identical responses for URLs that decode to the same tree",
                observed: `${reference.label}: ${reference.body.slice(0, 120)}… vs ${observation.label}: ${observation.body.slice(
                  0,
                  120,
                )}…`,
              }),
            );
          }
        });
      }
      return settle(spellingEquivalence.rule, spellings.length, findings);
    })(),
};

// ---------------------------------------------------------------------------
// The Idempotency-Key profile
// ---------------------------------------------------------------------------

const idempotencyRule = (
  id: string,
  section: string,
  anchor: string,
  level: Rule["level"],
  requirement: string,
): Rule => ({
  id,
  tier: "profile",
  section: `idempotency/v1 ${section}`,
  reference: `${SPEC}#${anchor}`,
  level,
  requirement,
});

const decodeJsonApiProfile = Schema.decodeUnknownOption(
  Schema.Struct({
    jsonapi: Schema.Struct({ profile: Schema.Array(Schema.Unknown) }),
  }),
);

/** The profile URIs an answer's top-level `jsonapi.profile` names. */
const documentProfiles = (observation: Observation): ReadonlyArray<string> =>
  Option.match(Option.flatMap(observation.body, decodeJsonApiProfile), {
    onNone: () => [],
    onSome: ({ jsonapi }) => Array.filter(jsonapi.profile, Predicate.isString),
  });

/** The profile URIs an answer's `Content-Type` names in its `profile` parameter (space-separated). */
const mediaTypeProfiles = (observation: Observation): ReadonlyArray<string> =>
  Option.match(observation.contentType, {
    onNone: () => [],
    onSome: (header) =>
      parseMediaType(header)
        .parameters.filter(([name]) => name === "profile")
        .flatMap(([, value]) => value.split(" ")),
  });

/** Whether an endpoint's headers declare `Idempotency-Key`, required or optional. */
const declaresKey = (endpoint: Discovered): boolean => endpoint.idempotencyKey !== "absent";

/**
 * What a write's 2xx answer says of the profile, over the `requests` it took
 * to get it. Either place naming it passes — a media type can, even on an
 * answer with no body — and only then is an empty body a reason not to
 * decide: with no document there is no `jsonapi` member that could have named
 * it.
 */
const advertisedOn = (
  rule: Rule,
  write: string,
  observation: Observation,
  requests = 1,
): Verdict => {
  if (mediaTypeProfiles(observation).includes(IDEMPOTENCY_PROFILE_URI))
    return decided(requests, []);
  if (observation.text === "")
    return undecided(
      `${write} answered ${observation.status} with no document, so there is no document the profile was applied to`,
    );
  const jsonapi = topLevel(observation.body, "jsonapi");
  const inDocumentOnly = documentProfiles(observation).includes(IDEMPOTENCY_PROFILE_URI);
  return decided(requests, [
    finding(rule, {
      detail: inDocumentOnly
        ? `the ${observation.status} ${write} names the profile in \`jsonapi.profile\` only, not on its media type`
        : `the ${observation.status} ${write}, which accepts \`Idempotency-Key\`, does not advertise the profile`,
      expected: `the media type's \`profile\` parameter naming ${IDEMPOTENCY_PROFILE_URI}`,
      observed: `jsonapi: ${Option.match(jsonapi, { onNone: () => "(none)", onSome: quote })} · Content-Type: ${Option.match(
        observation.contentType,
        { onNone: () => "(none)", onSome: quote },
      )}`,
      probe: observation.probe,
    }),
  ]);
};

const creating = (target: WriteTarget): string =>
  `creating a "${target.key}" resource through ${target.createEndpoint.path}`;

/**
 * The endpoints the rule probes: each create and update endpoint declaring
 * `Idempotency-Key`. A create endpoint whose type has such an update endpoint
 * is not probed on its own — the update's own create is judged along with it.
 * Each update endpoint is probed, so a type with several (a `PATCH` and a
 * `PUT`, say) gets one create and one update through each, as the spec tier's
 * update rule gives it.
 */
const idempotentTargets = (ctx: Context): Targets => {
  const creates = targets(ctx, "create", declaresKey);
  const updates = targets(ctx, "update", declaresKey);
  const updated = Array.map(updates.targets, (target) => target.key);
  return {
    targets: [
      ...creates.targets.filter((target) => !Array.contains(updated, target.key)),
      ...updates.targets,
    ],
    missing: [...creates.missing, ...updates.missing],
    candidates: creates.candidates + updates.candidates,
  };
};

/** One create through an endpoint declaring the header, judged on its answer. */
const probeCreate = (ctx: Context, rule: Rule, target: WriteTarget) =>
  withCreated(
    ctx,
    rule,
    target,
    viaCreateEndpoint(ctx, target),
    onAccepted(target, ({ observation }) =>
      Effect.succeed(advertisedOn(rule, creating(target), observation)),
    ),
  ).pipe(Effect.map(Array.of));

/**
 * One create and one update of what it made, through an update endpoint
 * declaring the header: the update's answer is judged, and the create's too
 * when its endpoint declares the header. Either way the probe counts both
 * requests, as the spec tier's update rule does: the update's verdict counts
 * the create as well when the create is not judged on its own.
 */
const probeUpdate = (ctx: Context, rule: Rule, target: WriteTarget) =>
  withCreated(ctx, rule, target, viaCreateEndpoint(ctx, target), (created) =>
    Result.match(accepted(target, created), {
      onFailure: (reason) => Effect.succeed([undecided(reason)]),
      onSuccess: (made) => {
        const judgesCreate = declaresKey(target.createEndpoint);
        const onCreate = judgesCreate
          ? [advertisedOn(rule, creating(target), made.observation)]
          : [];
        return Result.match(Result.all({ id: ownId(made), patch: buildUpdate(target) }), {
          onFailure: (reason) => Effect.succeed([...onCreate, undecided(reason)]),
          onSuccess: ({ id, patch }) =>
            sendUpdate(ctx, target, made.payload.type, id, patch).pipe(
              Effect.map((observation) => [
                ...onCreate,
                observation.status >= 200 && observation.status < 300
                  ? advertisedOn(
                      rule,
                      `updating ${made.payload.type}:${id} through ${target.endpoint.path}`,
                      observation,
                      judgesCreate ? 1 : 2,
                    )
                  : undecided(
                      `the server did not accept writes["${target.key}"].update on the resource the kit had just created (${describe(observation)})`,
                    ),
              ]),
            ),
        });
      },
    }),
  );

/**
 * JSON:API 1.1 §6.1: a server names a profile it applied in the `profile`
 * parameter of the response `Content-Type`; `jsonapi.profile` is extra
 * information, so naming it there alone fails. Only a write
 * shows it — the kit cannot read an endpoint's answer to a write without
 * making one — so the rule runs, on the `writes` fixture under
 * `mutating: true`, one create per create endpoint declaring the header and
 * one create plus one update per update endpoint declaring it (a create
 * endpoint is not probed again for a type an update endpoint covers). Delete
 * endpoints (usually a 204, with no document) and the atomic endpoint are not
 * probed. A key is sent only to an endpoint that requires one.
 */
const advertisesIdempotencyProfile: RuleImpl = {
  creates: true,
  rule: idempotencyRule(
    "profile/idempotency/advertises-profile-uri",
    "§1 What the profile is, and is not",
    "profiles",
    "MUST",
    `Servers MUST specify the \`profile\` media type parameter in the \`Content-Type\` header when they have applied one or more profiles to a JSON:API document: the 2xx document answering a create or an update on an endpoint that accepts the \`Idempotency-Key\` header names \`${IDEMPOTENCY_PROFILE_URI}\` in the \`profile\` parameter of its media type. The top-level \`jsonapi.profile\` member (\`Idempotency.jsonapi\`) may name it too, but does not replace the parameter.`,
  ),
  run: (ctx) =>
    Effect.fn("profile/idempotency/advertises-profile-uri")(function* () {
      return yield* overTargetsAll(
        ctx,
        advertisesIdempotencyProfile.rule,
        idempotentTargets(ctx),
        "create or update endpoint declaring the `Idempotency-Key` header",
        (target) =>
          target.endpoint.role === "update"
            ? probeUpdate(ctx, advertisesIdempotencyProfile.rule, target)
            : probeCreate(ctx, advertisesIdempotencyProfile.rule, target),
      );
    })(),
};

// ---------------------------------------------------------------------------
// Conditional requests
// ---------------------------------------------------------------------------

const conditionalRule = (id: string, anchor: string, requirement: string): Rule => ({
  id,
  tier: "profile",
  section: "Library convention — conditional requests",
  reference: `https://www.rfc-editor.org/rfc/rfc9110.html#${anchor}`,
  level: "MUST",
  requirement,
});

const conditionalReadable = (ctx: Context) =>
  probeable(
    { ...ctx, endpoints: Array.filter(ctx.endpoints, (endpoint) => endpoint.revalidation) },
    ["collection", "resource", "related", "relationship"],
  );

const varyTokens = (header: Option.Option<string>): ReadonlyArray<string> =>
  Option.getOrElse(header, () => "")
    .split(",")
    .map((token) => token.trim().toLowerCase())
    .filter((token) => token !== "");

const revalidatedRead: RuleImpl = {
  rule: conditionalRule(
    "profile/conditional/unchanged-read-304",
    "name-if-none-match",
    "When a read endpoint declares a validator, re-sending its current `ETag` in `If-None-Match` while the representation is unchanged MUST answer 304 Not Modified with no body, the same `ETag`, and the original `Vary` fields.",
  ),
  run: (ctx) =>
    Effect.fn("profile/conditional/unchanged-read-304")(function* () {
      const { resolved, unresolved } = conditionalReadable(ctx);
      if (Array.isReadonlyArrayEmpty(resolved)) {
        return skip(
          revalidatedRead.rule,
          noProbeReason(
            "read endpoint declaring conditional revalidation (`conditional: true` or an `If-None-Match` header)",
            unresolved,
          ),
        );
      }
      const findings: Array<Finding> = [];
      const reasons = [...unresolved];
      let probes = 0;
      let evaluated = 0;
      yield* Effect.forEach(
        resolved,
        ({ path }) =>
          Effect.gen(function* () {
            const baseline = yield* ctx.request({ url: path, headers: jsonApiAccept });
            probes += 1;
            const etag = baseline.headers["etag"];
            if (baseline.status !== 200 || etag === undefined) {
              reasons.push(
                `${path} declared revalidation but its baseline answered ${statusOf(baseline)} with ${etag === undefined ? "no `ETag`" : "no cacheable 200 response"}; enable the api's conditional-request validator policy`,
              );
              return;
            }
            evaluated += 1;
            const revalidated = yield* ctx.request({
              url: path,
              headers: { ...jsonApiAccept, "if-none-match": etag },
            });
            probes += 1;
            if (revalidated.status !== 304) {
              findings.push(
                finding(revalidatedRead.rule, {
                  detail: `${path} did not answer an unchanged revalidation with 304`,
                  expected: "304 Not Modified",
                  observed: describe(revalidated),
                  probe: revalidated.probe,
                }),
              );
              return;
            }
            if (revalidated.text !== "") {
              findings.push(
                finding(revalidatedRead.rule, {
                  detail: `${path} answered 304 with a body`,
                  expected: "an empty 304 response",
                  observed: revalidated.text.slice(0, 160),
                  probe: revalidated.probe,
                }),
              );
            }
            if (revalidated.headers["etag"] !== etag) {
              findings.push(
                finding(revalidatedRead.rule, {
                  detail: `${path} changed or omitted \`ETag\` on its 304`,
                  expected: `ETag: ${etag}`,
                  observed: `ETag: ${revalidated.headers["etag"] ?? "(none)"}`,
                  probe: revalidated.probe,
                }),
              );
            }
            const missing = varyTokens(Option.fromUndefinedOr(baseline.headers["vary"])).filter(
              (token) =>
                !varyTokens(Option.fromUndefinedOr(revalidated.headers["vary"])).includes(token),
            );
            if (Array.isReadonlyArrayNonEmpty(missing)) {
              findings.push(
                finding(revalidatedRead.rule, {
                  detail: `${path} dropped fields from \`Vary\` on its 304`,
                  expected: `Vary to keep ${missing.join(", ")}`,
                  observed: `Vary: ${revalidated.headers["vary"] ?? "(none)"}`,
                  probe: revalidated.probe,
                }),
              );
            }
          }),
        { concurrency: 1, discard: true },
      );

      if (evaluated === 0) return skip(revalidatedRead.rule, reasons.join("; "));
      return settle(revalidatedRead.rule, probes, findings, joinNotes(reasons));
    })(),
};

const declaresIfMatch = (endpoint: Discovered): boolean => endpoint.ifMatch !== "absent";

const conditionalWriteTargets = (ctx: Context): Targets => {
  const updates = targets(ctx, "update", declaresIfMatch);
  const deletes = targets(ctx, "delete", declaresIfMatch);
  return {
    targets: [...updates.targets, ...deletes.targets],
    missing: [...updates.missing, ...deletes.missing],
    candidates: updates.candidates + deletes.candidates,
  };
};

const staleTag = (current: string): string =>
  current === '"conformance-stale"' ? '"conformance-stale-2"' : '"conformance-stale"';

const staleWrite: RuleImpl = {
  creates: true,
  rule: conditionalRule(
    "profile/conditional/stale-write-412",
    "name-if-match",
    "When an update or delete endpoint declares `If-Match`, a write carrying a strong validator other than the current resource version MUST answer 412 Precondition Failed.",
  ),
  run: (ctx) =>
    Effect.fn("profile/conditional/stale-write-412")(function* () {
      return yield* overTargets(
        ctx,
        staleWrite.rule,
        conditionalWriteTargets(ctx),
        "update or delete endpoint declaring the `If-Match` header",
        (target) =>
          withCreated(
            ctx,
            staleWrite.rule,
            target,
            viaCreateEndpoint(ctx, target),
            onOwnId(target, (created, id) =>
              Result.match(readEndpointFor(ctx, target), {
                onFailure: (reason) => Effect.succeed(undecided(reason)),
                onSuccess: (get) =>
                  Effect.flatMap(
                    ctx.request({ url: pathFor(get, id), headers: jsonApiAccept }),
                    (current) => {
                      const etag = current.headers["etag"]?.trim();
                      if (current.status !== 200) {
                        return Effect.succeed(
                          undecided(
                            `reading ${created.payload.type}:${id} through ${get.path} answered ${statusOf(current)} (${describe(current)})`,
                          ),
                        );
                      }
                      if (etag === undefined || !etag.startsWith('"') || !etag.endsWith('"')) {
                        return Effect.succeed(
                          undecided(
                            `${get.path} returned no strong resource-version ETag for ${created.payload.type}:${id}; enable the api's "version" validator policy and declare the read conditional`,
                          ),
                        );
                      }
                      const stale = staleTag(etag);
                      const judge = (observation: Observation): Verdict => {
                        if (
                          target.endpoint.role === "delete" &&
                          (observation.status === 200 || observation.status === 204)
                        ) {
                          created.entry.disposal = "deleted";
                        }
                        return decided(
                          3,
                          observation.status === 412
                            ? []
                            : [
                                finding(staleWrite.rule, {
                                  detail: `${target.endpoint.method} ${target.endpoint.path} did not reject the non-current validator ${stale}`,
                                  expected: "412 Precondition Failed",
                                  observed: describe(observation),
                                  probe: observation.probe,
                                }),
                              ],
                        );
                      };
                      if (target.endpoint.role === "delete") {
                        return Effect.map(
                          idempotencyHeaders(target.endpoint).pipe(
                            Effect.flatMap((key) =>
                              ctx.request({
                                method: target.endpoint.method,
                                url: pathFor(target.endpoint, id),
                                headers: { ...jsonApiAccept, ...key, "if-match": stale },
                              }),
                            ),
                          ),
                          judge,
                        );
                      }
                      return Result.match(buildUpdate(target), {
                        onFailure: (reason) => Effect.succeed(undecided(reason)),
                        onSuccess: (patch) =>
                          Effect.map(
                            sendUpdate(
                              ctx,
                              target,
                              created.payload.type,
                              id,
                              patch,
                              undefined,
                              [],
                              {
                                "if-match": stale,
                              },
                            ),
                            judge,
                          ),
                      });
                    },
                  ),
              }),
            ),
          ),
      );
    })(),
};

// ---------------------------------------------------------------------------
// Library conventions
// ---------------------------------------------------------------------------

const jsonApiMember: RuleImpl = {
  rule: conventionRule(
    "profile/document/jsonapi-member",
    "Library convention — version advertisement",
    "SHOULD",
    'The spec makes the top-level `jsonapi` member optional, but a v1.1 server SHOULD advertise the version it implements: every response document carries `jsonapi: { version: "1.1" }`.',
  ),
  run: (ctx) =>
    Effect.fn("profile/document/jsonapi-member")(function* () {
      const { resolved, unresolved } = readable(ctx);
      if (Array.isReadonlyArrayEmpty(resolved))
        return skip(jsonApiMember.rule, noProbeReason("JSON:API read endpoint", unresolved));
      const findings: Array<Finding> = [];
      yield* eachSuccessfulRead(ctx, resolved, (path, observation) => {
        const document = documentOf(observation.body);
        if (Option.isNone(document)) return;
        const jsonapi = document.value["jsonapi"];
        if (!isJsonObject(jsonapi) || jsonapi["version"] !== "1.1") {
          findings.push(
            finding(jsonApiMember.rule, {
              detail: `${path} answered a document that does not advertise the JSON:API version`,
              expected: `jsonapi: { version: "1.1" }`,
              observed: jsonapi === undefined ? "no `jsonapi` member" : render(jsonapi),
              probe: observation.probe,
            }),
          );
        }
      });

      return settle(jsonApiMember.rule, resolved.length, findings, coverageNote(unresolved));
    })(),
};

/**
 * JSON:API's comma grammar and the repeated-key spelling denote the same set.
 * The spec only defines the comma form, so this is the library's position, not
 * a spec MUST — and the two spellings must agree family by family.
 */
const repeatedKeySpelling: RuleImpl = {
  rule: conventionRule(
    "profile/query/repeated-key-spelling",
    "Library convention — comma-separated query families",
    "MUST",
    "Every comma-separated query family accepts both the comma spelling (`?include=a,b`) and the repeated-key spelling (`?include=a&include=b`), and the two denote the same set.",
  ),
  run: (ctx) =>
    Effect.fn("profile/query/repeated-key-spelling")(function* () {
      const { resolved, unresolved } = readable(ctx);
      if (Array.isReadonlyArrayEmpty(resolved)) {
        return skip(repeatedKeySpelling.rule, noProbeReason("JSON:API read endpoint", unresolved));
      }
      const findings: Array<Finding> = [];
      let probes = 0;
      let evaluated = 0;
      yield* Effect.forEach(
        resolved,
        ({ endpoint, path }) =>
          Effect.gen(function* () {
            // Learn two accepted values per family from the target itself: a
            // repeated-key probe only means something for values the comma spelling
            // already accepts.
            const families = yield* learnFamilies(ctx, endpoint, path);
            yield* Effect.forEach(
              families,
              (family) =>
                Effect.gen(function* () {
                  const comma = withQuery(path, [[family.key, family.values.join(",")]]);
                  const repeated = withQuery(
                    path,
                    family.values.map((value) => [family.key, value] as const),
                  );
                  const commaObservation = yield* ctx.request({
                    url: comma,
                    headers: jsonApiAccept,
                  });
                  probes += 1;
                  if (commaObservation.status !== 200) return;
                  const repeatedObservation = yield* ctx.request({
                    url: repeated,
                    headers: jsonApiAccept,
                  });
                  probes += 1;
                  evaluated += 1;
                  if (repeatedObservation.status !== 200) {
                    findings.push(
                      finding(repeatedKeySpelling.rule, {
                        detail: `\`?${family.key}=${family.values.join(",")}\` is accepted but the repeated-key spelling of the same set is not`,
                        expected: "200 OK — the two spellings denote the same set",
                        observed: describe(repeatedObservation),
                        probe: repeatedObservation.probe,
                      }),
                    );
                  } else if (repeatedObservation.text !== commaObservation.text) {
                    findings.push(
                      finding(repeatedKeySpelling.rule, {
                        detail: `the comma and repeated-key spellings of \`${family.key}\` answered different documents`,
                        expected: "byte-identical responses",
                        observed: `comma: ${commaObservation.text.slice(0, 120)}… vs repeated: ${repeatedObservation.text.slice(
                          0,
                          120,
                        )}…`,
                        probe: repeatedObservation.probe,
                      }),
                    );
                  }
                }),
              { concurrency: 1, discard: true },
            );
          }),
        { concurrency: 1, discard: true },
      );

      if (evaluated === 0) {
        return skip(
          repeatedKeySpelling.rule,
          "no endpoint accepted a two-value comma spelling to compare the repeated-key spelling against",
        );
      }
      return settle(repeatedKeySpelling.rule, probes, findings);
    })(),
};

/**
 * Two accepted values for each comma-separated family this endpoint declares,
 * learned from the documents it returns: `fields[TYPE]` from the attributes it
 * emits, `sort` from the same, `include` only when a relationship name can be
 * read off a returned resource.
 */
const learnFamilies = (ctx: Context, endpoint: Discovered, path: string) =>
  Effect.gen(function* () {
    const observation = yield* ctx.request({ url: path, headers: jsonApiAccept });

    const out: Array<{ readonly key: string; readonly values: ReadonlyArray<string> }> = [];
    const resource = firstResourceOf(observation.body);
    if (Option.isNone(resource)) return out;
    const first = resource.value;
    const attributes = first["attributes"];
    const attributeKeys = isJsonObject(attributes)
      ? Record.keys<string, Schema.Json>(attributes)
      : [];
    const type = first["type"];
    const firstTwo = (xs: ReadonlyArray<string>): Option.Option<readonly [string, string]> => {
      const left = xs[0];
      const right = xs[1];
      return left !== undefined && right !== undefined
        ? Option.some([left, right] as const)
        : Option.none();
    };
    const attributePair = firstTwo(attributeKeys);
    if (
      Predicate.isString(type) &&
      endpoint.queryKeys.includes(`fields[${type}]`) &&
      Option.isSome(attributePair)
    ) {
      out.push({ key: `fields[${type}]`, values: attributePair.value });
    }
    if (endpoint.queryKeys.includes("sort") && Option.isSome(attributePair)) {
      out.push({ key: "sort", values: attributePair.value });
    }
    const relationships = first["relationships"];
    if (endpoint.queryKeys.includes("include") && isJsonObject(relationships)) {
      // Only relationships carrying inline linkage are includable; a paginated
      // relationship is links-only and `?include=` of it is a legitimate 400.
      const includable = Record.keys<string, Schema.Json>(relationships).filter((name) => {
        const relationship = relationships[name];
        return isJsonObject(relationship) && "data" in relationship;
      });
      const includablePair = firstTwo(includable);
      if (Option.isSome(includablePair)) out.push({ key: "include", values: includablePair.value });
    }
    return out;
  });

/**
 * The profile suite, in report order.
 *
 * @internal
 */
export const rules: ReadonlyArray<RuleImpl> = [
  advertisesProfile,
  rejections,
  spellingEquivalence,
  evaluation,
  revalidatedRead,
  advertisesIdempotencyProfile,
  staleWrite,
  jsonApiMember,
  repeatedKeySpelling,
  ...cursorPaginationRules,
  ...asynchronousRules,
];
