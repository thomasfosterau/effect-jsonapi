/**
 * A small catalogue domain: agents (people and organizations) who create
 * works, encoded as JSON:API and served over the kernel's in-memory backend.
 */
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as R from "effect/Record";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import { HttpApi, HttpApiBuilder } from "effect/http-api";
import {
  Aggregate,
  Archive,
  Decision,
  FieldRole,
  OpenStatement,
  Ontology,
  Read,
  Relationship,
  Transaction,
  Type,
} from "@thomasfosterau/effect-domain";
import * as Testing from "@thomasfosterau/effect-domain/Testing";
import {
  Annotations,
  ApiError,
  Atomic,
  Endpoint,
  Group,
  Middleware,
  Query,
  Registry,
  ResourceService,
} from "@thomasfosterau/effect-jsonapi";
import { Commands, Encoding, Service } from "@thomasfosterau/effect-jsonapi-domain";

// ---------------------------------------------------------------------------
// The domain
// ---------------------------------------------------------------------------

const Agent = Type.make("Agent", { fields: { name: Schema.String } });
const Person = Type.make("Person", {
  supertypes: [Agent],
  fields: {
    born: Schema.optionalKey(Schema.Finite),
    email: FieldRole.sensitive(Schema.String),
  },
});
const Organization = Type.make("Organization", {
  supertypes: [Agent],
  fields: { founded: Schema.Finite },
});
const Work = Type.make("Work", {
  fields: {
    title: Schema.String,
    year: Schema.Finite,
    slug: FieldRole.writeOnce(Schema.String),
    views: FieldRole.managed(Schema.Finite),
    creator: Relationship.one("Agent", { inverse: "works" }),
    cites: Relationship.many("Work", { inverse: "citedBy" }),
    ...Archive.fields,
  },
});

const ontology = Ontology.make([Agent, Person, Organization, Work]);

const Agents = Aggregate.make("Agents", {
  id: Schema.String,
  state: ontology.instance(Agent),
  events: [],
});
class AddWork extends Schema.TaggedClass<AddWork, { readonly brand: unique symbol }>()("AddWork", {
  title: Schema.String,
  year: Schema.Finite,
  slug: Schema.String,
  creator: Schema.String,
  cites: Schema.Array(Schema.String),
}) {}
class ReviseWork extends Schema.TaggedClass<ReviseWork, { readonly brand: unique symbol }>()(
  "ReviseWork",
  {
    title: Schema.optionalKey(Schema.String),
    year: Schema.optionalKey(Schema.Finite),
    cites: Schema.optionalKey(Schema.Array(Schema.String)),
  },
) {}
class YearInFuture extends Schema.TaggedError<YearInFuture, { readonly brand: unique symbol }>()(
  "YearInFuture",
  {
    year: Schema.Finite,
  },
) {}

const checkedYear = (year: number) =>
  year > 2100 ? Effect.fail(new YearInFuture({ year })) : Effect.succeed(year);

const Works = Aggregate.forRoot(Work, {
  partition: Aggregate.partition(ontology, { roots: [Work] }),
  id: Schema.String,
  events: [Archive.Archived],
})
  .creates(AddWork, (command) =>
    Effect.map(checkedYear(command.year), (year) =>
      Decision.accept(
        Type.of(Work, {
          title: command.title,
          year,
          slug: command.slug,
          views: 0,
          creator: command.creator,
          cites: command.cites,
          archivedAt: Option.none(),
        }),
        [],
      ),
    ),
  )
  .handles(ReviseWork, (work, changes) =>
    Effect.map(checkedYear(changes.year ?? work.fields.year), (checked) =>
      Decision.accept(
        Type.patch(work, { ...Struct.pick(changes, ["title", "cites"]), year: checked }),
        [],
      ),
    ),
  )
  .handles(Archive.Archive, Archive.archive);

const AllAgents = Read.make("AllAgents", { ontology, type: Agent });
const AllPeople = Read.make("AllPeople", { ontology, type: Person });
const AllOrganizations = Read.make("AllOrganizations", { ontology, type: Organization });
const AllWorks = Read.make("AllWorks", { ontology, type: Work });

