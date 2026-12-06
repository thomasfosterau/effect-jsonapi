/**
 * Type-level tests for the viewer a capability hook receives: the viewer's
 * type comes from the `viewer` option alone, so a configuration that omits
 * it hands the hook `undefined`, and a hook that can't take `undefined` is
 * rejected.
 *
 * Type-checked by `test/typecheck.ts`; the `// rejects` annotations are the
 * assertions.
 */
import * as Effect from "effect/Effect";
import { Assemble, ResourceHandlers } from "@thomasfosterau/effect-jsonapi";

interface Admin {
  readonly admin: boolean;
}

const person = { type: "people", id: "1", attributes: {} };
const forAdmin = (_resource: Assemble.ResourceLike, viewer: Admin) => ({ canEdit: viewer.admin });
const forAnyone = (_resource: Assemble.ResourceLike, viewer?: Admin) => ({
  canEdit: viewer?.admin === true,
});

// ── Assemble ─────────────────────────────────────────────────────────

export const withViewer = Assemble.resource(person, {
  viewer: { admin: true },
  capabilities: forAdmin,
});
export const optionalViewer = Assemble.resource(person, { capabilities: forAnyone });
// rejects: no viewer is passed, so the hook is called with `undefined`
export const missingViewer = Assemble.resource(person, { capabilities: forAdmin });
export const relationshipViewer = Assemble.relationship({
  parent: person,
  key: "friends",
  capabilities: forAnyone,
});
const linkageInput = { parent: person, key: "friends", capabilities: forAdmin };
// rejects: no viewer is passed, so the hook is called with `undefined`
export const linkageNoViewer = Assemble.relationship(linkageInput);

// ── ResourceHandlers ─────────────────────────────────────────────────

declare const ops: ResourceHandlers.ReadOnlyOps<
  Record<string, never>,
  typeof person,
  string,
  never,
  never
>;
declare const listQuery: ResourceHandlers.ListQuery<Record<string, never>>;
const base = {
  ops,
  segment: "people",
  linkBase: Effect.succeed("https://example.test"),
  listQuery,
};
export const handlersWithViewer = ResourceHandlers.readOnly({
  ...base,
  viewer: Effect.succeed<Admin>({ admin: true }),
  capabilities: forAdmin,
});
export const handlersOptionalViewer = ResourceHandlers.readOnly({
  ...base,
  capabilities: forAnyone,
});
// rejects: no viewer is passed, so the hook is called with `undefined`
export const handlersMissingViewer = ResourceHandlers.readOnly({ ...base, capabilities: forAdmin });
