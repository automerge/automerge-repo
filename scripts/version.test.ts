import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import type { SpawnSyncReturns } from "node:child_process"
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"

const script = fileURLToPath(new URL("./version.ts", import.meta.url))

function distTag(...args: string[]) {
  return spawnSync(process.execPath, [script, "dist-tag", ...args], {
    encoding: "utf8",
  })
}

for (const [tag, expected] of [
  ["v3.0.0", "latest"],
  ["v0.0.0", "latest"],
  ["v3.0.0-alpha.1", "next"],
  ["v3.0.0-beta.2", "next"],
  ["v3.0.0-rc.0", "next"],
  ["v3.0.0-experimental.1", "experimental"],
  ["v3.0.0-canary.12", "canary"],
  ["v3.0.0-feature-test.1", "feature-test"],
]) {
  await test(`${tag} selects ${expected}`, () => {
    const result = distTag(tag)
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout, `${expected}\n`)
    assert.equal(result.stderr, "")
  })
}

for (const tag of ["v3.0.0-latest.1", "v3.0.0-v1.1"]) {
  await test(`rejects reserved or version-like channel in ${tag}`, () => {
    const result = distTag(tag)
    assert.equal(result.status, 1)
    assert.equal(result.stdout, "")
    assert.match(result.stderr, /Invalid prerelease channel/)
  })
}

for (const tag of [
  "3.0.0",
  "v03.0.0",
  "v3.01.0",
  "v3.0.01",
  "v3x0x0",
  "v3.0.0-alpha",
  "v3.0.0-alpha.01",
  "v3.0.0-alphaX1",
  "v3.0.0-alpha.1.2",
  "v3.0.0-123.1",
  "v3.0.0-ALPHA.1",
  "v3.0.0\n",
]) {
  await test(`rejects malformed tag ${JSON.stringify(tag)}`, () => {
    const result = distTag(tag)
    assert.equal(result.status, 1)
    assert.equal(result.stdout, "")
    assert.match(
      result.stderr,
      /Expected <prefix>X.Y.Z or <prefix>X.Y.Z-<channel>.n with a group tag prefix/
    )
  })
}

for (const args of [[], ["v3.0.0", "extra"]]) {
  await test(`rejects ${args.length} arguments`, () => {
    const result = distTag(...args)
    assert.equal(result.status, 1)
    assert.equal(result.stdout, "")
    assert.match(result.stderr, /Usage:/)
  })
}

await test("dist-tag rejects a tag whose prefix is not a group's", () => {
  const result = distTag("unknown-v1.0.0")
  assert.equal(result.status, 1)
  assert.match(result.stderr, /group tag prefix/)
})

await test("the repository's release groups are valid", () => {
  const result = spawnSync(process.execPath, [script, "check"], {
    encoding: "utf8",
  })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /all package versions match their groups/)
})

// Fixture repositories get their own copy of the script, which treats the
// directory above its own as the repository root.

const gitEnv: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
}
// The tests run inside GitHub Actions, whose step output file must not leak
// into fixtures.
delete gitEnv.GITHUB_OUTPUT

const twoGroups = {
  default: {
    version: "1.2.0",
    tagPrefix: "v",
    packages: ["packages/core", "packages/helper", "packages/demo"],
  },
  extra: {
    version: "0.1.0-alpha.1",
    tagPrefix: "extra-v",
    packages: ["packages/extra"],
  },
}

const twoGroupPackages = {
  core: { version: "1.2.0" },
  helper: { version: "1.2.0" },
  demo: { version: "1.2.0", private: true },
  extra: { version: "0.1.0-alpha.1" },
}

const twoGroupTriggers = ["v*", "extra-v*"]

