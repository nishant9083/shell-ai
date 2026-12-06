# Releasing

Releases are made from `main` with [Changesets](https://github.com/changesets/changesets).
Nothing is published until you merge a **Version Packages** PR and approve the
`npm-production` deployment.

## One-time setup

1. Protect `main`: require pull requests and passing CI.
2. Create a GitHub Environment named `npm-production`. Require a maintainer's
   approval and limit deployments to `main`.
3. Configure npm Trusted Publishing for both `@shell-ai/core` and
   `@shell-ai/cli`. Use repository owner `nishant9083`, repository `shell-ai`,
   workflow filename `ci.yml`, and environment `npm-production`. Allow
   `npm publish`.
4. Add a repository secret named `RELEASE_BOT_TOKEN` containing a fine-grained
   GitHub token with repository contents and pull-request read/write access.
   The Version Packages PR is opened with this token, so CI runs on it (PRs
   opened with the default `GITHUB_TOKEN` do not trigger workflows).

No npm token is needed; npm publishing uses OIDC.

## Releasing a change

1. In each PR that changes a package, run `npx changeset`, select the affected
   package and bump type (`patch`, `minor` or `major`), and write a one-line
   summary. Commit the generated `.changeset/*.md` file with the change.
   Docs-only or internal-only changes do not need a Changeset.
2. Merge the PR to `main`. CI tests it, then Changesets opens or updates a
   **Version Packages** PR. That PR bumps the versions, writes each package's
   `CHANGELOG.md`, and deletes the Changeset files it used. Further merges are
   added to the same PR, so one release can carry several changes.
3. When you are ready to release, review and merge the Version Packages PR.
4. CI runs again, packs the packages selected by Changesets, and waits for
   approval on the `npm-production` environment. Approve it in the Actions tab.
   The packages are published to npm, and a GitHub release is created for each
   package version. If both packages are selected, Changesets handles their
   publish order.

Run `npx changeset status` to see what the next release will contain.

## Preview releases

2.0 is released as previews first. `.changeset/pre.json` puts Changesets in
prerelease mode with the `preview` tag. While it is there:

- Version Packages PRs produce prerelease versions: `2.0.0-preview.0`, then
  `2.0.0-preview.1` for the next release, and so on. Add Changesets as usual.
- Packages are published under the `preview` npm dist-tag, so `latest` (and a
  plain `npm install -g @shell-ai/cli`) stays on the last stable release.
  Testers install with `npm install -g @shell-ai/cli@preview`.
- `main` holds the preview code, so no stable 1.x release can be made from it
  in the meantime.

To release the stable version:

1. Run `npx changeset pre exit` and remove the preview note from the README's
   Quick start.
2. Merge to `main`. The next Version Packages PR bumps to `2.0.0` and
   publishes it under `latest`.

To start previews for a later major version, run `npx changeset pre enter
preview` before merging its first Changeset to `main`.

## Versions

Changesets keeps Core and CLI on independent versions. A Core-only Changeset
can release Core alone when the new Core version still fits the CLI's declared
dependency range. By default, Changesets also adds an out-of-range dependent
package to the release plan. For intentional CLI changes, add a CLI Changeset
with the appropriate bump.

## Maintaining an older major version

If `main` moves on to a new major version and 2.x still needs fixes, create a
`release/2.x` branch from the last 2.x release. Add it to the workflow's push
branches and release condition, set `baseBranch` in `.changeset/config.json` on
that branch, and allow it in the `npm-production` environment. Publish
maintenance releases under a separate npm dist-tag so they do not replace
`latest`.
