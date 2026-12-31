/**
 * A {@link ResourceService.Service} over `effect/sql`: one table per
 * resource, a column per attribute and to-one relationship, and a join table
 * per to-many relationship. Published only at
 * `@thomasfosterau/effect-jsonapi/SqlService`, so the root entry point never
 * loads `effect/sql`.
 *
 * @since 0.24.0
 */
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Match from "effect/Match";
import * as MutableHashMap from "effect/MutableHashMap";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";
import type * as Filter from "./Filter.js";
import * as Handlers from "./Handlers.js";
import { identifiersOf } from "./internal/linkage.js";
import { declarationError } from "./internal/errors.js";
import { render } from "./internal/json.js";
import { definedMember } from "./internal/members.js";
import { capOf, MAX_SIZE, windowOf } from "./internal/pagination.js";
import { type ErasedService, forResource, pairBatch } from "./internal/erasedService.js";
import type * as Pagination from "./Pagination.js";
import * as Relationship from "./Relationship.js";
import * as Resource from "./Resource.js";
import type * as Sort from "./Sort.js";
import type * as ResourceService from "./ResourceService.js";
import { PreconditionFailed } from "./ApiError.js";
import * as Version from "./internal/version.js";

/**
 * Where a to-one relationship is stored: a column of the resource's table
 * holding the target's id. Defaults to the relationship's `key`, or its name.
 *
 * @since 0.24.0
 * @category models
 */
export interface ToOneStorage {
  readonly column: string;
}

/**
 * Where a to-many relationship is stored: a join table with one row per
 * member, `from` holding the resource's id and `to` the member's.
 *
 * @since 0.24.0
 * @category models
 */
export interface ToManyStorage {
  readonly table: string;
  readonly from: string;
  readonly to: string;
}

/**
 * Where a `Relationship.paginated` relationship's members are stored: in
 * their own resource's table, described as {@link make} takes it, and tied
 * to the resource either by a column of that table holding the resource's id
 * (`{ column }`) or by a join table (`{ table, from, to }`). Its related and
 * relationship endpoints are paged in SQL, by the request's sort or else
 * the relationship's declared `order`.
 *
 * @since 0.26.0
 * @category models
 */
export interface PaginatedStorage<Target extends ResourceService.Definition> {
  readonly target: Omit<Options<Target, never>, "notFound" | "invalidCursor" | "conflict">;
  readonly owner: ToOneStorage | ToManyStorage;
}

// The storage a relationship descriptor takes.
type StorageOf<D> =
  D extends Relationship.Paginated<infer Target, infer _O, infer _M>
    ? Target extends ResourceService.Definition
      ? PaginatedStorage<Target>
      : never
    : ToOneStorage | ToManyStorage;

/**
 * The `WHERE` condition for one custom filter operator (`Filter.operator`):
 * the field's column and the node's decoded value (one literal, or a list
 * for a `list` operator), as a fragment of the client's own `sql` tag.
 *
 * @since 0.24.0
 * @category models
 */
export type CustomCondition = (
  sql: SqlClient.SqlClient,
  column: Statement.Identifier,
  value: Filter.Custom["value"],
) => Statement.Fragment;

/**
 * Options of {@link make}.
 *
 * @since 0.24.0
 * @category models
 */
export interface Options<Res extends ResourceService.Definition, E> {
  /** The resource's table. */
  readonly table: string;
  /** The failure for an id the table does not hold, e.g. the group's 404. */
  readonly notFound: (id: string) => E;
  /**
   * The failure for a create carrying a client-generated id the table
   * already holds — JSON:API 1.1 requires 409 Conflict there — e.g.
   * `(id) => new ApiError.DuplicateId({ id })`. Checked inside the insert's
   * transaction, so a duplicate never reaches the driver's unique
   * constraint (which would be a defect, answered 500).
   */
  readonly conflict: (id: string) => E;
  /** The id column. Defaults to `id`. */
  readonly id?: string;
  /**
   * The column storing the resource version used by `If-Match`. An attribute
   * version defaults to that attribute's column; set this for a meta or
   * function version, whose stored value must be the version string itself.
   *
   * @since 0.33.0
   */
  readonly versionColumn?: string;
  /**
   * Column names by attribute. An attribute not named here is stored under
   * its `sqlColumn` annotation, or else its own key.
   */
  readonly columns?: { readonly [K in keyof Res["fields"]["attributes"]["fields"]]?: string };
  /**
   * Storage by relationship. Every inline to-many relationship needs a
   * {@link ToManyStorage}; a to-one relationship defaults to a column. A
   * `Relationship.paginated` relationship's members are paged from a
   * {@link PaginatedStorage}.
   */
  readonly relationships?: {
    readonly [K in keyof Res["relationships"]]?: StorageOf<Res["relationships"][K]>;
  };
  /**
   * The SQL for each custom filter operator the resource's list endpoint
   * declares, by operator name. A `Custom` node with no entry here is a
   * defect.
   */
  readonly operators?: Record.ReadonlyRecord<string, CustomCondition>;
  /**
   * The failure for a `page[after]` / `page[before]` cursor the table does
   * not hold (a `Pagination.cursor` page's cursor is the id of the item it
   * points at), e.g. `(parameter) => new CursorPagination.InvalidCursor({
   * parameter })`, which the cursor strategy declares on the endpoint.
   * Without it such a cursor is a defect.
   *
   * @since 0.25.0
   */
  readonly invalidCursor?: (parameter: "page[after]" | "page[before]") => E;
  /**
   * The most rows one `list` or paginated-relationship page answers,
   * whatever the request asks for: a page with no limit gets this many, and
   * a larger limit is cut to it. Defaults to `Pagination.MAX_SIZE` (100);
   * `Infinity` lifts it, so an unpaged request reads the whole table.
   *
   * @since 0.30.0
   */
  readonly maxPageSize?: number;
}

// A row as a driver answers it.
type Row = Record.ReadonlyRecord<string, Schema.Json>;

// One `ORDER BY` term: a column and its direction. `text` marks a string
// column, whose comparisons and ordering follow code-point order (F-ORD-2).
interface OrderTerm {
  readonly column: string;
  readonly direction: "asc" | "desc";
  readonly text?: boolean;
}

// The resolved pages of the `Pagination` strategies, recognised by shape:
// the service is per resource, so its `ListQuery.pagination` is untyped.
type CursorPage = Pagination.CursorPage;
const isCursorPage = (page: unknown): page is CursorPage =>
  Predicate.hasProperty(page, "size") &&
  Predicate.isNumber(page.size) &&
  Predicate.hasProperty(page, "after") &&
  Option.isOption(page.after) &&
  Predicate.hasProperty(page, "before") &&
  Option.isOption(page.before);
