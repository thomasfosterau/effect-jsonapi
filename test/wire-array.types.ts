/**
 * Type-level tests for `Document.Wire` on array members: a tuple keeps its
 * shape and every array its mutability, so a non-empty attribute is still
 * non-empty on the wire.
 *
 * This file is type-checked by `test/typecheck.ts`; the `// rejects`
 * annotations are the assertions.
 */
import type * as Array from "effect/Array";
import type { Document } from "@thomasfosterau/effect-jsonapi";

interface Attributes {
  readonly nonEmpty: Array.NonEmptyReadonlyArray<URL>;
  readonly mutableNonEmpty: Array.NonEmptyArray<Date>;
  readonly pair: readonly [URL, number?];
  readonly list: ReadonlyArray<URL>;
  readonly mutableList: globalThis.Array<URL>;
}

declare const wire: Document.Wire<Attributes>;

export const nonEmpty: Array.NonEmptyReadonlyArray<string> = wire.nonEmpty;
export const mutableNonEmpty: Array.NonEmptyArray<Date> = wire.mutableNonEmpty;
export const pair: readonly [string, number?] = wire.pair;
export const list: ReadonlyArray<string> = wire.list;
export const mutableList: globalThis.Array<string> = wire.mutableList;

// rejects: a plain array may be empty
export const notNonEmpty: Array.NonEmptyReadonlyArray<string> = wire.list;

// rejects: a readonly array stays readonly
export const notMutable: globalThis.Array<string> = wire.list;

/** In generic code, the wire form of a list is still a list of wire forms. */
export const each = <T>(
  items: Document.Wire<ReadonlyArray<T>>,
  visit: (item: Document.Wire<T>) => void,
): void => items.forEach((item) => visit(item));
