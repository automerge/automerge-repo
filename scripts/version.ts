// Manage the versions of the release groups in this repository. Run
// `node scripts/version.ts help` for usage.
//
// The script is a pipeline of parse steps. Each step turns less structured
// input (command-line arguments, JSON, Git history, pnpm output, a tag) into a
// value whose type records what has been checked, and commands only work with
// those values:
//
//   argv                  -> Command        parseCommand
//   release-groups.json   -> GroupSpec[]    parseConfig
//   a commit's history    -> GroupVersion[] parseVersionsAt
//   pnpm workspace        -> WorkspacePackage[]
//   GroupSpec + workspace -> Group[]        resolveGroups (exactly one group each)
//   Group[]               -> SyncedGroups   requireSynced (manifests match)
//   tag + groups          -> TagRef         parseTag (syntax and group)
//   tag + SyncedGroups    -> Release        parseRelease (the current version)
//
// so for example publishing takes a Release, which can only exist for the
// current version of a group whose packages all have that version.

import { spawnSync } from "node:child_process"
import type { SpawnSyncReturns } from "node:child_process"
import {
  appendFileSync,
  existsSync,
  readFileSync,
  writeFileSync,
} from "node:fs"
import path, { dirname } from "node:path"
import { fileURLToPath } from "node:url"

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const ROOT_PACKAGE_PATH = path.join(REPO_ROOT, "package.json")
const CONFIG_FILE = "release-groups.json"
const CONFIG_PATH = path.join(REPO_ROOT, CONFIG_FILE)
const RELEASE_WORKFLOW_PATH = path.join(
  REPO_ROOT,
  ".github",
  "workflows",
  "release.yaml"
)

const usage = `Usage:
  version.ts bump
  version.ts check [--tag <tag>]
  version.ts dist-tag <tag>
  version.ts changed [--github-output] [<before commitish>] [<after commitish>]
  version.ts notes <tag> [--file <path>]
  version.ts tag <group> [<commitish>]
  version.ts publish <tag> [<pnpm publish argument>...]
  version.ts help

Manage the versions of the release groups in this repository.

Every workspace package belongs to exactly one release group, and every
package in a group shares that group's version. Groups are defined in
${CONFIG_FILE}, which maps each group name to:

  version    The group's version: X.Y.Z or X.Y.Z-<channel>.n.
  tagPrefix  The prefix of the group's release tags: "v" or "<name>-v".
             A release of the group is tagged "<tagPrefix><version>".
  packages   The group's workspace package directories, each written out
             relative to the repository root (for example
             "packages/automerge-repo").
  changelog  Optional changelog file relative to the repository root.
             Defaults to "CHANGELOG.md".

Commands:
  bump
    Update each package version to match its group's version. Files that
    already have the correct version are left unchanged.

  check [--tag <tag>]
    Check without modifying files that ${CONFIG_FILE} is valid, that every
    workspace package belongs to exactly one group, that every package
    version matches its group's version, and that release.yaml is triggered
    by every group's tags. With --tag, also require the tag to be the
    release tag of its group's current version.

  dist-tag <tag>
    Print the npm dist-tag for a release tag. Stable versions use latest;
    alpha, beta, and rc prereleases use next; other <channel>.n prereleases
    use their named channel. Reject malformed release tags and reserved or
    version-like prerelease channels.

  changed [--github-output] [<before commitish>] [<after commitish>]
    Print, one per line, the name of each group whose version differs
    between ${CONFIG_FILE} in two Git commits, including groups that only
    exist in the second. Print nothing when no version changed. The
    commitishes default to HEAD~1 and HEAD.

    With --github-output, instead append GitHub Actions step outputs to the
    file named by $GITHUB_OUTPUT: "changed" (true or false) and "groups"
    (the space-separated group names), and print a summary.

  notes <tag> [--file <path>]
    Print the changelog section for a release tag's version from the group's
    changelog (or --file). Print nothing when the changelog or section is
    missing or empty.

  tag <group> [<commitish>]
    Create the annotated local release tag of a group's version at a commit,
    defaulting to HEAD, and print its name. Succeed if that tag already
    targets the commit; fail rather than move it if it targets another
    commit. This does not push the tag to a remote.

  publish <tag> [<pnpm publish argument>...]
    Check the tag as "check --tag" does, then publish the public packages of
    its group with "pnpm publish" under the tag's npm dist-tag. Remaining
    arguments, such as --no-git-checks or --dry-run, are passed to pnpm.

  help, --help, -h
    Show this help text.`

