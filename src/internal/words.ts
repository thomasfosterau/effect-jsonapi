/**
 * The English the generated OpenAPI document is written in: the model name and
 * the operation text a resource type gives (`people` → `Person`, "a person").
 *
 * @internal
 */
import * as Array from "effect/Array";
import * as Option from "effect/Option";
import * as Record from "effect/Record";

// Plurals the suffix rules below would get wrong.
const IRREGULAR: Record.ReadonlyRecord<string, string> = {
  aliases: "alias",
  analyses: "analysis",
  axes: "axis",
  bases: "base",
  biases: "bias",
  buses: "bus",
  caches: "cache",
  campuses: "campus",
  canvases: "canvas",
  children: "child",
  cookies: "cookie",
  crises: "crisis",
  criteria: "criterion",
  data: "data",
  feet: "foot",
  gases: "gas",
  geese: "goose",
  halves: "half",
  headaches: "headache",
  hypotheses: "hypothesis",
  indices: "index",
  knives: "knife",
  leaves: "leaf",
  lenses: "lens",
  lives: "life",
  matrices: "matrix",
  men: "man",
  mice: "mouse",
  movies: "movie",
  news: "news",
  people: "person",
  phenomena: "phenomenon",
  series: "series",
  shelves: "shelf",
  species: "species",
  statuses: "status",
  teeth: "tooth",
  ties: "tie",
  vertices: "vertex",
  viruses: "virus",
  wolves: "wolf",
  women: "woman",
};

// The first suffix a word ends with decides it.
const SUFFIXES: ReadonlyArray<readonly [RegExp, string]> = [
  [/(ss|us|is)$/, "$1"],
  [/([^aeiou])ies$/, "$1y"],
  [/(ss|sh|ch|x|zz)es$/, "$1"],
  [/s$/, ""],
];

const singularWord = (word: string): string =>
  Option.getOrElse(Record.get(IRREGULAR, word), () =>
    Option.match(
      Array.findFirst(SUFFIXES, ([suffix]) => suffix.test(word)),
      { onNone: () => word, onSome: ([suffix, end]) => word.replace(suffix, end) },
    ),
  );

/**
 * The lower-case words of a member name: `orderItems`, `order-items` and
 * `order_items` are all `["order", "items"]`. An acronym is one word.
 *
 * @internal
 */
export const words = (name: string): ReadonlyArray<string> =>
  name
    .replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, "$1 $2")
    .replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, "$1 $2")
    .split(/[\s_-]+/u)
    .filter((word) => word !== "")
    .map((word) => word.toLowerCase());

// The words of a resource type with the last one, the noun, singular.
const singularWords = (type: string): ReadonlyArray<string> => {
  const all = words(type);
  return all.map((word, index) => (index === all.length - 1 ? singularWord(word) : word));
};

/**
 * A resource type as one thing in a sentence: `orderItems` → "order item".
 *
 * @internal
 */
export const singular = (type: string): string => singularWords(type).join(" ");

/**
 * A member name as words in a sentence: `orderItems` → "order items".
 *
 * @internal
 */
export const spaced = (name: string): string => words(name).join(" ");

/**
 * A noun phrase with its indefinite article: "an article", "a user".
 *
 * @internal
 */
export const indefinite = (phrase: string): string =>
  `${/^(?:[aeio]|hour|heir|hono|u(?!ni|se|sa|r[aio]|ti))/.test(phrase) ? "an" : "a"} ${phrase}`;

/**
 * A sentence's first letter in upper case.
 *
 * @internal
 */
export const sentence = (text: string): string => text.slice(0, 1).toUpperCase() + text.slice(1);

/**
 * The OpenAPI component name a resource type gives: its singular in
 * PascalCase, without the characters a component key can't hold. None when
 * no character is left.
 *
 * @internal
 */
export const componentName = (type: string): Option.Option<string> =>
  Option.liftPredicate(
    singularWords(type)
      .map((word) => sentence(word.replace(/[^a-z0-9]/g, "")))
      .join(""),
    (name) => name !== "",
  );
