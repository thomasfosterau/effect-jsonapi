/**
 * The JSON:API operation an endpoint constructor built, as an endpoint
 * annotation `ResourceService.layer` dispatches on, so a renamed or re-pathed
 * endpoint is still served by the operation it implements.
 *
 * @internal
 */
import * as Context from "effect/Context";

/** @internal */
export type Kind =
  | { readonly _tag: "get" | "update" | "delete"; readonly type: string }
  | {
      readonly _tag: "list";
      readonly type: string;
      /** The listed resource; absent when annotated by hand. */
      readonly resource?: import("../Resource.js").Any;
    }
  | {
      readonly _tag: "create";
      readonly type: string;
      /**
       * The `clientId` policy the default payload follows; absent when the
       * endpoint's `payload` is overridden, whose policy is its own.
       */
      readonly clientId?: false | "optional" | "required";
    }
  | {
      readonly _tag:
        | "related"
        | "relationship"
        | "updateRelationship"
        | "addRelationship"
        | "removeRelationship";
      readonly type: string;
      readonly relationship: string;
    };

/** @internal */
export class Operation extends Context.Service<Operation, Kind>()("effect-jsonapi/Operation") {}

/**
 * The atomic operation a write endpoint corresponds to, as an endpoint
 * annotation `Group.operations` reads. Absent on an endpoint built with
 * `atomic: false`.
 *
 * @internal
 */
export type AtomicKind =
  | {
      readonly op: "add";
      readonly resource: import("../Resource.js").Any;
      readonly clientId: false | "optional" | "required";
    }
  | { readonly op: "update" | "remove"; readonly resource: import("../Resource.js").Any }
  | {
      readonly op: "update" | "add" | "remove";
      readonly resource: import("../Resource.js").Any;
      readonly relationship: string;
    };

/** @internal */
export class AtomicOperation extends Context.Service<
  AtomicOperation,
  AtomicKind & {
    /** The errors the endpoint declares, as its `error` option gave them. */
    readonly errors: ReadonlyArray<import("effect/Schema").Top>;
  }
>()("effect-jsonapi/AtomicOperation") {}
