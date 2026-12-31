/**
 * Sparse fieldsets over a document as encoded (JSON:API 1.1 §Sparse
 * Fieldsets): an endpoint MUST NOT include fields the request's `fields[TYPE]`
 * excludes in resource objects of that type. The middleware applies or checks
 * them here, on the wire, whatever the handler returned.
 */
import * as Array from "effect/Array";
import * as MutableHashMap from "effect/MutableHashMap";
import * as MutableHashSet from "effect/MutableHashSet";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import type * as Schema from "effect/Schema";
import { assign } from "./define.js";
import { isJsonObject } from "./linkage.js";

/** The request's fieldsets: each requested type's field names. */
export type Fieldsets = Readonly<Record<string, ReadonlyArray<string>>>;

/** A field of a resource object that the request's fieldset excludes. */
export interface ExcludedField {
  readonly type: string;
  readonly id: string;
  readonly field: string;
}

/** A document with its excluded fields removed, and the fields it removed. */
export interface Projection {
  readonly document: Schema.JsonObject;
  readonly excluded: ReadonlyArray<ExcludedField>;
}

const isJsonArray = (json: Schema.Json): json is Schema.JsonArray => Array.isArray(json);

const keysOf = (object: Record.ReadonlyRecord<string, Schema.Json>): ReadonlyArray<string> =>
  Record.keys(object);

// A resource object's `type` or `id` as its label; any other value, absent
// included, as the empty string.
const label = (value: Schema.Json): string => (Predicate.isString(value) ? value : "");

// The members of `object` that `keep` admits. An own `__proto__` member (as
// parsed JSON gives) stays a member.
const pick = (object: Schema.JsonObject, keep: (name: string) => boolean): Schema.JsonObject => {
  const kept: Record<string, Schema.Json> = {};
  Array.forEach(keysOf(object), (name) => {
    const value = object[name];
    if (keep(name) && value !== undefined) assign(kept, name, value);
  });
  return kept;
};

// `object` with `changes` applied: a member set to `Some` replaced, one set
// to `None` removed.
const update = (
  object: Schema.JsonObject,
  changes: ReadonlyArray<readonly [string, Option.Option<Schema.Json>]>,
): Schema.JsonObject => {
  const changed: Record<string, Schema.Json> = {};
  Array.forEach(keysOf(object), (name) => {
    const value = object[name];
    if (value !== undefined && !Array.some(changes, ([member]) => member === name))
      assign(changed, name, value);
  });
  Array.forEach(changes, ([name, value]) => {
    if (Option.isSome(value)) assign(changed, name, value.value);
  });
  return changed;
};

// Each requested type's names as a set, built once per document.
type Requested = MutableHashMap.MutableHashMap<string, MutableHashSet.MutableHashSet<string>>;

const requestedSets = (fields: Fieldsets): Requested =>
  MutableHashMap.fromIterable(
    Array.map(Record.toEntries(fields), ([type, names]) => [
      type,
      MutableHashSet.fromIterable(names),
    ]),
  );

// The fieldset a resource object's type is projected to, if it has one.
const fieldsetOf = (resource: Schema.JsonObject, requested: Requested) =>
  MutableHashMap.get(requested, label(resource["type"] ?? null));

const MEMBERS = ["attributes", "relationships"] as const;

// Whether projecting `resource` would remove a field: a read-only scan, so a
// document that already honours the fieldsets is never copied.
const excludesAny = (resource: Schema.Json, requested: Requested): boolean =>
  isJsonObject(resource) &&
  Option.exists(fieldsetOf(resource, requested), (names) =>
    Array.some(MEMBERS, (member) => {
      const fieldsOfMember = resource[member];
      return (
        fieldsOfMember !== undefined &&
        isJsonObject(fieldsOfMember) &&
        Array.some(keysOf(fieldsOfMember), (field) => !MutableHashSet.has(names, field))
      );
    }),
  );

const resourcesOf = (data: Schema.Json): ReadonlyArray<Schema.Json> =>
  isJsonArray(data) ? data : [data];

// One resource object projected to its type's fieldset. A `relationships`
// member left empty is omitted; `attributes` stays, possibly empty, as
// `Handlers.project` leaves it.
const projectResource = (
  resource: Schema.Json,
  requested: Requested,
  excluded: Array<ExcludedField>,
): Schema.Json => {
  if (!isJsonObject(resource)) return resource;
  return Option.match(fieldsetOf(resource, requested), {
    onNone: () => resource,
    onSome: (names) => {
      const type = label(resource["type"] ?? null);
      const id = label(resource["id"] ?? resource["lid"] ?? null);
      const changes: Array<readonly [string, Option.Option<Schema.Json>]> = [];
      Array.forEach(MEMBERS, (member) => {
        const fieldsOfMember = resource[member];
        if (fieldsOfMember === undefined || !isJsonObject(fieldsOfMember)) return;
        const kept = pick(fieldsOfMember, (name) => MutableHashSet.has(names, name));
        Array.forEach(keysOf(fieldsOfMember), (field) => {
          if (!MutableHashSet.has(names, field)) excluded.push({ type, id, field });
        });
        changes.push([
          member,
          member === "relationships" && Array.isReadonlyArrayEmpty(keysOf(kept))
            ? Option.none()
            : Option.some(kept),
        ]);
      });
      return update(resource, changes);
    },
  });
};

const projectData = (
  data: Schema.Json,
  requested: Requested,
  excluded: Array<ExcludedField>,
): Schema.Json =>
  isJsonArray(data)
    ? Array.map(data, (resource) => projectResource(resource, requested, excluded))
    : projectResource(data, requested, excluded);

/**
 * `document`'s primary data and `included` projected to `fields`, with every
 * field it removed. `None` when it removed none, so a document that already
 * honours the fieldsets is left as it is.
 */
export const projectDocument = (
  document: Schema.JsonObject,
  fields: Fieldsets,
): Option.Option<Projection> => {
  if (!Array.isReadonlyArrayNonEmpty(keysOf(fields))) return Option.none();
  const requested = requestedSets(fields);
  const { data, included } = document;
  const includedArray = included !== undefined && isJsonArray(included) ? included : undefined;
  const scanned = [...(data === undefined ? [] : resourcesOf(data)), ...(includedArray ?? [])];
  if (!Array.some(scanned, (resource) => excludesAny(resource, requested))) {
    return Option.none();
  }
  const excluded: Array<ExcludedField> = [];
  const projected = update(document, [
    ...(data === undefined
      ? []
      : [["data", Option.some(projectData(data, requested, excluded))] as const]),
    ...(includedArray === undefined
      ? []
      : [["included", Option.some(projectData(includedArray, requested, excluded))] as const]),
  ]);
  return Array.isReadonlyArrayNonEmpty(excluded)
    ? Option.some({ document: projected, excluded })
    : Option.none();
};
