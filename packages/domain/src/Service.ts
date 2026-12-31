/**
 * Reads behind a derived resource's endpoints: `ResourceService` services
 * answered by each type's declared read (effect-domain ADR-0006), a family's
 * address redirecting to its members' (ADR-0004), and inverses served as
 * related endpoints.
 *
 * @since 0.1.0
 */
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as MutableHashMap from "effect/MutableHashMap";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type { HttpServerResponse } from "effect/http";
import * as Query from "@thomasfosterau/effect-ext/Query";
import { Locale as DomainLocale } from "@thomasfosterau/effect-domain";
import type { Errors, OpenStatement, Read, Type } from "@thomasfosterau/effect-domain";
import { Handlers, Resource, type ResourceService } from "@thomasfosterau/effect-jsonapi";
import * as Encoding from "./Encoding.js";
import * as Filter from "./Filter.js";
import * as Locale from "./Locale.js";

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

/**
 * The services every read in `Reads` needs: its implementation.
 *
 * @category type-level
 * @since 0.1.0
 */
export type ReadServices<Reads extends ReadonlyArray<Read.Any>> = Read.For<Reads[number]["name"]>;

/**
 * Loads the open statements of instances of one type, by their encoded ids,
 * for a resource derived with `statements: true`. An id it leaves out has
 * none.
 *
 * @category models
 * @since 0.1.0
 */
export type StatementsLoader<R = never> = (
  type: string,
  ids: ReadonlyArray<string>,
) => Effect.Effect<Record.ReadonlyRecord<string, OpenStatement.Statements>, never, R>;

/**
 * How {@link make} serves a set of derived resources.
 *
 * @category models
 * @since 0.1.0
 */
export interface Options<Reads extends ReadonlyArray<Read.Any>, E, SR = never> {
  /** One read per encoded type, each taking no parameters. */
  readonly reads: Reads;
  /** Every resource and family the api serves, or links to. */
  readonly resources: ReadonlyArray<Resource.Any>;
  /** The group's not-found error, for an id no instance of the resource has. */
  readonly notFound: (id: string) => E;
  /** Where the open statements of a resource derived with `statements: true` come from. */
  readonly statements?: StatementsLoader<SR>;
  /** The prefix the api is mounted under, for the related links it writes. */
  readonly base?: string;
}

/**
 * What {@link make} builds: the services for the resources it serves, the
 * include targets that load them, and the handler of a family's address.
 *
 * @category models
 * @since 0.1.0
 */