function writeJson(file: string, value: unknown) {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`)
}

type FixtureOptions = {
  /** The release-groups.json contents, or null to leave the file out. */
  groups?: unknown
  packages?: Record<string, Record<string, unknown>>
  triggers?: string[]
  /** The root package.json version, as before release groups existed. */
  rootVersion?: string
}

function withFixture(
  {
    groups = twoGroups,
    packages = twoGroupPackages,
    triggers = twoGroupTriggers,
    rootVersion,
  }: FixtureOptions,
  fn: (dir: string) => void
) {
  const dir = mkdtempSync(path.join(tmpdir(), "version-groups-"))
  try {
    mkdirSync(path.join(dir, "scripts"))
    copyFileSync(script, path.join(dir, "scripts", "version.ts"))
    writeJson(path.join(dir, "package.json"), {
      name: "fixture-root",
      private: true,
      type: "module",
      ...(rootVersion ? { version: rootVersion } : {}),
    })
    writeFileSync(
      path.join(dir, "pnpm-workspace.yaml"),
      "packages:\n  - packages/*\n"
    )
    for (const [name, pkg] of Object.entries(packages)) {
      writeJson(path.join(dir, "packages", name, "package.json"), {
        name: `@fixture/${name}`,
        ...pkg,
      })
    }
    if (groups) writeJson(path.join(dir, "release-groups.json"), groups)
    mkdirSync(path.join(dir, ".github", "workflows"), { recursive: true })
    writeFileSync(
      path.join(dir, ".github", "workflows", "release.yaml"),
      `on:\n  push:\n    tags:\n${triggers.map(t => `      - "${t}"\n`).join("")}`
    )
    git(dir, "init", "--quiet", "--initial-branch=main")
    commit(dir, "initial")
    fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function git(dir: string, ...args: string[]) {
  const result = spawnSync("git", args, {
    cwd: dir,
    encoding: "utf8",
    env: gitEnv,
  })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout.trim()
}

function commit(dir: string, message: string) {
  git(dir, "add", "--all")
  git(dir, "commit", "--quiet", "--allow-empty", "--message", message)
  return git(dir, "rev-parse", "HEAD")
}

function run(dir: string, ...args: string[]) {
  return spawnSync(
    process.execPath,
    [path.join(dir, "scripts", "version.ts"), ...args],
    { cwd: dir, encoding: "utf8", env: gitEnv }
  )
}

function assertFails(result: SpawnSyncReturns<string>, pattern: RegExp) {
  assert.equal(result.status, 1, result.stdout)
  assert.match(result.stderr, pattern)
}

function packageVersion(dir: string, name: string) {
  return JSON.parse(
    readFileSync(path.join(dir, "packages", name, "package.json"), "utf8")
  ).version
}

function updateGroups(
  dir: string,
  update: (groups: Record<string, Record<string, unknown>>) => void
) {
  const file = path.join(dir, "release-groups.json")
  const groups = JSON.parse(readFileSync(file, "utf8"))
  update(groups)
  writeJson(file, groups)
}

await test("check accepts packages that match their groups", () => {
  withFixture({}, dir => {
    const result = run(dir, "check")
    assert.equal(result.status, 0, result.stderr)
    assert.equal(
      result.stdout,
      "all package versions match their groups: default 1.2.0, extra 0.1.0-alpha.1\n"
    )
  })
})

await test("bump syncs each package to its own group's version", () => {
  withFixture({}, dir => {
    updateGroups(dir, groups => {
      groups.default.version = "1.3.0"
      groups.extra.version = "0.2.0"
    })
    assertFails(
      run(dir, "check"),
      /packages\/core\/package.json: 1.2.0 \(group default is 1.3.0\)/
    )

    const result = run(dir, "bump")
    assert.equal(result.status, 0, result.stderr)
    assert.match(
      result.stdout,
      /packages\/extra\/package.json -> 0.2.0 \(extra\)/
    )
    for (const name of ["core", "helper", "demo"]) {
      assert.equal(packageVersion(dir, name), "1.3.0")
    }
    assert.equal(packageVersion(dir, "extra"), "0.2.0")
    assert.equal(run(dir, "check").status, 0)

    assert.match(run(dir, "bump").stdout, /already match/)
  })
})

await test("check rejects packages outside every group or in several", () => {
  withFixture(
    {
      groups: {
        ...twoGroups,
        default: { ...twoGroups.default, packages: ["packages/core"] },
      },
    },
    dir => {
      const result = run(dir, "check")
      assertFails(result, /packages\/demo is not in any group/)
      assert.match(result.stderr, /packages\/helper is not in any group/)
    }
  )
  withFixture(
    {
      groups: {
        ...twoGroups,
        default: {
          ...twoGroups.default,
          packages: [...twoGroups.default.packages, "packages/extra"],
        },
      },
    },
    dir => {
      assertFails(
        run(dir, "check"),
        /packages\/extra is in more than one group: default, extra/
      )
    }
  )
})

await test("check rejects directories that are not workspace packages", () => {
  withFixture(
    {
      groups: {
        ...twoGroups,
        extra: {
          ...twoGroups.extra,
          packages: ["packages/extra", "packages/typo"],
        },
      },
    },
    dir => {
      assertFails(
        run(dir, "check"),
        /group extra lists packages\/typo, which is not a workspace package/
      )
    }
  )
})

await test("check rejects a group missing from the release triggers", () => {
  withFixture({ triggers: ["v*"] }, dir => {
    assertFails(run(dir, "check"), /extra: add "extra-v\*" to on.push.tags/)
  })
})

const d = twoGroups.default
for (const { description, groups, pattern } of [
  {
    description: "an empty config",
    groups: {},
    pattern: /must be an object mapping group names/,
  },
  {
    description: "a bad group name",
    groups: { Default: d },
    pattern: /lowercase letters/,
  },
  {
    description: "an unknown key",
    groups: { default: { ...d, unknown: "x" } },
    pattern: /unknown keys: unknown/,
  },
  ...[
    null,
    "",
    "/CHANGELOG.md",
    "../CHANGELOG.md",
    "packages/../CHANGELOG.md",
    "C:\\CHANGELOG.md",
  ].map(changelog => ({
    description: `the changelog path ${JSON.stringify(changelog)}`,
    groups: { default: { ...d, changelog } },
    pattern: /changelog must be a file path relative to the repository root/,
  })),
  {
    description: "a malformed version",
    groups: { default: { ...d, version: "1.2" } },
    pattern: /version must be X.Y.Z/,
  },
  {
    description: "a reserved channel",
    groups: { default: { ...d, version: "1.2.0-latest.0" } },
    pattern: /Invalid prerelease channel: latest/,
  },
  {
    description: "a bad tag prefix",
    groups: { default: { ...d, tagPrefix: "default-" } },
    pattern: /tagPrefix must be "v" or "<name>-v"/,
  },
  {
    description: "a shared tag prefix",
    groups: { ...twoGroups, extra: { ...twoGroups.extra, tagPrefix: "v" } },
    pattern: /groups default and extra share tag prefix v/,
  },
  {
    description: "no packages",
    groups: { default: { ...d, packages: [] } },
    pattern: /packages must be a non-empty array/,
  },
  ...[
    "./packages/core",
    "/packages/core",
    "packages/core/",
    "packages/*",
    "!packages/core",
    "",
  ].map(dir => ({
    description: `the package directory ${JSON.stringify(dir)}`,
    groups: { default: { ...d, packages: [dir] } },
    pattern: /package must be a directory relative to the repository root/,
  })),
  {
    description: "a package listed twice",
    groups: { default: { ...d, packages: [...d.packages, "packages/core"] } },
    pattern: /group "default" lists packages\/core more than once/,
  },
]) {
  await test(`check rejects ${description}`, () => {
    withFixture({ groups }, dir => assertFails(run(dir, "check"), pattern))
  })
}

await test("check --tag matches the tag against its own group", () => {
  withFixture({}, dir => {
    for (const tag of ["v1.2.0", "extra-v0.1.0-alpha.1"]) {
      const result = run(dir, "check", "--tag", tag)
      assert.equal(result.status, 0, result.stderr)
    }
    assertFails(
      run(dir, "check", "--tag", "extra-v1.2.0"),
      /Tag extra-v1.2.0 does not match group extra version 0.1.0-alpha.1/
    )
    assertFails(
      run(dir, "check", "--tag", "other-v1.2.0"),
      /group tag prefix \(v, extra-v\)/
    )
  })
})

await test("dist-tag uses the version of any group's tag", () => {
  withFixture({}, dir => {
    for (const [tag, expected] of [
      ["extra-v0.1.0", "latest"],
      ["extra-v0.1.0-alpha.1", "next"],
      ["extra-v0.1.0-keyhive.3", "keyhive"],
      ["v2.0.0-beta.1", "next"],
    ]) {
      const result = run(dir, "dist-tag", tag)
      assert.equal(result.status, 0, result.stderr)
      assert.equal(result.stdout, `${expected}\n`)
    }
    assertFails(
      run(dir, "dist-tag", "extra-v0.1.0-latest.1"),
      /Invalid prerelease channel/
    )
  })
})

await test("changed lists groups whose version changed", () => {
  withFixture({}, dir => {
    const first = git(dir, "rev-parse", "HEAD")
    assert.equal(run(dir, "changed").stdout, "")

    updateGroups(dir, groups => {
      groups.extra.version = "0.1.0-alpha.2"
    })
    const second = commit(dir, "bump extra")
    assert.equal(run(dir, "changed").stdout, "extra\n")

    updateGroups(dir, groups => {
      groups.default.version = "1.2.1"
      groups.another = {
        version: "0.0.1",
        tagPrefix: "another-v",
        packages: ["packages/x"],
      }
    })
    const third = commit(dir, "bump default, add another")
    assert.equal(
      run(dir, "changed", second, third).stdout,
      "default\nanother\n"
    )
    assert.equal(
      run(dir, "changed", first, third).stdout,
      "default\nextra\nanother\n"
    )
    assert.equal(run(dir, "changed", third, third).stdout, "")
  })
})

await test("changed --github-output writes step outputs", () => {
  withFixture({}, dir => {
    const outputPath = path.join(dir, "github-output")
    const runWithOutput = (...args: string[]) =>
      spawnSync(
        process.execPath,
        [
          path.join(dir, "scripts", "version.ts"),
          "changed",
          "--github-output",
          ...args,
        ],
        {
          cwd: dir,
          encoding: "utf8",
          env: { ...gitEnv, GITHUB_OUTPUT: outputPath },
        }
      )

    const first = git(dir, "rev-parse", "HEAD")
    writeFileSync(outputPath, "")
    let result = runWithOutput(first, first)
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout, "No release group version changed\n")
    assert.equal(readFileSync(outputPath, "utf8"), "changed=false\ngroups=\n")

    updateGroups(dir, groups => {
      groups.default.version = "1.2.1"
      groups.extra.version = "0.1.0-alpha.2"
    })
    const second = commit(dir, "bump both")
    writeFileSync(outputPath, "")
    result = runWithOutput(first, second)
    assert.equal(result.status, 0, result.stderr)
    assert.equal(
      result.stdout,
      "Release groups with a new version: default extra\n"
    )
    assert.equal(
      readFileSync(outputPath, "utf8"),
      "changed=true\ngroups=default extra\n"
    )

    assertFails(
      run(dir, "changed", "--github-output"),
      /requires the GITHUB_OUTPUT variable/
    )
    assertFails(runWithOutput("HEAD", "HEAD", "HEAD"), /Usage:/)
  })
})

await test("changed reads a commit before release groups as the default group", () => {
  withFixture({ groups: null, rootVersion: "1.2.0" }, dir => {
    const legacy = git(dir, "rev-parse", "HEAD")
    writeJson(path.join(dir, "release-groups.json"), twoGroups)
    const introduced = commit(dir, "introduce release groups")

    const result = run(dir, "changed", legacy, introduced)
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout, "extra\n")
  })
})

await test("tag creates the group's release tag and never moves it", () => {
  withFixture({}, dir => {
    const first = git(dir, "rev-parse", "HEAD")
    for (const [group, tag] of [
      ["default", "v1.2.0"],
      ["extra", "extra-v0.1.0-alpha.1"],
    ]) {
      const result = run(dir, "tag", group)
      assert.equal(result.status, 0, result.stderr)
      assert.equal(result.stdout, `${tag}\n`)
      assert.equal(git(dir, "rev-parse", `${tag}^{commit}`), first)
      assert.equal(run(dir, "tag", group, first).status, 0)
    }

    commit(dir, "unrelated")
    assertFails(
      run(dir, "tag", "extra"),
      /Tag extra-v0.1.0-alpha.1 already points to/
    )
    assertFails(
      run(dir, "tag", "missing"),
      /Unknown release group missing; groups are: default, extra/
    )
    assertFails(run(dir, "tag"), /Usage:/)
  })
})

await test("publish checks the tag before running pnpm", () => {
  withFixture({}, dir => {
    assertFails(
      run(dir, "publish", "extra-v0.1.0", "--dry-run"),
      /Tag extra-v0.1.0 does not match group extra version 0.1.0-alpha.1/
    )
  })
  withFixture(
    {
      packages: {
        ...twoGroupPackages,
        extra: { version: "0.1.0-alpha.1", private: true },
      },
    },
    dir => {
      const result = run(dir, "publish", "extra-v0.1.0-alpha.1", "--dry-run")
      assert.equal(result.status, 0, result.stderr)
      assert.equal(
        result.stdout,
        "group extra has no public packages to publish\n"
      )
    }
  )
})

function notes(...args: string[]) {
  return spawnSync(process.execPath, [script, "notes", ...args], {
    encoding: "utf8",
  })
}

function withTempChangelog(contents: string, fn: (file: string) => void) {
  const dir = mkdtempSync(path.join(tmpdir(), "version-notes-"))
  const file = path.join(dir, "CHANGELOG.md")
  writeFileSync(file, contents)
  try {
    fn(file)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const sampleChangelog = `# Changelog

## [Unreleased]

- Pending change

## [3.0.0-beta.1] - 2026-12-01

### Added

- Something new.

\`\`\`md
## [3.0.0-beta.0] - 2026-11-27
\`\`\`

- Still in beta.1.

## [3.0.0-beta.0] - 2026-11-27

### Breaking

- Replaced adapters with backends.

## 3.0.0-empty.0 - 2026-11-20

[Unreleased]: https://example.com/compare/v3.0.0-beta.1...HEAD
[3.0.0-beta.1]: https://example.com/releases/tag/v3.0.0-beta.1
[3.0.0-beta.0]: https://example.com/releases/tag/v3.0.0-beta.0
`

await test("notes extracts a middle section and ignores fenced ## headings", () => {
  withTempChangelog(sampleChangelog, file => {
    const result = notes("v3.0.0-beta.1", "--file", file)
    assert.equal(result.status, 0, result.stderr)
    assert.equal(
      result.stdout,
      `### Added\n\n- Something new.\n\n\`\`\`md\n## [3.0.0-beta.0] - 2026-11-27\n\`\`\`\n\n- Still in beta.1.\n`
    )
    assert.equal(result.stderr, "")
  })
})

await test("notes strips trailing reference links from the last populated section", () => {
  const changelog = `# Changelog

## [3.0.0-beta.0] - 2026-11-27

### Breaking

- Replaced adapters with backends.

[Unreleased]: https://example.com/compare/v3.0.0-beta.0...HEAD
[3.0.0-beta.0]: https://example.com/releases/tag/v3.0.0-beta.0
`
  withTempChangelog(changelog, file => {
    const result = notes("v3.0.0-beta.0", "--file", file)
    assert.equal(result.status, 0, result.stderr)
    assert.equal(
      result.stdout,
      "### Breaking\n\n- Replaced adapters with backends.\n"
    )
  })
})

await test("notes prints nothing for missing or empty sections and does not match prefixes", () => {
  withTempChangelog(sampleChangelog, file => {
    for (const tag of ["v3.0.0", "v3.0.0-beta.9", "v3.0.0-empty.0"]) {
      const result = notes(tag, "--file", file)
      assert.equal(result.status, 0, result.stderr)
      assert.equal(result.stdout, "")
      assert.equal(result.stderr, "")
    }
  })
})

await test("notes reads the repository CHANGELOG.md for v3.0.0-beta.0", () => {
  const result = notes("v3.0.0-beta.0")
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /### Breaking/)
  assert.doesNotMatch(result.stdout, /\[Unreleased\]:/)
})

await test("notes selects the changelog by tag prefix even when versions match", () => {
  const changelog = "packages/extra/CHANGELOG.md"
  withFixture(
    { groups: { ...twoGroups, extra: { ...twoGroups.extra, changelog } } },
    dir => {
      writeFileSync(
        path.join(dir, "CHANGELOG.md"),
        "## [0.1.0-alpha.1]\n\nRoot notes.\n"
      )
      const extraChangelog = path.join(dir, changelog)
      writeFileSync(extraChangelog, "## [0.1.0-alpha.1]\n\nExtra notes.\n")

      for (const [args, expected] of [
        [["v0.1.0-alpha.1"], "Root notes.\n"],
        [["extra-v0.1.0-alpha.1"], "Extra notes.\n"],
        [["extra-v0.1.0-alpha.1", "--file", "CHANGELOG.md"], "Root notes.\n"],
      ] as const) {
        const result = run(dir, "notes", ...args)
        assert.equal(result.status, 0, result.stderr)
        assert.equal(result.stdout, expected)
      }

      rmSync(extraChangelog)
      const result = run(dir, "notes", "extra-v0.1.0-alpha.1")
      assert.equal(result.status, 0, result.stderr)
      assert.equal(result.stdout, "")
    }
  )
})

await test("notes rejects malformed tags and bad arguments", () => {
  for (const args of [
    [],
    ["3.0.0"],
    ["v3.0.0", "--wrong", "x"],
  ] as string[][]) {
    const result = notes(...args)
    assert.equal(result.status, 1)
    assert.equal(result.stdout, "")
  }
})
