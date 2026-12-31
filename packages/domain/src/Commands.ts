/**
 * Writes behind a derived resource's endpoints: each create, update and
 * delete becomes one command on the type's aggregate, committed in a
 * `Transaction` (effect-domain ADR-0008) or sent through an Alchemy Domain
 * client, and each rejection a JSON:API error.
 *
 * @since 0.1.0
 */
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import {
  Aggregate,
  Errors,
  Transaction,
  type Locale as DomainLocale,
  type Outbox,
  type Repository,
  type Type,
} from "@thomasfosterau/effect-domain";
import { ApiError, type ResourceService } from "@thomasfosterau/effect-jsonapi";
import * as Encoding from "./Encoding.js";
import * as Locale from "./Locale.js";
import type * as Service from "./Service.js";

// ---------------------------------------------------------------------------
// Rejections
// ---------------------------------------------------------------------------

/**
 * The JSON:API errors a command's kernel failures map to, beside the
 * catalog's not-found error: an id taken on create (`409`, `DuplicateId`), a
 * write that lost a race, reached an archived instance or doesn't apply to
 * the instance's type (`409`), a relationship to a missing or out-of-range
 * target (`422`), and a failure of the backend (`503`).
 *
 * @category models
 * @since 0.1.0
 */
export type KernelError =
  | ApiError.DuplicateId
  | ApiError.Conflict
  | ApiError.UnprocessableEntity
  | ApiError.ServiceUnavailable;

// Structs, not the classes: an Alchemy command rejects with effect-domain's
// `DomainErrors`, whose classes differ but whose tags and fields are these.
const Missing = Schema.Union([
  Schema.Struct(Errors.AggregateNotFound.fields),
  Schema.Struct(Errors.CrossTenantAccess.fields),
]);

const KernelFailure = Schema.Union([
  Missing,
  Schema.Struct(Errors.AggregateAlreadyExists.fields),
  Schema.Struct(Errors.VersionConflict.fields),
  Schema.Struct(Errors.InstanceArchived.fields),
  Schema.Struct(Errors.CommandNotApplicable.fields),
  Schema.Struct(Errors.RelationshipOutOfRange.fields),
  Schema.Struct(Errors.FieldRoleViolated.fields),
  Schema.Struct(Errors.TransientFailure.fields),
]);

/**
 * A failure the kernel's `Aggregate.execute` and `Transaction` can fail a
 * command with, beside the aggregate's own rejections. The `DomainErrors` an
 * Alchemy command rejects with have the same tags and fields, so they are
 * kernel failures too.
 *
 * @category models
 * @since 0.1.0
 */
export type KernelFailure = typeof KernelFailure.Type;

const isKernelFailure = Schema.is(KernelFailure);

const isMissing = Schema.is(Missing);

const kernelError = (
  failure: Exclude<KernelFailure, typeof Missing.Type>,
  id: string,
): KernelError =>
  Match.valueTags(failure, {
    AggregateAlreadyExists: (): KernelError => new ApiError.DuplicateId({ id }),
    VersionConflict: (): KernelError =>
      new ApiError.Conflict({ detail: `${id} changed while this request was decided` }),
    InstanceArchived: (): KernelError => new ApiError.Conflict({ detail: `${id} is archived` }),
    CommandNotApplicable: ({ command, type }): KernelError =>
      new ApiError.Conflict({ detail: `${command} does not apply to ${id}, a ${type}` }),
    RelationshipOutOfRange: ({ relationship, range }): KernelError =>
      new ApiError.UnprocessableEntity({
        detail: `${relationship} names a target that is not a ${range}`,
      }),
    FieldRoleViolated: ({ message }): KernelError =>
      new ApiError.UnprocessableEntity({ detail: message }),
    TransientFailure: ({ message }): KernelError =>
      new ApiError.ServiceUnavailable({ detail: message }),
  });

/**
 * The JSON:API error for a kernel failure of a command on `id`. A missing
 * instance, and one in another tenant (`TENANT-001`, so that its existence
 * does not leak), are `notFound`.
 *
 * @category rejections
 * @since 0.1.0
 */
