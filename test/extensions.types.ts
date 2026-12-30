/** `Extension.make`: what its members type as, and what it refuses. */
import * as Schema from "effect/Schema";
import * as Types from "effect/Types";
import {
  Atomic,
  Client,
  Document,
  Endpoint,
  Extension,
  Query,
  Relationship,
  Resource,
} from "../src/index.js";

const Versioning = Extension.make({
  uri: "https://example.com/ext/version",
  namespace: "version",
  members: {
    document: { count: Schema.Finite },
    resource: { id: Schema.String },
    relationship: { id: Schema.Finite },
  },
  query: { at: Schema.String },
});
const Audit = Extension.make({
  uri: "https://example.com/ext/audit",
  namespace: "audit",
  members: { resource: { by: Schema.String } },
});

const Person = Resource.make("people", { attributes: { name: Schema.String } });
const Article = Resource.make("articles", {
  attributes: { title: Schema.String },
  relationships: { author: Relationship.one(() => Person, { writable: true }) },
  extensions: [Versioning, Audit],
});

const same = <A, B>(_: Types.Equals<A, B> extends true ? "same" : "different"): void => {};

same<Pick<(typeof Article)["Type"], "version:id">, { readonly "version:id"?: string }>("same");
same<Pick<(typeof Article)["Type"], "audit:by">, { readonly "audit:by"?: string }>("same");
same<
  Pick<NonNullable<(typeof Article)["Type"]["relationships"]>["author"], "version:id">,
  { readonly "version:id"?: number }
>("same");

type Create = (typeof Article)["createPayload"]["Type"]["data"];
type Update = (typeof Article)["updatePayload"]["Type"]["data"];
same<Pick<Create, "version:id">, { readonly "version:id"?: string }>("same");
same<Pick<Create["relationships"]["author"], "version:id">, { readonly "version:id"?: number }>(
  "same",
);
same<Pick<Update, "audit:by">, { readonly "audit:by"?: string }>("same");

// `extend` inherits the base's and adds its own, a `meta` of its own or not.
const Note = Resource.extend(
  Resource.make("texts", {
    attributes: {},
    extensions: [Versioning],
  }),
  "notes",
  { meta: Schema.Struct({ n: Schema.Finite }), extensions: [Audit] },
);
same<Pick<(typeof Note)["Type"], "version:id">, { readonly "version:id"?: string }>("same");
same<Pick<(typeof Note)["Type"], "audit:by">, { readonly "audit:by"?: string }>("same");

// The atomic operations carry the resource's members too.
const add = Atomic.AddOperation(Article);
same<Pick<(typeof add)["Type"]["data"], "version:id">, { readonly "version:id"?: string }>("same");

const list = Endpoint.list(Article, {
  success: (derived) => Document.extend(derived, { extensions: [Versioning] }),
  query: (derived) => Query.extend(derived, Versioning.query),
});
same<
  Pick<(typeof list)["~Success"]["Type"], "version:count">,
  { readonly "version:count"?: number }
>("same");
void Client.mediaType({ extensions: [Versioning, "https://jsonapi.org/ext/atomic"] });

// A cyclic resource's interface names its extensions in `Meta`.
const draftAttributes = { title: Schema.String };
interface Draft extends Resource.Resource<
  "drafts",
  typeof draftAttributes,
  { readonly parent: Relationship.optional<Draft> },
  Resource.WithExtensions<typeof Document.AnyMeta, readonly [typeof Versioning]>
> {}
const Draft: Draft = Resource.make("drafts", {
  attributes: draftAttributes,
  relationships: { parent: Relationship.optional(() => Draft) },
  extensions: [Versioning],
});
same<Pick<(typeof Draft)["Type"], "version:id">, { readonly "version:id"?: string }>("same");

// A resource without extensions has no such member.
// rejects: `people` declares no extension
export const undeclaredMember = (person: (typeof Person)["Type"]) => person["version:id"];

// rejects: the member's schema decides its type
void Article.make({ id: Article.Id.make("1"), attributes: { title: "" }, "version:id": 1 });
