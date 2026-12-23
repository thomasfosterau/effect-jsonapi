# Extensions

[JSON:API extensions](https://jsonapi.org/format/1.1/#extensions) add members and query parameters to the format under a namespace, and a request asks for one in the `ext` media type parameter. `Extension.make` declares yours; the [atomic operations extension](endpoints.md#atomic-operations) is built in as `Atomic`.

```ts
import { Schema } from "effect";
import { HttpApi } from "effect/http-api";
import {
  Client,
  Document,
  Endpoint,
  Extension,
  Group,
  Query,
  Resource,
} from "@thomasfosterau/effect-jsonapi";

const Versioning = Extension.make({
  uri: "https://example.com/ext/version",
  namespace: "version",
  members: {
    resource: { id: Schema.String }, //  "version:id" on resource objects
    document: { latest: Schema.String }, //  "version:latest" at the top level
  },
  query: { at: Schema.String }, //  ?version:at=
});

const Article = Resource.make("articles", {
  attributes: { title: Schema.String },
  extensions: [Versioning],
});

const Api = HttpApi.make("blog").add(
  Group.make(
    Article,
    Endpoint.get(Article),
    Endpoint.update(Article),
    Endpoint.list(Article, {
      success: (derived) => Document.extend(derived, { extensions: [Versioning] }),
      query: (derived) => Query.extend(derived, Versioning.query),
    }),
  ),
);
```

Name fields without the namespace. Decoded values keep the wire name (`article["version:id"]`), and every member is optional, because a request or response the extension isn't applied to carries none. A declaration the specification doesn't allow throws where you make it: a namespace that isn't alphanumeric, an illegal member name, a query parameter not made only of a-z.

## Where the members go

| Level | Declared with | Carried by |
| --- | --- | --- |
| `resource` | `Resource.make`'s `extensions` | The resource object wherever it appears, `createPayload`, `updatePayload`, and the atomic `add` and `update` operations |
| `relationship` | the same | Every relationship object of the resource, in responses, creates and updates |
| `document` | `Document.extend(derived, { extensions })` | The top level of that endpoint's success document |
| `query` | `Query.extend(derived, extension.query)` | That endpoint's query |

`Resource.extend` inherits its base's extensions. Links objects, resource identifiers, error documents, and relationship objects inside atomic operations carry no extension members.

A resource that needs an [explicit interface](resources.md#mutually-recursive-resources) names its extensions in the `Meta` parameter: `Resource.WithExtensions<typeof Document.AnyMeta, readonly [typeof Versioning]>`.

## Negotiation

An endpoint supports an extension when its schemas carry the extension's members or parameters. There is nothing to list on `Middleware.layerWith`. For such an endpoint, `Middleware.layer`:

- accepts the extension's URI in `ext`, and answers 415 or 406 for one the endpoint doesn't support;
- sends the extension's members only when `Accept` asks for it, and then names it in the response's `Content-Type`. A handler can always return them: they are removed for every other request;
- answers 400, naming each one, to a request body with the extension's members whose `Content-Type` doesn't name it, and to a query parameter that neither `Content-Type` nor `Accept` names.

What the members mean is yours to implement. Your handler reads `payload.data["version:id"]` and decides; `ResourceService.layer` doesn't pass them to the service.

## The client

A client from `Client.make` names the extensions of the endpoint it calls, so the members are there without an option:

```ts
const client = yield * Client.make(Api, { baseUrl });
const { data } = yield * client.articles.get({ params: { id }, query: {} });
data["version:id"]; // string | undefined
```

It also accepts the plain document, at a lower weight, so a redirect to an endpoint without the extension still answers. For requests you build yourself, `Client.mediaType`, `Client.jsonApiHeadersWith` and `Client.transformWith` take an extension wherever they take a URI: `Client.mediaType({ extensions: [Versioning] })`.

[MCP tools](mcp.md) name their endpoint's extensions the same way.

## Conformance

The [conformance kit](conformance.md) checks that an endpoint applies and names the extensions it declares, leaves their members out otherwise, and refuses an extension it doesn't support.
