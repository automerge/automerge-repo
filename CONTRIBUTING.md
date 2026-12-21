# Contributing

## Development workflow

Prerequisites:

- pnpm

To install dependencies and build the packages run:

```sh
pnpm install
pnpm build
```

### Watching packages

```sh
pnpm dev
```

### Running tests

```sh
pnpm test
```

### Memory profiling

`packages/automerge-repo-subduction/test/memoryProfile.sync-server.test.ts`
measures how a sync server's memory evolves as ephemeral clients come and go.
It is skipped unless `MEMORY_PROFILE` is set; `scripts/memory-profile.ts`
drives it:

```sh
pnpm profile:collect                 # sample the working tree
pnpm profile:compare main my-branch  # sample each ref, then chart
pnpm profile:chart                   # redraw from ./profiles
```

Samples and the chart go in `./profiles`, which is not tracked. `pnpm
profile:compare` gives each ref its own Git worktree, installed from that ref's
own lockfile and built, and runs the harness from the invoking tree in all of
them: one harness, and each library measured against the dependencies it pins.
Pass `--relay-only` for a baseline run in which the server never looks
documents up. Run `node scripts/memory-profile.ts help` for the rest.

The harness uses the 3.x Repo, so compare only 3.x refs. A 2.x ref fails
the run rather than giving numbers. To profile 2.x refs, run the 2.x harness
(`packages/automerge-repo/test/memoryProfile.sync-server.test.ts`) from a 2.x
checkout.

## Releasing

There are two things you might want to know here. Firstly "how do I release a new version?" and secondly "what actually happens when we release a new version?". We'll start with the second question, but you can jump straight to the [how to release](#how-to-release) section if you're here for the first.

### What is a release

This package is a monorepo. Every directory in `./packages` is a separate package which is released on `npm`. Packages are versioned in _release groups_: every package in a group shares the group's version and is released together with the rest of the group. Release groups are defined in [`release-groups.json`](./release-groups.json), which maps each group's name to:

- `version`: the group's version, either `X.Y.Z` or `X.Y.Z-<channel>.n`.
- `tagPrefix`: the prefix of the group's Git tags, either `v` or `<name>-v`. A release is tagged `<tagPrefix><version>`.
- `packages`: the group's workspace package directories, each written out relative to the repository root (for example `packages/automerge-repo`).
- `changelog` (optional): a changelog path relative to the repository root. Defaults to the root `CHANGELOG.md`.

The `default` group contains most packages and all examples and is tagged `v<version>`. The `keyhive` group contains only `@automerge/automerge-repo-keyhive` and is tagged `keyhive-v<version>`. Every workspace package must be listed in exactly one group, so adding a package means adding its directory to a group; CI fails otherwise. To give a package its own version, add a group for it, move the package's directory from `default` to the new group, and add a `"<tagPrefix>*"` tag pattern to `on.push.tags` in [`release.yaml`](./.github/workflows/release.yaml) (also enforced by CI). For example, with `default` abridged:

```json
{
  "default": {
    "version": "3.0.0",
    "tagPrefix": "v",
    "packages": [
      "packages/automerge-repo",
      "packages/automerge-repo-subduction",
      "examples/react-todo"
    ]
  },
  "keyhive": {
    "version": "0.9.0",
    "tagPrefix": "keyhive-v",
    "changelog": "packages/automerge-repo-keyhive/CHANGELOG.md",
    "packages": ["packages/automerge-repo-keyhive"]
  }
}
```

We use GitHub Actions to automate the release process. The publish workflow runs whenever a release tag is pushed. It checks that the tag is `<tagPrefix><version>` for one group's current version and that every package in that group has that version, builds and tests the whole monorepo, and then publishes only that group's packages to `npm`.

If we just had this workflow, releasing a group would involve manually updating all the versions in its `package.json` files, then merging a PR, then pushing a tag. This is onerous and automatable, so we do a few things:

- Use the `./scripts/version.ts` script (`pnpm version:bump`) to update the version in each package's `package.json` to match its group's version in `release-groups.json`
- Any time `release-groups.json` changes on `main`, a GitHub Actions workflow (again using `./scripts/version.ts`) works out which groups' versions changed and creates a release tag for each of them

The last step is a slight simplification. Tags created by GitHub Actions don't trigger further workflows, so the tag-creating workflow also explicitly starts the publish workflow for each tag it creates.

Run `node scripts/version.ts help` for the script's full documentation.

### npm release channels

The release workflow selects an npm dist-tag from the version:

- Stable versions (for example, `3.0.0`) use `latest`.
- `-alpha.n`, `-beta.n`, and `-rc.n` versions use `next`.
- Other `-<channel>.n` versions use the named channel; for example,
  `3.0.0-experimental.1` uses `experimental`.

Prereleases must use a lowercase channel starting with a letter, followed by
letters, digits, or hyphens, and a nonnegative integer suffix without leading
zeros. `latest` is reserved for stable releases. Channels starting with `v` and a
digit are rejected to avoid npm's version-range naming restrictions.

npm dist-tags belong to each package, so groups never move each other's
dist-tags. Publishing moves the selected dist-tag even if it currently points to
a higher version. Releases of a group from different branches that share a
channel overwrite the same dist-tag.

### How to release

To release a new version of a release group:

1. Update the group's changelog (`CHANGELOG.md` for Repo or `packages/automerge-repo-keyhive/CHANGELOG.md` for Keyhive): rename the `Unreleased` entries into a new `## [<version>] - YYYY-MM-DD` section and add an empty `## [Unreleased]` section above it (with matching comparison links at the bottom). The release workflow uses this section for the GitHub release notes, falling back to auto-generated notes if absent.
2. Update the group's `version` in `release-groups.json` to the desired version
3. Run `pnpm version:bump` to update the version in the `package.json` of every package in the group
4. Push the changes to a new PR
5. Merge the PR

Several groups can be released by the same PR; each group gets its own tag and publish run.

For a release from a branch other than `main`, commit the version and changelog
changes, then create the tags with `node scripts/version.ts tag <group>` and
push them manually. If releasing both groups, push the `default` tag first and
wait for its npm publish to succeed before pushing the `keyhive` tag. Keyhive's
`workspace:*` dependencies on Repo and the Subduction backend resolve to the
exact versions from the tagged commit.
