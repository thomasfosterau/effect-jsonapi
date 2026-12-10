/**
 * Type-level tests for `Document.Wire` on `Option` members: an
 * `OptionFromNullOr` attribute decodes to `Option<A>`, and the wire form a
 * client sees must keep that `Option` rather than map over its methods.
 *
 * This file is type-checked by `test/typecheck.ts`; the `// rejects`
 * annotations are the assertions.
 */
import * as Option from "effect/Option";
import type { Document } from "@thomasfosterau/effect-jsonapi";

interface Attributes {
  readonly title: Option.Option<string>;
  readonly homepage: Option.Option<URL>;
  readonly tags: ReadonlyArray<Option.Option<string>>;
}

declare const wire: Document.Wire<Attributes>;

// `Option` survives, so its combinators apply to the wire value.
export const title: string = Option.getOrElse(wire.title, () => "Untitled");

// A `URL` inside an `Option` still becomes its wire string.
export const homepage: Option.Option<string> = wire.homepage;

export const tags: ReadonlyArray<Option.Option<string>> = wire.tags;

// rejects: the wire `Option` is not its bare value
export const bare: string = wire.title;
