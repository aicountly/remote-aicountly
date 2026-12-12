#!/usr/bin/env node
/**
 * The release gate: no build is released or published unless
 *
 *   1. its version number is new. A version that already has a release from a different build
 *      is refused, and so is a version lower than one already released. The same version and
 *      build may be released again: that is the second platform (Windows and macOS are built
 *      separately from one commit), or a signed build following an unsigned one.
 *   2. `desktop/RELEASES.md` has an entry for that version saying what is new and what changed.
 *
 * Run by release-local.ps1, release-windows.yml, release-macos.yml and publish-downloads.yml.
 * It needs no dependencies.
 *
 *   node scripts/release-gate.mjs --version 2.0.0 --build 202612121530
 *   node scripts/release-gate.mjs --version 2.0.0 --notes-only      (publish-downloads.yml)
 */
import { execFileSync } from 'node:child_process'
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

/** `desktop-v1.0.0-beta-b202612120506` → { version: '1.0.0', build: '202612120506' }. */
export function parseTag(tag) {
  const match = /^desktop-v(\d+\.\d+\.\d+)(?:-[0-9A-Za-z.]+)?-b(\d{12})$/.exec(tag.trim())
  return match ? { version: match[1], build: match[2] } : null
}

/** Why this version and build may not be released, given the tags already there; null when it may. */
export function versionProblem(version, build, tags) {
  const wanted = parseVersion(version)
  if (!wanted) return `'${version}' is not a version (expected something like 2.0.1).`
  if (!/^\d{12}$/.test(String(build))) return `'${build}' is not a build number (twelve digits, yyyyMMddHHmm).`

  for (const tag of tags) {
    const released = parseTag(tag)
    if (!released) continue
    const order = compareVersions(parseVersion(released.version), wanted)

    if (order > 0) {
      return `Version ${version} is lower than ${released.version}, which is already released (${tag}). Raise the version in desktop/Cargo.toml, desktop/package.json and desktop/src-tauri/tauri.conf.json.`
    }
    if (order === 0 && released.build !== String(build)) {
      return `Version ${version} is already released as build ${released.build} (${tag}). Every release needs a new version number: raise it in desktop/Cargo.toml, desktop/package.json and desktop/src-tauri/tauri.conf.json, and add its entry to desktop/RELEASES.md.`
    }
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

function releasedTags(cwd) {
  const out = execFileSync('git', ['ls-remote', '--tags', 'origin', 'refs/tags/desktop-v*'], { cwd, encoding: 'utf8' })
  return out
    .split('\n')
    .map((line) => line.split('\t')[1] ?? '')
    .filter((ref) => ref && !ref.endsWith('^{}'))
    .map((ref) => ref.replace('refs/tags/', ''))
}

function main(argv) {
  const value = (name) => {
    const index = argv.indexOf(`--${name}`)
    return index >= 0 ? argv[index + 1] : undefined
  }
  const version = value('version')
  const build = value('build')
  // Publishing an existing release: its number was checked when it was built, its notes are checked again.
  const notesOnly = argv.includes('--notes-only')
  if (!version || (!build && !notesOnly)) {
    console.error('usage: release-gate.mjs --version <x.y.z> (--build <yyyyMMddHHmm> | --notes-only)')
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

  let tags
  try {
    tags = releasedTags(desktop)
  } catch (error) {
    // Not knowing is not permission: a release that cannot be checked is not made.
    console.error(`RELEASE BLOCKED: the released versions could not be read from origin (${error.message.split('\n')[0]}).`)
    return 1
  }

  const problem = versionProblem(version, build, tags) ?? notesProblem(notes, version)
  if (problem) {
    console.error(`RELEASE BLOCKED: ${problem}`)
    return 1
  }

  console.log(`Release gate passed: ${version} (build ${build}) is a new number and has its notes in desktop/RELEASES.md.`)
  return 0
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exit(main(process.argv.slice(2)))
}