export interface Catalog<E, R> {
  /**
   * The `ResourceService.Service` for `resource`: `find`, `findMany` and
   * `list` through its type's read (a family's through its base type's, each
   * resource object then loaded under its own instance type), and `related`
   * for each inverse it carries. `list` turns `filter[...]` into the read's
   * `Query` (`Filter.toQuery`), so a collection declares `filter: true`.
   */
  readonly service: <Res extends ResourceService.Definition | AnyFamily>(
    resource: Res,
  ) => ResourceService.Service<BaseOf<Res>, E, R> & {
    readonly findMany: (
      ids: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyArray<ResourceService.ValueOf<BaseOf<Res>>>, E, R>;
  };
  /** The not-found error the catalog was built with. */
  readonly notFound: (id: string) => E;
  /** One include target per resource type the catalog serves, families' members included. */
  readonly include: Record.ReadonlyRecord<
    string,
    Handlers.IncludeTarget<Handlers.ResourceValue, E, R>
  >;
  /**
   * The handler of `GET /<family>/:id` (`Endpoint.polymorphic`): the
   * instance's document when its instance type is the family's base, and a
   * `308` to its member's address otherwise.
   */
  readonly polymorphic: <F extends AnyFamily>(
    family: F,
  ) => (request: {
    readonly params: { readonly id: string };
  }) => Effect.Effect<
    Handlers.DocumentValue<F["Type"]> | HttpServerResponse.HttpServerResponse,
    E,
    R
  >;
}

/**
 * A family anchored on a base resource, as `Encoding.family` derives one.
 *
 * @category type-level
 * @since 0.1.0
 */
export type AnyFamily = Resource.Family<
  string,
  ReadonlyArray<Resource.Any>,
  ResourceService.Definition
>;

/**
 * The resource a {@link Catalog.service} serves `Res` as: a family's base,
 * whose group lists the family (`Endpoint.collection` over its members), or
 * `Res` itself.
 *
 * @category type-level
 * @since 0.1.0
 */
export type BaseOf<Res> =
  Res extends Resource.Family<string, ReadonlyArray<Resource.Any>, infer Base>
    ? Base extends ResourceService.Definition
      ? Base
      : never
    : Res extends ResourceService.Definition
      ? Res
      : never;

// ---------------------------------------------------------------------------
// The catalog
// ---------------------------------------------------------------------------

type Value = Handlers.ResourceValue & {
  readonly attributes: Record.ReadonlyRecord<string, unknown>;
};
type Row = Record.ReadonlyRecord<string, unknown> & { readonly id: string; readonly type: string };
type Erased<A> = Effect.Effect<A, unknown, unknown>;

const isRow = (value: unknown): value is Row =>
  Predicate.hasProperty(value, "id") &&
  Predicate.isString(value.id) &&
  Predicate.hasProperty(value, "type") &&
  Predicate.isString(value.type);

/** The locale a row's translatable fields were served in, for a type that has any. */
const localeOf = (row: Row): Option.Option<DomainLocale.Tag> =>
  Option.filter(Option.fromUndefinedOr(row["locale"]), isServedLocale).pipe(Option.flatten);

const isServedLocale = Schema.is(Schema.Option(Schema.toType(DomainLocale.Tag)));

const idIn = (ids: ReadonlyArray<string>): Query.Expr => ({ _tag: "In", field: "id", values: ids });

const unwindowed = (query: Query.Query<unknown>): Query.Query<unknown> => ({
  ...query,
  offset: 0,
  limit: Option.none(),
});

/** The ids `value` holds for a relationship: none, one or many. */
// oxlint-disable-next-line effect/no-unknown-parameters -- a read's rows are untyped records; this keeps only the string ids
const idsOf = (value: unknown): ReadonlyArray<string> =>
  Predicate.isString(value)
    ? [value]
    : Array.isArray(value)
      ? Array.filter(value, Predicate.isString)
      : [];

/**
 * Serve `options.resources` through `options.reads`. Building it throws
 * `Encoding.EncodingError` when a resource was not derived by `Encoding`, a
 * served type has no read, or a relationship's target does not encode its
 * range (`Encoding.resource` defers that check until every thunk resolves).
 *
 * Reads run through their implementations in context, so the catalog
 * requires `Read.For<name>` of each read; a `TransientFailure` from one is a
 * defect. A collection's total is the length of the read run without its
 * window, which costs a second read until reads can count.
 *
 * @category constructors
 * @since 0.1.0
 */
export function make<const Reads extends ReadonlyArray<Read.Any>, E, SR = never>(
  options: Options<Reads, E, SR>,
): Catalog<E, ReadServices<Reads> | SR>;
export function make(
  options: Options<ReadonlyArray<Read.Any>, unknown, unknown>,
): Catalog<unknown, unknown> {
  const encodings = Array.map(options.resources, Encoding.encodingOrThrow);
  const readFor = (type: string): Read.Any =>
    Option.getOrElse(
      Array.findFirst(options.reads, (read) => read.type.name === type),
      () => {
        throw new Encoding.EncodingError({ type, message: `no read serves ${type}` });
      },
    );
  const single = Array.filter(encodings, (encoding) => Record.isEmptyRecord(encoding.members));
  const byType = MutableHashMap.fromIterable(
    Array.map(single, (encoding) => [encoding.domainType.name, encoding] as const),
  );
  const encodingOfType = (type: string): Encoding.Encoded =>
    Option.getOrElse(MutableHashMap.get(byType, type), () => {
      throw new Encoding.EncodingError({ type, message: `no resource encodes ${type}` });
    });
  Array.forEach(single, (encoding) => {
    readFor(encoding.domainType.name);
    checkTargets(encoding);
  });

  const run = (read: Read.Any, query: Query.Query<unknown>): Erased<ReadonlyArray<Row>> =>
    Effect.map(
      Effect.orDie(
        // SAFETY: the catalog was built over these reads, so their
        // implementations are in its requirements, and each takes no
        // parameters.
        (
          read as Read.Read<string, Type.Any, Record<never, never>, Record<never, never>>
        ).Implementation.use(
          (implementation): Effect.Effect<ReadonlyArray<unknown>, Errors.TransientFailure> =>
            Effect.flatMap(Effect.service(Locale.Request), ({ preferences }) =>
              implementation.run({}, query as Query.Query<Record<never, never>>, {
                locales: preferences,
              }),
            ),
        ),
      ),
      Array.filter(isRow),
    );

  /** The instance type of each target id of a family's range, by id. */
  const instanceTypes = (
    range: string,
    ids: ReadonlyArray<string>,
  ): Erased<Record.ReadonlyRecord<string, string>> =>
    Array.isReadonlyArrayEmpty(ids)
      ? Effect.succeed(Record.empty())
      : Effect.map(
          run(readFor(range), Query.where(Query.make(), idIn(Array.dedupe(ids)))),
          (rows) => Record.fromEntries(Array.map(rows, (row) => [row.id, row.type] as const)),
        );

  /** The resource type a target's linkage names. */
  const linkageType = (
    target: Resource.Any,
    types: Record.ReadonlyRecord<string, string>,
    id: string,
  ): Option.Option<string> => {
    const encoding = Encoding.encodingOrThrow(target);
    if (Record.isEmptyRecord(encoding.members)) {
      return Option.some(target.type);
    }
    return Option.flatMap(Record.get(types, id), (type) =>
      Option.map(Record.get(encoding.members, type), (member) => member.type),
    );
  };

  /** One resource's values for its rows, in row order. */
  const valuesOf = (encoding: Encoding.Encoded, rows: ReadonlyArray<Row>): Erased<Array<Value>> =>
    Effect.gen(function* () {
      const { served } = yield* Effect.service(Locale.Request);
      yield* Effect.forEach(Array.getSomes(Array.map(rows, localeOf)), served, { discard: true });
      const resource = encoding.resource;
      const attributeKeys = Resource.attributeKeys(resource);
      const linked = Record.toEntries(encoding.relationships);
      const targetTypes = yield* Effect.forEach(
        linked,
        ([name, relationship]) => {
          const target = resource.relationships[name]?.ref();
          return target === undefined ||
            Record.isEmptyRecord(Encoding.encodingOrThrow(target).members)
            ? Effect.succeed([name, Record.empty<string, string>()] as const)
            : Effect.map(
                instanceTypes(
                  relationship.range.name,
                  Array.flatMap(rows, (row) => idsOf(row[name])),
                ),
                (types) => [name, types] as const,
              );
        },
        { concurrency: "unbounded" },
      );
      const statements = yield* Option.match(encoding.statements, {
        onNone: () => Effect.succeed(Record.empty<string, OpenStatement.Statements>()),
        onSome: () =>
          options.statements === undefined
            ? Effect.die(
                new Encoding.EncodingError({
                  type: encoding.domainType.name,
                  message: `${resource.type} serves open statements, but the catalog has no statements loader`,
                }),
              )
            : options.statements(
                encoding.domainType.name,
                Array.map(rows, (row) => row.id),
              ),
      });

      const linkOptions: Handlers.LinkOptions = Option.match(Option.fromUndefinedOr(options.base), {
        onNone: () => ({}),
        onSome: (base) => ({ base }),
      });
      return Array.map(rows, (row): Value => {
        const relationships = Record.fromEntries([
          ...Array.map(targetTypes, ([name, types]) => {
            const target = resource.relationships[name]?.ref();
            const identifier = (id: string) =>
              Option.map(
                target === undefined ? Option.none() : linkageType(target, types, id),
                (type) => ({ type, id }),
              );
            const value = row[name];
            const data =
              encoding.relationships[name]?.cardinality === "many"
                ? Array.getSomes(Array.map(idsOf(value), identifier))
                : Predicate.isString(value)
                  ? Option.getOrNull(identifier(value))
                  : null;
            return [name, { data }] as const;
          }),
          ...Array.map(
            Record.keys(encoding.inverses),
            (name) =>
              [
                name,
                {
                  links: {
                    related: Handlers.relatedLink(resource.type, row.id, name, linkOptions),
                  },
                },
              ] as const,
          ),
        ]);
        const attributes = Record.fromEntries(
          Array.filterMap(attributeKeys, (key) =>
            Option.match(encoding.statements, {
              onSome: (member) =>
                member === key
                  ? Result.succeed([
                      key,
                      Option.getOrElse(Record.get(statements, row.id), () => []),
                    ] as const)
                  : Result.fromOption(
                      Option.map(Record.get(row, key), (value) => [key, value] as const),
                      () => undefined,
                    ),
              onNone: () =>
                Result.fromOption(
                  Option.map(Record.get(row, key), (value) => [key, value] as const),
                  () => undefined,
                ),
            }),
          ),
        );
        return { type: resource.type, id: row.id, attributes, relationships };
      });
    });

  /** The values for a family's base rows: each loaded under its own instance type. */
  const familyValues = (
    encoding: Encoding.Encoded,
    rows: ReadonlyArray<Row>,
  ): Erased<Array<Value>> =>
    Effect.gen(function* () {
      const groups = Array.groupBy(rows, (row) => row.type);
      const loaded = yield* Effect.forEach(
        Record.toEntries(groups),
        ([type, group]) => {
          const member = encodingOfType(type);
          if (member.resource !== Record.get(encoding.members, type).pipe(Option.getOrUndefined)) {
            return Effect.die(
              new Encoding.EncodingError({
                type,
                message: `${type} is served as ${member.resource.type}, not as a member of ${encoding.resource.type}`,
              }),
            );
          }
          return Effect.flatMap(
            run(readFor(type), Query.where(Query.make(), idIn(Array.map(group, (row) => row.id)))),
            (memberRows) => valuesOf(member, memberRows),
          );
        },
        { concurrency: "unbounded" },
      );

      const byId = Record.fromEntries(
        Array.map(Array.flatten(loaded), (value) => [value.id, value] as const),
      );
      return Array.getSomes(Array.map(rows, (row) => Record.get(byId, row.id)));
    });

  /** The values of `encoding`'s collection that `query` selects, and their total. */
  const page = (
    encoding: Encoding.Encoded,
    query: Query.Query<unknown>,
  ): Erased<{ readonly items: Array<Value>; readonly total: number }> => {
    const family = !Record.isEmptyRecord(encoding.members);
    const ownType = encoding.domainType.name;
    const hasSubtypes = encoding.ontology.extent(encoding.domainType).length > 1;
    // A single resource for a type with subtypes serves only its own instances.
    const scoped: Query.Query<unknown> =
      family || !hasSubtypes
        ? query
        : Query.where(query, { _tag: "Compare", field: "type", op: "eq", value: ownType });
    const read = readFor(ownType);
    return Effect.gen(function* () {
      const [rows, all] = yield* Effect.all([run(read, scoped), run(read, unwindowed(scoped))], {
        concurrency: "unbounded",
      });
      const items = yield* family ? familyValues(encoding, rows) : valuesOf(encoding, rows);

      return { items, total: all.length };
    });
  };

  const byIds = (encoding: Encoding.Encoded, ids: ReadonlyArray<string>): Erased<Array<Value>> =>
    Effect.map(page(encoding, Query.where(Query.make(), idIn(ids))), ({ items }) => items);

  const find = (encoding: Encoding.Encoded, id: string): Erased<Value> =>
    Effect.flatMap(byIds(encoding, [id]), (values) =>
      Option.match(Array.head(values), {
        onNone: () => Effect.fail(options.notFound(id)),
        onSome: Effect.succeed,
      }),
    );

  const service = (resource: Resource.Any) => {
    const encoding = Encoding.encodingOrThrow(resource);
    return {
      find: (id: string) => find(encoding, id),
      findMany: (ids: ReadonlyArray<string>) => byIds(encoding, ids),
      list: (query: ResourceService.ListQuery) => page(encoding, Filter.toQuery(query)),
      related: (id: string, name: string, query: ResourceService.ListQuery) =>
        Option.match(Record.get(encoding.inverses, name), {
          onNone: () =>
            Effect.die(
              new Encoding.EncodingError({
                type: encoding.domainType.name,
                message: `${resource.type} has no inverse named ${name}`,
              }),
            ),
          onSome: (inverse) => {
            const subjects = resource.relationships[name]?.ref();
            if (subjects === undefined) {
              return Effect.die(
                new Encoding.EncodingError({
                  type: encoding.domainType.name,
                  message: `${resource.type}.${name} has no resource`,
                }),
              );
            }
            const through = Query.exists(inverse.of.name, {
              _tag: "Compare",
              field: "id",
              op: "eq",
              value: id,
            });
            // The owner isn't in the document, so its locale isn't one served.
            const owner = Effect.updateService(find(encoding, id), Locale.Request, (request) => ({
              ...request,
              served: () => Effect.void,
            }));
            return Effect.flatMap(owner, () =>
              page(Encoding.encodingOrThrow(subjects), Query.where(Filter.toQuery(query), through)),
            );
          },
        }),
    };
  };

  const include: Record.ReadonlyRecord<
    string,
    Handlers.IncludeTarget<Handlers.ResourceValue, unknown, unknown>
  > = Record.fromEntries(
    Array.map(
      single,
      (encoding) => [encoding.resource.type, service(encoding.resource).findMany] as const,
    ),
  );

  const polymorphic =
    (family: Resource.Any) => (request: { readonly params: { readonly id: string } }) => {
      const encoding = Encoding.encodingOrThrow(family);
      const read = readFor(encoding.domainType.name);
      const id = request.params.id;
      return Effect.flatMap(
        run(read, Query.where(Query.make(), idIn([id]))),
        (
          rows,
        ): Erased<
          Handlers.DocumentValue<Handlers.ResourceValue> | HttpServerResponse.HttpServerResponse
        > =>
          Option.match(Array.head(rows), {
            onNone: () => Effect.fail(options.notFound(id)),
            onSome: (row) =>
              row.type === encoding.domainType.name
                ? Effect.map(find(encodingOfType(row.type), id), (value) =>
                    Handlers.data(value, {
                      self: `${options.base ?? ""}/${family.type}/${encodeURIComponent(id)}`,
                    }),
                  )
                : Option.match(Record.get(encoding.members, row.type), {
                    onNone: () => Effect.fail(options.notFound(id)),
                    onSome: (member) =>
                      Effect.succeed(
                        Handlers.redirect(
                          `${options.base ?? ""}/${member.type}/${encodeURIComponent(id)}`,
                        ),
                      ),
                  }),
          }),
      );
    };

  return {
    // SAFETY: every member's values are built from the resource's own
    // attribute and relationship keys, which is what `ValueOf<Res>` names.
    service: service as Catalog<unknown, unknown>["service"],
    include,
    notFound: options.notFound,
    // SAFETY: the document's data is the instance under its own member,
    // which is what the family's `Type` names.
    polymorphic: polymorphic as Catalog<unknown, unknown>["polymorphic"],
  };
}

/** Throws when a relationship's or inverse's resource does not encode its range or domain. */
const checkTargets = (encoding: Encoding.Encoded): void => {
  const resource = encoding.resource;
  const encodes = (target: Resource.Any, type: string): boolean =>
    Option.exists(Encoding.encodingOf(target), (found) => found.domainType.name === type);
  Array.forEach(Record.toEntries(encoding.relationships), ([name, relationship]) => {
    const target = resource.relationships[name]?.ref();
    if (target === undefined || !encodes(target, relationship.range.name)) {
      throw new Encoding.EncodingError({
        type: encoding.domainType.name,
        message: `${resource.type}.${name} must target the resource that encodes ${relationship.range.name}`,
      });
    }
  });
  Array.forEach(Record.toEntries(encoding.inverses), ([name, inverse]) => {
    const target = resource.relationships[name]?.ref();
    if (target === undefined || !encodes(target, inverse.of.domain.name)) {
      throw new Encoding.EncodingError({
        type: encoding.domainType.name,
        message: `${resource.type}.${name} must target the resource that encodes ${inverse.of.domain.name}`,
      });
    }
  });
};
