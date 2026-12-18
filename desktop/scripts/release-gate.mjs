#!/usr/bin/env node
/**
 * The release gate: no build is made unless
 *
 *   1. its version is higher than every version already published. Never the same version again,
 *      not even a rebuild with a new build number or a signed build after an unsigned one: the
 *      installed app compares versions only, so a same-version build would never reach anybody.
 *      Windows and macOS of one release are built from one commit and published together, in one
 *      manifest, so neither platform needs an exception.
 *   2. `desktop/RELEASES.md` has an entry for that version saying what is new and what changed.
 *
 * "Published" is read from the AICOUNTLY Dev Lab, not from GitHub: the S0 downloads publisher
 * (scripts/ops/s0/remote-downloads-v1) replies on Dev Lab to every build it publishes, and
 * `scripts/devlab-published.ps1` collects those receipts into a file this reads. Run that first,
 * in a PowerShell 7 window signed in to Dev Lab. The S0 publisher refuses a version that is not
 * higher too, so this is the early half of the same rule, before an hour is spent building.
 *
 * Run by release-local.ps1. The macOS build (GitHub, build only) runs --notes-only. No dependencies.
 *
 *   node scripts/release-gate.mjs --version 2.0.0 --build 202612121530 --published ../release-evidence/published-from-devlab.json
 *   node scripts/release-gate.mjs --version 2.0.0 --notes-only
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const PLACEHOLDER = /^(todo|tbd|tbc|n\/a|none|nothing|\.+|-+|x+|…)$/i

/** `2.0.0` → [2, 0, 0]; null when it is not a version. A pre-release suffix is ignored. */
export function parseVersion(text) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?$/.exec(String(text).trim())
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null
}

export function compareVersions(a, b) {
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index] < b[index] ? -1 : 1
  }
  return 0
}

/** The Dev Lab account the S0 publisher replies as, and the first line of its reply. */
export const PUBLISHER_LOGIN = 'lab-migration'
export const RECEIPT = /^Remote (\d+\.\d+\.\d+) \(build (\d{12}), (beta|production)\) is published on downloads\.aicountly\.com\./

/** A publisher reply → { version, build, channel }; null for anything else. */
export function parseReceipt(body) {
  const match = RECEIPT.exec(String(body ?? ''))
  return match ? { version: match[1], build: match[2], channel: match[3] } : null
}

/** How old a published-versions file may be, in hours: it must describe now, not last week. */
export const MAX_AGE_HOURS = 6

/**
 * The published releases out of a file from devlab-published.ps1, or a reason it cannot be trusted.
 * → { releases: [{ version, build }] } or { problem: '…' }
 */
export function readPublished(text, now = new Date()) {
  let doc
  try {
    doc = JSON.parse(String(text).replace(/^﻿/, ''))
  } catch {
    return { problem: 'the published-versions file is not JSON.' }
  }
  if (doc?.source !== 'dev-lab' || doc?.repo !== 'aicountly/remote-aicountly' || !Array.isArray(doc?.releases)) {
    return { problem: 'the published-versions file is not a Dev Lab record for aicountly/remote-aicountly.' }
  }
  const read = new Date(doc.read_at)
  if (Number.isNaN(read.getTime())) return { problem: 'the published-versions file has no read_at time.' }
  const age = (now.getTime() - read.getTime()) / 3_600_000
  if (age > MAX_AGE_HOURS || age < -0.25) {
    return { problem: `the published versions were read from Dev Lab at ${doc.read_at}, more than ${MAX_AGE_HOURS} hours ago. Read them again.` }
  }
  const releases = doc.releases.filter((r) => parseVersion(r?.version) && /^\d{12}$/.test(String(r?.build)))
  // Remote 2.2.1 was published through Dev Lab before this file existed, so an empty list
  // means the read went wrong (another account, a missing page), not that nothing was ever published.
  if (releases.length === 0) return { problem: 'no publish receipts were found on Dev Lab, so the published versions are unknown.' }
  return { releases }
}

/** Why this version and build may not be released, given what is already published; null when it may. */
export function versionProblem(version, build, published) {
  const wanted = parseVersion(version)
  if (!wanted) return `'${version}' is not a version (expected something like 2.0.1).`
  if (!/^\d{12}$/.test(String(build))) return `'${build}' is not a build number (twelve digits, yyyyMMddHHmm).`

  let highest = null
  for (const release of published) {
    const parsed = parseVersion(release.version)
    if (parsed && (!highest || compareVersions(parsed, parseVersion(highest.version)) > 0)) highest = release
  }
  if (!highest) return null

  const order = compareVersions(wanted, parseVersion(highest.version))
  if (order === 0) {
    return `Version ${version} is already published (build ${highest.build}). Every release needs a new, higher version, even a rebuild: raise it in desktop/Cargo.toml, desktop/package.json and desktop/src-tauri/tauri.conf.json, and add its entry to desktop/RELEASES.md.`
  }
  if (order < 0) {
    return `Version ${version} is lower than ${highest.version}, which is already published (build ${highest.build}). Raise the version in desktop/Cargo.toml, desktop/package.json and desktop/src-tauri/tauri.conf.json above it.`
  }
  return null
}

