/**
 * The blog's domain errors: each declaration produces a tagged error class
 * whose wire encoding is a spec-compliant JSON:API error document with the
 * declared HTTP status.
 */
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { ApiError } from "@thomasfosterau/effect-jsonapi";
export class ArticleNotFound extends ApiError.make<ArticleNotFound>()("ArticleNotFound", {
  status: 404,
  code: "not_found",
  title: "Resource not found",
  fields: { id: Schema.String },
  detail: (entry) => `Article ${entry.id} not found`,
}) {}

/**
 * A write naming a person the store does not hold. `pointer`, when set, is the
 * JSON pointer to the offending linkage in the request document (e.g. inside
 * `atomic:operations`) and becomes the error's `source.pointer`.
 */
export class PersonNotFound extends ApiError.make<PersonNotFound>()("PersonNotFound", {
  status: 404,
  code: "person_not_found",
  title: "Person not found",
  fields: { id: Schema.String, pointer: Schema.optionalKey(Schema.String) },
  detail: (entry) => `Person ${entry.id} not found`,
  source: (entry) => Option.map(Option.fromUndefinedOr(entry.pointer), (pointer) => ({ pointer })),
}) {}

/** A write naming a comment the store does not hold; `pointer` as on {@link PersonNotFound}. */
export class CommentNotFound extends ApiError.make<CommentNotFound>()("CommentNotFound", {
  status: 404,
  code: "comment_not_found",
  title: "Comment not found",
  fields: { id: Schema.String, pointer: Schema.optionalKey(Schema.String) },
  detail: (entry) => `Comment ${entry.id} not found`,
  source: (entry) => Option.map(Option.fromUndefinedOr(entry.pointer), (pointer) => ({ pointer })),
}) {}

/** A write naming a tag the store does not hold; `pointer` as on {@link PersonNotFound}. */
export class TagNotFound extends ApiError.make<TagNotFound>()("TagNotFound", {
  status: 404,
  code: "tag_not_found",
  title: "Tag not found",
  fields: { id: Schema.String, pointer: Schema.optionalKey(Schema.String) },
  detail: (entry) => `Tag ${entry.id} not found`,
  source: (entry) => Option.map(Option.fromUndefinedOr(entry.pointer), (pointer) => ({ pointer })),
}) {}

export class TitleTaken extends ApiError.make<TitleTaken>()("TitleTaken", {
  status: 409,
  code: "title_taken",
  title: "Title already taken",
  fields: { title: Schema.String },
  detail: (entry) => `An article titled "${entry.title}" already exists`,
}) {}

export class ExportNotFound extends ApiError.make<ExportNotFound>()("ExportNotFound", {
  status: 404,
  code: "export_not_found",
  title: "Export not found",
  fields: { id: Schema.String },
  detail: (entry) => `Export ${entry.id} not found`,
}) {}

export class ExportJobNotFound extends ApiError.make<ExportJobNotFound>()("ExportJobNotFound", {
  status: 404,
  code: "export_job_not_found",
  title: "Export job not found",
  fields: { id: Schema.String },
  detail: (entry) => `Export job ${entry.id} not found`,
}) {}