// ---------------------------------------------------------------------------
// The encodings
// ---------------------------------------------------------------------------

interface AgentResource extends Encoding.ResourceOf<
  typeof Agent,
  "agents",
  { readonly works: Encoding.Related<WorkResource> }
> {}
interface PersonResource extends Encoding.ResourceOf<
  typeof Person,
  "people",
  { readonly works: Encoding.Related<WorkResource> }
> {}
interface OrganizationResource extends Encoding.ResourceOf<
  typeof Organization,
  "organizations",
  { readonly works: Encoding.Related<WorkResource> },
  Record<never, never>,
  true
> {}
type AnyAgent = Encoding.FamilyOf<
  AgentResource,
  readonly [AgentResource, PersonResource, OrganizationResource]
>;
interface WorkResource extends Encoding.ResourceOf<
  typeof Work,
  "works",
  {
    readonly creator: Encoding.One<AnyAgent>;
    readonly cites: Encoding.Many<WorkResource>;
    readonly citedBy: Encoding.Related<WorkResource>;
  }
> {}

const AgentResource: AgentResource = Encoding.resource(ontology, Agent, {
  type: "agents",
  inverses: { works: () => WorkResource },
});
const PersonResource: PersonResource = Encoding.resource(ontology, Person, {
  type: "people",
  inverses: { works: () => WorkResource },
});
const OrganizationResource: OrganizationResource = Encoding.resource(ontology, Organization, {
  type: "organizations",
  inverses: { works: () => WorkResource },
  statements: true,
});
const AnyAgent: AnyAgent = Encoding.family(ontology, Agent, [
  AgentResource,
  PersonResource,
  OrganizationResource,
]);
const WorkResource: WorkResource = Encoding.resource(ontology, Work, {
  type: "works",
  relationships: { creator: () => AnyAgent, cites: () => WorkResource },
  inverses: { citedBy: () => WorkResource },
});

const list = { filter: true, sort: true, include: true, page: Query.Page.Offset } as const;

const writeErrors = [
  ApiError.NotFound,
  ApiError.DuplicateId,
  ApiError.Conflict,
  ApiError.UnprocessableEntity,
  ApiError.ServiceUnavailable,
] as const;

const works = Group.make(
  WorkResource,
  Endpoint.get(WorkResource, { include: true, errors: [ApiError.NotFound] }),
  Endpoint.list(WorkResource, list),
  Endpoint.related(WorkResource, "citedBy", { errors: [ApiError.NotFound], ...list }),
  Endpoint.create(WorkResource, { errors: writeErrors }),
  Endpoint.update(WorkResource, { errors: writeErrors }),
  Endpoint.delete(WorkResource, { errors: writeErrors }),
);

const Api = HttpApi.make("catalogue")
  .add(
    Group.make(
      AnyAgent,
      Endpoint.polymorphic(AnyAgent, { errors: [ApiError.NotFound] }),
      Endpoint.collection(AnyAgent.members, {
        identifier: "list",
        path: "/agents",
        sort: true,
        include: true,
        page: Query.Page.Offset,
      }).annotate(Annotations.Operation, { _tag: "list", type: "agents" }),
    ),
  )
  .add(
    Group.make(
      PersonResource,
      Endpoint.get(PersonResource, { errors: [ApiError.NotFound] }),
      Endpoint.related(PersonResource, "works", { errors: [ApiError.NotFound], ...list }),
    ),
  )
  .add(
    Group.make(
      OrganizationResource,
      Endpoint.get(OrganizationResource, { errors: [ApiError.NotFound] }),
    ),
  )
  .add(works)
  .add(Group.operations([works]));

// ---------------------------------------------------------------------------
// The server
// ---------------------------------------------------------------------------

