/**
 * The OpenAPI document of each example: valid OpenAPI 3.1, and pinned whole,
 * so a change to what a consumer's document says shows up in review. Update
 * the pins with `vp test run test/openapi.test.ts -u`.
 */
import { Validator } from "@seriousme/openapi-schema-validator";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import { OpenApi } from "effect/http-api";
import { describe, expect, it } from "vite-plus/test";
import { Api as Blog } from "../examples/blog/api.js";
import { Api as GitHub } from "../examples/github/api.js";
import { Api as Northwind } from "../examples/northwind/api.js";

const documents = {
  blog: OpenApi.fromApi(Blog),
  github: OpenApi.fromApi(GitHub),
  northwind: OpenApi.fromApi(Northwind),
};

const encodeJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown, { space: 2 }));

describe.each(Record.toEntries(documents))(
  "the %s example's OpenAPI document",
  (name, document) => {
    it("is valid OpenAPI 3.1", async () => {
      const validator = new Validator();
      expect(await validator.validate({ ...document })).toEqual({ valid: true });
      expect(validator.version).toBe("3.1");
    });

    it("matches its pin", async () => {
      await expect(`${encodeJson(document)}\n`).toMatchFileSnapshot(`openapi/${name}.json`);
    });

    it("names every document and payload once", () => {
      // A second AST under one name is a second component, `Article_1`.
      expect(Record.keys(document.components.schemas).filter((key) => /_\d+$/.test(key))).toEqual(
        [],
      );
    });
  },
);