// An id cell as the id string it stores.
const text = (cell: Schema.Json): string =>
  Predicate.isString(cell) ? cell : Predicate.isNumber(cell) ? cell.toString() : render(cell);

// The `type` a relationship links to.
const typeOf = (descriptor: Relationship.Descriptor): string => {
  const { type }: { readonly type: string } = descriptor.ref();
  return type;
};

const preservePrecondition = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, PreconditionFailed, R> =>
  Effect.catchIf(
    effect,
    (error): error is E & PreconditionFailed => error instanceof PreconditionFailed,
    (error) => Effect.fail<PreconditionFailed>(error),
    (error) => Effect.die(error),
  );

type Identifier = Handlers.ResourceIdentifierValue;

interface Stored extends Handlers.ResourceValue {
  readonly attributes: Record.ReadonlyRecord<string, unknown>;
}

// The storage plan a resource and its options resolve to, once.
interface Plan {
  readonly table: string;
  readonly id: string;
  readonly attributes: ReadonlyArray<{
    readonly key: string;
    readonly column: string;
    readonly read: boolean;
    readonly nullable: boolean;
    readonly codec: Schema.Codec<unknown, unknown>;
  }>;
  readonly toOne: ReadonlyArray<{
    readonly name: string;
    readonly type: string;
    readonly column: string;
  }>;
  readonly toMany: ReadonlyArray<{ readonly name: string; readonly type: string } & ToManyStorage>;
  readonly paginated: ReadonlyArray<{
    readonly name: string;
    readonly target: ResourceService.Definition;
    readonly order: ReadonlyArray<Sort.Term>;
    readonly storage: Option.Option<PaginatedStorage<ResourceService.Definition>>;
  }>;
  readonly operators: Record.ReadonlyRecord<string, CustomCondition>;
}

type AnyStorage = ToOneStorage | ToManyStorage | PaginatedStorage<ResourceService.Definition>;

const isToMany = (storage: AnyStorage): storage is ToManyStorage => "table" in storage;
const isToOne = (storage: AnyStorage): storage is ToOneStorage => "column" in storage;
const isPaginated = (
  storage: AnyStorage,
): storage is PaginatedStorage<ResourceService.Definition> => "owner" in storage;

function planOf<Res extends ResourceService.Definition, E>(
  resource: Res,
  options: Options<Res, E>,
): Plan;
// Erased: both maps are keyed by the resource's own field names.
function planOf(
  resource: ResourceService.Definition,
  options: Options<ResourceService.Definition, unknown>,
): Plan {
  const columns = Record.filter(options.columns ?? {}, Predicate.isString);
  const storage = Record.filter(options.relationships ?? {}, Predicate.isNotUndefined);
  const relationships = Record.toEntries(resource.relationships);
  const toOne = Array.filter(relationships, ([, descriptor]) => Relationship.isToOne(descriptor));
  const toMany = Array.filter(
    relationships,
    ([, descriptor]) => Relationship.isToMany(descriptor) && Relationship.isLinkable(descriptor),
  );
  return {
    table: options.table,
    id: options.id ?? "id",
    attributes: Array.map(Resource.attributeDescriptors(resource), (descriptor) => ({
      key: descriptor.key,
      column:
        columns[descriptor.key] ??
        Option.getOrElse(
          Option.filter(
            Option.fromUndefinedOr(descriptor.annotations?.sqlColumn),
            Predicate.isString,
          ),
          () => descriptor.key,
        ),
      read: descriptor.resource !== false,
      nullable: descriptor.nullable,
      codec: Schema.toCodecJson(descriptor.schema),
    })),
    toOne: Array.map(toOne, ([name, descriptor]) => ({
      name,
      type: typeOf(descriptor),
      column: Option.match(Option.fromUndefinedOr(storage[name]), {
        onSome: (stored) => (isToOne(stored) ? stored.column : name),
        onNone: () =>
          Option.getOrElse(
            Option.filter(
              Predicate.hasProperty(descriptor, "key") && Option.isOption(descriptor.key)
                ? descriptor.key
                : Option.none(),
              Predicate.isString,
            ),
            () => name,
          ),
      }),
    })),
    toMany: Array.map(toMany, ([name, descriptor]) => {
      const stored = Option.filter(Option.fromUndefinedOr(storage[name]), isToMany);
      if (Option.isNone(stored)) {
        throw declarationError(
          `SqlService.make: the to-many relationship "${name}" of "${resource.type}" needs a { table, from, to } in \`relationships\``,
        );
      }
      return { name, type: typeOf(descriptor), ...stored.value };
    }),
    paginated: Array.filterMap(relationships, ([name, descriptor]) =>
      descriptor.kind === "paginated"
        ? Result.succeed({
            name,
            target: targetOf(descriptor),
            order: Option.getOrElse(descriptor.order, (): ReadonlyArray<Sort.Term> => []),
            storage: Option.filter(Option.fromUndefinedOr(storage[name]), isPaginated),
          })
        : Result.failVoid,
    ),
    operators: options.operators ?? {},
  };
}

// The resource a relationship points at.
function targetOf(descriptor: Relationship.Descriptor): ResourceService.Definition;
// Erased: a descriptor's `ref` is typed at the supertype of every definition.
function targetOf(descriptor: Relationship.Descriptor): Resource.Any {
  return descriptor.ref();
}

// The column a filter or sort field names: an attribute's, or a to-one
// relationship's (filtered by the target's id).
const columnOf = (plan: Plan, field: string): Option.Option<string> =>
  field === "id"
    ? Option.some(plan.id)
    : Option.orElse(
        Option.map(
          Array.findFirst(plan.attributes, (attribute) => attribute.key === field),
          (attribute) => attribute.column,
        ),
        () =>
          Option.map(
            Array.findFirst(plan.toOne, (relationship) => relationship.name === field),
            (relationship) => relationship.column,
          ),
      );

const unsupported = (message: string) => Effect.die(declarationError(`SqlService ${message}`));

