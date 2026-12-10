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
declare const cardIdValue: (typeof Card.createPayload)["Type"];
export const cardId: string = cardIdValue.data.id;
declare const noteIdValue: (typeof Note.createPayload)["Type"];
// rejects: but not a resource's without a policy, which refuses one
export const noteId: string = noteIdValue.data.id;
// rejects: the option takes a presence or false
Resource.make("bad", { attributes: {}, clientId: "sometimes" });

// `Endpoint.create` follows the resource…
const create = Endpoint.create(Card);
declare const createIdValue: (typeof create)["~Request"]["payload"];
export const createId: string = createIdValue.data.id;
const refusing = Endpoint.create(Card, { clientId: false });
declare const refusingIdValue: (typeof refusing)["~Request"]["payload"];
// rejects: unless it overrides the policy
export const refusingId: string = refusingIdValue.data.id;

// …and so does `Group.resource`'s create
const cards = Group.resource(Card, { relationships: false });
declare const groupIdValue: (typeof cards.endpoints.create)["~Request"]["payload"];
export const groupId: string = groupIdValue.data.id;

// The atomic `add` follows each resource's own policy
type Add = Schema.Schema.Type<Atomic.Operations<typeof Card | typeof Note>>;
type AddOf<T> = Extract<Add, { readonly op: "add"; readonly data: { readonly type: T } }>;
declare const addCardIdValue: AddOf<"cards">;
export const addCardId: string = addCardIdValue.data.id;
declare const addNoteIdValue: AddOf<"notes">;
// rejects: a notes `add` declares no id
export const addNoteId: string = addNoteIdValue.data.id;

// `Group.operations` derives the `add` from `Group.resource`'s create
const operations = Group.operations([cards]);
type Derived =
  (typeof operations.endpoints.operations)["~Request"]["payload"]["atomic:operations"][number];
declare const derivedIdValue: Extract<Derived, { readonly op: "add" }>;
export const derivedId: string = derivedIdValue.data.id;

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
declare const flatIdValue: FlatAdd;
export const flatId: string = flatIdValue.data.id;
