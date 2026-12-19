# AGENTS.md

Read [README.md](README.md) and [docs/CONTRIBUTING.md](docs/CONTRIBUTING.md) first.

- You may open pull requests in this repository. Use the GitHub MCP tools or `gh`, and pass `-R thomasfosterau/effect-jsonapi` when the cwd might be another checkout. Write only to this repository.
- Out-of-scope work you notice: file an issue and move on. Non-idiomatic Effect code (hand-rolled utilities Effect provides, Promise chains, `null` where `Option` fits, …) gets an issue listing the sites and the idiomatic replacement; fix it in your PR only if it's trivial.
- The issue is the spec; later comments override the body. Re-check its claims against `trunk`.
- Report each gate you ran with its result, and say which couldn't run and why.

## Pitfalls

- `vp run docgen` executes examples; `vp check` and `vp run check` passing doesn't mean they run.
- `typecheck:dist`, `test/entry-points.test.ts` and `docgen` read `dist/`: build first.
- A new query family goes in both the flat and the nested struct in `Query.schema` ([docs/architecture.md](docs/architecture.md)).
- Publish only through the Release workflow (there is no publish script). Its build job packs (`vp run release:pack`) without the npm credential; its publish job installs nothing from the workspace. Release-path registry calls go through `vp pm`, never `npm` / `pnpm` directly.

## Git hooks

- **`VP_GIT_HOOKS=0` is the recommended way to skip Git hooks.** Use it only when a hook fails for a reason unrelated to the changes being made or committed, such as a sandbox or tooling failure. If a hook fails because of those changes, fix the changes and rerun the hook instead of skipping it.

## Tests

Follow the shared [testing policy](https://github.com/thomasfosterau/create/blob/trunk/docs/testing.md): lints and type checks first; unit tests only for what they can't check, and never trivial; integration tests with mocked collaborators before end-to-end tests. Say in the PR which level a new test belongs to.

## Pull requests

- **Write the PR body with the `pr` skill** from Matt Pocock's skills (`mattpocock-skills:pr`), filling in the repository's pull request template where there is one.
- **Size PRs by judgment, not rules.** Fewer PRs are better: each one costs a CI run and can conflict with others, so don't slice a change into many small PRs. But don't hold back work that's ready to merge while a small remaining piece is finished: open it, and follow up. Keep each PR reviewable. An issue or a thread can take one PR or several, and one PR can cover several issues; do what makes sense.
- **Resolve merge conflicts before you hand a PR over.** Rebase onto `origin/trunk` and push; a PR that conflicts with `trunk` isn't finished.
- **Mark the PR ready for review before CI runs.** As soon as the initial implementation is pushed, undraft the PR — do not wait for CI to finish, for reviews, or for the owner to do it.
- **Watch the PR through to merge.** Monitor CI runs and review activity without being prompted. Fix CI failures, resolve merge conflicts, and address review findings yourself. The task is not done until the PR is merged or explicitly closed; do not stop at "opened a draft and waited."
- **Identify yourself as an agent.** End every PR body and issue you open with a footer line: `— Opened by <agent name> (AI agent)`.

## Fallow

The pre-commit hook runs `vp run fallow:audit` and blocks a commit on findings the change introduces; fix them rather than skipping the hook. Run `fallow dead-code --trace <file>:<export>` before deleting an "unused" export.

`vp install` links the `fallow` skill into `.claude/skills/fallow` from the installed package (approved under `permissions` in `pnpm-workspace.yaml`).
