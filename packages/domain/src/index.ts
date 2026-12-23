/**
 * Serve effect-domain entities as JSON:API.
 *
 * @since 0.1.0
 */

/**
 * Resources and families derived from an ontology's types.
 *
 * @since 0.1.0
 */
export * as Encoding from "./Encoding.js";

/**
 * filter[...], sort and page as the read's `Query`.
 *
 * @since 0.1.0
 */
export * as Filter from "./Filter.js";

/**
 * `ResourceService` services answered by declared reads.
 *
 * @since 0.1.0
 */
export * as Service from "./Service.js";

/**
 * Create, update and delete as commands on the type's aggregate.
 *
 * @since 0.1.0
 */
export * as Commands from "./Commands.js";

/**
 * Locale negotiation: `Accept-Language` on reads, `Content-Language` on writes.
 *
 * @since 0.1.0
 */
export * as Locale from "./Locale.js";
