import assert from 'node:assert/strict'
import { test } from 'node:test'
import { notesProblem, parseTag, versionProblem } from './release-gate.mjs'

const TAGS = ['desktop-v1.0.0-beta-b202612120350', 'desktop-v1.0.0-beta-b202612120506', 'desktop-v2.0.0-beta-b202612121530', 'something-else']

test('a tag gives its version and build', () => {
  assert.deepEqual(parseTag('desktop-v1.0.0-beta-b202612120506'), { version: '1.0.0', build: '202612120506' })
  assert.deepEqual(parseTag('desktop-v2.1.3-b202701010101'), { version: '2.1.3', build: '202701010101' })
  assert.equal(parseTag('v1.0.0'), null)
})

test('a new, higher version passes', () => {
  assert.equal(versionProblem('2.0.1', '202612131000', TAGS), null)
})

test('the same version and build passes: the second platform, or the signed build', () => {
  assert.equal(versionProblem('2.0.0', '202612121530', TAGS), null)
})

test('a version already released from another build is refused', () => {
  assert.match(versionProblem('2.0.0', '202612131000', TAGS), /already released as build 202612121530/)
})

test('a version lower than one already released is refused', () => {
  assert.match(versionProblem('1.9.9', '202612131000', TAGS), /lower than 2\.0\.0/)
})

test('nonsense is refused', () => {
  assert.match(versionProblem('two', '202612131000', []), /not a version/)
  assert.match(versionProblem('2.0.1', '12', []), /not a build number/)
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
