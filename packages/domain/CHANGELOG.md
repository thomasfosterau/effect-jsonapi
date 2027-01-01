# @thomasfosterau/effect-jsonapi-domain

## 0.2.0

### Minor Changes

- a307e2b: Send a resource's writes through an Alchemy Domain aggregate's client: `Commands.service` takes the aggregate as `client`, so the views and policies of a model hosted by effect-domain's `DomainPlatform` run and commit with each write. Kernel failures are now matched by tag and fields, so effect-domain's `DomainErrors` map to the same JSON:API errors, and `rejection` no longer receives them in its type.

### Patch Changes

- 0f7d4b2: Serve each resource through `Read.run`, so a read's own filter and the current tenant narrow every query. The catalog called the read's implementation directly, which skipped both. A tenant-scoped type is now served only within `Tenancy.CurrentTenant`: without one the request dies with `CrossTenantAccess`.
- 7532752: Accept effect-domain 0.3 as well as 0.2.
- Updated dependencies [9ac58c2]
  - @thomasfosterau/effect-jsonapi@0.38.1

## 0.1.2

### Patch Changes

- 21f1390: Bundlers now drop the parts of the library an app doesn't use. Importing one module from the root entry kept all of it, and all it reached, so a browser that used the client also shipped the server's middleware. `dist/` has one file per module, and the calls each makes while loading are marked pure.
- Updated dependencies [0fd34a3]
- Updated dependencies [0fd34a3]
- Updated dependencies [21f1390]
  - @thomasfosterau/effect-jsonapi@0.38.0

## 0.1.1

### Patch Changes

- 54bf753: Accept `@thomasfosterau/effect-ext` 0.14 to 0.17, so an app on a current effect-ext installs one copy. Behaviour is unchanged.
- 350fc3c: Spell out the one-letter parameter names in the declarations and doc comments, so an editor shows what each argument is. Behaviour is unchanged.
- Updated dependencies [54bf753]
- Updated dependencies [37c863a]
- Updated dependencies [350fc3c]
  - @thomasfosterau/effect-jsonapi@0.37.0

## 0.1.0

### Minor Changes

- 32af0b3: First release: resources derived from `@thomasfosterau/effect-domain` types, reads behind collections, and commands behind writes and atomic requests.

### Patch Changes

- Updated dependencies [4214100]
- Updated dependencies [010da5a]
  - @thomasfosterau/effect-jsonapi@0.36.0
