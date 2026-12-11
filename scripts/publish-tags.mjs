#!/usr/bin/env node
// Tag what the registry has, immediately, and never fail on a tag that already exists.
//
// The release run published at 06:01 and changesets/action did not push its tags until 08:01;
// a human tagged by hand at 06:09 to keep the record aligned, and the action's later push was
// rejected `already exists`, leaving the workflow red over a release that was correct. Two
// properties remove that race: the tags are pushed in the same job as the publish, and a tag
// that is already there (local or remote) is skipped rather than reported as a failure.
import { execFileSync } from "node:child_process"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

const root = process.cwd()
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

const packages = []
for (const entry of readdirSync(join(root, "packages"), { withFileTypes: true })) {
  if (!entry.isDirectory()) continue
  const manifestPath = join(root, "packages", entry.name, "package.json")
  try {
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"))
    if (manifest.private === true || typeof manifest.name !== "string") continue
    if (manifest.name.startsWith("@autotelic/") === false) continue
    packages.push({ name: manifest.name, version: manifest.version })
  } catch {
    // A package without a readable manifest is not a release; nothing to tag.
  }
}

const dryRun = process.argv.includes("--dry-run")
let created = 0
let skipped = 0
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
  if (!release.ok) tryRun("gh", ["release", "create", tag, "--title", tag, "--generate-notes"])
  created += 1
  console.log("publish-tags: " + tag)
}

console.log("publish-tags: " + String(created) + " tagged, " + String(skipped) + " already there")