/**
 * A {@link ResourceService.Service} over the ambient `SqlClient`, for a
 * resource stored in one table. Every attribute is a column holding its JSON
 * encoding (`Schema.toCodecJson`, so a `Date` is an ISO string), every to-one
 * relationship a column holding the target's id, and every inline to-many
 * relationship a join table.
 *
 * `list` translates the endpoint's decoded filter, sort and page into one
 * statement plus a `COUNT(*)`: a filter map compares each field for
 * equality, a `Filter` grammar tree becomes the corresponding `WHERE` (text
 * operators by code point, as the profile says), sort terms become `ORDER BY`
 * with the id as the tie-break, and offset and number pages become `LIMIT` /
 * `OFFSET`, at most `maxPageSize` rows (100 by default) however the request
 * pages. `findMany`, the batch loader `included` resolution calls, is one
 * `WHERE id IN (…)` per level, and each read loads its to-many linkage in one
 * more query. A `Pagination` strategy's resolved page is read from
 * `ListQuery.pagination`: an offset or page-number page with the strategy's
 * defaults applied, or a cursor page, paged by keyset in the sort order (a
 * cursor is the id of the item it points at; sort columns holding `NULL`
 * don't page reliably). A `Relationship.paginated` relationship's
 * members are paged the same way from their own table, given a
 * {@link PaginatedStorage}, in its declared `order` when the request names
 * no `sort`. A database failure is a defect (answered 500), as is paging a
 * paginated relationship with no storage, or a custom filter operator
 * (`Filter.operator`) without SQL in `options.operators`.
 *
 * @example
 * ```ts
 * import { strictEqual } from "node:assert"
 * import { Effect, Schema } from "effect"
 * import { SqliteClient } from "@effect/sql-sqlite-node"
 * import { SqlClient } from "effect/sql"
 * import { ApiError, Resource } from "@thomasfosterau/effect-jsonapi"
 * import * as SqlService from "@thomasfosterau/effect-jsonapi/SqlService"
 *
 * const Article = Resource.make("articles", { attributes: { title: Schema.String } })
 * class ArticleNotFound extends Schema.TaggedError<ArticleNotFound>()("ArticleNotFound", {
 *   id: Schema.String
 * }) {}
 *
 * const program = Effect.gen(function* () {
 *   const sql = yield* SqlClient.SqlClient
 *   yield* sql`CREATE TABLE articles (id TEXT PRIMARY KEY, title TEXT NOT NULL)`
 *   yield* sql`INSERT INTO articles (id, title) VALUES ('1', 'Hello')`
 *   const articles = yield* SqlService.make<typeof Article, ArticleNotFound | ApiError.DuplicateId>(Article, {
 *     table: "articles",
 *     notFound: (id) => new ArticleNotFound({ id }),
 *     conflict: (id) => new ApiError.DuplicateId({ id })
 *   })
 *   const page = yield* articles.list({ sort: [{ field: "title", direction: "asc" }] })
 *   strictEqual(page.total, 1)
 * }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" })))
 *
 * void Effect.runPromise(program)
 * ```
 *
 * @since 0.24.0
 * @category constructors
 */
export const make = <Res extends ResourceService.Definition, E>(
  resource: Res,
  options: Options<Res, E>,
): Effect.Effect<ResourceService.Complete<Res, E>, never, SqlClient.SqlClient> =>
  Effect.map(Effect.service(SqlClient.SqlClient), (sql) =>
    // The rows decode through the resource's own attribute codecs into the
    // values it describes, and each operation reads its arguments through the
    // resource's own shapes.
    forResource<Res, E>(pairBatch(serviceOf(sql, resource, options).service)),
  );

