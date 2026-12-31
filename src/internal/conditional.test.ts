import { describe, expect, it } from "vite-plus/test";
import * as Array from "effect/Array";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Resource from "../Resource.js";
import * as Conditional from "./conditional.js";
import * as Version from "./version.js";

describe("conditional request entity tags", () => {
  it("parses strong and weak lists, including commas inside opaque tags", () => {
    expect(Conditional.entityTags('"one", W/"two,three"')).toEqual(
      Option.some([
        { _tag: "Strong", value: "one" },
        { _tag: "Weak", value: "two,three" },
      ]),
    );
  });

  it("rejects malformed lists and trailing commas", () => {
    Array.forEach(["", '"one",', 'W"one"', '"one" "two"', '"unterminated'], (header) => {
      expect(Option.isNone(Conditional.entityTags(header))).toBe(true);
    });
  });

  it("uses weak comparison for If-None-Match and strong comparison for If-Match", () => {
    const weak = { _tag: "Weak", value: "one" } as const;
    const strong = { _tag: "Strong", value: "one" } as const;
    expect(Conditional.ifNoneMatch('"one"', weak)).toBe(true);
    expect(Conditional.ifNoneMatch('W/"one"', strong)).toBe(true);
    expect(Conditional.matches([{ _tag: "Weak", value: "one" }], strong)).toBe(false);
    expect(Conditional.matches([strong], strong)).toBe(true);
    expect(Conditional.matches("*", weak)).toBe(true);
  });
});

describe("resource versions", () => {
  it("derives strong validators from attribute, meta and function declarations", () => {
    const Attribute = Resource.make("attributes", {
      attributes: { rev: Schema.String },
      version: { attribute: "rev" },
    });
    const Meta = Resource.make("meta", {
      attributes: { title: Schema.String },
      meta: Schema.Struct({ rev: Schema.String }),
      version: { meta: "rev" },
    });
    const Function = Resource.make("functions", {
      attributes: { rev: Schema.String },
      version: (value) => `v:${value.attributes.rev}`,
    });

    expect(
      Version.fromValue(
        Attribute,
        Attribute.make({
          id: Attribute.Id.make("1"),
          attributes: { rev: "a b" },
        }),
      ),
    ).toEqual(Option.some({ _tag: "Strong", value: "a%20b" }));
    expect(
      Version.fromValue(
        Meta,
        Meta.make({
          id: Meta.Id.make("1"),
          attributes: { title: "t" },
          meta: { rev: "2" },
        }),
      ),
    ).toEqual(Option.some({ _tag: "Strong", value: "2" }));
    expect(
      Version.fromValue(
        Function,
        Function.make({
          id: Function.Id.make("1"),
          attributes: { rev: "3" },
        }),
      ),
    ).toEqual(Option.some({ _tag: "Strong", value: "v%3A3" }));
  });

  it("retains a version through extend and annotate", () => {
    const Base = Resource.make("base", {
      attributes: { rev: Schema.String },
      version: { attribute: "rev" },
    });
    const Extended = Resource.extend(Base, "extended", {
      attributes: { otherRev: Schema.String },
      version: { attribute: "otherRev" },
    });
    const Annotated = Resource.annotate(Base, { title: "Base" });
    const value = {
      type: "extended",
      id: "1",
      attributes: { rev: "7", otherRev: "8" },
    };
    expect(Version.fromWire(Extended, value)).toEqual(Option.some({ _tag: "Strong", value: "8" }));
    expect(
      Version.fromWire(Annotated, { type: "base", id: "1", attributes: { rev: "7" } }),
    ).toEqual(Option.some({ _tag: "Strong", value: "7" }));
  });
});
