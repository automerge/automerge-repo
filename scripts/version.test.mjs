import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"

const script = fileURLToPath(new URL("./version.mjs", import.meta.url))

function distTag(...args) {
  return spawnSync(process.execPath, [script, "dist-tag", ...args], {
    encoding: "utf8",
  })
}

function notes(...args) {
  return spawnSync(process.execPath, [script, "notes", ...args], {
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
    assert.match(result.stderr, /Expected vX.Y.Z or vX.Y.Z-<channel>.n/)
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

function withTempChangelog(contents, fn) {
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

await test("notes rejects malformed tags and bad arguments", () => {
  for (const args of [[], ["3.0.0"], ["v3.0.0", "--wrong", "x"]]) {
    const result = notes(...args)
    assert.equal(result.status, 1)
    assert.equal(result.stdout, "")
  }
})