// The erased service over one table, and its `list` within a scope (the
// members of one paginated relationship).
const serviceOf = <Res extends ResourceService.Definition, E>(
  sql: SqlClient.SqlClient,
  resource: Res,
  options: Options<Res, E>,
) => {
  const plan = planOf(resource, options);
  const cap = capOf(options.maxPageSize ?? MAX_SIZE);
  const table = sql(plan.table);
  const idColumn = sql(plan.id);
  const attributeVersionColumn = Option.flatMap(Version.declaration(resource), (declaration) =>
    "attribute" in declaration
      ? Option.map(
          Array.findFirst(plan.attributes, (attribute) => attribute.key === declaration.attribute),
          (attribute) => attribute.column,
        )
      : Option.none<string>(),
  );
  const versionColumn = Option.orElse(
    Option.fromUndefinedOr(options.versionColumn),
    () => attributeVersionColumn,
  );

  const preconditionFragment = (
    options?: ResourceService.WriteOptions,
  ): Effect.Effect<Statement.Fragment> =>
    Option.match(options?.ifMatch ?? Option.none(), {
      onNone: () => Effect.succeed(sql.literal("1=1")),
      onSome: (precondition) => {
        if (precondition === "*") return Effect.succeed(sql.literal("1=1"));
        const strong = Array.filterMap(precondition, (tag) =>
          Predicate.isTagged(tag, "Weak") ? Result.fail("weak") : Result.succeed(tag.value),
        );
        if (Array.isReadonlyArrayEmpty(strong)) return Effect.succeed(sql.literal("1=0"));
        if (Option.isNone(versionColumn)) {
          return unsupported(
            `make: ${resource.type} needs a versionColumn for its meta or function version`,
          );
        }
        return Effect.map(
          Effect.forEach(
            strong,
            (value) =>
              Effect.option(
                Effect.try({
                  try: () => decodeURIComponent(value),
                  catch: () => new PreconditionFailed(),
                }),
              ),
            { concurrency: 1 },
          ),
          (decoded) =>
            Option.match(Option.all(decoded), {
              onNone: () => sql.literal("1=0"),
              onSome: (values) => sql`${sql.in(versionColumn.value, values)}`,
            }),
        );
      },
    });

  // The to-many linkage of each of `ids`, one query per relationship.
  const linkages = (ids: ReadonlyArray<string>) =>
    Effect.forEach(
      plan.toMany,
      (relationship) =>
        Array.isReadonlyArrayNonEmpty(ids)
          ? Effect.map(
              sql<Row>`SELECT ${sql(relationship.from)} AS "from", ${sql(relationship.to)} AS "to" FROM ${sql(relationship.table)} WHERE ${sql.in(relationship.from, ids)}`,
              (rows): readonly [Plan["toMany"][number], ReadonlyArray<Row>] => [relationship, rows],
            )
          : Effect.succeed<readonly [Plan["toMany"][number], ReadonlyArray<Row>]>([
              relationship,
              [],
            ]),
      { concurrency: "unbounded" },
    );

  // A row and its to-many rows, as the resource value they store. `members`
  // holds each relationship's join rows grouped by their `from` id (built
  // once per batch in `values`), so a row's linkage is a lookup.
  const toValue = (
    row: Row,
    members: ReadonlyArray<
      readonly [Plan["toMany"][number], MutableHashMap.MutableHashMap<string, Array<Row>>]
    >,
  ) => {
    const id = text(row[plan.id] ?? null);
    return Effect.map(
      Effect.forEach(
        Array.filter(
          plan.attributes,
          (attribute) =>
            attribute.read && !(Predicate.isNull(row[attribute.column]) && !attribute.nullable),
        ),
        (attribute) =>
          Effect.map(
            Schema.decodeEffect(attribute.codec)(row[attribute.column]),
            (value) => [attribute.key, value] as const,
          ),
        { concurrency: "unbounded" },
      ),
      (attributes): Stored => ({
        type: resource.type,
        id,
        attributes: Record.fromEntries(attributes),
        relationships: Record.fromEntries([
          ...Array.map(plan.toOne, (relationship) => {
            const target = row[relationship.column];
            return [
              relationship.name,
              {
                data:
                  Predicate.isNull(target) || Predicate.isUndefined(target)
                    ? null
                    : { type: relationship.type, id: text(target) },
              },
            ] as const;
          }),
          ...Array.map(members, ([relationship, byFrom]) => {
            const rows = Option.getOrElse(MutableHashMap.get(byFrom, id), () => []);
            return [
              relationship.name,
              {
                data: Array.map(rows, (member): Identifier => ({
                  type: relationship.type,
                  id: text(member.to ?? null),
                })),
              },
            ] as const;
          }),
          ...Array.map(
            plan.paginated,
            ({ name }) => [name, Handlers.paginatedRelationship(resource.type, id, name)] as const,
          ),
        ]),
      }),
    );
  };

  const values = (rows: ReadonlyArray<Row>) =>
    Effect.flatMap(linkages(Array.map(rows, (row) => text(row[plan.id] ?? null))), (members) =>
      Effect.forEach(
        rows,
        (row) =>
          toValue(
            row,
            // Group each relationship's join rows by their `from` id once, in
            // result order, so building each row's linkage is a lookup
            // instead of a filter over every join row.
            Array.map(members, ([relationship, joinRows]) => {
              const byFrom = MutableHashMap.empty<string, Array<Row>>();
              Array.forEach(joinRows, (member) => {
                const from = text(member.from ?? null);
                const bucket = MutableHashMap.get(byFrom, from);
                if (Option.isNone(bucket)) MutableHashMap.set(byFrom, from, [member]);
                else bucket.value.push(member);
              });
              return [relationship, byFrom] as const;
            }),
          ),
        { concurrency: "unbounded" },
      ),
    );

  const encodeAttribute = (
    key: string,
    value: NonNullable<ResourceService.WriteData["attributes"]>[string],
  ) =>
    Option.match(
      Array.findFirst(plan.attributes, (attribute) => attribute.key === key),
      {
        onNone: () => Effect.succeed(Option.none<readonly [string, unknown]>()),
        onSome: (attribute) =>
          Effect.map(
            Predicate.isNull(value)
              ? Effect.succeed(null)
              : Schema.encodeUnknownEffect(attribute.codec)(value),
            (encoded) => Option.some([attribute.column, encoded] as const),
          ),
      },
    );

  // The columns a write's attributes and to-one relationships set.
  const columnsOf = (data: ResourceService.WriteData) =>
    Effect.map(
      Effect.forEach(
        Record.toEntries(data.attributes ?? {}),
        ([key, value]) =>
          Predicate.isUndefined(value) ? Effect.succeedNone : encodeAttribute(key, value),
        { concurrency: "unbounded" },
      ),
      (attributes): Record.ReadonlyRecord<string, unknown> =>
        Record.fromEntries([
          ...Array.getSomes(attributes),
          ...Array.getSomes(
            Array.map(plan.toOne, (relationship) =>
              Option.map(
                Option.fromUndefinedOr(data.relationships?.[relationship.name]),
                (member) =>
                  [
                    relationship.column,
                    Option.getOrNull(
                      Option.map(Array.head(identifiersOf(member.data)), (target) => target.id),
                    ),
                  ] as const,
              ),
            ),
          ),
        ]),
    );

  const replaceMembers = (
    id: string,
    relationship: Plan["toMany"][number],
    members: ReadonlyArray<Identifier>,
  ) =>
    Effect.andThen(
      sql`DELETE FROM ${sql(relationship.table)} WHERE ${sql(relationship.from)} = ${id}`,
      insertMembers(id, relationship, members),
    );

  const insertMembers = (
    id: string,
    relationship: Plan["toMany"][number],
    members: ReadonlyArray<Identifier>,
  ) =>
    Array.isReadonlyArrayNonEmpty(members)
      ? Effect.asVoid(
          sql`INSERT INTO ${sql(relationship.table)} ${sql.insert(
            Array.map(members, (member) => ({
              [relationship.from]: id,
              [relationship.to]: member.id,
            })),
          )}`,
        )
      : Effect.void;

  // The to-many members a write's `relationships` replaces.
  const writeMembers = (id: string, data: ResourceService.WriteData) =>
    Effect.forEach(
      plan.toMany,
      (relationship) =>
        Option.match(Option.fromUndefinedOr(data.relationships?.[relationship.name]), {
          onNone: () => Effect.void,
          onSome: (member) => replaceMembers(id, relationship, identifiersOf(member.data)),
        }),
      { concurrency: 1 },
    );

  const rowsById = (ids: ReadonlyArray<string>) =>
    Array.isReadonlyArrayNonEmpty(ids)
      ? sql<Row>`SELECT * FROM ${table} WHERE ${sql.in(plan.id, ids)}`
      : Effect.succeed([]);

  const find = (id: string): Effect.Effect<Stored, E> =>
    Effect.flatMap(Effect.orDie(Effect.flatMap(rowsById([id]), values)), (found) =>
      Effect.fromOption(Array.head(found), () => options.notFound(id)),
    );

  // Whether the table holds `id`: the pre-check a write runs before it
  // touches the row, which a full `find` (row plus every join row, decoded)
  // does not need to answer.
  const exists = (id: string): Effect.Effect<void, E> =>
    Effect.flatMap(
      Effect.orDie(sql`SELECT 1 FROM ${table} WHERE ${sql(plan.id)} = ${id} LIMIT 1`),
      (rows) =>
        Array.isReadonlyArrayNonEmpty(rows) ? Effect.void : Effect.fail(options.notFound(id)),
    );

  const where = (filter: ResourceService.ListQuery["filter"]) =>
    Predicate.isUndefined(filter)
      ? Effect.succeed(sql.literal("1=1"))
      : condition(sql, plan, filter);

  // The sort terms' columns, then the id as the tie-break.
  const orderTerms = (sort: ResourceService.ListQuery["sort"]) =>
    Effect.map(
      Effect.forEach(
        sort ?? [],
        (term) =>
          Option.match(columnOf(plan, term.field), {
            onNone: () => unsupported(`cannot sort by "${term.field}"`),
            onSome: (column) =>
              Effect.succeed({
                column,
                direction: term.direction,
                text: Array.some(
                  plan.attributes,
                  (attribute) =>
                    attribute.column === column && attribute.codec.ast._tag === "String",
                ),
              }),
          }),
        { concurrency: "unbounded" },
      ),
      (terms): ReadonlyArray<OrderTerm> => [...terms, { column: plan.id, direction: "asc" }],
    );

  // A term's column as a comparable reference: string columns compare in
  // code-point order (F-ORD-2), pinned explicitly where the dialect's default
  // collation is locale-aware.
  const columnRef = (term: OrderTerm) =>
    term.text
      ? sql.onDialectOrElse({
          sqlite: () => sql`${sql(term.column)}`,
          pg: () => sql`${sql(term.column)} COLLATE "C"`,
          mysql: () => sql`${sql(term.column)} COLLATE utf8mb4_bin`,
          orElse: () => sql`${sql(term.column)}`,
        })
      : sql`${sql(term.column)}`;

  // `ORDER BY` over `terms`, each reversed when `reverse` is set, with NULL
  // placement pinned to the sort profile (S-ORD-3: NULLs last ascending,
  // first descending) so a keyset walk visits every row exactly once.
  const orderBy = (terms: ReadonlyArray<OrderTerm>, reverse = false) =>
    sql.csv(
      "ORDER BY",
      Array.map(terms, (term) => {
        const asc = (term.direction === "asc") !== reverse;
        const column = columnRef(term);
        const direction = sql.literal(asc ? "ASC" : "DESC");
        return sql.onDialectOrElse({
          sqlite: () =>
            sql`${column} ${direction} ${sql.literal(asc ? "NULLS LAST" : "NULLS FIRST")}`,
          pg: () => sql`${column} ${direction} ${sql.literal(asc ? "NULLS LAST" : "NULLS FIRST")}`,
          // MySQL has no NULLS FIRST/LAST: a leading CASE key pins placement.
          orElse: () =>
            sql`CASE WHEN ${sql(term.column)} IS NULL THEN ${sql.literal(asc ? "1" : "0")} ELSE ${sql.literal(asc ? "0" : "1")} END, ${column} ${direction}`,
        });
      }),
    );

  // The rows strictly after (`forward`) or before the cursor row `at` in the
  // order of `terms`: one disjunct per term, NULL-aware so a NULL sort value
  // neither drops rows nor ties wrongly, plus a redundant leading bound on
  // the first term so the planner can use an index on `(columns…, id)`.
  const keyset = (terms: ReadonlyArray<OrderTerm>, at: Row, forward: boolean) => {
    // Whether the term emits ASC in this walk — NULLS LAST — or DESC.
    const emittedAsc = (term: OrderTerm) => (term.direction === "asc") === forward;
    const valueOf = (term: OrderTerm) => at[term.column] ?? null;
    const disjuncts = Array.map(terms, (term, index) => {
      const value = valueOf(term);
      const equalities = Array.map(terms.slice(0, index), (equal) => {
        const innerValue = valueOf(equal);
        return innerValue === null
          ? sql`${sql(equal.column)} IS NULL`
          : sql`${sql(equal.column)} = ${innerValue}`;
      });
      if (value === null) {
        // NULLS LAST ascending: NULL is the last value, so no row is strictly
        // beyond a NULL cursor value at this term — later terms carry the
        // walk. NULLS FIRST descending: every non-NULL value is beyond it.
        return emittedAsc(term)
          ? null
          : sql.and([...equalities, sql`${sql(term.column)} IS NOT NULL`]);
      }
      const operator = sql.literal(emittedAsc(term) ? ">" : "<");
      // NULLS LAST ascending: NULL rows sort after a non-NULL cursor value,
      // so they are part of the walk.
      const comparison = emittedAsc(term)
        ? sql`(${columnRef(term)} ${operator} ${value} OR ${sql(term.column)} IS NULL)`
        : sql`${columnRef(term)} ${operator} ${value}`;
      return sql.and([...equalities, comparison]);
    }).filter(Predicate.isNotNullish);
    const first = Option.getOrUndefined(Array.head(terms));
    const leading =
      first === undefined
        ? sql.literal("1=1")
        : valueOf(first) === null
          ? emittedAsc(first)
            ? sql`${sql(first.column)} IS NULL`
            : sql.literal("1=1")
          : emittedAsc(first)
            ? sql`(${columnRef(first)} >= ${valueOf(first)} OR ${sql(first.column)} IS NULL)`
            : sql`${columnRef(first)} <= ${valueOf(first)}`;
    return sql.and([
      leading,
      Array.isReadonlyArrayEmpty(disjuncts) ? sql.literal("1=0") : sql.or(disjuncts),
    ]);
  };

  // An offset or page-number window, from the strategy's resolved page or
  // the bare page fields (one shared helper, so the backends cannot drift).
  const window = (query: ResourceService.ListQuery) => {
    if (
      Predicate.isUndefined(query.pagination) &&
      Array.some(Record.values(query.page ?? {}), Predicate.isString)
    ) {
      return unsupported("pages by cursor only through a `Pagination.cursor` strategy");
    }
    const bounds = windowOf(query);
    const limit = Option.match(cap, {
      onNone: () => bounds.limit,
      onSome: (max) =>
        Option.some(
          Option.match(bounds.limit, {
            onNone: () => max,
            onSome: (total) => Math.min(total, max),
          }),
        ),
    });
    return Effect.succeed(
      Option.match(limit, {
        onNone: () =>
          Option.match(bounds.offset, {
            onNone: () => sql.literal(""),
            // An offset with no limit: `LIMIT -1` is SQLite-only —
            // PostgreSQL rejects a negative limit and MySQL needs an
            // explicit one.
            onSome: (skip) =>
              sql.onDialectOrElse({
                sqlite: () => sql`LIMIT -1 OFFSET ${skip}`,
                pg: () => sql`OFFSET ${skip}`,
                mysql: () => sql`LIMIT 18446744073709551615 OFFSET ${skip}`,
                orElse: () => sql`OFFSET ${skip}`,
              }),
          }),
        onSome: (take) => sql`LIMIT ${take} OFFSET ${Option.getOrElse(bounds.offset, () => 0)}`,
      }),
    );
  };

  // The row a cursor names, or the `invalidCursor` failure.
  const cursorRow = (id: string, parameter: "page[after]" | "page[before]") =>
    Effect.flatMap(Effect.orDie(rowsById([id])), (rows) =>
      Option.match(Array.head(rows), {
        onSome: Effect.succeed,
        onNone: () =>
          Predicate.isUndefined(options.invalidCursor)
            ? unsupported(`was given the cursor "${id}", which names no row`)
            : Effect.fail(options.invalidCursor(parameter)),
      }),
    );

  // One cursor page: `size` rows after `page[after]`, or the `size` rows
  // just before `page[before]`, fetching one more to learn whether the
  // collection goes on past the page.
  const cursorList = (
    page: CursorPage,
    filter: Statement.Fragment,
    terms: ReadonlyArray<OrderTerm>,
  ) =>
    Effect.gen(function* () {
      const size = Option.match(cap, {
        onNone: () => page.size,
        onSome: (max) => Math.min(page.size, max),
      });
      const before = Option.isSome(page.before) && Option.isNone(page.after);
      const bound = yield* Option.match(before ? page.before : page.after, {
        onNone: () => Effect.succeed(sql.literal("1=1")),
        onSome: (id) =>
          Effect.map(cursorRow(id, before ? "page[before]" : "page[after]"), (row) =>
            keyset(terms, row, !before),
          ),
      });
      // The page and the COUNT are independent, so they run concurrently —
      // the count is an O(table) scan that must not serialise behind the
      // O(page) keyset query on pooled drivers.
      const [fetched, [count]] = yield* Effect.orDie(
        Effect.all(
          [
            sql<Row>`SELECT * FROM ${table} WHERE ${filter} AND ${bound} ${orderBy(terms, before)} LIMIT ${size + 1}`,
            sql<{ readonly total: number }>`SELECT COUNT(*) AS total FROM ${table} WHERE ${filter}`,
          ],
          { concurrency: 2 },
        ),
      );

      const more = fetched.length > size;
      const rows = before ? Array.reverse(fetched.slice(0, size)) : fetched.slice(0, size);
      const ids = Array.map(rows, (row) => text(row[plan.id] ?? null));
      const cursored = Option.isSome(page.after) || Option.isSome(page.before);
      const served = {
        first: Array.head(ids),
        last: Array.last(ids),
        hasPrev: before ? Option.some(more) : cursored ? Option.none() : Option.some(false),
        hasNext: Option.some(before || more),
        total: count?.total ?? 0,
      };
      return { items: yield* Effect.orDie(values(rows)), total: served.total, served };
    });

  // `list`, over the rows `scope` selects.
  const listWithin = (query: ResourceService.ListQuery, scope: Statement.Fragment) =>
    Effect.gen(function* () {
      const filter = sql`(${scope}) AND (${yield* Effect.orDie(where(query.filter))})`;
      const terms = yield* orderTerms(query.sort);
      if (isCursorPage(query.pagination)) {
        return yield* cursorList(query.pagination, filter, terms);
      }
      return yield* Effect.orDie(
        Effect.gen(function* () {
          const page = yield* window(query);
          const [rows, [count]] = yield* Effect.all(
            [
              sql<Row>`SELECT * FROM ${table} WHERE ${filter} ${orderBy(terms)} ${page}`,
              sql<{
                readonly total: number;
              }>`SELECT COUNT(*) AS total FROM ${table} WHERE ${filter}`,
            ],
            { concurrency: 2 },
          );

          return { items: yield* values(rows), total: count?.total ?? 0 };
        }),
      );
    });

  // One page of a paginated relationship's members, from their own table.
  const related = (id: string, name: string, query: ResourceService.ListQuery) =>
    Option.match(
      Array.findFirst(plan.paginated, (relationship) => relationship.name === name),
      {
        onNone: () => unsupported(`stores no paginated relationship "${name}"`),
        onSome: (relationship) =>
          Option.match(relationship.storage, {
            onNone: () =>
              unsupported(
                `needs a { target, owner } in \`relationships\` to page the relationship "${name}"`,
              ),
            onSome: (stored) => {
              const own = {
                ...definedMember("maxPageSize", options.maxPageSize),
                ...stored.target,
                notFound: options.notFound,
                conflict: options.conflict,
              };
              const members = serviceOf(
                sql,
                relationship.target,
                Predicate.isUndefined(options.invalidCursor)
                  ? own
                  : { ...own, invalidCursor: options.invalidCursor },
              );
              const owner = stored.owner;
              const scope = isToMany(owner)
                ? sql`${sql(members.plan.id)} IN (SELECT ${sql(owner.to)} FROM ${sql(owner.table)} WHERE ${sql(owner.from)} = ${id})`
                : sql`${sql(owner.column)} = ${id}`;
              const sort = Array.isReadonlyArrayNonEmpty(query.sort ?? [])
                ? query.sort
                : relationship.order;
              return Effect.andThen(
                exists(id),
                members.listWithin(Predicate.isUndefined(sort) ? query : { ...query, sort }, scope),
              );
            },
          }),
      },
    );

  // The number of rows each of `ids` owns: one `GROUP BY` over the column
  // that holds the owner's id.
  const countRows = (
    from: string,
    owner: string,
    ids: ReadonlyArray<string>,
    counted: Statement.Fragment,
    scope: Statement.Fragment,
  ) =>
    Effect.map(
      Effect.orDie(
        sql<Row>`SELECT ${sql(owner)} AS owner_id, ${counted} AS total FROM ${sql(from)} WHERE ${sql.in(owner, ids)} AND ${scope} GROUP BY ${sql(owner)}`,
      ),
      (rows): Record.ReadonlyRecord<string, number> =>
        Record.fromEntries(
          // A driver may answer a `COUNT` as a string.
          Array.map(rows, (row) => [text(row["owner_id"] ?? null), Number(row["total"])] as const),
        ),
    );

  const every = sql.literal("1=1");

  const countPaginated = (
    ids: ReadonlyArray<string>,
    { owner, target }: PaginatedStorage<ResourceService.Definition>,
  ) => {
    if (isToOne(owner)) {
      return countRows(target.table, owner.column, ids, sql.literal("COUNT(*)"), every);
    }
    // As the related endpoint selects them: each stored member once.
    const members = sql`${sql(owner.to)} IN (SELECT ${sql(target.id ?? "id")} FROM ${sql(target.table)})`;
    return countRows(owner.table, owner.from, ids, sql`COUNT(DISTINCT ${sql(owner.to)})`, members);
  };

  const count = (
    ids: ReadonlyArray<string>,
    name: string,
  ): Effect.Effect<Record.ReadonlyRecord<string, number>> => {
    if (Array.isReadonlyArrayEmpty(ids)) return Effect.succeed({});
    const inline = Array.findFirst(plan.toMany, (relationship) => relationship.name === name);
    if (Option.isSome(inline)) {
      const { table, from } = inline.value;
      return countRows(table, from, ids, sql.literal("COUNT(*)"), every);
    }
    return Option.match(
      Option.flatMap(
        Array.findFirst(plan.paginated, (relationship) => relationship.name === name),
        (relationship) => relationship.storage,
      ),
      {
        onNone: () =>
          unsupported(`has no storage in \`relationships\` to count the relationship "${name}"`),
        onSome: (stored) => countPaginated(ids, stored),
      },
    );
  };

  const service: Required<ErasedService<E, never>> = {
    find: (id) => find(id),
    findMany: (ids) => Effect.orDie(Effect.flatMap(rowsById(ids), values)),
    list: (query) => listWithin(query, sql.literal("1=1")),
    create: (data) =>
      Effect.flatMap(
        // A database failure is a defect (answered 500). The duplicate-id
        // check runs inside the transaction but reports through `null`, so
        // the typed conflict failure (409) stays out of the SQL error
        // channel.
        Effect.orDie(
          sql.withTransaction(
            Effect.gen(function* () {
              // A client-generated id that already exists is the client's
              // conflict (409), checked before the insert so the unique
              // constraint — a defect, answered 500 — is never reached.
              if (!Predicate.isUndefined(data.id)) {
                const existing =
                  yield* sql<Row>`SELECT ${sql(plan.id)} FROM ${table} WHERE ${sql(plan.id)} = ${data.id} LIMIT 1`;
                if (Array.isReadonlyArrayNonEmpty(existing)) return null;
              }
              const columns = yield* columnsOf(data);
              const row = Predicate.isUndefined(data.id)
                ? columns
                : { ...columns, [plan.id]: data.id };
              const [inserted] =
                yield* sql<Row>`INSERT INTO ${table} ${sql.insert(row).returning(sql(plan.id))}`;
              const id = text(inserted?.[plan.id] ?? data.id ?? null);
              yield* writeMembers(id, data);

              return id;
            }),
          ),
        ),
        (id) => (id === null ? Effect.fail(options.conflict(data.id ?? "")) : find(id)),
      ),
    update: (id, data, writeOptions) =>
      Effect.andThen(
        exists(id),
        Effect.flatMap(preconditionFragment(writeOptions), (fragment) =>
          sql
            .withTransaction(
              Effect.gen(function* () {
                const columns = yield* columnsOf(data);
                const conditional = Option.isSome(writeOptions?.ifMatch ?? Option.none());
                if (!Record.isEmptyRecord(columns) || conditional) {
                  const assignments = Record.isEmptyRecord(columns) ? { [plan.id]: id } : columns;
                  const returning = conditional ? sql` RETURNING ${sql(plan.id)}` : sql.literal("");
                  const updated =
                    yield* sql<Row>`UPDATE ${table} SET ${sql.update(assignments)} WHERE ${idColumn} = ${id} AND ${fragment}${returning}`;
                  if (conditional && Array.isReadonlyArrayEmpty(updated)) {
                    return yield* new PreconditionFailed();
                  }
                }
                return yield* writeMembers(id, data);
              }),
            )
            .pipe(preservePrecondition),
        ),
      ).pipe(Effect.andThen(find(id))),
    delete: (id, writeOptions) =>
      Effect.andThen(
        exists(id),
        Effect.flatMap(preconditionFragment(writeOptions), (fragment) =>
          sql
            .withTransaction(
              Effect.gen(function* () {
                yield* Effect.forEach(
                  plan.toMany,
                  (relationship) =>
                    sql`DELETE FROM ${sql(relationship.table)} WHERE ${sql(relationship.from)} = ${id}`,
                  { concurrency: 1 },
                );
                const conditional = Option.isSome(writeOptions?.ifMatch ?? Option.none());
                const returning = conditional ? sql` RETURNING ${sql(plan.id)}` : sql.literal("");
                const deleted =
                  yield* sql<Row>`DELETE FROM ${table} WHERE ${idColumn} = ${id} AND ${fragment}${returning}`;
                if (conditional && Array.isReadonlyArrayEmpty(deleted)) {
                  return yield* new PreconditionFailed();
                }
                return yield* Effect.void;
              }),
            )
            .pipe(preservePrecondition),
        ),
      ),
    related,
    count,
    setRelationship: (id, name, data) =>
      Effect.andThen(
        exists(id),
        Effect.orDie(
          Option.match(
            Array.findFirst(plan.toMany, (relationship) => relationship.name === name),
            {
              onSome: (relationship) =>
                Effect.asVoid(
                  sql.withTransaction(replaceMembers(id, relationship, identifiersOf(data))),
                ),
              onNone: () =>
                Option.match(
                  Array.findFirst(plan.toOne, (relationship) => relationship.name === name),
                  {
                    onNone: () => unsupported(`stores no relationship "${name}"`),
                    onSome: (relationship) =>
                      Effect.asVoid(
                        sql`UPDATE ${table} SET ${sql.update({
                          [relationship.column]: Option.getOrNull(
                            Option.map(Array.head(identifiersOf(data)), (target) => target.id),
                          ),
                        })} WHERE ${idColumn} = ${id}`,
                      ),
                  },
                ),
            },
          ),
        ),
      ),
    addToRelationship: (id, name, data) =>
      Effect.flatMap(find(id), (value) =>
        Effect.orDie(
          Option.match(
            Array.findFirst(plan.toMany, (relationship) => relationship.name === name),
            {
              onNone: () => unsupported(`stores no to-many relationship "${name}"`),
              onSome: (relationship) => {
                const present = identifiersOf(value.relationships?.[name]?.data ?? null);
                return insertMembers(
                  id,
                  relationship,
                  Array.dedupeWith(
                    Array.filter(
                      data,
                      (member) => !Array.some(present, (linked) => linked.id === member.id),
                    ),
                    (left, right) => left.id === right.id,
                  ),
                );
              },
            },
          ),
        ),
      ),
    removeFromRelationship: (id, name, data) =>
      Effect.andThen(
        exists(id),
        Effect.orDie(
          Option.match(
            Array.findFirst(plan.toMany, (relationship) => relationship.name === name),
            {
              onNone: () => unsupported(`stores no to-many relationship "${name}"`),
              onSome: (relationship) =>
                Array.isReadonlyArrayNonEmpty(data)
                  ? Effect.asVoid(
                      sql`DELETE FROM ${sql(relationship.table)} WHERE ${sql(relationship.from)} = ${id} AND ${sql.in(
                        relationship.to,
                        Array.map(data, (member) => member.id),
                      )}`,
                    )
                  : Effect.void,
            },
          ),
        ),
      ),
  };
  return { plan, service, listWithin };
};

