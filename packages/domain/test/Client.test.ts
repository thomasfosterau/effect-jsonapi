/** Writes sent through an Alchemy aggregate's client, stood in for by one over the kernel. */
import {
  Aggregate,
  Decision,
  Errors,
  Ontology,
  type Outbox,
  Read,
  type Repository,
  Transaction,
  Type,
} from "@thomasfosterau/effect-domain";
import * as Testing from "@thomasfosterau/effect-domain/Testing";
import { ApiError } from "@thomasfosterau/effect-jsonapi";
import { Commands, Encoding, Service } from "@thomasfosterau/effect-jsonapi-domain";
import { it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { describe, expect } from "vite-plus/test";

const Note = Type.make("Note", { fields: { text: Schema.String } });
const ontology = Ontology.make([Note]);

class Write extends Schema.TaggedClass<Write, { readonly brand: unique symbol }>()("Write", {
  id: Schema.String,
  text: Schema.String,
}) {}
/** Another class with the kernel failure's tag and fields, as effect-domain's `DomainErrors` declares them. */
class AggregateNotFound extends Schema.TaggedError<
  AggregateNotFound,
  { readonly brand: unique symbol }
>()("AggregateNotFound", { aggregate: Schema.String, id: Schema.String }) {}
class TooLong extends Schema.TaggedError<TooLong, { readonly brand: unique symbol }>()("TooLong", {
  limit: Schema.Finite,
}) {}

const Notes = Aggregate.forRoot(Note, {
  partition: Aggregate.partition(ontology, { roots: [Note] }),
  id: Schema.String,
  events: [],
}).handles(Write, (note, { id, text }) =>
  Effect.gen(function* () {
    if (text === "missing") return yield* new AggregateNotFound({ aggregate: "Note", id });
    if (text.length > 20) return yield* new TooLong({ limit: 20 });

    return Decision.accept(Type.patch(note, { text }), []);
  }),
);
type Rejection = Aggregate.RejectionOf<typeof Notes>;

class NotesClient extends Context.Service<NotesClient, Commands.Client<Write, Rejection, never>>()(
  "test/NotesClient",
) {}

/** What the platform refuses a command with when the command does not declare it. */
const undeclared: Readonly<Record<string, unknown>> = {
  raced: new Errors.VersionConflict({ aggregate: "Note", id: "n-1" }),
  foreign: new Errors.CrossTenantAccess({ aggregate: "Note", id: "n-1" }),
  archived: new Errors.InstanceArchived({ aggregate: "Note", id: "n-1", command: "Write" }),
  down: new Errors.TransientFailure({ message: "the connection dropped" }),
  broken: "a bug",
};

const ClientLive = Layer.effect(
  NotesClient,
  Effect.gen(function* () {
    const context = yield* Effect.context<
      Repository.For<"Note"> | Outbox.Outbox | Transaction.Transaction
    >();

    return NotesClient.of({
      send: (command) =>
        Object.hasOwn(undeclared, command.text)
          ? Effect.die(undeclared[command.text])
          : Transaction.atomically(Aggregate.execute(Notes, command.id, command)).pipe(
              Effect.catchIf(Schema.is(Errors.AggregateNotFound), Effect.die),
              Effect.catchTag(
                [
                  "AggregateAlreadyExists",
                  "CrossTenantAccess",
                  "InstanceArchived",
                  "StoredStateInvalid",
                  "TransientFailure",
                  "VersionConflict",
                ],
                Effect.die,
              ),
              Effect.provideContext(context),
            ),
    });
  }),
);

const AllNotes = Read.make("AllNotes", { ontology, type: Note });
const NoteResource = Encoding.resource(ontology, Note, { type: "notes" });
const catalog = Service.make({
  reads: [AllNotes],
  resources: [NoteResource],
  notFound: (id) => new ApiError.NotFound({ detail: id }),
});
const notes = Commands.service(catalog, NoteResource, {
  type: Note,
  aggregate: Notes,
  client: NotesClient,
  update: (id, { text }) => new Write({ id, text: text ?? "" }),
  // Typed as `TooLong` alone: the kernel's failures are answered before it.
  rejection: ({ limit }) => new ApiError.UnprocessableEntity({ detail: `over ${limit}` }),
});

const Live = Testing.reads(AllNotes).pipe(
  Layer.merge(ClientLive),
  Layer.provideMerge(
    Testing.repository(Notes, { given: [["n-1", Type.of(Note, { text: "first" })]] }),
  ),
  Layer.provideMerge(Testing.layer),
);

const write = (text: string) =>
  Effect.fromNullishOr(notes.update).pipe(
    Effect.orDie,
    Effect.flatMap((update) => update("n-1", { type: "notes", id: "n-1", attributes: { text } })),
  );

describe("a write through an aggregate's client", () => {
  it.effect("sends the command and answers the stored resource", () =>
    Effect.gen(function* () {
      expect((yield* write("second")).attributes).toEqual({ text: "second" });
    }).pipe(Effect.provide(Live)),
  );

  it.effect.each<readonly [string, string]>([
    ["missing", "NotFound"],
    ["foreign", "NotFound"],
    ["raced", "Conflict"],
    ["archived", "Conflict"],
    ["down", "ServiceUnavailable"],
    ["longer than twenty characters", "UnprocessableEntity"],
  ])("answers a command refused as %s with %s", ([text, error]) =>
    Effect.gen(function* () {
      expect((yield* Effect.flip(write(text)))._tag).toBe(error);
    }).pipe(Effect.provide(Live)),
  );

  it.effect("leaves any other defect a defect", () =>
    Effect.gen(function* () {
      expect(yield* Effect.exit(write("broken"))).toEqual(Exit.die("a bug"));
    }).pipe(Effect.provide(Live)),
  );
});