// Brands make a type nominal, so that values of it can only come from the
// parse step that casts to it.
declare const brand: unique symbol
type Brand<T, B extends string> = T & { readonly [brand]: B }

/* Commands */

type Command =
  | { kind: "help" }
  | { kind: "bump" }
  | { kind: "check"; tag: string | undefined }
  | { kind: "dist-tag"; tag: string }
  | { kind: "changed"; githubOutput: boolean; before: string; after: string }
  | { kind: "notes"; tag: string; file: string | undefined }
  | { kind: "tag"; group: string; commitish: string }
  | { kind: "publish"; tag: string; pnpmArgs: string[] }

class UsageError extends Error {
  constructor() {
    super(usage)
  }
}

function parseCommand([name, ...args]: string[]): Command {
  switch (name) {
    case "help":
    case "--help":
    case "-h":
      if (args.length !== 0) throw new UsageError()
      return { kind: "help" }
    case "bump":
      if (args.length !== 0) throw new UsageError()
      return { kind: "bump" }
    case "check":
      if (args.length === 0) return { kind: "check", tag: undefined }
      if (args.length === 2 && args[0] === "--tag") {
        return { kind: "check", tag: args[1] }
      }
      throw new UsageError()
    case "dist-tag":
      if (args.length !== 1) throw new UsageError()
      return { kind: "dist-tag", tag: args[0] }
    case "changed": {
      const githubOutput = args[0] === "--github-output"
      const commitishes = githubOutput ? args.slice(1) : args
      if (commitishes.length > 2) throw new UsageError()
      const [before = "HEAD~1", after = "HEAD"] = commitishes
      return { kind: "changed", githubOutput, before, after }
    }
    case "notes":
      if (args.length === 1)
        return { kind: "notes", tag: args[0], file: undefined }
      if (args.length === 3 && args[1] === "--file") {
        return { kind: "notes", tag: args[0], file: args[2] }
      }
      throw new UsageError()
    case "tag":
      if (args.length < 1 || args.length > 2) throw new UsageError()
      return { kind: "tag", group: args[0], commitish: args[1] ?? "HEAD" }
    case "publish":
      if (args.length < 1) throw new UsageError()
      return { kind: "publish", tag: args[0], pnpmArgs: args.slice(1) }
    default:
      throw new UsageError()
  }
}

function execute(command: Command): void {
  switch (command.kind) {
    case "help":
      return console.log(usage)
    case "bump":
      return bump()
    case "check":
      return check(command.tag)
    case "dist-tag":
      return console.log(parseTag(command.tag, readConfig()).version.distTag)
    case "changed":
      return changed(command)
    case "notes":
      return printReleaseNotes(command.tag, command.file)
    case "tag":
      return createTag(command.group, command.commitish)
    case "publish":
      return publish(command.tag, command.pnpmArgs)
  }
}