// A decoded filter that is the `Filter` grammar's tree, which a field map's
// struct never is: its members are field names, and none is `_tag`.
const isNode = <A>(filter: A): filter is A & Filter.Node => Predicate.hasProperty(filter, "_tag");

// A text operator over `name`, by code point and case-sensitive.
const textMatch = (sql: SqlClient.SqlClient, name: Statement.Identifier, text: Filter.Text) =>
  sql.onDialectOrElse({
    sqlite: () =>
      text.op === "contains"
        ? sql`instr(${name}, ${text.value}) > 0`
        : text.op === "startsWith"
          ? sql`substr(${name}, 1, length(${text.value})) = ${text.value}`
          : sql`(length(${text.value}) = 0 OR substr(${name}, -length(${text.value})) = ${text.value})`,
    orElse: () =>
      text.op === "contains"
        ? sql`strpos(${name}, ${text.value}) > 0`
        : text.op === "startsWith"
          ? sql`left(${name}, length(${text.value})) = ${text.value}`
          : sql`right(${name}, length(${text.value})) = ${text.value}`,
  });

const comparison = {
  eq: "=",
  ne: "<>",
  lt: "<",
  lte: "<=",
  gt: ">",
  gte: ">=",
} as const;

// The `WHERE` condition a decoded filter is: a field map's equalities, or a
// `Filter` grammar tree.
const condition = (
  sql: SqlClient.SqlClient,
  plan: Plan,
  filter: Record.ReadonlyRecord<string, unknown>,
): Effect.Effect<Statement.Fragment> => {
  const column = (field: string) =>
    Option.match(columnOf(plan, field), {
      onNone: () => unsupported(`cannot filter by "${field}"`),
      onSome: (name) => Effect.succeed(sql(name)),
    });
  // A literal as the column stores it: an attribute's JSON encoding, or a
  // to-one target's id as it is.
  const literal = (field: string, value: Filter.Compare["value"]) =>
    Option.match(
      Array.findFirst(plan.attributes, (attribute) => attribute.key === field),
      {
        onNone: () => Effect.succeed(value),
        onSome: (attribute) => Effect.orDie(Schema.encodeUnknownEffect(attribute.codec)(value)),
      },
    );
  const node = (ast: Filter.Node): Effect.Effect<Statement.Fragment> =>
    Match.valueTags(ast, {
      Compare: (compare) =>
        Effect.flatMap(column(compare.field), (name) =>
          Effect.map(
            literal(compare.field, compare.value),
            (value) => sql`${name} ${sql.literal(comparison[compare.op])} ${value}`,
          ),
        ),
      In: (member) => membership(member.field, member.values, "IN"),
      NotIn: (member) => membership(member.field, member.values, "NOT IN"),
      IsNull: (test) =>
        Effect.map(
          column(test.field),
          (name) => sql`${name} ${sql.literal(test.negated ? "IS NOT NULL" : "IS NULL")}`,
        ),
      // By code point and case-sensitive, as `LIKE` is not.
      Text: (text) => Effect.map(column(text.field), (name) => textMatch(sql, name, text)),
      And: (group) =>
        Effect.map(Effect.forEach(group.members, node, { concurrency: "unbounded" }), (members) =>
          Array.isReadonlyArrayNonEmpty(members) ? sql.and(members) : sql.literal("1=1"),
        ),
      Or: (group) =>
        Effect.map(Effect.forEach(group.members, node, { concurrency: "unbounded" }), (members) =>
          Array.isReadonlyArrayNonEmpty(members) ? sql.or(members) : sql.literal("1=0"),
        ),
      Not: (negation) => Effect.map(node(negation.member), (member) => sql`NOT (${member})`),
      Custom: (custom) =>
        Option.match(Record.get(plan.operators, custom.op), {
          onNone: () => unsupported(`has no SQL for the custom filter operator "${custom.op}"`),
          onSome: (build) =>
            Effect.map(column(custom.field), (name) => build(sql, name, custom.value)),
        }),
    });
  const membership = (field: string, values: Filter.In["values"], operator: "IN" | "NOT IN") =>
    Effect.flatMap(column(field), (name) =>
      Effect.map(
        Effect.forEach(values, (value) => literal(field, value), { concurrency: "unbounded" }),
        (encoded) => sql`${name} ${sql.literal(operator)} ${sql.in(encoded)}`,
      ),
    );
  return isNode(filter)
    ? node(filter)
    : Effect.map(
        Effect.forEach(
          Array.filter(Record.toEntries(filter), ([, value]) => !Predicate.isUndefined(value)),
          ([field, value]) =>
            Effect.flatMap(column(field), (name) =>
              Effect.map(literal(field, value), (encoded) => sql`${name} = ${encoded}`),
            ),
          { concurrency: "unbounded" },
        ),
        (clauses) =>
          Array.isReadonlyArrayNonEmpty(clauses) ? sql.and(clauses) : sql.literal("1=1"),
      );
};

/**
 * Runs a write in a transaction, undoes it, and answers what it answered: the
 * `rollback` option of `McpTools.fromApi`, for its tools' dry runs.
 *
 * Only what runs on this very `SqlClient` is undone, so build the api and
 * this from one client: provide its layer to both together.
 *
 * @since 0.34.0
 * @category combinators
 */
export const rollback: Effect.Effect<
  <A, E, R>(write: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>,
  never,
  SqlClient.SqlClient
> = Effect.map(
  SqlClient.SqlClient,
  (sql) =>
    <A, E, R>(write: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
      // Failing with the write's exit is what makes the transaction roll back.
      sql
        .withTransaction(Effect.flatMap(Effect.exit(write), Effect.fail))
        .pipe(Effect.catch((error) => (Exit.isExit(error) ? error : Effect.die(error)))),
);
