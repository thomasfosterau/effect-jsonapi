/**
 * A `ResourceService.Service` with its resource erased, which the generic
 * layer and the built-in services are written against.
 *
 * @internal
 */
import type * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Record from "effect/Record";
import type { LinkageValue, ResourceIdentifierValue, ResourceValue } from "../Handlers.js";
import type {
  Complete,
  Definition,
  ListQuery,
  Page,
  ReadQuery,
  WriteData,
  WriteOptions,
} from "../ResourceService.js";
import type { PreconditionFailed } from "../ApiError.js";

type Of<A, E, R> = Effect.Effect<A, E, R>;

/**
 * Method signatures, whose parameters compare bivariantly, so every
 * `Service<Res, E, R>` is one.
 *
 * @internal
 */
export interface ErasedService<E = unknown, R = unknown> {
  find(id: string, query: ReadQuery): Of<ResourceValue, E, R>;
  findMany?(ids: ReadonlyArray<string>): Of<ReadonlyArray<ResourceValue>, E, R>;
  list?(query: ListQuery): Of<Page<ResourceValue>, E, R>;
  create?(data: WriteData): Of<ResourceValue, E, R>;
  update?(
    id: string,
    data: WriteData,
    options?: WriteOptions,
  ): Of<ResourceValue, E | PreconditionFailed, R>;
  delete?(id: string, options?: WriteOptions): Of<void, E | PreconditionFailed, R>;
  related?(id: string, relationship: string, query: ListQuery): Of<Page<ResourceValue>, E, R>;
  count?(
    ids: ReadonlyArray<string>,
    relationship: string,
  ): Of<Record.ReadonlyRecord<string, number>, E, R>;
  setRelationship?(id: string, relationship: string, data: LinkageValue): Of<void, E, R>;
  addToRelationship?(
    id: string,
    relationship: string,
    data: ReadonlyArray<ResourceIdentifierValue>,
  ): Of<void, E, R>;
  removeFromRelationship?(
    id: string,
    relationship: string,
    data: ReadonlyArray<ResourceIdentifierValue>,
  ): Of<void, E, R>;
}

/**
 * An erased service, typed back for the resource whose values it stores and
 * whose shapes it reads: the caller's guarantee, as a `SAFETY` comment.
 *
 * @internal
 */
export function forResource<Res extends Definition, E>(
  service: Required<ErasedService<E, never>>,
): Complete<Res, E>;
export function forResource(
  service: Required<ErasedService<unknown, never>>,
): Required<ErasedService<unknown, never>> {
  return service;
}

/**
 * The reads of a service as function-valued properties, which a wrapper may
 * pass around without binding them.
 *
 * @internal
 */
export interface Loaders<E = unknown, R = unknown> {
  readonly find: (id: string, query: ReadQuery) => Of<ResourceValue, E, R>;
  readonly findMany?: (ids: ReadonlyArray<string>) => Of<ReadonlyArray<ResourceValue>, E, R>;
}

type Find = Loaders["find"];
type FindMany = NonNullable<Loaders["findMany"]>;

// Each batch loader a built-in service (or `ResourceService.authorize`) made,
// keyed to the `find` it batches.
const batched = new WeakMap<FindMany, Find>();

/**
 * Records that a service's `findMany` loads exactly what its own `find`
 * does, so {@link batchesFind} can tell when a wrapper has replaced `find`
 * and left the raw `findMany` beside it.
 *
 * @internal
 */
export const pairBatch = <S extends Loaders>(service: S): S => {
  Option.map(Option.fromUndefinedOr(service.findMany), (findMany) =>
    batched.set(findMany, service.find),
  );
  return service;
};

/**
 * Whether `findMany` may stand in for `find` in `included` resolution: one
 * the application wrote itself, or one {@link pairBatch} paired with this
 * very `find`. A paired `findMany` beside some other `find` is the raw loader
 * of a service whose `find` was wrapped (`{ ...service, find }`), and would
 * bypass the wrapper.
 *
 * @internal
 */
export const batchesFind = (find: Find, findMany: FindMany): boolean =>
  Option.match(Option.fromUndefinedOr(batched.get(findMany)), {
    onNone: () => true,
    onSome: (paired) => paired === find,
  });
