# Publishing

Releases use [Changesets](https://github.com/changesets/changesets) and npm [trusted publishing](https://docs.npmjs.com/trusted-publishers) (OIDC); there is no `NPM_TOKEN`.

## Flow

1. Add a changeset with your change (`vp exec changeset`). Pre-1.0: `minor` for a breaking change, `patch` otherwise, never `major`.
2. On `trunk`, [release.yml](../.github/workflows/release.yml) opens or updates the "chore: version packages" PR and assigns it to the owner.
3. Merging that PR publishes, in two jobs:
   - **Build** (`contents: read` only): skips the rest when npm already has the version (`vp pm view`). Otherwise it runs `vp run release:pack`, which builds and packs the tarball into `pack/`, and uploads it as an artifact. Packing is what rewrites `catalog:peers` into the published peer range.
   - **Publish** (the protected `release` environment, `id-token: write`): installs nothing from the workspace. It runs `vp pm publish pack/*.tgz --access public --no-git-checks -- --ignore-scripts` under npm trusted publishing, then creates the `<name>@<version>` tag and GitHub release with that version's `CHANGELOG.md` section. A failed publish stops before tagging.

   Each step decides from its own state — npm for publishing, the tag for releasing — so re-running the workflow (or the next push to `trunk`) completes a release whose publish succeeded but whose tag step failed; no manual `gh release create` is needed.

   The build runs every build-time dependency as code, so it never holds the npm credential. There is no publish script, and the release path calls neither `npm` nor `pnpm` directly.

`vp run release:dry-run` builds and shows what would be published, without publishing or tagging.

## One-time setup

1. **Settings → Actions → General**: allow GitHub Actions to create and approve pull requests.
2. **npm → package → Settings → Trusted Publisher**: GitHub Actions, repository `thomasfosterau/effect-jsonapi`, workflow `release.yml`, environment `release`. Remove classic tokens.
3. **Settings → Environments → `release`**: deployments from `trunk` only, with the owner as a required reviewer. Merging the version PR is not approval enough on its own: any write-scoped token can open, pass and merge a pull request.
4. **`trunk` ruleset**: require pull requests and the `ci (node lts)` / `ci (node latest)` checks.
5. **Settings → Code security**: private vulnerability reporting, and secret scanning with push protection.

A trusted publisher can only be attached to a package that exists. To publish a version by hand (a first publish), from a clean `trunk` as the owner: `vp install --frozen-lockfile`, `vp run release:dry-run`, `vp run release:pack`, `vp pm publish pack/*.tgz --access public`, then `gh release create <name>@<version>`.

Provenance is attached only once the repository is public; forcing it from a private repository makes npm reject the publish.