export const fromKernel = <NF>(
  failure: KernelFailure,
  id: string,
  notFound: (id: string) => NF,
): NF | KernelError => (isMissing(failure) ? notFound(id) : kernelError(failure, id));

/**
 * Runs an atomic request's operations in one `Transaction`, so they commit
 * together or not at all (`TX-001`), with a failure of the backend as `503`.
 * Pass it as `ResourceService.operationsLayer`'s `transaction`: each
 * operation's own command then nests in it as a savepoint.
 *
 * @category combinators
 * @since 0.1.0
 */
export const atomically = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E | ApiError.ServiceUnavailable, R | Transaction.Transaction> =>
  Effect.mapError(Transaction.atomically(effect), (failure) =>
    Schema.is(Errors.TransientFailure)(failure)
      ? new ApiError.ServiceUnavailable({ detail: failure.message })
      : failure,
  );

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

/**
 * An instance's fields as a payload gives them: its attributes, and each
 * relationship's linkage as the target ids. Fields the payload leaves out,
 * and a to-one relationship set to `null`, are absent.
 *
 * @category models
 * @since 0.1.0
 */
export type Fields<T extends Type.Any> = Partial<Type.FieldsOf<T>>;

/**
 * The part of an Alchemy Domain aggregate's client the writes use.
 *
 * @category models
 * @since 0.2.0
 */
export interface Client<Command, Rejection, R> {
  readonly send: (
    command: Command,
  ) => Effect.Effect<unknown, Rejection | { readonly _tag: "CommandIdReused" }, R>;
}

/**
 * Which command each write of a resource becomes. A write left out is not
 * served.
 *
 * @category models
 * @since 0.1.0
 */
export interface Options<
  T extends Type.Any,
  Name extends string,
  Id,
  State,
  Event extends Aggregate.Tagged,
  Command extends Aggregate.Tagged,
  Rejection,
  E,
  IR,
> {
  /** The resource's entity type, as `Encoding.resource` derived it. */
  readonly type: T;
  /** The aggregate that stores the type's instances. */
  readonly aggregate: Aggregate.Aggregate<Name, Id, State, Event, Command, Rejection>;
  /**
   * `POST /<type>`: the new instance's id, then its creating command. Derived
   * resources take no client-generated ids.
   */
  readonly create?: {
    readonly id: (fields: Fields<T>) => Effect.Effect<string, never, IR>;
    readonly command: (
      fields: Fields<T>,
      id: string,
      locale: Option.Option<DomainLocale.Tag>,
    ) => NoInfer<Command>;
  };
  /**
   * `PATCH /<type>/:id`: the command for the changed fields. As in `create`,
   * `locale` is the one the request's `Content-Language` names
   * (`Locale.Negotiation`): what to pass `Locale.patch` when the aggregate
   * writes a translatable field, and `None` for the instance's base locale.
   */
  readonly update?: (
    id: string,
    changes: Fields<T>,
    locale: Option.Option<DomainLocale.Tag>,
  ) => NoInfer<Command>;
  /** `DELETE /<type>/:id`: the command that archives or removes the instance. */
  readonly delete?: (id: string) => NoInfer<Command>;
  /**
   * The JSON:API error for one of the aggregate's own rejections; by default
   * a `422` naming the rejection.
   */
  readonly rejection?: (rejection: Exclude<Rejection, KernelFailure>) => E;
}

/**
 * {@link Options} for an aggregate that effect-domain's `DomainPlatform`
 * hosts.
 *
 * @category models
 * @since 0.2.0
 */
export interface HostedOptions<
  T extends Type.Any,
  Name extends string,
  Id,
  State,
  Event extends Aggregate.Tagged,
  Command extends Aggregate.Tagged,
  Rejection,
  E,
  IR,
  HR,
  SR,
