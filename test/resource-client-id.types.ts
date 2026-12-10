/**
 * Type-level tests for `Resource.make`'s `clientId`: the resource's own
 * client-generated id policy types its `createPayload`, the `create` that
 * `Endpoint.create` / `Group.resource` build, the atomic `add`, and the
 * `add` `Group.operations` derives, unless an endpoint overrides it.
 *
 * The `// rejects` annotations are the assertions.
 */
import * as Schema from "effect/Schema";
import { Atomic, Endpoint, Group, Resource } from "@thomasfosterau/effect-jsonapi";
import { FlatQuery } from "@thomasfosterau/effect-jsonapi/skeleton";

const Card = Resource.make("cards", { attributes: { text: Schema.String }, clientId: "required" });
const Note = Resource.make("notes", { attributes: { text: Schema.String } });

// The resource's createPayload declares the id…
export const cardId: string = ({} as (typeof Card.createPayload)["Type"]).data.id;
// rejects: but not a resource's without a policy, which refuses one
export const noteId: string = ({} as (typeof Note.createPayload)["Type"]).data.id;
// rejects: the option takes a presence or false
Resource.make("bad", { attributes: {}, clientId: "sometimes" });

// `Endpoint.create` follows the resource…
const create = Endpoint.create(Card);
export const createId: string = ({} as (typeof create)["~Request"]["payload"]).data.id;
const refusing = Endpoint.create(Card, { clientId: false });
// rejects: unless it overrides the policy
export const refusingId: string = ({} as (typeof refusing)["~Request"]["payload"]).data.id;

// …and so does `Group.resource`'s create
const cards = Group.resource(Card, { relationships: false });
export const groupId: string = ({} as (typeof cards.endpoints.create)["~Request"]["payload"]).data
  .id;

// The atomic `add` follows each resource's own policy
type Add = Schema.Schema.Type<Atomic.Operations<typeof Card | typeof Note>>;
type AddOf<T> = Extract<Add, { readonly op: "add"; readonly data: { readonly type: T } }>;
export const addCardId: string = ({} as AddOf<"cards">).data.id;
// rejects: a notes `add` declares no id
export const addNoteId: string = ({} as AddOf<"notes">).data.id;

// `Group.operations` derives the `add` from `Group.resource`'s create
const operations = Group.operations([cards]);
type Derived =
  (typeof operations.endpoints.operations)["~Request"]["payload"]["atomic:operations"][number];
export const derivedId: string = ({} as Extract<Derived, { readonly op: "add" }>).data.id;

// `Group.flat` takes its own create payload, but its `add` follows the resource
const flat = Group.flat({
  resource: Card,
  list: FlatQuery.listInput({ maxLimit: 10 }),
  create: Schema.Struct({ text: Schema.String }),
  update: Schema.Struct({ id: Card.Id, text: Schema.optionalKey(Schema.String) }),
});
const flatOperations = Group.operations([flat.group]);
type FlatAdd = Extract<
  (typeof flatOperations.endpoints.operations)["~Request"]["payload"]["atomic:operations"][number],
  { readonly op: "add" }
>;
export const flatId: string = ({} as FlatAdd).data.id;
