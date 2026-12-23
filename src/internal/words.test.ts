import { describe, expect, it } from "vite-plus/test";
import * as Option from "effect/Option";
import { componentName, indefinite, singular, spaced } from "./words.js";

describe("componentName", () => {
  it.each([
    ["articles", "Article"],
    ["people", "Person"],
    ["categories", "Category"],
    ["orderItems", "OrderItem"],
    ["order-items", "OrderItem"],
    ["order_items", "OrderItem"],
    ["addresses", "Address"],
    ["statuses", "Status"],
    ["boxes", "Box"],
    ["movies", "Movie"],
    ["databases", "Database"],
    ["houses", "House"],
    ["series", "Series"],
    ["status", "Status"],
    ["analysis", "Analysis"],
    ["HTTPLogs", "HttpLog"],
    ["news", "News"],
    // Only the last word is the noun.
    ["salesOrders", "SalesOrder"],
    ["2faCodes", "2faCode"],
  ])("%s → %s", (type, name) => {
    expect(componentName(type)).toEqual(Option.some(name));
  });

  it("is none when no character fits a component key", () => {
    expect(componentName("記事")).toEqual(Option.none());
  });
});

it("reads a type as words", () => {
  expect(singular("orderItems")).toBe("order item");
  expect(spaced("lineItems")).toBe("line items");
});

it.each([
  ["article", "an article"],
  ["person", "a person"],
  ["user", "a user"],
  ["unit", "a unit"],
  ["update", "an update"],
  ["order item", "an order item"],
  ["hour", "an hour"],
])("%s takes its article", (phrase, expected) => {
  expect(indefinite(phrase)).toBe(expected);
});
