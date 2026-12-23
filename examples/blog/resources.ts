/**
 * The blog's resources: each one is defined once and everything else
 * (identifiers, payloads, documents, query parameters, endpoints) derives
 * from these definitions.
 *
 * The relationship graph exercises three of the four relationship kinds:
 *
 *   Article ──author───▶ Person   `one` — required, inline identifier
 *   Article ──tags─────▶ Tag      `many` — bounded, inline identifier array
 *   Article ──comments─▶ Comment  `paginated` — unbounded, reachable only via
 *                                  the related link (GET /articles/:id/comments)
 *   Comment ──author───▶ Person   `one`
 */
import * as Schema from "effect/Schema";
import { Relationship, Resource } from "@thomasfosterau/effect-jsonapi";
export const Person = Resource.make("people", {
  attributes: {
    firstName: Schema.NonEmptyString,
    lastName: Schema.NonEmptyString,
    twitter: Schema.optionalKey(Schema.String),
  },
});

export const Tag = Resource.make("tags", {
  attributes: {
    name: Schema.NonEmptyString,
    // A second attribute, so `?fields[tags]=name` has something to leave out.
    slug: Schema.NonEmptyString,
  },
});

export const Comment = Resource.make("comments", {
  attributes: {
    body: Schema.NonEmptyString,
  },
  relationships: {
    // A comment always has an author: required to-one.
    author: Relationship.one(() => Person, { writable: true }),
  },
});

export const Article = Resource.make("articles", {
  attributes: {
    title: Schema.NonEmptyString,
    body: Schema.String,
    // Wire form is an ISO-8601 string; decoded form is a `Date`.
    createdAt: Schema.DateFromString,
  },
  relationships: {
    // Required to-one: an article cannot exist without an author, so the
    // create payload must carry it. A to-one is read-only unless declared
    // `writable`; an app with sign-in would keep it read-only and set the
    // author from the session instead.
    author: Relationship.one(() => Person, { writable: true }),
    // Bounded to-many: tags are few, so they are inlined as identifiers and
    // can be brought into compound documents via `?include=tags`.
    tags: Relationship.many(() => Tag),
    // Unbounded to-many: comments are reachable only through the relationship's
    // `related` link — a paginated collection endpoint. They never appear
    // inline and can't be included.
    comments: Relationship.paginated(() => Comment),
  },
});

/** A copy of every article as one document, which takes a while to write. */
export const Export = Resource.make("exports", {
  attributes: {
    format: Schema.Literals(["json", "csv"]),
    // Written by the job, never by a client.
    content: Resource.readOnlyAttribute(Schema.String),
  },
});

/**
 * The work of writing an {@link Export}. `Resource.job` gives it `status`,
 * `createdAt` and `finishedAt`.
 */
export const ExportJob = Resource.job("export-jobs");

export type Person = typeof Person.Type;
export type Tag = typeof Tag.Type;
export type Comment = typeof Comment.Type;
export type Article = typeof Article.Type;
export type Export = typeof Export.Type;
export type ExportJob = typeof ExportJob.Type;
