/** Reads served to one tenant: `Read.run` narrows each query, and a backend runs it as given. */
import {
  Aggregate,
  Decision,
  Ontology,
  Read,
  Tenancy,
  Transaction,
  Type,
} from "@thomasfosterau/effect-domain";
import * as Testing from "@thomasfosterau/effect-domain/Testing";
import { ApiError } from "@thomasfosterau/effect-jsonapi";
import { Encoding, Service } from "@thomasfosterau/effect-jsonapi-domain";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { describe, expect } from "vite-plus/test";

const Note = Type.make("Note", { fields: { text: Schema.String, ...Tenancy.fields } });
const ontology = Ontology.make([Note]);

class Write extends Schema.TaggedClass<Write, { readonly brand: unique symbol }>()("Write", {
  text: Schema.String,
}) {}

const Notes = Aggregate.forRoot(Note, {
  partition: Aggregate.partition(ontology, { roots: [Note] }),
  id: Schema.String,
  events: [],
}).creates(Write, ({ text }) =>
  Effect.succeed(Decision.accept(Type.of(Note, { text, tenantId: "" }), [])),
);

/** The notes whose text is "shown". */
const Visible = Read.make("Visible", { ontology, type: Note }).where((_, note) =>
  note.eq("text", "shown"),
);
const NoteResource = Encoding.resource(ontology, Note, { type: "notes" });
const notes = Service.make({
  reads: [Visible],
  resources: [NoteResource],
  notFound: (id) => new ApiError.NotFound({ detail: id }),
}).service(NoteResource);

const Live = Testing.reads(Visible).pipe(
  Layer.provideMerge(Testing.repository(Notes)),
  Layer.provideMerge(Testing.layer),
);

const write = (tenant: string, id: string, text: string) =>
  Transaction.atomically(Aggregate.execute(Notes, id, new Write({ text }))).pipe(
    Tenancy.withTenant(tenant),
  );

describe("a catalog of tenant-scoped reads", () => {
  it.effect("serves the current tenant what the read itself selects (TENANT-001)", () =>
    Effect.gen(function* () {
      yield* write("acme", "ours", "shown");
      yield* write("acme", "other", "hidden");
      yield* write("globex", "theirs", "shown");

      expect((yield* notes.findMany(["ours", "other", "theirs"])).map(({ id }) => id)).toEqual([
        "ours",
      ]);
      expect((yield* Effect.flip(notes.find("theirs", {})))._tag).toBe("NotFound");
    }).pipe(Tenancy.withTenant("acme"), Effect.provide(Live)),
  );
});
