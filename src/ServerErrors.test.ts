/**
 * The error seam, pinned against the behaviour three consuming applications
 * converged on: the schema-issue walk's pointers and codes, every catalogue
 * arm of `fromTaggedError`, the `ApiError.make` pass-through (the Conflict
 * arm), and `respond`'s two catch paths.
 */
import { it } from "@effect/vitest";
import { assert, describe, expect } from "vite-plus/test";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import { HttpServerResponse } from "effect/http";
import * as ApiError from "./ApiError.js";
import * as ServerErrors from "./ServerErrors.js";

/** A tagged failure standing in for an arbitrary cause. */
class Boom extends Schema.TaggedError<Boom, { readonly brand: unique symbol }>()("Boom", {
  message: Schema.String,
}) {}

describe("pathToJsonPointer", () => {
  it("returns empty string for an empty path", () => {
    expect(ServerErrors.pathToJsonPointer([])).toBe("");
  });

  it("joins segments with /", () => {
    expect(ServerErrors.pathToJsonPointer(["data", "attributes", "name"])).toBe(
      "/data/attributes/name",
    );
  });

  it("encodes / as ~1 and ~ as ~0 per RFC 6901", () => {
    expect(ServerErrors.pathToJsonPointer(["a/b"])).toBe("/a~1b");
    expect(ServerErrors.pathToJsonPointer(["a~b"])).toBe("/a~0b");
    expect(ServerErrors.pathToJsonPointer(["a~/b"])).toBe("/a~0~1b");
  });

  it("handles numeric path segments", () => {
    expect(ServerErrors.pathToJsonPointer(["candidates", 0, "partyId"])).toBe(
      "/candidates/0/partyId",
    );
  });
});

/** Decode through a schema and return the raised issue tree. */
const issueFor = (
  schema: Schema.Codec<unknown, unknown>,
  input: Schema.Json,
  options?: { readonly errors: "first" | "all" },
): SchemaIssue.Issue => {
  const exit = Effect.runSyncExit(Schema.decodeEffect(schema)(input, options));
  assert(Exit.isFailure(exit), "expected schema to fail");
  const error = Cause.findErrorOption(exit.cause);
  assert(Option.isSome(error), "Cause has no failure");
  const { issue }: { readonly issue: SchemaIssue.Issue } = error.value;
  return issue;
};

