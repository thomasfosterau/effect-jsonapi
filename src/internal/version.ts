/**
 * Resource versions and the strong validators derived from them.
 *
 * @internal
 */
import * as Option from "effect/Option";
import * as P from "effect/Predicate";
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

const closed = (schema: Schema.Constraint): Schema.Codec<unknown, unknown> =>
  serviceFree(schema as Schema.Codec<unknown, unknown, unknown, unknown>);

export const declaration = (resource: Any): Option.Option<VersionDeclaration> =>
  Option.map(versionDefinition(resource), (definition) => definition.declaration);

const scalar = (value: unknown): Option.Option<string> => {
  if (P.isString(value)) return Option.some(value);
  if (P.isNumber(value) || P.isBoolean(value) || P.isBigInt(value)) {
    return Option.some(String(value));
  }
  return Option.none();
};

const member = (
  input: unknown,
  key: "attributes" | "meta",
  name: string,
): Option.Option<unknown> => {
  if (!P.hasProperty(input, key)) return Option.none();
  const record = input[key];
  return P.hasProperty(record, name) ? Option.some(record[name]) : Option.none();
};

/** The encoded version a decoded resource value carries, when it has one. */
const value = (resource: Any, input: unknown): Option.Option<string> => {
  const entry = versionDefinition(resource);
  if (Option.isNone(entry)) return Option.none();
  const { declaration, attributes, meta } = entry.value;
  if (P.isFunction(declaration)) {
    return scalar(declaration(input as never));
  }
  if ("attribute" in declaration) {
    const schema = attributes[declaration.attribute];
    if (schema === undefined) return Option.none();
    return Option.flatMap(member(input, "attributes", declaration.attribute), (value) =>
      Option.flatMap(Schema.encodeUnknownOption(closed(schema))(value), scalar),
    );
  }
  if (!P.hasProperty(input, "meta")) return Option.none();
  return Option.flatMap(Schema.encodeUnknownOption(closed(meta))(input.meta), (meta) =>
    Option.flatMap(
      Option.fromUndefinedOr(
        P.hasProperty(meta, declaration.meta) ? meta[declaration.meta] : undefined,
      ),
      scalar,
    ),
  );
};

/** The version an encoded resource object carries. */
export const wire = (resource: Any, input: unknown): Option.Option<string> =>
  Option.flatMap(Schema.decodeUnknownOption(closed(resource))(input), (decoded) =>
    value(resource, decoded),
  );

const etag = (version: string): Etag => ({
  _tag: "Strong",
  value: encodeURIComponent(version),
});

export const fromValue = (resource: Any, input: unknown): Option.Option<Etag> =>
  Option.map(value(resource, input), etag);

export const fromWire = (resource: Any, input: unknown): Option.Option<Etag> =>
  Option.map(wire(resource, input), etag);

export const matchesValue = (resource: Any, input: unknown, precondition: IfMatch): boolean =>
  precondition === "*"
    ? true
    : Option.match(fromValue(resource, input), {
        onNone: () => false,
        onSome: (current) => matches(precondition, current),
      });