const catalog = Service.make({
  reads: [AllAgents, AllPeople, AllOrganizations, AllWorks],
  resources: [AnyAgent, AgentResource, PersonResource, OrganizationResource, WorkResource],
  notFound: (id) => new ApiError.NotFound({ detail: `no resource has the id ${id}` }),
  statements: (_type, ids) =>
    Effect.succeed(
      R.fromEntries(
        Arr.map(ids, (id) => [
          id,
          [
            OpenStatement.make(
              "http://schema.org/url",
              OpenStatement.literal(`https://example.org/${id}`),
            ),
          ],
        ]),
      ),
    ),
});

const include = { include: catalog.include };

const workService = Commands.service(catalog, WorkResource, {
  type: Work,
  aggregate: Works,
  create: {
    id: (fields) => Effect.succeed(fields.slug ?? ""),
    command: (fields) =>
      new AddWork({
        title: fields.title ?? "",
        year: fields.year ?? 0,
        slug: fields.slug ?? "",
        creator: fields.creator ?? "",
        cites: fields.cites ?? [],
      }),
  },
  update: (_id, changes) => new ReviseWork(Struct.pick(changes, ["title", "year", "cites"])),
  delete: () => new Archive.Archive({}),
  rejection: (rejection) =>
    new ApiError.UnprocessableEntity({ detail: `${rejection.year} is in the future` }),
});

type GroupsOf<A> = A extends HttpApi.HttpApi<string, infer Groups> ? Groups : never;

const writes = [ResourceService.writes(WorkResource, workService)] as const;

const GroupsLive = Layer.mergeAll(
  ResourceService.layer(Api, "agents", AgentResource, catalog.service(AnyAgent), {
    ...include,
    handlers: (handlers) => handlers.handle("get", catalog.polymorphic(AnyAgent)),
  }),
  ResourceService.layer(Api, "people", PersonResource, catalog.service(PersonResource), include),
  ResourceService.layer(
    Api,
    "organizations",
    OrganizationResource,
    catalog.service(OrganizationResource),
    include,
  ),
  ResourceService.layer(Api, "works", WorkResource, workService, include),
  // `transaction`'s error and requirement are not inferred from a generic
  // function, so the call names them.
  ResourceService.operationsLayer<
    "catalogue",
    GroupsOf<typeof Api>,
    "operations",
    typeof writes,
    typeof catalog.include,
    never,
    ApiError.ServiceUnavailable,
    Transaction.Transaction
  >(Api, "operations", writes, { ...include, transaction: Commands.atomically }),
);

const ada = Type.of(Person, { name: "Ada Lovelace", born: 1815, email: "ada@example.org" });
const babbage = Type.of(Person, { name: "Charles Babbage", email: "charles@example.org" });
const society = Type.of(Organization, { name: "Royal Society", founded: 1660 });
const anon = Type.of(Agent, { name: "Anonymous" });

const work = (title: string, year: number, creator: string, cites: ReadonlyArray<string> = []) =>
  Type.of(Work, {
    title,
    year,
    slug: title.toLowerCase(),
    views: 0,
    creator,
    cites,
    archivedAt: Option.none(),
  });

export const BackendLive = Layer.mergeAll(
  Testing.reads(AllAgents),
  Testing.reads(AllPeople),
  Testing.reads(AllOrganizations),
  Testing.reads(AllWorks),
).pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      Testing.repository(Agents, {
        given: [
          ["ada", ada],
          ["babbage", babbage],
          ["society", society],
          ["anon", anon],
        ],
      }),
      Testing.repository(Works, {
        given: [
          ["notes", work("Notes", 1843, "ada")],
          ["engine", work("Engine", 1837, "babbage")],
          ["transactions", work("Transactions", 1665, "society", ["engine"])],
          ["ballads", work("Ballads", 1700, "anon", ["notes", "engine"])],
        ],
      }),
    ),
  ),
  Layer.provideMerge(Testing.layer),
);

export const AppLive = HttpApiBuilder.layer(Api).pipe(
  Layer.provide(GroupsLive),
  Layer.provide(BackendLive),
  Layer.provide(Middleware.layerWith({ extensions: [Atomic.EXTENSION_URI] })),
  Layer.provide(Registry.layerPlatform),
);