describe("schemaIssueToErrors", () => {
  it("emits a top-level error for a wrong root type", () => {
    const errors = ServerErrors.schemaIssueToErrors(issueFor(Schema.String, 42));
    expect(errors).toHaveLength(1);
    expect(errors[0]?.source).toEqual({ pointer: "/data/attributes" });
    expect(errors[0]?.code).toBe("InvalidType");
    expect(errors[0]?.status).toBe("400");
  });

  it("maps a nested attribute path into /data/attributes/<field>", () => {
    const schema = Schema.Struct({ name: Schema.String, slug: Schema.optional(Schema.String) });
    const errors = ServerErrors.schemaIssueToErrors(issueFor(schema, { name: 42 }));
    expect(errors).toHaveLength(1);
    expect(errors[0]?.source).toEqual({ pointer: "/data/attributes/name" });
    expect(errors[0]?.code).toBe("InvalidType");
  });

  it("flattens a hand-rolled Composite into one error per child", () => {
    const firstPointer = new SchemaIssue.Pointer(["name"], new SchemaIssue.MissingKey(undefined));
    const secondPointer = new SchemaIssue.Pointer(["seats"], new SchemaIssue.InvalidValue());
    const errors = ServerErrors.schemaIssueToErrors(
      new SchemaIssue.Composite(Schema.String.ast, [firstPointer, secondPointer]),
    );
    expect(errors.map((error) => error.source)).toEqual(
      expect.arrayContaining([
        { pointer: "/data/attributes/name" },
        { pointer: "/data/attributes/seats" },
      ]),
    );
    expect(
      errors
        .map((error) => error.code)
        .toSorted((left, right) => (left ?? "").localeCompare(right ?? "")),
    ).toEqual(["InvalidValue", "MissingKey"]);
  });

  it("handles array index paths", () => {
    const schema = Schema.Struct({
      candidates: Schema.Array(Schema.Struct({ partyId: Schema.String })),
    });
    const errors = ServerErrors.schemaIssueToErrors(
      issueFor(schema, { candidates: [{ partyId: 1 }] }),
    );
    expect(errors[0]?.source).toEqual({ pointer: "/data/attributes/candidates/0/partyId" });
  });

  it("emits MissingKey for required fields", () => {
    const errors = ServerErrors.schemaIssueToErrors(
      issueFor(Schema.Struct({ name: Schema.String }), {}),
    );
    expect(errors[0]?.code).toBe("MissingKey");
    expect(errors[0]?.source).toEqual({ pointer: "/data/attributes/name" });
  });

  it("honours a custom status and an empty prefix (full-document inputs)", () => {
    const errors = ServerErrors.schemaIssueToErrors(
      issueFor(Schema.Struct({ name: Schema.String }), { name: 42 }),
      { status: 422, prefix: [] },
    );
    expect(errors[0]?.source).toEqual({ pointer: "/name" });
    expect(errors[0]?.status).toBe("422");
  });

  it("omits `source` entirely when neither prefix nor path names a location", () => {
    const errors = ServerErrors.schemaIssueToErrors(issueFor(Schema.String, 42), { prefix: [] });
    expect(errors[0]?.source).toBeUndefined();
    expect(errors[0]?.detail?.length).toBeGreaterThan(0);
  });

  it("recurses through a Filter into its inner leaf, preserving the path", () => {
    const schema = Schema.Struct({ name: Schema.String.check(Schema.isMinLength(3)) });
    const errors = ServerErrors.schemaIssueToErrors(issueFor(schema, { name: "ab" }));
    expect(errors).toHaveLength(1);
    expect(errors[0]?.code).toBe("InvalidValue");
    expect(errors[0]?.source).toEqual({ pointer: "/data/attributes/name" });
  });

  it("recurses through an Encoding wrapper into its inner leaf", () => {
    const encoding = new SchemaIssue.Encoding(
      Schema.String.ast,
      new SchemaIssue.InvalidType(Schema.String.ast),
    );
    const errors = ServerErrors.schemaIssueToErrors(encoding);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.code).toBe("InvalidType");
  });

  it("renders each leaf's `detail` with Effect's default issue formatter", () => {
    const schema = Schema.Struct({
      name: Schema.String,
      seats: Schema.Finite,
      slug: Schema.String.check(Schema.isMinLength(3)),
      handle: Schema.String.check(
        // oxlint-disable-next-line effect/require-filter-metadata -- only the annotation under test
        Schema.makeFilter((text) => text.startsWith("@"), { message: "Handles start with @" }),
      ),
      code: Schema.String.check(
        // oxlint-disable-next-line effect/require-filter-metadata -- only the annotation under test
        Schema.makeFilter((text) => text.length === 4, { expected: "a four-character code" }),
      ),
      kind: Schema.Literals(["a", "b"]),
    });
    const errors = ServerErrors.schemaIssueToErrors(
      issueFor(
        schema,
        { seats: "four", slug: "ab", handle: "x", code: "abc", kind: "c" },
        { errors: "all" },
      ),
      { status: 422 },
    );
    // An issue node has no `toString` of its own: `String(leaf)` renders
    // `[object Object]`, which the length-only assertion above accepted.
    expect(errors).toEqual([
      {
        status: "422",
        code: "MissingKey",
        detail: "Missing key",
        source: { pointer: "/data/attributes/name" },
      },
      {
        status: "422",
        code: "InvalidType",
        detail: "Expected number",
        source: { pointer: "/data/attributes/seats" },
      },
      {
        status: "422",
        code: "InvalidValue",
        detail: "Expected a value with a length of at least 3",
        source: { pointer: "/data/attributes/slug" },
      },
      {
        status: "422",
        code: "InvalidValue",
        detail: "Handles start with @",
        source: { pointer: "/data/attributes/handle" },
      },
      {
        status: "422",
        code: "InvalidValue",
        detail: "Expected a four-character code",
        source: { pointer: "/data/attributes/code" },
      },
      {
        status: "422",
        code: "AnyOf",
        detail: 'Expected "a" | "b"',
        source: { pointer: "/data/attributes/kind" },
      },
    ]);
  });

  it("takes a struct-level check's message for the leaves it points at", () => {
    const Passwords = Schema.Struct({ password: Schema.String, confirm: Schema.String });
    const bare = new SchemaIssue.InvalidValue(undefined);
    const own = new SchemaIssue.InvalidValue({ message: "Repeat the password" });
    const matching = (issue: Schema.FilterIssue | ReadonlyArray<Schema.FilterIssue>) =>
      Passwords.check(
        // oxlint-disable-next-line effect/require-filter-metadata -- only the annotation under test
        Schema.makeFilter((value) => value.password === value.confirm || issue, {
          message: "Passwords must match",
        }),
      );
    const input = { password: "a", confirm: "b" };
    const detailsFor = (schema: Schema.Codec<unknown, unknown>) =>
      ServerErrors.schemaIssueToErrors(issueFor(schema, input)).map((schemaIssueToError) => [
        schemaIssueToError.source,
        schemaIssueToError.detail,
      ]);

    // A pointed issue: Effect's own formatter renders the check's message too,
    // followed (since effect 4.1) by the path, which the error carries as its
    // `source.pointer` instead.
    const pointed = matching({ path: ["confirm"], issue: bare });
    expect(SchemaIssue.makeFormatterDefault()(issueFor(pointed, input))).toBe(
      'Passwords must match\n  at ["confirm"]',
    );
    expect(detailsFor(pointed)).toEqual([
      [{ pointer: "/data/attributes/confirm" }, "Passwords must match"],
    ]);
    // An array of them: one error per pointed leaf, each with the check's message.
    expect(
      detailsFor(
        matching([
          { path: ["password"], issue: bare },
          { path: ["confirm"], issue: bare },
        ]),
      ),
    ).toEqual([
      [{ pointer: "/data/attributes/password" }, "Passwords must match"],
      [{ pointer: "/data/attributes/confirm" }, "Passwords must match"],
    ]);
    // A leaf carrying its own message keeps it.
    expect(detailsFor(matching({ path: ["confirm"], issue: own }))).toEqual([
      [{ pointer: "/data/attributes/confirm" }, "Repeat the password"],
    ]);
  });

  it("emits one error per branch for a non-empty AnyOf, one leaf for an empty one", () => {
    const firstPointer = new SchemaIssue.Pointer(["name"], new SchemaIssue.InvalidValue());
    const secondPointer = new SchemaIssue.Pointer(["seats"], new SchemaIssue.MissingKey(undefined));
    const anyOf = new SchemaIssue.AnyOf(Schema.Union([Schema.String, Schema.Finite]).ast, [
      firstPointer,
      secondPointer,
    ]);
    expect(ServerErrors.schemaIssueToErrors(anyOf)).toHaveLength(2);
    const literal = ServerErrors.schemaIssueToErrors(
      issueFor(Schema.Union([Schema.Literal("a"), Schema.Literal("b")]), "c"),
    );
    expect(literal).toHaveLength(1);
    expect(literal[0]?.code).toBe("AnyOf");
  });
});

