# Publishing

Releases use [Changesets](https://github.com/changesets/changesets) and npm [trusted publishing](https://docs.npmjs.com/trusted-publishers) (OIDC); there is no `NPM_TOKEN`.

## Flow

1. Add a changeset with your change (`vp exec changeset`). Pre-1.0: `minor` for a breaking change, `patch` otherwise, never `major`.
2. On `trunk`, [release.yml](../.github/workflows/release.yml) opens or updates the "chore: version packages" PR and assigns it to the owner.
3. Merging that PR runs three isolated jobs:
   - **Build** (`contents: read`, no `id-token`) installs with `--ignore-scripts` and no cache, runs the existing build/dist checks, and uses `changesets/action/pack` to emit tarballs plus `publish-plan.json` with SHA-256 integrity metadata. It publishes nothing unless the commit is the merge of the `chore: version packages` PR.
   - **Publish** (the protected `release` environment, `contents: read` and `id-token: write`) installs nothing, downloads the artifact into a fresh temporary directory, verifies every tarball and its package name/version, then publishes those exact tarballs with `vp pm publish --ignore-scripts`.
   - **Tag** (`contents: write`, no `id-token`) runs only after publishing succeeds and pushes the Changesets tags and GitHub releases.

`vp run release:dry-run` builds and shows what would be published, without publishing or tagging.

## One-time setup

1. **Settings → Actions → General**: allow GitHub Actions to create and approve pull requests.
2. **npm → package → Settings → Trusted Publisher**: GitHub Actions, repository `thomasfosterau/effect-jsonapi`, workflow `release.yml`, environment `release`. Remove classic tokens.
3. **Settings → Environments → `release`**: deployments from `trunk` only, with the owner as a required reviewer. Merging the version PR is not approval enough on its own: any write-scoped token can open, pass and merge a pull request.
4. **`trunk` ruleset**: require pull requests and the `ci (node lts)` / `ci (node latest)` checks.
5. **Settings → Code security**: private vulnerability reporting, and secret scanning with push protection.

A trusted publisher can only be attached to a package that exists. To publish a version by hand (a first publish), from a clean `trunk` as the owner: `vp install --frozen-lockfile`, `vp run release:dry-run`, `vp run release:pack`, `vp pm publish pack/*.tgz --access public`, then `gh release create <name>@<version>`.

Provenance is attached only once the repository is public; forcing it from a private repository makes npm reject the publish.
