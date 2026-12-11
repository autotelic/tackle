#!/usr/bin/env node
// Tag what the registry has, immediately, and never fail on a tag that already exists.
//
// The release run published at 06:01 and changesets/action did not push its tags until 08:01; a
// human tagged by hand at 06:09 to keep the record aligned, and the action's later push was
// rejected `already exists`, leaving the workflow red over a release that was correct. Two
// properties remove that race: tags are pushed in the same job as the publish, and a tag that is
// already there (local or remote) is skipped rather than reported as a failure.
//
// The release NOTE is the changeset body, read from the package's CHANGELOG. GitHub's
// `--generate-notes` is a different document (a commit list), and using it would make this release
// inconsistent with the ones already published. A missing section fails the step: a release that
// loses its note is the same defect as a receipt that loses its commit.
import { execFileSync } from "node:child_process"
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const root = process.cwd()
const dryRun = process.argv.includes("--dry-run")
const run = (command, args) =>
  execFileSync(command, args, {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim()
const tryRun = (command, args) => {
  try {
    return { ok: true, out: run(command, args) }
  } catch (error) {
    return { ok: false, out: String(error?.stdout ?? "") + String(error?.stderr ?? "") }
  }
}

/** The `## <version>` block of a package's changelog, up to the next heading. */
const changelogSection = (pkg) => {
  let text
  try {
    text = readFileSync(join(pkg.dir, "CHANGELOG.md"), "utf8")
  } catch {
    return undefined
  }
  const lines = text.split("\n")
  const start = lines.findIndex((line) => line.trim() === "## " + pkg.version)
  if (start < 0) return undefined
  let end = lines.length
  for (let index = start + 1; index < lines.length; index += 1) {
    if (lines[index].startsWith("## ")) {
      end = index
      break
    }
  }
  const body = lines
    .slice(start + 1, end)
    .join("\n")
    .trim()
  return body === "" ? undefined : body
}

const packages = []
for (const entry of readdirSync(join(root, "packages"), { withFileTypes: true })) {
  if (!entry.isDirectory()) continue
  try {
    const manifest = JSON.parse(
      readFileSync(join(root, "packages", entry.name, "package.json"), "utf8"),
    )
    if (manifest.private === true || typeof manifest.name !== "string") continue
    if (!manifest.name.startsWith("@autotelic/")) continue
    packages.push({
      name: manifest.name,
      version: manifest.version,
      dir: join(root, "packages", entry.name),
    })
  } catch {
    // A package without a readable manifest is not a release; nothing to tag.
  }
}

let created = 0
let skipped = 0
const missingNotes = []
for (const pkg of packages) {
  const tag = pkg.name + "@" + pkg.version
  const remote = tryRun("git", ["ls-remote", "--tags", "origin", tag])
  if (remote.ok && remote.out.trim() !== "") {
    skipped += 1
    continue
  }
  if (dryRun) {
    console.log("publish-tags: would tag " + tag)
    created += 1
    continue
  }
  if (tryRun("git", ["rev-parse", "--verify", "refs/tags/" + tag]).ok === false) {
    const tagged = tryRun("git", ["tag", tag])
    if (!tagged.ok) {
      console.error("publish-tags: could not create " + tag + ": " + tagged.out)
      continue
    }
  }
  const pushed = tryRun("git", ["push", "origin", "refs/tags/" + tag])
  if (!pushed.ok && !/already exists|up-to-date|up to date/iu.test(pushed.out)) {
    console.error("publish-tags: push failed for " + tag + ": " + pushed.out)
    continue
  }
  const release = tryRun("gh", ["release", "view", tag])
  if (!release.ok) {
    const notes = changelogSection(pkg)
    if (notes === undefined) {
      missingNotes.push(tag)
      continue
    }
    const directory = mkdtempSync(join(tmpdir(), "release-notes-"))
    const notesFile = join(directory, "notes.md")
    writeFileSync(notesFile, notes + "\n")
    const made = tryRun("gh", ["release", "create", tag, "--title", tag, "--notes-file", notesFile])
    if (!made.ok) console.error("publish-tags: release create failed for " + tag + ": " + made.out)
  }
  created += 1
  console.log("publish-tags: " + tag)
}

console.log("publish-tags: " + String(created) + " tagged, " + String(skipped) + " already there")
if (missingNotes.length > 0) {
  console.error(
    "publish-tags: no CHANGELOG section for " +
      missingNotes.join(", ") +
      " — a release must not ship without its changeset note",
  )
  process.exit(1)
}
