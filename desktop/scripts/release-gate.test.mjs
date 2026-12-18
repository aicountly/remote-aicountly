import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { main, notesProblem, parseReceipt, readPublished, versionProblem } from './release-gate.mjs'

const PUBLISHED = [
  { version: '2.2.0', build: '202612160722' },
  { version: '2.2.1', build: '202612161155' },
]

test("the S0 publisher's Dev Lab reply gives the version, build and channel", () => {
  const reply = 'Remote 2.2.1 (build 202612161155, beta) is published on downloads.aicountly.com.\n\n- Files: 7 written'
  assert.deepEqual(parseReceipt(reply), { version: '2.2.1', build: '202612161155', channel: 'beta' })
  assert.equal(parseReceipt('Remote downloads publish **failed** for 2.3.0 b202612180000: `x`.'), null)
  assert.equal(parseReceipt('/publish downloads 2.2.1 b202612161155 ' + 'a'.repeat(64)), null)
  assert.equal(parseReceipt(undefined), null)
})

test('a new, higher version passes', () => {
  assert.equal(versionProblem('2.3.0', '202612180000', PUBLISHED), null)
})

test('the published version again is refused, even as the same build', () => {
  assert.match(versionProblem('2.2.1', '202612161155', PUBLISHED), /already published \(build 202612161155\)/)
  assert.match(versionProblem('2.2.1', '202612180000', PUBLISHED), /already published/)
})

test('a version lower than one already published is refused', () => {
  assert.match(versionProblem('2.2.0', '202612180000', PUBLISHED.slice(1)), /lower than 2\.2\.1/)
  assert.match(versionProblem('2.1.9', '202612180000', PUBLISHED), /lower than 2\.2\.1/)
})

test('versions compare as numbers, not text', () => {
  assert.match(versionProblem('2.9.0', '202612180000', [{ version: '2.10.0', build: '202612170000' }]), /lower than 2\.10\.0/)
  assert.equal(versionProblem('2.10.0', '202612180000', [{ version: '2.9.0', build: '202612170000' }]), null)
})

test('nonsense is refused', () => {
  assert.match(versionProblem('two', '202612131000', []), /not a version/)
  assert.match(versionProblem('2.0.1', '12', []), /not a build number/)
})

const NOW = new Date('2026-12-18T10:00:00Z')
const record = (over = {}) => JSON.stringify({
  source: 'dev-lab', repo: 'aicountly/remote-aicountly', read_at: '2026-12-18T09:30:00Z',
  releases: [{ version: '2.2.1', build: '202612161155', channel: 'beta' }], ...over,
})

test('a fresh Dev Lab record is read, with or without a byte-order mark', () => {
  assert.deepEqual(readPublished(record(), NOW).releases, [{ version: '2.2.1', build: '202612161155', channel: 'beta' }])
  assert.equal(readPublished('﻿' + record(), NOW).releases.length, 1)
})

test('a record that cannot be trusted is refused', () => {
  assert.match(readPublished('not json', NOW).problem, /not JSON/)
  assert.match(readPublished(record({ source: 'github' }), NOW).problem, /not a Dev Lab record/)
  assert.match(readPublished(record({ repo: 'aicountly/connect-aicountly' }), NOW).problem, /not a Dev Lab record/)
  assert.match(readPublished(record({ read_at: '2026-12-18T03:00:00Z' }), NOW).problem, /more than 6 hours ago/)
  assert.match(readPublished(record({ read_at: 'yesterday-ish' }), NOW).problem, /no read_at/)
  // Empty means the read went wrong: 2.2.1 has been published through Dev Lab since 16 Dec 2026.
  assert.match(readPublished(record({ releases: [] }), NOW).problem, /no publish receipts/)
})

const NOTES = `# Releases

## 2.0.1

### What's new
- Contacts can be edited from Remote.

### What changed
- The version now goes up with every release.

## 2.0.0

### What's new
- TODO

### What changed
- The left menu follows the approved design.
`

test('written notes pass', () => {
  assert.equal(notesProblem(NOTES, '2.0.1'), null)
  assert.equal(notesProblem(NOTES.replace(/\n/g, '\r\n'), '2.0.1'), null)
})

test('a version with no entry is refused', () => {
  assert.match(notesProblem(NOTES, '2.0.2'), /no entry for 2\.0\.2/)
})

test('a placeholder is not notes', () => {
  assert.match(notesProblem(NOTES, '2.0.0'), /says nothing under "### What's new"/)
})

test('a missing section is refused', () => {
  assert.match(notesProblem("## 3.0.0\n\n### What's new\n- A whole new thing arrives here.\n", '3.0.0'), /What changed/)
})

// The whole command, against this repository's own desktop/RELEASES.md (it has 2.3.0's notes).
test('the command line: a build needs the Dev Lab record; the macOS build checks the notes only', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gate-'))
  const file = join(dir, 'published.json')
  writeFileSync(file, record({ read_at: new Date().toISOString() }))
  const quiet = (fn) => {
    const { log, error } = console
    console.log = console.error = () => {}
    try { return fn() } finally { Object.assign(console, { log, error }) }
  }
  assert.equal(quiet(() => main(['--version', '2.3.0', '--build', '202612180000', '--published', file])), 0)
  assert.equal(quiet(() => main(['--version', '2.2.1', '--build', '202612180000', '--published', file])), 1)
  assert.equal(quiet(() => main(['--version', '2.3.0', '--build', '202612180000', '--published', join(dir, 'missing.json')])), 1)
  assert.equal(quiet(() => main(['--version', '2.3.0', '--build', '202612180000'])), 2)
  assert.equal(quiet(() => main(['--version', '2.3.0', '--notes-only'])), 0)
})
