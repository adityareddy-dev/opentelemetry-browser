# Releasing

For maintainers. [Release Please](https://github.com/googleapis/release-please)
keeps one release pull request open, `chore: release main`, and updates it when
a merge to `main` changes the release.

Merging that pull request tags the packages and creates their GitHub releases
right away. Publishing to npm is a separate job that waits for a second
maintainer.

## Before you merge

- **Agree on who approves the publish.** GitHub doesn't let the person who
  merged approve it. Until someone does, the GitHub releases are out and npm
  still has the old versions.
- **Merge the dependency updates that should ship now**, and wait until the
  release pull request lists them. An update that merges right after a release
  needs another one.

  ```sh
  gh pr list --author app/renovate
  ```

- **Read the `package.json` changes and the breaking changes in the diff.** This
  is the last point where you can stop without skipping a version on npm.

## After you merge

- **Approve the `npm-publish` job** in the
  [Release workflow](https://github.com/open-telemetry/opentelemetry-browser/actions/workflows/release-please.yml).
  If more than one run is waiting, approve the oldest first. Each run publishes
  only the packages it released, a later one can depend on them, and npm refuses
  an older version once a newer one is out.
- **Check npm.** A new version can take a few minutes to appear. Installing the
  packages together in an empty folder shows which versions npm has.
  `browser-api` should appear in only one version.

  ```sh
  npm install @opentelemetry/browser-api @opentelemetry/browser-instrumentation @opentelemetry/browser-sdk
  npm ls @opentelemetry/browser-api
  ```

## If a version doesn't reach npm

A publish can fail, be rejected or be cancelled. The tag and the GitHub release
stay, and running the workflow by hand doesn't publish them.

- If nothing was published and the cause is outside the code, such as an npm
  setting, fix it and re-run only the `npm-publish` job. Re-running all jobs
  publishes nothing, because the release is already tagged.
- Otherwise fix the cause and release new versions. A re-run builds the same
  commit, and it stops at the first version npm already has. Release Please
  needs a `fix:` or `feat:` commit that touches each missing package. A `chore:`
  or `docs:` commit doesn't start a release.
- Edit the GitHub release of the missing version to say that it isn't on npm.
  Copy its breaking changes into the release that replaces it.

## Adding a package

1. Publish a `0.0.0` placeholder by hand. npm can only set up trusted publishing
   for a package that exists.
2. Add the package to `release-please-config.json` with
   `"initial-version": "0.1.0"`, and to `.release-please-manifest.json` as
   `0.0.0`. Without the initial version, the first release is `1.0.0`.
3. In `.github/workflows/release-please.yml`, add its `release_created` line to
   the job outputs and a publish step after the packages it depends on. Without
   the output, the step is skipped.
4. When you're ready to release, open the package's settings on npm and add a
   trusted publisher for this repository with the workflow `release-please.yml`
   and the environment `npm-publish`. Allow `npm publish`, which is off by
   default for new trusted publishers. npm drops a trusted publisher that hasn't
   published within 2 days. If that happens, delete it and add it again.