> extends Options<T, Name, Id, State, Event, Command, Rejection, E, IR> {
  /**
   * The Alchemy `Domain.Aggregate` that `aggregate` was made from, whose client
   * sends every command. Leave it out and the commands skip the model's views
   * and policies. The commands carry the instance's id, so build each with the
   * one `create` and `update` are given.
   */
  readonly client: Effect.Effect<Client<Command, NoInfer<Rejection>, SR>, never, HR>;
}

/**
 * What a command needs to run: its aggregate's repository, the outbox and
 * the transaction.
 *
 * @category type-level
 * @since 0.1.0
 */
export type CommandServices<Name extends string> =
  | Repository.For<Name>
  | Outbox.Outbox
  | Transaction.Transaction;

// ---------------------------------------------------------------------------
// The service
// ---------------------------------------------------------------------------

/** A write's `data` member, erased: what every derived payload decodes to. */
interface WriteData {
  readonly attributes?: Record.ReadonlyRecord<string, unknown>;
  readonly relationships?: Record.ReadonlyRecord<string, { readonly data?: Linkage }>;
}

/** A relationship's linkage as the wire spells it. */
// oxlint-disable-next-line effect/prefer-option-over-null -- JSON:API's empty to-one linkage is `null`
type Linkage = Identifier | ReadonlyArray<Identifier> | null;

/** A linkage identifier; a derived resource's always carries its `id`. */
interface Identifier {
  readonly type: string;
  readonly id?: string;
}

const linkedId = (identifier: Identifier): Option.Option<string> =>
  Option.fromUndefinedOr(identifier.id);

const isMany = (data: Linkage): data is ReadonlyArray<Identifier> => Array.isArray(data);

/** A payload's attributes and linkage as the instance's fields. */
const fieldsOf = (data: WriteData): Record.ReadonlyRecord<string, unknown> => ({
  ...data.attributes,
  ...Record.filterMap(data.relationships ?? {}, (relationship): Result.Result<unknown, void> =>
    Option.match(Option.fromNullishOr(relationship.data), {
      onNone: () => Result.failVoid,
      onSome: (data) =>
        isMany(data)
          ? Result.succeed(Array.getSomes(Array.map(data, linkedId)))
          : Result.fromOption(linkedId(data), () => {}),
    }),
  ),
});

/** An Alchemy client's kernel failures, which are defects unless the command declares them. */
const surfaced = <A, E, R>(sent: Effect.Effect<A, E, R>): Effect.Effect<A, E | KernelFailure, R> =>
  Effect.catchDefect(sent, (defect): Effect.Effect<never, KernelFailure> =>
    isKernelFailure(defect) ? Effect.fail(defect) : Effect.die(defect),
  );

/**
 * The `ResourceService.Service` for a derived resource: `catalog`'s reads,
 * and each write in `options` as one command on `options.aggregate` in its
 * own `Transaction` (`TX-001`, `AGG-001`), answered with the stored
 * resource as the catalog reads it. Inside an atomic request run with
 * {@link atomically}, the command nests in the request's transaction, so a
 * later rejection rolls it back.
 *
 * With `options.client`, the commands go through an Alchemy aggregate's client
 * instead, so the views they feed and the policies they trigger commit with
 * them. What the platform refuses without the command declaring it (a lost
 * race, another tenant's instance, an archived one) is answered as the same
 * kernel failure is.
 *
 * Fails with the catalog's not-found error, a {@link KernelError}, or what
 * `options.rejection` maps a rejection to.
 *
 * @category constructors
 * @since 0.1.0
 */
export function service<
  Res extends ResourceService.Definition,
  CE,
  CR,
  T extends Type.Any,
  Name extends string,
  Id,
  State,
  Event extends Aggregate.Tagged,
  Command extends Aggregate.Tagged,
  Rejection,
  HR,
  SR,
  E = ApiError.UnprocessableEntity,
  IR = never,
