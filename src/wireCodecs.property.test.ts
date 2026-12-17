/**
 * Property tests for the wire codecs: the bracket filter dialect's escape
 * grammar and JSON pointers for `source.pointer`. Generated literals are drawn
 * from the characters the grammars treat specially — not from letters
 * alone — with a fixed seed so CI is deterministic.
 */
import { it } from "@effect/vitest";
import { expect } from "vite-plus/test";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Document from "./Document.js";
import * as Filter from "./Filter.js";
import * as Query from "./Query.js";
import * as Relationship from "./Relationship.js";
import { attribute, make as Resource } from "./Resource.js";

// A string drawn from the characters the wire grammars treat specially:
// the escape grammar's `,` and `\`, JSON Pointer's `~` and `/`, URL
// separators, and an astral character.
const Special = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isPattern(/^[a-zA-Z0-9_,.\\/~&=% \u005B\]\u{1F600}]*$/u),
);

const Person = Resource("people", { attributes: { name: Schema.String } });
const Article = Resource("articles", {
  attributes: { title: attribute(Schema.String, { filter: ["eq", "in"] }) },
  relationships: { author: Relationship.one(() => Person, { filter: true }) },
});

const codec = Query.Filter(Article);
type Ast = typeof codec.Type;
const decode = (record: Record<string, unknown>): Ast => Schema.decodeUnknownSync(codec)(record);
const encode = (ast: Ast): Record<string, string> => Schema.encodeSync(codec)(ast);

const options = { arbitrary: { runs: 300, seed: 42 } } as const;

it.prop(
  "bracket dialect: a scalar literal with escape-grammar characters round-trips",
  { value: Special },
  ({ value }) => {
    const node = Filter.eq("title", value);
    const wire = encode(node);
    expect(decode(wire)).toEqual(node);
    expect(encode(decode(wire))).toEqual(wire);
  },
  options,
);

it.prop(
  "bracket dialect: a list's literals round-trip, escapes included",
  { values: Schema.NonEmptyArray(Special) },
  ({ values }) => {
    // The wire form canonicalises member order, so the property is that the
    // decoded form re-encodes to the same wire and decodes to itself.
    const wire = encode(Filter.isIn("title", values));
    const once = decode(wire);
    expect(encode(once)).toEqual(wire);
    expect(decode(encode(once))).toEqual(once);
  },
  options,
);

it.prop(
  "JSON pointer: parsePointer(pointer.*(name)) returns the member, whatever the name",
  { name: Special },
  ({ name }) => {
    expect(Document.parsePointer(Document.pointer.attribute(name))).toEqual(
      Option.some({ _tag: "attribute", name }),
    );
    expect(Document.parsePointer(Document.pointer.relationship(name))).toEqual(
      Option.some({ _tag: "relationship", name }),
    );
    expect(Document.parsePointer(Document.pointer.attribute(name, { index: 2 }))).toEqual(
      Option.some({ _tag: "attribute", name, index: 2 }),
    );
  },
  options,
);