/** The `## <version>` entry of RELEASES.md as { heading: [bullets] }, or null when there is none. */
export function releaseEntry(markdown, version) {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n')
  const start = lines.findIndex((line) => new RegExp(`^##\\s+v?${version.replace(/\./g, '\\.')}(\\s|$)`).test(line))
  if (start < 0) return null

  const sections = {}
  let current = null
  for (const line of lines.slice(start + 1)) {
    if (/^##\s/.test(line)) break
    const heading = /^###\s+(.+?)\s*$/.exec(line)
    if (heading) {
      current = heading[1].toLowerCase().replace(/[’']/g, "'")
      sections[current] = []
      continue
    }
    const bullet = /^\s*[-*]\s+(.+?)\s*$/.exec(line)
    if (bullet && current) sections[current].push(bullet[1])
  }

  return sections
}

/** Why the notes for this version are not good enough; null when they are. */
export function notesProblem(markdown, version) {
  const entry = releaseEntry(markdown, version)
  if (!entry) {
    return `desktop/RELEASES.md has no entry for ${version}. Add "## ${version}" with "### What's new" and "### What changed" before releasing.`
  }

  for (const heading of ["what's new", 'what changed']) {
    const written = (entry[heading] ?? []).filter((item) => item.length >= 12 && !PLACEHOLDER.test(item))
    if (written.length === 0) {
      return `The ${version} entry in desktop/RELEASES.md says nothing under "### ${heading === "what's new" ? "What's new" : 'What changed'}". Write at least one full line there (not a placeholder).`
    }
  }

  return null
}

export function main(argv, now = new Date()) {
  const value = (name) => {
    const index = argv.indexOf(`--${name}`)
    return index >= 0 ? argv[index + 1] : undefined
  }
  const version = value('version')
  const build = value('build')
  const publishedFile = value('published')
  // The macOS build on GitHub, which cannot reach Dev Lab: the notes only. The version was checked by
  // release-local.ps1 for the same commit, and the S0 publisher checks it again.
  const notesOnly = argv.includes('--notes-only')
  if (!version || (!notesOnly && (!build || !publishedFile))) {
    console.error('usage: release-gate.mjs --version <x.y.z> (--build <yyyyMMddHHmm> --published <file> | --notes-only)')
    return 2
  }

  const desktop = join(dirname(fileURLToPath(import.meta.url)), '..')
  let notes = ''
  try {
    notes = readFileSync(join(desktop, 'RELEASES.md'), 'utf8')
  } catch {
    console.error('RELEASE BLOCKED: desktop/RELEASES.md is missing.')
    return 1
  }

  if (notesOnly) {
    const missing = notesProblem(notes, version)
    if (missing) {
      console.error(`PUBLISHING BLOCKED: ${missing}`)
      return 1
    }
    console.log(`Release notes found for ${version} in desktop/RELEASES.md.`)
    return 0
  }

  // Not knowing is not permission: a release that cannot be checked is not made.
  let text
  try {
    text = readFileSync(publishedFile, 'utf8')
  } catch (error) {
    console.error(`RELEASE BLOCKED: the published versions could not be read from ${publishedFile} (${error.code ?? error.message}).`)
    console.error('Read them from Dev Lab first, in a PowerShell 7 window signed in with devlab login:')
    console.error('  & ./desktop/scripts/devlab-published.ps1')
    return 1
  }
  const published = readPublished(text, now)
  if (published.problem) {
    console.error(`RELEASE BLOCKED: ${published.problem}`)
    console.error('Read them again in a Dev Lab window: & ./desktop/scripts/devlab-published.ps1')
    return 1
  }

  const problem = versionProblem(version, build, published.releases) ?? notesProblem(notes, version)
  if (problem) {
    console.error(`RELEASE BLOCKED: ${problem}`)
    return 1
  }

  const top = published.releases.map((r) => r.version).sort((a, b) => compareVersions(parseVersion(b), parseVersion(a)))[0]
  console.log(`Release gate passed: ${version} (build ${build}) is higher than ${top}, the highest version published (Dev Lab), and has its notes in desktop/RELEASES.md.`)
  return 0
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exit(main(process.argv.slice(2)))
}