/** A tagged failure no catalogue arm maps, so `respond` answers it with the opaque 500. */
class DbDown extends Schema.TaggedError<DbDown, { readonly brand: unique symbol }>()(
  "DbDown",
  {},
) {}

/** Unwrap the mapping's verdict, failing the test when it declined to map. */
const mapped = (cause: unknown): ServerErrors.JsonapiError => {
  const result = ServerErrors.fromTaggedError(cause);
  assert(Option.isSome(result), "expected the seam to map the error");
  expect(result.value).toBeInstanceOf(ServerErrors.JsonapiError);
  return result.value;
};

describe("fromTaggedError", () => {
  it("maps Unauthorized to auth.unauthorised / 401, defaulting the detail", () => {
    const error = mapped(new ServerErrors.Unauthorized({ message: "no session" }));
    expect(error.status).toBe(401);
    expect(error.errors[0]).toMatchObject({
      status: "401",
      code: "auth.unauthorised",
      detail: "no session",
    });
    expect(mapped(new ServerErrors.Unauthorized({})).errors[0]?.detail).toBe(
      "Authentication required.",
    );
  });

  it("maps Forbidden to auth.forbidden / 403, defaulting the detail", () => {
    const error = mapped(new ServerErrors.Forbidden({ message: "admin only" }));
    expect(error.status).toBe(403);
    expect(error.errors[0]).toMatchObject({ code: "auth.forbidden", detail: "admin only" });
    expect(mapped(new ServerErrors.Forbidden({})).errors[0]?.detail).toBe(
      "You do not have permission to perform this action.",
    );
  });

  it("maps NotFound to not-found / 404 with resource/id in detail", () => {
    const error = mapped(new ServerErrors.NotFound({ resource: "people", id: "abc" }));
    expect(error.status).toBe(404);
    expect(error.errors[0]).toMatchObject({
      status: "404",
      code: "not-found",
      detail: "people abc not found",
    });
  });

  it("maps HttpError(409) to conflict / 409 and other statuses to http.<status>", () => {
    const conflict = mapped(new ServerErrors.HttpError({ status: 409, message: "id mismatch" }));
    expect(conflict.status).toBe(409);
    expect(conflict.errors[0]).toMatchObject({ code: "conflict", detail: "id mismatch" });
    const other = mapped(new ServerErrors.HttpError({ status: 422, message: "validation" }));
    expect(other.status).toBe(422);
    expect(other.errors[0]).toMatchObject({ status: "422", code: "http.422" });
  });

  it("maps an ApiError.make class through its own wire — the Conflict arm", () => {
    const error = mapped(new ApiError.Conflict({ detail: "URL id differs" }));
    expect(error.status).toBe(409);
    expect(error.errors[0]).toMatchObject({
      status: "409",
      code: "conflict",
      title: "Conflict",
      detail: "URL id differs",
    });
    // …and the package's include error, source.parameter and meta.includablePaths included.
    const include = mapped(
      new ApiError.UnsupportedIncludePath({ path: "nope", includablePaths: ["author"] }),
    );
    expect(include.status).toBe(400);
    expect(include.errors[0]).toMatchObject({
      code: "unsupported.include-path",
      source: { parameter: "include" },
      meta: { includablePaths: ["author"] },
    });
  });

  it("maps ValidationFailure to one 400 error per issue, pointing field issues at their attribute", () => {
    const error = mapped(
      new ServerErrors.ValidationFailure({
        issues: [
          "Something is off",
          { message: "Required", path: ["name"] },
          { message: "Bad key", path: [{ key: "slug" }, 0] },
          { message: "Nope" },
          42,
        ],
      }),
    );
    expect(error.status).toBe(400);
    expect(error.errors).toEqual([
      { status: "400", code: "validation", title: "Validation failed", detail: "Something is off" },
      {
        status: "400",
        code: "validation",
        title: "Validation failed",
        detail: "Required",
        source: { pointer: "/data/attributes/name" },
      },
      {
        status: "400",
        code: "validation",
        title: "Validation failed",
        detail: "Bad key",
        source: { pointer: "/data/attributes/slug/0" },
      },
      {
        status: "400",
        code: "validation",
        title: "Validation failed",
        detail: "Nope",
        source: { pointer: "/data/attributes" },
      },
      { status: "400", code: "validation", title: "Validation failed", detail: "42" },
    ]);
  });

  it("formats a schema issue handed to ValidationFailure rather than stringifying it", () => {
    const issue = issueFor(Schema.Struct({ name: Schema.String }), {});
    const error = mapped(new ServerErrors.ValidationFailure({ issues: [issue] }));
    expect(error.errors).toEqual([
      {
        status: "400",
        code: "validation",
        title: "Validation failed",
        detail: 'Missing key\n  at ["name"]',
      },
    ]);
  });

  it("maps Redirect to its 3xx status with the target in meta.location", () => {
    const error = mapped(new ServerErrors.Redirect({ to: "/people/ada", status: 303 }));
    expect(error.status).toBe(303);
    expect(error.errors[0]).toMatchObject({
      status: "303",
      code: "redirect",
      meta: { location: "/people/ada" },
    });
  });

  it("passes a JsonapiError through and declines unknown errors", () => {
    const own = new ServerErrors.JsonapiError({ status: 418, errors: [] });
    const passed = ServerErrors.fromTaggedError(own);
    assert(Option.isSome(passed));
    expect(passed.value).toBe(own);
    expect(Option.isNone(ServerErrors.fromTaggedError(new Boom({ message: "oops" })))).toBe(true);
    expect(Option.isNone(ServerErrors.fromTaggedError("strings are not errors"))).toBe(true);
    expect(Option.isNone(ServerErrors.fromTaggedError({ random: "object" }))).toBe(true);
  });
});

