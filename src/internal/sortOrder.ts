/**
 * The sort profile's value order (S-ORD-1…4, F-ORD-2): code-point order for
 * strings, which JavaScript's `<` on strings — UTF-16 code units — is not.
 */
import * as Array from "effect/Array";
import * as Option from "effect/Option";
import type * as Ordering from "effect/Ordering";

const codePoints = (text: string): ReadonlyArray<number> =>
  Array.map(Array.fromIterable(text), (char) => char.codePointAt(0) ?? 0);

/**
 * Code-point order (F-ORD-2): compares two strings by their Unicode code
 * points, not by UTF-16 code units, so characters outside the BMP order
 * after every BMP character instead of between `\uD800`–`\uDFFF`.
 */
export const compareCodePoints = (left: string, right: string): Ordering.Ordering => {
  const firstCodePointsValue = codePoints(left);
  const secondCodePointsValue = codePoints(right);
  const difference = Option.getOrElse(
    Array.findFirst(
      Array.zipWith(
        firstCodePointsValue,
        secondCodePointsValue,
        (xValue, yValue) => xValue - yValue,
      ),
      (difference) => difference !== 0,
    ),
    () => firstCodePointsValue.length - secondCodePointsValue.length,
  );
  return difference < 0 ? -1 : difference > 0 ? 1 : 0;
};
