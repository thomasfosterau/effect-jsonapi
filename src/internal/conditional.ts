/**
 * HTTP conditional-request headers and the endpoint declaration that drives
 * them.
 *
 * @internal
 */
import * as Array from "effect/Array";
import * as Context from "effect/Context";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type { Etag } from "effect/http/Etag";
import { HttpApiSchema } from "effect/http-api";
import type { Any } from "../Resource.js";

export type PreconditionOption = false | "optional" | "required";

export type IfMatch = "*" | ReadonlyArray<Etag>;

export interface Declaration {
  readonly resource: Any;
  readonly conditional: boolean;
  readonly preconditions: PreconditionOption;
}

export class Annotation extends Context.Service<Annotation, Declaration>()(
  "effect-jsonapi/ConditionalRequests",
) {}

export const NotModified: Schema.Void = HttpApiSchema.Empty(304);

export const ifMatchField = Schema.optionalKey(Schema.String);
export type ifMatchField = typeof ifMatchField.Type;
export const ifNoneMatchField = Schema.optionalKey(Schema.String);
export type ifNoneMatchField = typeof ifNoneMatchField.Type;

const whitespace = (header: string, at: number): number =>
  at + (/^[ \t]*/.exec(header.slice(at))?.[0] ?? "").length;

const validTagValue = (value: string): boolean =>
  value.split("").every((character) => {
    const code = character.charCodeAt(0);
    return code !== 0x22 && code >= 0x21 && code !== 0x7f;
  });

interface ParsedTag {
  readonly tag: Etag;
  readonly next: number;
}

const entityTag = (header: string, at: number): Option.Option<ParsedTag> => {
  const start = whitespace(header, at);
  const weak = header.startsWith("W/", start);
  const quote = weak ? start + 2 : start;
  if (header[quote] !== '"') return Option.none();
  const end = header.indexOf('"', quote + 1);
  if (end === -1) return Option.none();
  const value = header.slice(quote + 1, end);
  if (!validTagValue(value)) return Option.none();
  return Option.some({
    tag: weak ? { _tag: "Weak", value } : { _tag: "Strong", value },
    next: end + 1,
  });
};

const entityTagList = (
  header: string,
  index: number,
  tags: ReadonlyArray<Etag>,
): Option.Option<ReadonlyArray<Etag>> => {
  const parsed = entityTag(header, index);
  if (Option.isNone(parsed)) return Option.none();
  const nextTags = Array.append(tags, parsed.value.tag);
  const next = whitespace(header, parsed.value.next);
  if (next === header.length) return Option.some(nextTags);
  if (header[next] !== ",") return Option.none();
  const following = whitespace(header, next + 1);
  return following === header.length ? Option.none() : entityTagList(header, following, nextTags);
};

/** Parses an entity-tag list, preserving weak tags and rejecting bad grammar. */
export const entityTags = (header: string): Option.Option<ReadonlyArray<Etag>> => {
  const start = whitespace(header, 0);
  return start === header.length ? Option.none() : entityTagList(header, start, []);
};

export const ifMatch = (header: string): Option.Option<IfMatch> => {
  const trimmed = header.trim();
  if (trimmed === "*") return Option.some("*");
  return entityTags(header);
};

export const ifNoneMatch = (header: string, current: Etag): boolean => {
  if (header.trim() === "*") return true;
  return Option.match(entityTags(header), {
    onNone: () => false,
    onSome: (tags) => tags.some((tag) => tag.value === current.value),
  });
};

export const matches = (precondition: IfMatch, current: Etag): boolean =>
  precondition === "*" ||
  (Predicate.isTagged(current, "Strong") &&
    precondition.some((tag) => Predicate.isTagged(tag, "Strong") && tag.value === current.value));
