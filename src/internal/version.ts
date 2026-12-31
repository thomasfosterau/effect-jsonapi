/**
 * Resource versions and the strong validators derived from them.
 *
 * @internal
 */
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type { Etag } from "effect/http/Etag";
import { versionDefinition, type Any } from "../Resource.js";
import type { IfMatch } from "./conditional.js";
import { matches } from "./conditional.js";
import { serviceFree } from "./schemaExt.js";

export type VersionDeclaration =
  | { readonly attribute: string }
  | { readonly meta: string }
  | ((value: never) => string);

// A `version` function over its own resource's value: a method type, whose
// parameter TypeScript compares both ways, since the declaration was typed
// against the resource whose value it is handed.
type Derive<A> = { derive(value: A): string }["derive"];

export const declaration = (resource: Any): Option.Option<VersionDeclaration> =>
  Option.map(versionDefinition(resource), (definition) => definition.declaration);

/** A resource object, decoded or encoded, of whichever resource is passed with it. */
interface ResourceInput {
  readonly type?: unknown;
  readonly id?: unknown;
  readonly attributes?: unknown;
  readonly meta?: unknown;
}

const isScalar = Predicate.or(
  Predicate.or(Predicate.isString, Predicate.isNumber),
  Predicate.or(Predicate.isBoolean, Predicate.isBigInt),
);

// The text of a version found on a resource; none unless it's a scalar.
const scalar = (found: Option.Option<unknown>): Option.Option<string> =>
  Option.map(Option.filter(found, isScalar), String);

const member = (
  input: ResourceInput,
  key: "attributes" | "meta",
  name: string,
): Option.Option<unknown> => {
  const record = input[key];
  return Predicate.hasProperty(record, name) ? Option.some(record[name]) : Option.none();
};

/** The encoded version a decoded resource value carries, when it has one. */
const value = (resource: Any, input: ResourceInput): Option.Option<string> => {
  const entry = versionDefinition(resource);
  if (Option.isNone(entry)) return Option.none();
  const { declaration, attributes, meta } = entry.value;
  if (Predicate.isFunction(declaration)) {
    const derive: Derive<ResourceInput> = declaration;
    return scalar(Option.some(derive(input)));
  }
  if ("attribute" in declaration) {
    const schema = attributes[declaration.attribute];
    if (schema === undefined) return Option.none();
    return Option.flatMap(member(input, "attributes", declaration.attribute), (value) =>
      scalar(Schema.encodeUnknownOption(serviceFree(schema))(value)),
    );
  }
  if (!Predicate.hasProperty(input, "meta")) return Option.none();
  return Option.flatMap(Schema.encodeUnknownOption(serviceFree(meta))(input.meta), (meta) =>
    scalar(
      Option.fromUndefinedOr(
        Predicate.hasProperty(meta, declaration.meta) ? meta[declaration.meta] : undefined,
      ),
    ),
  );
};

/** The version an encoded resource object carries. */
export const wire = (resource: Any, input: ResourceInput): Option.Option<string> =>
  Schema.decodeOption(serviceFree(resource))(input).pipe(
    Option.filter(Predicate.isObject),
    Option.flatMap((decoded) => value(resource, decoded)),
  );

const etag = (version: string): Etag => ({
  _tag: "Strong",
  value: encodeURIComponent(version),
});

export const fromValue = (resource: Any, input: ResourceInput): Option.Option<Etag> =>
  Option.map(value(resource, input), etag);

export const fromWire = (resource: Any, input: ResourceInput): Option.Option<Etag> =>
  Option.map(wire(resource, input), etag);

export const matchesValue = (resource: Any, input: ResourceInput, precondition: IfMatch): boolean =>
  precondition === "*"
    ? true
    : Option.match(fromValue(resource, input), {
        onNone: () => false,
        onSome: (current) => matches(precondition, current),
      });
