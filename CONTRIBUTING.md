# Contributing

## Development workflow

Prerequisites:

- pnpm

To install dependencies and build the packages run:

```sh
pnpm install
pnpm build
```

Note: You need to build the packages before running the demo apps.

### Running the demo apps

```sh
pnpm dev
```

### Running tests

```sh
pnpm test
```

### Memory profiling

`packages/automerge-repo/test/memoryProfile.sync-server.test.ts` measures how a
relay-shaped Repo's memory evolves as ephemeral clients come and go. It is
skipped unless `MEMORY_PROFILE` is set; `scripts/memory-profile.ts` drives it:

```sh
pnpm profile:collect                 # sample the working tree
pnpm profile:compare main my-branch  # sample each ref, then chart
pnpm profile:chart                   # redraw from ./profiles
```

Samples and the chart go in `./profiles`, which is not tracked. `pnpm
profile:compare` gives each ref its own Git worktree, installed from that ref's
own lockfile, and runs the harness from the invoking tree in all of them: one
harness, and each library measured against the dependencies it pins. Run `node
scripts/memory-profile.ts help` for the rest.

To measure a ref that keeps idle documents loaded for a release period, pass a
short one, for example `pnpm profile:compare main my-branch --release-ms 1000`.
Each sample then waits out twice the period.

## Releasing

There are two things you might want to know here. Firstly "how do I release a new version?" and secondly "what actually happens when we release a new version?". We'll start with the second question, but you can jump straight to the [how to release](#how-to-release) section if you're here for the first.

### What is a release

This package is a monorepo. Every directory in `./packages` is a separate package which is released on `npm`. Packages are versioned in _release groups_: every package in a group shares the group's version and is released together with the rest of the group. Release groups are defined in [`release-groups.json`](./release-groups.json), which maps each group's name to:

- `version`: the group's version, either `X.Y.Z` or `X.Y.Z-<channel>.n`.
- `tagPrefix`: the prefix of the group's Git tags, either `v` or `<name>-v`. A release is tagged `<tagPrefix><version>`.
- `packages`: the group's workspace package directories, each written out relative to the repository root (for example `packages/automerge-repo`).

At the moment there is a single group, `default`, which contains every package and example and is tagged `v<version>`. Every workspace package must be listed in exactly one group, so adding a package means adding its directory to a group; CI fails otherwise. To give a package its own version, add a group for it, move the package's directory from `default` to the new group, and add a `"<tagPrefix>*"` tag pattern to `on.push.tags` in [`release.yaml`](./.github/workflows/release.yaml) (also enforced by CI). For example, with `default` abridged:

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

1. Update the group's `version` in `release-groups.json` to the desired version
2. Run `pnpm version:bump` to update the version in the `package.json` of every package in the group
3. Push the changes to a new PR
4. Merge the PR

Several groups can be released by the same PR; each group gets its own tag and publish run.