describe("JsonapiError.toDocument", () => {
  it("builds a spec-conformant document with jsonapi.version, and meta.requestId when given", () => {
    const error = new ServerErrors.JsonapiError({
      status: 400,
      errors: [{ status: "400", code: "InvalidType", detail: "expected string" }],
    });
    expect(error.toDocument()).toEqual({
      errors: [{ status: "400", code: "InvalidType", detail: "expected string" }],
      jsonapi: { version: "1.1" },
    });
    expect(error.toDocument("req-123").meta).toEqual({ requestId: "req-123" });
  });
});

const responseOf = (effect: Effect.Effect<unknown>) =>
  Effect.gen(function* () {
    const value = yield* effect;

    assert(HttpServerResponse.isHttpServerResponse(value), "expected a response");
    const web = HttpServerResponse.toWeb(value);
    return {
      status: web.status,
      contentType: web.headers.get("content-type"),
      body: yield* Effect.tryPromise({
        try: () => web.json(),
        catch: (cause) => new Cause.UnknownError(cause),
      }).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Json)), Effect.orDie),
    };
  });

describe("respond", () => {
  it.effect("passes a success through untouched", () =>
    Effect.gen(function* () {
      expect(yield* ServerErrors.respond(Effect.succeed({ data: 1 }))).toEqual({
        data: 1,
      });
    }),
  );

  it.effect("answers a mapped failure as a JSON:API error response", () =>
    Effect.gen(function* () {
      const response = yield* responseOf(
        ServerErrors.respond(
          Effect.fail(new ServerErrors.NotFound({ resource: "people", id: "1" })),
        ),
      );
      expect(response.status).toBe(404);
      expect(response.contentType).toBe("application/vnd.api+json");
      expect(response.body).toHaveProperty(["errors", 0, "code"], "not-found");
    }),
  );

  it.effect("answers a mapped defect too — a thrown ApiError reaches the seam", () =>
    Effect.gen(function* () {
      const response = yield* responseOf(
        ServerErrors.respond(
          Effect.die(new ApiError.UnsupportedIncludePath({ path: "x", includablePaths: [] })),
        ),
      );
      expect(response.status).toBe(400);
      expect(response.body).toHaveProperty(["errors", 0, "code"], "unsupported.include-path");
    }),
  );

  it.effect("answers an unmapped failure or defect with the opaque 500", () =>
    Effect.gen(function* () {
      const failed = yield* responseOf(ServerErrors.respond(Effect.fail(new DbDown())));
      expect(failed.status).toBe(500);
      expect(failed.body).toHaveProperty(["errors", 0, "code"], "internal");
      const died = yield* responseOf(ServerErrors.respond(Effect.die("boom")));
      expect(died.status).toBe(500);
    }),
  );

  it.effect("consults the caller's extra arms after the catalogue", () =>
    Effect.gen(function* () {
      const materialise = (cause: unknown) =>
        Predicate.isObjectOrArray(cause) && "code" in cause && cause.code === "23505"
          ? Option.some(
              new ServerErrors.JsonapiError({
                status: 409,
                errors: [{ status: "409", code: "conflict" }],
              }),
            )
          : Option.none();
      const response = yield* responseOf(
        ServerErrors.respond(Effect.fail({ code: "23505" }), { materialise }),
      );
      expect(response.status).toBe(409);
      // …but the catalogue still wins for its own members.
      const catalogue = yield* responseOf(
        ServerErrors.respond(Effect.fail(new ServerErrors.Forbidden({})), { materialise }),
      );
      expect(catalogue.status).toBe(403);
    }),
  );

  it.effect("consults the caller's override ahead of the catalogue", () =>
    Effect.gen(function* () {
      const override = (cause: unknown) =>
        Predicate.isTagged(cause, "Conflict")
          ? Option.some(
              new ServerErrors.JsonapiError({
                status: 409,
                errors: [{ status: "409", code: "conflict", detail: "Someone else changed it" }],
              }),
            )
          : Option.none();
      const overridden = yield* responseOf(
        ServerErrors.respond(Effect.fail(new ApiError.Conflict({})), { override }),
      );
      expect(overridden.status).toBe(409);
      expect(overridden.body).toHaveProperty("errors", [
        { status: "409", code: "conflict", detail: "Someone else changed it" },
      ]);
      // a cause the override declines still reaches the catalogue
      const declined = yield* responseOf(
        ServerErrors.respond(Effect.fail(new ServerErrors.Forbidden({})), { override }),
      );
      expect(declined.status).toBe(403);
    }),
  );
});
