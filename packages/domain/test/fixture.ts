/**
 * A small catalogue domain: agents (people and organizations) who create
 * works, encoded as JSON:API and served over the kernel's in-memory backend.
 */
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as R from "effect/Record";
import * as Schema from "effect/Schema";
import { HttpApi, HttpApiBuilder } from "effect/http-api";
import {
  Aggregate,
  FieldRole,
  OpenStatement,
  Ontology,
  Read,
  Relationship,
  Type,
} from "@thomasfosterau/effect-domain";
import * as Testing from "@thomasfosterau/effect-domain/Testing";
import {
  Annotations,
  ApiError,
  Endpoint,
  Group,
  Middleware,
  Query,
  Registry,
  ResourceService,
} from "@thomasfosterau/effect-jsonapi";
import { Encoding, Service } from "@thomasfosterau/effect-jsonapi-domain";

// ---------------------------------------------------------------------------
// The domain
// ---------------------------------------------------------------------------

export const Agent = Type.make("Agent", { fields: { name: Schema.String } });
export const Person = Type.make("Person", {
  supertypes: [Agent],
  fields: {
    born: Schema.optionalKey(Schema.Finite),
    email: FieldRole.sensitive(Schema.String),
  },
});
export const Organization = Type.make("Organization", {
  supertypes: [Agent],
  fields: { founded: Schema.Finite },
});
export const Work = Type.make("Work", {
  fields: {
    title: Schema.String,
    year: Schema.Finite,
    slug: FieldRole.writeOnce(Schema.String),
    views: FieldRole.managed(Schema.Finite),
    creator: Relationship.one("Agent", { inverse: "works" }),
    cites: Relationship.many("Work", { inverse: "citedBy" }),
  },
});

export const ontology = Ontology.make([Agent, Person, Organization, Work]);

export const Agents = Aggregate.make("Agents", {
  id: Schema.String,
  state: ontology.instance(Agent),
  events: [],
});
export const Works = Aggregate.make("Works", {
  id: Schema.String,
  state: ontology.instance(Work),
  events: [],
});

export const AllAgents = Read.make("AllAgents", { ontology, type: Agent });
export const AllPeople = Read.make("AllPeople", { ontology, type: Person });
export const AllOrganizations = Read.make("AllOrganizations", { ontology, type: Organization });
export const AllWorks = Read.make("AllWorks", { ontology, type: Work });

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

export const AgentResource: AgentResource = Encoding.resource(ontology, Agent, {
  type: "agents",
  inverses: { works: () => WorkResource },
});
export const PersonResource: PersonResource = Encoding.resource(ontology, Person, {
  type: "people",
  inverses: { works: () => WorkResource },
});
export const OrganizationResource: OrganizationResource = Encoding.resource(
  ontology,
  Organization,
  {
    type: "organizations",
    inverses: { works: () => WorkResource },
    statements: true,
  },
);
export const AnyAgent: AnyAgent = Encoding.family(ontology, Agent, [
  AgentResource,
  PersonResource,
  OrganizationResource,
]);
export const WorkResource: WorkResource = Encoding.resource(ontology, Work, {
  type: "works",
  relationships: { creator: () => AnyAgent, cites: () => WorkResource },
  inverses: { citedBy: () => WorkResource },
});

export class NotFound extends ApiError.NotFound {}

const list = { filter: true, sort: true, include: true, page: Query.Page.Offset } as const;

export const Api = HttpApi.make("catalogue")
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
  .add(
    Group.make(
      WorkResource,
      Endpoint.get(WorkResource, { include: true, errors: [ApiError.NotFound] }),
      Endpoint.list(WorkResource, list),
      Endpoint.related(WorkResource, "citedBy", { errors: [ApiError.NotFound], ...list }),
    ),
  );

// ---------------------------------------------------------------------------
// The server
// ---------------------------------------------------------------------------

export const catalog = Service.make({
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

export const GroupsLive = Layer.mergeAll(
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
  ResourceService.layer(Api, "works", WorkResource, catalog.service(WorkResource), include),
);

const ada = Type.of(Person, { name: "Ada Lovelace", born: 1815, email: "ada@example.org" });
const babbage = Type.of(Person, { name: "Charles Babbage", email: "charles@example.org" });
const society = Type.of(Organization, { name: "Royal Society", founded: 1660 });
const anon = Type.of(Agent, { name: "Anonymous" });

const work = (title: string, year: number, creator: string, cites: ReadonlyArray<string> = []) =>
  Type.of(Work, { title, year, slug: title.toLowerCase(), views: 0, creator, cites });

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
  Layer.provide(Middleware.layer),
  Layer.provide(Registry.layerPlatform),
);