>(
  catalog: Service.Catalog<CE, CR>,
  resource: Res,
  options: HostedOptions<T, Name, Id, State, Event, Command, Rejection, E, IR, HR, SR>,
): ResourceService.Service<Res, CE | KernelError | E, CR | IR | HR | SR>;
export function service<
  Res extends ResourceService.Definition,
  CE,
  CR,
  T extends Type.Any,
  Name extends string,
  Id,
  State,
  Event extends Aggregate.Tagged,
  Command extends Aggregate.Tagged,
  Rejection,
  E = ApiError.UnprocessableEntity,
  IR = never,
>(
  catalog: Service.Catalog<CE, CR>,
  resource: Res,
  options: Options<T, Name, Id, State, Event, Command, Rejection, E, IR>,
): ResourceService.Service<Res, CE | KernelError | E, CR | IR | CommandServices<Name>>;
export function service(
  catalog: Service.Catalog<unknown, unknown>,
  resource: ResourceService.Definition,
  options: Options<
    Type.Any,
    string,
    unknown,
    unknown,
    Aggregate.Tagged,
    Aggregate.Tagged,
    unknown,
    unknown,
    unknown
  > & {
    readonly client?: Effect.Effect<Client<Aggregate.Tagged, unknown, unknown>, never, unknown>;
  },
): ResourceService.Service<ResourceService.Definition, unknown, unknown> {
  const encoding = Encoding.encodingOrThrow(resource);
  if (encoding.domainType !== options.type) {
    throw new Encoding.EncodingError({
      type: options.type.name,
      message: `${resource.type} encodes ${encoding.domainType.name}, not ${options.type.name}`,
    });
  }
  const reads = catalog.service(resource);
  const { aggregate } = options;
  const rejection =
    options.rejection ??
    // oxlint-disable-next-line effect/no-unknown-parameters -- the erased aggregate's rejection; its tag names it
    ((failure: unknown) =>
      new ApiError.UnprocessableEntity({
        detail:
          Predicate.hasProperty(failure, "_tag") && Predicate.isString(failure._tag)
            ? failure._tag
            : "rejected",
      }));
  const send = Option.match(Option.fromUndefinedOr(options.client), {
    onNone: () => (id: unknown, command: Aggregate.Tagged) =>
      Transaction.atomically(Aggregate.execute(aggregate, id, command)),
    // The client opens the transaction itself, and runs it again after a lost race.
    onSome: (client) => (_id: unknown, command: Aggregate.Tagged) =>
      Effect.flatMap(client, (each) => surfaced(each.send(command))),
  });
  // The command is built once the id has decoded, since it may carry it.
  const run = (id: string, command: () => Aggregate.Tagged) =>
    Effect.mapError(
      Effect.flatMap(Schema.decodeEffect(aggregate.id)(id), (decoded) => send(decoded, command())),
      (failure) =>
        isKernelFailure(failure)
          ? fromKernel(failure, id, catalog.notFound)
          : Schema.isSchemaError(failure)
            ? catalog.notFound(id)
            : rejection(failure),
    );
  const fields = (data: WriteData) => fieldsOf(data) as Fields<Type.Any>;
  return {
    ...reads,
    ...Option.match(Option.fromUndefinedOr(options.create), {
      onNone: () => ({}),
      onSome: (create) => ({
        create: (data: WriteData) =>
          Effect.gen(function* () {
            const given = fields(data);
            const id = yield* create.id(given);
            const { target } = yield* Effect.service(Locale.Request);
            yield* run(id, () => create.command(given, id, target));
            return yield* reads.find(id, {});
          }),
      }),
    }),
    ...Option.match(Option.fromUndefinedOr(options.update), {
      onNone: () => ({}),
      onSome: (update) => ({
        update: (id: string, data: WriteData) =>
          Effect.gen(function* () {
            const { target } = yield* Effect.service(Locale.Request);
            yield* run(id, () => update(id, fields(data), target));
            return yield* reads.find(id, {});
          }),
      }),
    }),
    ...Option.match(Option.fromUndefinedOr(options.delete), {
      onNone: () => ({}),
      onSome: (remove) => ({
        delete: (id: string) => Effect.asVoid(run(id, () => remove(id))),
      }),
    }),
  };
}
