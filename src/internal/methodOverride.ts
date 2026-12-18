/**
 * The `X-HTTP-Method-Override` header, shared by the client that sends it
 * (`Client`'s `methodOverride` option) and the middleware that honours it
 * (`Middleware.layerMethodOverride`), so the two cannot disagree on its name.
 *
 * @internal
 */
export const HEADER = "x-http-method-override";
