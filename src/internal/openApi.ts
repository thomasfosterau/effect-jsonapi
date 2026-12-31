/**
 * What an endpoint says about itself in a generated OpenAPI document: its
 * operation text, and the values its query parameters admit, which
 * `OpenApi.fromApi` can't read off a codec that takes a comma-separated string.
 *
 * @internal
 */
import * as Array from "effect/Array";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import type * as SchemaAST from "effect/SchemaAST";
import { OpenApi } from "effect/http-api";
import type { HttpApiEndpoint } from "effect/http-api";
import type { OpenApiOptions } from "../Endpoint.js";
import { definedMember } from "./members.js";
import {
  countParameter,
  fieldsetType,
  fieldsetValues,
  filterVocabulary,
  includeValues,
  sortValues,
} from "./vocabulary.js";

// The members of a parameter object `OpenAPISpecParameter` leaves out.
interface Parameter extends OpenApi.OpenAPISpecParameter {
  readonly style?: "form" | "deepObject";
  readonly explode?: boolean;
}

// A parameter that takes a comma-separated list of `values`.
const listOf = (
  parameter: Parameter,
  values: ReadonlyArray<string>,
  description: string,
): Parameter => ({
  ...parameter,
  description,
  style: "form",
  explode: false,
  schema: { type: "array", items: { type: "string", enum: values } },
});

// What each operator of the filter grammar asks of a field.
const OPERATORS: Record.ReadonlyRecord<string, string> = {
  eq: "equals the value",
  ne: "doesn't equal the value",
  lt: "is less than the value",
  lte: "is less than or equal to the value",
  gt: "is greater than the value",
  gte: "is greater than or equal to the value",
  in: "is one of the comma-separated values",
  nin: "is none of the comma-separated values",
  isnull: "is null (`true`) or isn't (`false`)",
  contains: "contains the text",
  startsWith: "starts with the text",
  endsWith: "ends with the text",
};

const condition = (field: string, operator: string): string =>
  Option.match(Record.get(OPERATORS, operator), {
    onNone: () => `Applies the \`${operator}\` operator to \`${field}\`.`,
    onSome: (test) => `Matches where \`${field}\` ${test}.`,
  });

const filterParameter = (name: string, description: string, type: string): Parameter => ({
  name,
  in: "query",
  required: false,
  description,
  schema: { type },
});

const GROUP_FORM =
  "Combines conditions with `AND`, `OR` and `NOT`. Declare a group as " +
  "`filter[<group>][group][conjunction]=OR`, and each condition under an id of its own: " +
  "`filter[<id>][condition][path]=<field>`, `[operator]`, `[value]` and `[memberOf]=<group>`.";

// The filter grammar's parameters: `filter[field]` and `filter[field][op]`
// for each condition a field admits, then the open-ended group form.
const filterParameters = (
  operators: Record.ReadonlyRecord<string, ReadonlyArray<string>>,
): ReadonlyArray<Parameter> => [
  ...Array.flatMap(Record.toEntries(operators), ([field, names]) => [
    ...(names.includes("eq") || names.includes("in")
      ? [
          filterParameter(
            `filter[${field}]`,
            names.includes("in")
              ? `Matches where \`${field}\` is the value, or one of the comma-separated values.`
              : condition(field, "eq"),
            "string",
          ),
        ]
      : []),
    ...names.map((operator) =>
      filterParameter(
        `filter[${field}][${operator}]`,
        condition(field, operator),
        operator === "isnull" ? "boolean" : "string",
      ),
    ),
  ]),
  {
    name: "filter",
    in: "query",
    required: false,
    description: GROUP_FORM,
    style: "deepObject",
    explode: true,
    schema: { type: "object", additionalProperties: true },
  },
];

const describedFilter = (parameter: Parameter, query: SchemaAST.AST): ReadonlyArray<Parameter> =>
  Option.match(filterVocabulary(query), {
    onNone: () => [parameter],
    onSome: ({ operators, values }) =>
      operators === undefined
        ? [
            {
              ...parameter,
              description: `Filters on ${values.map((field) => `\`${field}\``).join(", ")}, in this API's own filter syntax.`,
            },
          ]
        : filterParameters(operators),
  });

const describedParameter = (
  parameter: Parameter,
  query: SchemaAST.AST,
): ReadonlyArray<Parameter> => {
  if (parameter.in !== "query") return [parameter];
  if (parameter.name === "filter") return describedFilter(parameter, query);
  const listed = (values: Option.Option<ReadonlyArray<string>>, description: string) =>
    Option.match(values, {
      onNone: () => [parameter],
      onSome: (admitted) => [listOf(parameter, admitted, description)],
    });
  if (parameter.name === "include") {
    return listed(
      includeValues(query),
      "The related resources to return in `included`, as comma-separated relationship paths.",
    );
  }
  if (parameter.name === "sort") {
    return listed(
      Option.map(
        sortValues(query),
        Array.flatMap((field) => [field, `-${field}`]),
      ),
      "The fields to sort by, most significant first. A `-` prefix sorts that field descending.",
    );
  }
  const counts = Option.filter(countParameter(query), ({ name }) => name === parameter.name);
  if (Option.isSome(counts)) {
    return listed(
      Option.some(counts.value.values),
      "The to-many relationships to count, each count written to the relationship's `meta`.",
    );
  }
  return Option.match(fieldsetType(parameter.name), {
    onNone: () => [parameter],
    onSome: (type) =>
      listed(
        fieldsetValues(query, type),
        `The fields to return for resources of type \`${type}\`; the others are left out.`,
      ),
  });
};

// A status several errors answer with repeats the shared `ErrorDocument` once
// for each of them.
const distinctSchemas = <M extends OpenApi.OpenApiSpecMediaType>(media: M): M => {
  const { anyOf } = media.schema;
  if (!Array.isArray(anyOf)) return media;
  const distinct = Array.dedupeWith(anyOf, Equal.equals);
  return distinct.length === anyOf.length
    ? media
    : {
        ...media,
        schema:
          distinct.length === 1 && Predicate.isObject(distinct[0])
            ? { ...distinct[0] }
            : { ...media.schema, anyOf: distinct },
      };
};

function describeOperation(
  query: Option.Option<SchemaAST.AST>,
): (typeof OpenApi.Transform)["Service"];
// Erased: `fromApi` hands an endpoint's transform the operation it built.
function describeOperation(query: Option.Option<SchemaAST.AST>): (operation: never) => object {
  return (operation: OpenApi.OpenAPISpecOperation): OpenApi.OpenAPISpecOperation => ({
    ...operation,
    parameters: Option.match(query, {
      onNone: () => operation.parameters,
      onSome: (ast) =>
        Array.flatMap(operation.parameters, (parameter) => describedParameter(parameter, ast)),
    }),
    responses: Record.map(operation.responses, (response) =>
      response.content === undefined
        ? response
        : { ...response, content: Record.map(response.content, distinctSchemas) },
    ),
  });
}

/**
 * Annotates an endpoint with its OpenAPI operation: `options` over the
 * `summary` its operation derives, and the values its query admits.
 *
 * @internal
 */
export const documented = (
  endpoint: HttpApiEndpoint.Top,
  summary: string,
  options: OpenApiOptions = {},
): HttpApiEndpoint.Top =>
  endpoint
    .annotateMerge(
      OpenApi.annotations({
        summary: options.summary ?? summary,
        ...definedMember("description", options.description),
        ...definedMember("deprecated", options.deprecated),
      }),
    )
    .annotate(
      OpenApi.Transform,
      describeOperation(Option.map(Option.fromUndefinedOr(endpoint.query), ({ ast }) => ast)),
    );