function bump(): void {
  const groups = loadGroups()
  let updated = 0

  for (const group of groups) {
    for (const pkg of group.packages) {
      const manifest = readManifest(pkg.manifestPath)
      if (manifest.version === group.version.text) continue

      manifest.version = group.version.text
      writeFileSync(pkg.manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
      console.log(
        `updated ${pkg.dir}/package.json -> ${group.version} (${group.name})`
      )
      updated += 1
    }
  }

  if (updated === 0) {
    console.log(
      `all package versions already match their groups: ${describeGroups(groups)}`
    )
  }
}

function check(tag: string | undefined): void {
  const groups = loadCheckedGroups()
  if (tag !== undefined) parseRelease(tag, groups)
  console.log(
    `all package versions match their groups: ${describeGroups(groups)}`
  )
}

function changed({
  githubOutput,
  before,
  after,
}: Extract<Command, { kind: "changed" }>): void {
  const outputPath = process.env.GITHUB_OUTPUT
  if (githubOutput && !outputPath) {
    throw new Error("--github-output requires the GITHUB_OUTPUT variable")
  }

  const beforeVersions = new Map(
    parseVersionsAt(resolveCommit(before)).map(group => [
      group.name,
      group.version,
    ])
  )
  const names = parseVersionsAt(resolveCommit(after))
    .filter(group => !beforeVersions.get(group.name)?.equals(group.version))
    .map(group => group.name)

  if (!githubOutput || !outputPath) {
    for (const name of names) process.stdout.write(`${name}\n`)
    return
  }

  appendFileSync(
    outputPath,
    `changed=${names.length > 0}\ngroups=${names.join(" ")}\n`
  )
  console.log(
    names.length > 0
      ? `Release groups with a new version: ${names.join(" ")}`
      : "No release group version changed"
  )
}

function printReleaseNotes(tag: string, file: string | undefined): void {
  const { group, version } = parseTag(tag, readConfig())
  const changelogPath = file ?? path.join(REPO_ROOT, group.changelog)
  if (file === undefined && !existsSync(changelogPath)) return

  const contents = readFileSync(changelogPath, "utf8")
  const notes = extractChangelogSection(contents, version.text)
  if (notes.length > 0) process.stdout.write(`${notes}\n`)
}

function extractChangelogSection(contents: string, version: string): string {
  const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const targetHeading = new RegExp(
    `^##\\s+(?:\\[${escaped}\\]|${escaped})(?:\\s|$)`
  )
  const lines = contents.replace(/\r\n/g, "\n").split("\n")

  let fence: string | null = null
  let collecting = false
  const body: string[] = []

  for (const line of lines) {
    const fenceMatch = /^(`{3,}|~{3,})/.exec(line)
    if (fenceMatch) {
      if (fence === null) {
        fence = fenceMatch[1]
      } else {
        // A closing fence is only the opening character, at least as long.
        const trimmed = line.trimEnd()
        if (
          trimmed.length >= fence.length &&
          trimmed === fence[0].repeat(trimmed.length)
        ) {
          fence = null
        }
      }
    }

    if (fence === null && /^##\s+/.test(line)) {
      if (collecting) break
      if (targetHeading.test(line)) {
        collecting = true
        continue
      }
    }

    if (collecting) body.push(line)
  }

  if (!collecting) return ""

  // Drop trailing reference-link definitions (e.g. `[Unreleased]: https://...`)
  // and surrounding blank lines when extracting the final section in the file.
  let end = body.length
  while (end > 0) {
    const line = body[end - 1]
    if (line.trim() === "" || /^\[[^\]]+\]:\s+\S+/.test(line)) {
      end -= 1
    } else {
      break
    }
  }

  let start = 0
  while (start < end && body[start].trim() === "") start += 1

  return body.slice(start, end).join("\n")
}

function createTag(name: string, commitish: string): void {
  const commit = resolveCommit(commitish)
  const group = findGroup(parseVersionsAt(commit), name)
  const tag = releaseTag(group)
  const existing = git(
    ["rev-parse", "--verify", "--quiet", `refs/tags/${tag}^{commit}`],
    { allowFailure: true }
  )

  if (existing.status === 0) {
    const existingCommit = existing.stdout.trim()
    if (existingCommit !== commit) {
      throw new Error(
        `Tag ${tag} already points to ${existingCommit}, not ${commit}`
      )
    }
  } else {
    git(["tag", "--annotate", tag, "--message", `Release ${tag}`, commit])
  }

  process.stdout.write(`${tag}\n`)
}

function publish(tag: string, pnpmArgs: string[]): void {
  const release = parseRelease(tag, loadCheckedGroups())
  const names = release.group.packages
    .filter(pkg => !pkg.private)
    .map(pkg => pkg.name)

  if (names.length === 0) {
    console.log(`group ${release.group.name} has no public packages to publish`)
    return
  }

  const args = [
    "--recursive",
    ...names.flatMap(name => ["--filter", name]),
    "publish",
    "--tag",
    release.version.distTag,
    ...pnpmArgs,
  ]

  console.log(`pnpm ${args.join(" ")}`)
  const result = spawnSync("pnpm", args, { cwd: REPO_ROOT, stdio: "inherit" })

  if (result.error) {
    throw new Error(`Could not run pnpm: ${result.error.message}`)
  }
  if (result.status !== 0) {
    throw new Error(`pnpm publish failed with status ${result.status}`)
  }
}

/* Versions and tags */

type Prerelease = { readonly channel: string; readonly n: number }

class Version {
  static readonly #pattern =
    /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-([a-z][a-z0-9-]*)\.(0|[1-9][0-9]*))?$/

  readonly text: string
  readonly prerelease: Prerelease | undefined

  private constructor(text: string, prerelease: Prerelease | undefined) {
    this.text = text
    this.prerelease = prerelease
  }

  /**
   * Parse X.Y.Z or X.Y.Z-<channel>.n. Returns undefined when the text isn't
   * shaped like a version, and throws when it is but uses a channel we reject.
   */
  static parse(text: string): Version | undefined {
    const match = Version.#pattern.exec(text)
    if (!match) return undefined

    const [, channel, n] = match
    if (channel === undefined) return new Version(text, undefined)

    // latest is the stable dist-tag, and npm rejects dist-tags that look like
    // version ranges.
    if (channel === "latest" || /^v[0-9]/.test(channel)) {
      throw new Error(`Invalid prerelease channel: ${channel}`)
    }
    return new Version(text, { channel, n: Number(n) })
  }

  get distTag(): string {
    const channel = this.prerelease?.channel
    if (channel === undefined) return "latest"
    return ["alpha", "beta", "rc"].includes(channel) ? "next" : channel
  }

  equals(other: Version): boolean {
    // The pattern rejects leading zeros, so equal versions have equal text.
    return this.text === other.text
  }

  toString(): string {
    return this.text
  }
}

/** "v" or "<name>-v". */
type TagPrefix = Brand<string, "TagPrefix">

function parseTagPrefix(text: string): TagPrefix | undefined {
  return /^(?:[a-z0-9][a-z0-9-]*-)?v$/.test(text)
    ? (text as TagPrefix)
    : undefined
}

/** What every view of a group, current or historical, knows. */
type GroupVersion = {
  readonly name: string
  readonly version: Version
  readonly tagPrefix: TagPrefix
}

function releaseTag(group: GroupVersion): string {
  return `${group.tagPrefix}${group.version}`
}

/** A tag that is well formed and has the prefix of one of the groups. */
type TagRef<G extends GroupVersion> = {
  readonly tag: string
  readonly group: G
  readonly version: Version
}

function parseTag<G extends GroupVersion>(
  tag: string,
  groups: readonly G[]
): TagRef<G> {
  for (const group of groups) {
    if (!tag.startsWith(group.tagPrefix)) continue

    // Tag prefixes are "v" or "<name>-v" and versions start with a digit, so
    // at most one group can match a well-formed tag.
    const version = Version.parse(tag.slice(group.tagPrefix.length))
    if (version) return { tag, group, version }
  }

  const prefixes = groups.map(group => group.tagPrefix).join(", ")
  throw new Error(
    `Expected <prefix>X.Y.Z or <prefix>X.Y.Z-<channel>.n with a group tag prefix (${prefixes}), got: ${tag}`
  )
}

/** The tag of a group's current version, in a repository that is synced. */
type Release = Brand<TagRef<Group>, "Release">

function parseRelease(tag: string, groups: SyncedGroups): Release {
  const ref = parseTag(tag, groups)
  if (!ref.version.equals(ref.group.version)) {
    throw new Error(
      `Tag ${tag} does not match group ${ref.group.name} version ${ref.group.version}`
    )
  }
  return ref as Release
}

function findGroup<G extends GroupVersion>(
  groups: readonly G[],
  name: string
): G {
  const group = groups.find(group => group.name === name)
  if (!group) {
    throw new Error(
      `Unknown release group ${name}; groups are: ${groups.map(group => group.name).join(", ")}`
    )
  }
  return group
}

/* Configuration */

/** A package directory relative to the repository root, using "/". */
type PackageDir = Brand<string, "PackageDir">

/** A group as release-groups.json describes it, before the workspace. */
type GroupSpec = GroupVersion & {
  readonly dirs: readonly PackageDir[]
  readonly changelog: string
}

const GROUP_KEYS = ["version", "tagPrefix", "packages", "changelog"]

function readConfig(): GroupSpec[] {
  return parseConfig(readFileSync(CONFIG_PATH, "utf8"), CONFIG_FILE)
}

function parseConfig(contents: string, source: string): GroupSpec[] {
  const config = parseJson(contents, source)
  if (!isRecord(config) || Object.keys(config).length === 0) {
    throw new Error(`${source} must be an object mapping group names to groups`)
  }

  const groups = Object.entries(config).map(([name, group]) =>
    parseGroupSpec(name, group, source)
  )

  const prefixes = new Map<string, string>()
  for (const group of groups) {
    const other = prefixes.get(group.tagPrefix)
    if (other !== undefined) {
      throw new Error(
        `${source}: groups ${other} and ${group.name} share tag prefix ${group.tagPrefix}`
      )
    }
    prefixes.set(group.tagPrefix, group.name)
  }

  return groups
}

function parseGroupSpec(
  name: string,
  group: unknown,
  source: string
): GroupSpec {
  const where = `${source}: group ${JSON.stringify(name)}`

  if (!/^[a-z][a-z0-9-]*$/.test(name)) {
    throw new Error(
      `${where} must be named with lowercase letters, digits, and hyphens`
    )
  }
  if (!isRecord(group)) throw new Error(`${where} must be an object`)

  const unknownKeys = Object.keys(group).filter(
    key => !GROUP_KEYS.includes(key)
  )
  if (unknownKeys.length > 0) {
    throw new Error(`${where} has unknown keys: ${unknownKeys.join(", ")}`)
  }

  let version: Version | undefined
  try {
    version =
      typeof group.version === "string"
        ? Version.parse(group.version)
        : undefined
  } catch (error) {
    throw new Error(`${where}: ${errorMessage(error)}`)
  }
  if (!version) {
    throw new Error(
      `${where} version must be X.Y.Z or X.Y.Z-<channel>.n, got: ${JSON.stringify(group.version)}`
    )
  }

  const tagPrefix =
    typeof group.tagPrefix === "string"
      ? parseTagPrefix(group.tagPrefix)
      : undefined
  if (!tagPrefix) {
    throw new Error(
      `${where} tagPrefix must be "v" or "<name>-v", got: ${JSON.stringify(group.tagPrefix)}`
    )
  }

  const { packages } = group
  if (
    !Array.isArray(packages) ||
    packages.length === 0 ||
    !packages.every(dir => typeof dir === "string")
  ) {
    throw new Error(
      `${where} packages must be a non-empty array of package directories`
    )
  }
  const dirs = packages.map(dir => {
    const parsed = parsePackageDir(dir)
    if (!parsed) {
      throw new Error(
        `${where} package must be a directory relative to the repository root, such as "packages/automerge-repo", got: ${JSON.stringify(dir)}`
      )
    }
    return parsed
  })
  const duplicate = dirs.find((dir, i) => dirs.indexOf(dir) !== i)
  if (duplicate !== undefined) {
    throw new Error(`${where} lists ${duplicate} more than once`)
  }

  const { changelog = "CHANGELOG.md" } = group
  if (
    typeof changelog !== "string" ||
    /[\\:]/.test(changelog) ||
    changelog.includes("\0") ||
    changelog.split("/").some(part => !part || part === "." || part === "..")
  ) {
    throw new Error(
      `${where} changelog must be a file path relative to the repository root`
    )
  }

  return { name, version, tagPrefix, dirs, changelog }
}

function parsePackageDir(text: string): PackageDir | undefined {
  // Packages are listed explicitly, so reject anything that looks like a
  // glob or negation as well as paths not relative to the root.
  if (
    text.length === 0 ||
    text.startsWith("/") ||
    text.startsWith(".") ||
    text.endsWith("/") ||
    /[*!]/.test(text)
  ) {
    return undefined
  }
  return text as PackageDir
}

/** A commit ID, resolved from a commitish. */
type Commit = Brand<string, "Commit">

function resolveCommit(commitish: string): Commit {
  const result = git(
    ["rev-parse", "--verify", "--end-of-options", `${commitish}^{commit}`],
    { allowFailure: true }
  )

  if (result.status !== 0) {
    throw new Error(`Invalid commitish: ${commitish}`)
  }

  return result.stdout.trim() as Commit
}

/**
 * The groups' versions at a commit. History only needs versions and tag
 * prefixes, so this doesn't require the workspace at that commit.
 */
function parseVersionsAt(commit: Commit): GroupVersion[] {
  const exists = git(["cat-file", "-e", `${commit}:${CONFIG_FILE}`], {
    allowFailure: true,
  })

  if (exists.status === 0) {
    return parseConfig(
      git(["show", `${commit}:${CONFIG_FILE}`]).stdout,
      `${CONFIG_FILE} at ${commit}`
    )
  }

  // Before release groups existed, the root package.json version was the one
  // version of every package, released with "v" tags. Reading such commits as
  // a default group means the commit introducing release groups doesn't look
  // like a new release.
  const source = `package.json at ${commit}`
  const rootPackage = parseJson(
    git(["show", `${commit}:package.json`]).stdout,
    source
  )
  const version =
    isRecord(rootPackage) && typeof rootPackage.version === "string"
      ? Version.parse(rootPackage.version)
      : undefined
  if (!version) {
    throw new Error(
      `Missing ${CONFIG_FILE} at ${commit} and no legacy version in ${source}`
    )
  }
  return [{ name: "default", version, tagPrefix: "v" as TagPrefix }]
}

/* Workspace */

type WorkspacePackage = {
  readonly dir: PackageDir
  readonly manifestPath: string
  readonly name: string
  /** The version in the manifest, which bump rewrites and check compares. */
  readonly version: string | undefined
  readonly private: boolean
}

function readWorkspace(): WorkspacePackage[] {
  const result = run("pnpm", ["list", "--recursive", "--depth", "-1", "--json"])
  const list = parseJson(result.stdout, "pnpm package list")

  if (!Array.isArray(list)) {
    throw new Error("Expected pnpm package list to be an array")
  }

  return list
    .map((entry: unknown): WorkspacePackage | undefined => {
      if (
        !isRecord(entry) ||
        typeof entry.path !== "string" ||
        entry.path.length === 0
      ) {
        throw new Error("Missing package path in pnpm package list")
      }
      const manifestPath = path.join(entry.path, "package.json")
      if (manifestPath === ROOT_PACKAGE_PATH) return undefined

      const manifest = readManifest(manifestPath)
      if (typeof manifest.name !== "string") {
        throw new Error(`Missing name in ${manifestPath}`)
      }
      return {
        dir: path
          .relative(REPO_ROOT, entry.path)
          .split(path.sep)
          .join("/") as PackageDir,
        manifestPath,
        name: manifest.name,
        version:
          typeof manifest.version === "string" ? manifest.version : undefined,
        private: manifest.private === true,
      }
    })
    .filter(pkg => pkg !== undefined)
    .sort((a, b) => a.dir.localeCompare(b.dir))
}

/** A group with its workspace packages. */
type Group = GroupVersion & { readonly packages: readonly WorkspacePackage[] }

/**
 * Join the configuration with the workspace. Fails, listing every problem,
 * unless each workspace package is listed by exactly one group and each listed
 * directory is a workspace package.
 */
function resolveGroups(
  specs: readonly GroupSpec[],
  workspace: readonly WorkspacePackage[]
): Group[] {
  const problems: string[] = []
  const byDir = new Map(workspace.map(pkg => [pkg.dir, pkg]))

  for (const spec of specs) {
    for (const dir of spec.dirs) {
      if (!byDir.has(dir)) {
        problems.push(
          `group ${spec.name} lists ${dir}, which is not a workspace package`
        )
      }
    }
  }

  for (const pkg of workspace) {
    const owners = specs.filter(spec => spec.dirs.includes(pkg.dir))
    if (owners.length === 0) {
      problems.push(`${pkg.dir} is not in any group`)
    } else if (owners.length > 1) {
      problems.push(
        `${pkg.dir} is in more than one group: ${owners.map(spec => spec.name).join(", ")}`
      )
    }
  }

  if (problems.length > 0) {
    throw new Error(
      `Invalid release groups in ${CONFIG_FILE}:\n${indent(problems)}`
    )
  }

  return specs.map(({ dirs, ...group }) => ({
    ...group,
    packages: workspace.filter(pkg => dirs.includes(pkg.dir)),
  }))
}

function loadGroups(): Group[] {
  return resolveGroups(readConfig(), readWorkspace())
}

/** Groups whose packages' manifests all have the group's version. */
type SyncedGroups = Brand<readonly Group[], "SyncedGroups">

function requireSynced(groups: readonly Group[]): SyncedGroups {
  const mismatches = groups.flatMap(group =>
    group.packages
      .filter(pkg => pkg.version !== group.version.text)
      .map(
        pkg =>
          `${pkg.dir}/package.json: ${pkg.version ?? "<missing>"} (group ${group.name} is ${group.version})`
      )
  )

  if (mismatches.length > 0) {
    throw new Error(
      `Package versions do not match their groups (run \`pnpm version:bump\`):\n${indent(mismatches)}`
    )
  }

  return groups as SyncedGroups
}

// GitHub can't run our script to decide which tags trigger a workflow, so the
// release workflow lists one tag pattern per group. Catch a group that was
// added without its pattern before its release silently never runs.
function requireTriggers(groups: readonly GroupVersion[]): void {
  const workflow = readFileSync(RELEASE_WORKFLOW_PATH, "utf8")
  const patterns = new Set(
    [...workflow.matchAll(/^\s*-\s*["']([^"']+)["']\s*$/gm)].map(m => m[1])
  )
  const missing = groups.filter(group => !patterns.has(`${group.tagPrefix}*`))

  if (missing.length > 0) {
    throw new Error(
      `${path.relative(REPO_ROOT, RELEASE_WORKFLOW_PATH)} is not triggered by the tags of:\n${indent(
        missing.map(
          group => `${group.name}: add "${group.tagPrefix}*" to on.push.tags`
        )
      )}`
    )
  }
}

/** Everything check verifies about the current tree. */
function loadCheckedGroups(): SyncedGroups {
  const groups = requireSynced(loadGroups())
  requireTriggers(groups)
  return groups
}

/* Helpers */

type Manifest = Record<string, unknown>

function readManifest(manifestPath: string): Manifest {
  const manifest = parseJson(readFileSync(manifestPath, "utf8"), manifestPath)
  if (!isRecord(manifest)) {
    throw new Error(`Expected ${manifestPath} to contain an object`)
  }
  return manifest
}

function describeGroups(groups: readonly GroupVersion[]): string {
  return groups.map(group => `${group.name} ${group.version}`).join(", ")
}

function indent(lines: readonly string[]): string {
  return lines.map(line => `  ${line}`).join("\n")
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function parseJson(contents: string, source: string): unknown {
  try {
    return JSON.parse(contents)
  } catch (error) {
    throw new Error(`Could not parse ${source}: ${errorMessage(error)}`)
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function git(
  args: string[],
  { allowFailure = false } = {}
): SpawnSyncReturns<string> {
  return run("git", args, { allowFailure })
}

function run(
  command: string,
  args: string[],
  { allowFailure = false } = {}
): SpawnSyncReturns<string> {
  const result = spawnSync(command, args, {
    cwd: REPO_ROOT,
    encoding: "utf8",
  })

  if (result.status === null && result.error) {
    throw new Error(`Could not run ${command}: ${result.error.message}`)
  }

  if (result.status !== 0 && !allowFailure) {
    const detail = result.stderr.trim() || result.stdout.trim()
    throw new Error(detail || `${command} ${args.join(" ")} failed`)
  }

  return result
}

try {
  execute(parseCommand(process.argv.slice(2)))
} catch (error) {
  console.error(errorMessage(error))
  process.exitCode = 1
}
