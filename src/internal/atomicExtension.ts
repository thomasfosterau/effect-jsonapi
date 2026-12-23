/**
 * The atomic operations extension, declared with `Extension.make` like any
 * other. Its members are required, not optional: an operations document
 * exists only with the extension applied.
 *
 * @internal
 */
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import * as Extension from "../Extension.js";
import { ATOMIC_EXTENSION_URI } from "./media.js";

const NAMESPACE = "atomic";

/** `fields` under their wire names: `operations` is `atomic:operations`. */
export type AtomicMembers<Fields extends Schema.Struct.Fields> = {
  readonly [K in keyof Fields & string as `${typeof NAMESPACE}:${K}`]: Fields[K];
};

/**
 * The top-level members `fields` declare in the atomic extension's namespace.
 *
 * `requiredKey` also drops the mark that has the middleware withhold a member
 * from a request that didn't ask for it: without its operations or results
 * the document would be empty. `Endpoint.operations` declares the URI itself.
 */
export function atomicMembers<const Fields extends Schema.Struct.Fields>(
  fields: Fields,
): AtomicMembers<Fields>;
// Erased: `Extension.make` renames each field and `requiredKey` unwraps it.
export function atomicMembers(fields: Schema.Struct.Fields): Schema.Struct.Fields {
  const { members } = Extension.make({
    uri: ATOMIC_EXTENSION_URI,
    namespace: NAMESPACE,
    members: { document: fields },
  });
  return Struct.map(members.document, Schema.requiredKey);
}
