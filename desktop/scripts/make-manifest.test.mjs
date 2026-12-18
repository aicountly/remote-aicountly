/**
 * What a release is allowed to tell the website about itself.
 *
 * The download page puts a button on whatever this file describes, so a
 * mistake here is a broken download or, worse, a working download of the
 * wrong thing. These cover the two jobs: naming a build so it can be a URL,
 * and refusing to describe a release that does not add up.
 *
 * Run with `npm run test:scripts` (node's own runner — vitest in this package
 * only looks at the window's sources, and this is a build script).
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'

import {
  buildOf,
  canonicalName,
  classify,
  crc32,
  labelFor,
  makeManifest,
  parseSums,
  peIsSigned,
  storedZip,
  ZIPPED_INSTALLER,
} from './make-manifest.mjs'

const made = []

async function release(files) {
  const dir = await mkdtemp(join(tmpdir(), 'aic-release-'))
  made.push(dir)
  for (const [name, body] of Object.entries(files)) {
    await writeFile(join(dir, name), body)
  }
  return dir
}

const sha = (body) => createHash('sha256').update(body).digest('hex')

after(async () => {
  const { rm } = await import('node:fs/promises')
  await Promise.all(made.map((dir) => rm(dir, { recursive: true, force: true })))
})

/**
 * A PE just real enough to be read: DOS stub, PE signature, an optional
 * header of the given flavour, and a certificate-table entry whose size is
 * the only thing under test.
 */
function fakePe({ certSize = 0, plus = true } = {}) {
  const buf = Buffer.alloc(512)
  buf.write('MZ', 0, 'ascii')
  buf.writeUInt32LE(0x80, 0x3c)
  buf.writeUInt32LE(0x00004550, 0x80) // "PE\0\0"
  const optional = 0x80 + 24
  buf.writeUInt16LE(plus ? 0x20b : 0x10b, optional)
  const directories = optional + (plus ? 112 : 96)
  const entry = directories + 4 * 8 // entry 4: the certificate table
  buf.writeUInt32LE(certSize === 0 ? 0 : 0x1000, entry) // address
  buf.writeUInt32LE(certSize, entry + 4) // size
  return buf
}

describe('peIsSigned', () => {
  it('reads a signature out of the certificate table, in either PE flavour', () => {
    for (const plus of [true, false]) {
      assert.equal(peIsSigned(fakePe({ certSize: 9000, plus })), true, `plus=${plus}`)
      assert.equal(peIsSigned(fakePe({ certSize: 0, plus })), false, `plus=${plus}`)
    }
  })

  /**
   * null rather than false: a .dmg is not unsigned just because it is not a
   * PE, and the caller has to be able to tell the two apart.
   */
  it('says nothing about bytes that are not a PE', () => {
    assert.equal(peIsSigned(Buffer.from('not an executable at all, really')), null)
    assert.equal(peIsSigned(Buffer.alloc(0)), null)
    assert.equal(peIsSigned(Buffer.from('MZ')), null, 'a DOS header and nothing else')

    const truncated = fakePe({ certSize: 9000 }).subarray(0, 0x90)
    assert.equal(peIsSigned(truncated), null, 'headers that stop early')

    const notPe = fakePe()
    notPe.writeUInt32LE(0xdeadbeef, 0x80)
    assert.equal(peIsSigned(notPe), null, 'MZ but no PE signature')
  })
})

describe('classify', () => {
  it('reads the platform, architecture and kind out of a build name', () => {
    assert.deepEqual(classify('AICountly Remote_1.0.0_x64-setup.exe'), {
      platform: 'windows',
      arch: 'x64',
      kind: 'installer',
    })
    assert.deepEqual(classify('AICountly.Remote_1.0.0_arm64-setup.exe'), {
      platform: 'windows',
      arch: 'arm64',
      kind: 'installer',
    })
    assert.deepEqual(classify('AICountly Remote_1.0.0_aarch64.dmg'), {
      platform: 'macos',
      arch: 'arm64',
      kind: 'disk-image',
    })
    assert.deepEqual(classify('Connect-0.1.0-mac-x64.zip'), {
      platform: 'macos',
      arch: 'x64',
      kind: 'archive',
    })
  })

  it('ignores what belongs to a release without being part of it', () => {
    for (const name of [
      'SHA256SUMS.txt',
      'manifest.json',
      'UNSIGNED-DEVELOPMENT-BUILD.txt',
      'INSTALL.txt',
      'Remote_1.0.0_x64-setup.exe.blockmap',
      'Remote.exe.sig',
      'AICountly Remote_1.0.0_x64.__uninstaller.exe',
      'notes.md',
    ]) {
      assert.equal(classify(name), null, `${name} is not a build`)
    }
  })
})

describe('buildOf', () => {
  it('reads the build number the release workflows put into a name', () => {
    assert.equal(buildOf('Aicountly-Remote-1.0.0-b202610301030-x64-Setup.exe'), '202610301030')
    assert.equal(buildOf('Aicountly-Remote-1.0.0-b202610301030-arm64.dmg'), '202610301030')
    assert.equal(buildOf('AICountly.Remote_1.0.0_b202610301030_x64-setup.exe'), '202610301030', 'as GitHub rewrites a name')
  })

  it('is empty for a name from before builds were numbered, or anything that only looks like one', () => {
    for (const name of [
      'AICountly Remote_1.0.0_x64-setup.exe',
      'Aicountly-Remote-1.0.0-x64-Setup.exe',
      'Aicountly-Remote-1.0.0-b2026103010-x64-Setup.exe',
      'Aicountly-Remote-1.0.0-b2026103010301-x64-Setup.exe',
      'Aicountly-Remote-1.0.0-xb202610301030-x64-Setup.exe',
    ]) {
      assert.equal(buildOf(name), '', name)
    }
  })
})

describe('canonicalName', () => {
  it('puts the build into the name, so no two builds share a URL', () => {
    assert.equal(
      canonicalName({ product: 'remote', version: '1.0.0', build: '202610301030', platform: 'windows', arch: 'x64', kind: 'installer' }),
      'Aicountly-Remote-1.0.0-b202610301030-x64-Setup.exe',
    )
    assert.equal(
      canonicalName({ product: 'remote', version: '1.0.0', build: '202610301030', platform: 'macos', arch: 'arm64', kind: 'disk-image' }),
      'Aicountly-Remote-1.0.0-b202610301030-arm64.dmg',
    )
  })

  it('refuses a build number that is not one', () => {
    assert.throws(
      () => canonicalName({ product: 'remote', version: '1.0.0', build: '../x', platform: 'windows', arch: 'x64', kind: 'installer' }),
      /not a build number/,
    )
  })

  it('names a build from before builds were numbered as it always did', () => {
    assert.equal(
      canonicalName({ product: 'remote', version: '1.0.0', platform: 'windows', arch: 'x64', kind: 'installer' }),
      'Aicountly-Remote-1.0.0-x64-Setup.exe',
    )
    assert.equal(
      canonicalName({ product: 'remote', version: '1.2.0-beta.1', platform: 'macos', arch: 'arm64', kind: 'disk-image' }),
      'Aicountly-Remote-1.2.0-beta.1-arm64.dmg',
    )
  })

  /**
   * The website refuses a file name that is not a single safe path segment,
   * which is what makes these names the point rather than a nicety.
   */
  it('produces only names the website will accept', () => {
    for (const arch of ['x64', 'arm64']) {
      for (const [platform, kind] of [
        ['windows', 'installer'],
        ['macos', 'disk-image'],
      ]) {
        const name = canonicalName({ product: 'remote', version: '1.0.0', platform, arch, kind })
        assert.match(name, /^[A-Za-z0-9][A-Za-z0-9._+-]*$/, `${name} must be one safe segment`)
      }
    }
  })

  it('refuses a build whose architecture it cannot read', () => {
    assert.throws(
      () => canonicalName({ product: 'remote', version: '1.0.0', platform: 'windows', arch: '', kind: 'installer' }),
      /architecture/,
    )
  })

  it('refuses a product it has no naming for', () => {
    assert.throws(
      () => canonicalName({ product: 'ledger', version: '1.0.0', platform: 'windows', arch: 'x64', kind: 'installer' }),
      /naming is defined/,
    )
  })
})

describe('labelFor', () => {
  it('names a build the way somebody choosing between two would', () => {
    assert.equal(labelFor('windows', 'x64'), '64-bit (most PCs)')
    assert.equal(labelFor('windows', 'arm64'), 'ARM (Snapdragon, Surface Pro X)')
    assert.equal(labelFor('macos', 'arm64'), 'Apple Silicon (M1 and later)')
    assert.equal(labelFor('macos', 'x64'), 'Intel')
    assert.equal(labelFor('linux', 'x64'), 'x64', 'an unlabelled pair falls back to the architecture')
  })
})

describe('parseSums', () => {
  it('reads both the plain and the binary-marked forms', () => {
    const sums = parseSums(`${'a'.repeat(64)}  one.exe\n${'b'.repeat(64)} *two.dmg\nrubbish\n`)
    assert.equal(sums.get('one.exe'), 'a'.repeat(64))
    assert.equal(sums.get('two.dmg'), 'b'.repeat(64))
    assert.equal(sums.size, 2)
  })

  it('keeps only the file name, so a path in the sums file cannot travel', () => {
    const sums = parseSums(`${'c'.repeat(64)}  release/nested/one.exe\n`)
    assert.deepEqual([...sums.keys()], ['one.exe'])
  })
})

describe('makeManifest', () => {
  it('renames the builds, hashes them, and describes what is now there', async () => {
    const body = 'installer bytes'
    const dir = await release({
      'AICountly Remote_1.0.0_x64-setup.exe': body,
      'SHA256SUMS.txt': `${sha(body)}  AICountly Remote_1.0.0_x64-setup.exe\n`,
    })

    const manifest = await makeManifest({
      dir,
      product: 'remote',
      version: '1.0.0',
      channel: 'production',
      signed: true,
    })

    assert.equal(manifest.product, 'remote')
    assert.equal(manifest.version, '1.0.0')
    assert.equal(manifest.channel, 'production')
    assert.match(manifest.generated, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/)

    assert.deepEqual(manifest.files, [
      {
        platform: 'windows',
        arch: 'x64',
        kind: 'installer',
        label: '64-bit (most PCs)',
        file: 'Aicountly-Remote-1.0.0-x64-Setup.exe',
        size: body.length,
        sha256: sha(body),
        signed: true,
      },
    ])

    // The file really was renamed, and the checksum file now names the
    // installer somebody will actually have downloaded.
    const present = await readdir(dir)
    assert.ok(present.includes('Aicountly-Remote-1.0.0-x64-Setup.exe'))
    assert.ok(!present.includes('AICountly Remote_1.0.0_x64-setup.exe'))
    assert.equal(
      await readFile(join(dir, 'SHA256SUMS.txt'), 'utf8'),
      `${sha(body)}  Aicountly-Remote-1.0.0-x64-Setup.exe\n`,
    )
  })

  it('orders Windows before macOS and x64 before arm64, whatever the directory said', async () => {
    const dir = await release({
      'Remote_1.0.0_arm64.dmg': 'a',
      'Remote_1.0.0_x64-setup.exe': 'b',
      'Remote_1.0.0_arm64-setup.exe': 'c',
      'Remote_1.0.0_x64.dmg': 'd',
    })

    const manifest = await makeManifest({
      dir,
      product: 'remote',
      version: '1.0.0',
      channel: 'beta',
      signed: true,
    })

    assert.deepEqual(
      manifest.files.map((file) => `${file.platform}-${file.arch}`),
      ['windows-x64', 'windows-arm64', 'macos-x64', 'macos-arm64'],
    )
  })

  /**
   * The release workflow writes SHA256SUMS.txt immediately after it builds.
   * If it disagrees with the files by the time they are published, something
   * replaced a file in between, and which of the two is right is exactly what
   * nobody can tell from here.
   */
  it('refuses to publish when SHA256SUMS.txt disagrees with the file', async () => {
    const dir = await release({
      'Remote_1.0.0_x64-setup.exe': 'the real bytes',
      'SHA256SUMS.txt': `${'f'.repeat(64)}  Remote_1.0.0_x64-setup.exe\n`,
    })

    await assert.rejects(
      makeManifest({ dir, product: 'remote', version: '1.0.0', channel: 'production', signed: true }),
      /refusing to publish/i,
    )
  })

  it('refuses to publish when two builds would take the same name', async () => {
    const dir = await release({
      'AICountly Remote_1.0.0_x64-setup.exe': 'one',
      'aicountly-remote-x64.exe': 'another',
    })

    await assert.rejects(
      makeManifest({ dir, product: 'remote', version: '1.0.0', channel: 'production', signed: true }),
      /both be published as/,
    )
  })

  /**
   * Windows and macOS are built by separate workflows that attach to the same
   * GitHub release, so each brings its own sums file. Both are read, and both
   * are replaced by one written under the published names.
   */
  it('reads every checksum file, and leaves one behind under the published names', async () => {
    const win = 'windows installer bytes'
    const mac = 'mac disk image bytes'
    const dir = await release({
      'AICountly Remote_1.0.0_x64-setup.exe': win,
      'AICountly Remote_1.0.0_aarch64.dmg': mac,
      'SHA256SUMS.txt': `${sha(win)}  AICountly Remote_1.0.0_x64-setup.exe\n`,
      'SHA256SUMS-macos.txt': `${sha(mac)}  AICountly Remote_1.0.0_aarch64.dmg\n`,
    })

    const manifest = await makeManifest({
      dir,
      product: 'remote',
      version: '1.0.0',
      channel: 'production',
      signed: true,
    })

    assert.deepEqual(
      manifest.files.map((file) => file.file),
      ['Aicountly-Remote-1.0.0-x64-Setup.exe', 'Aicountly-Remote-1.0.0-arm64.dmg'],
    )

    const present = await readdir(dir)
    assert.ok(!present.includes('SHA256SUMS-macos.txt'), 'the per-platform sums file is gone')
    assert.equal(
      await readFile(join(dir, 'SHA256SUMS.txt'), 'utf8'),
      `${sha(win)}  Aicountly-Remote-1.0.0-x64-Setup.exe\n` +
        `${sha(mac)}  Aicountly-Remote-1.0.0-arm64.dmg\n`,
    )
  })

  it('refuses to publish when two checksum files disagree about one file', async () => {
    const body = 'bytes'
    const dir = await release({
      'Remote_1.0.0_x64-setup.exe': body,
      'SHA256SUMS.txt': `${sha(body)}  Remote_1.0.0_x64-setup.exe\n`,
      'SHA256SUMS-macos.txt': `${'e'.repeat(64)}  Remote_1.0.0_x64-setup.exe\n`,
    })

    await assert.rejects(
      makeManifest({ dir, product: 'remote', version: '1.0.0', channel: 'production', signed: true }),
      /disagree about/,
    )
  })

  /**
   * The field that decides whether the website offers a build at all, and
   * whether it warns beside it. A caller that is wrong about it must not be
   * able to make an unsigned remote-access agent look signed.
   */
  it('reads signing off the Windows binary, not off what it was told', async () => {
    const dir = await release({})
    await writeFile(join(dir, 'Remote_1.0.0_x64-setup.exe'), fakePe({ certSize: 0 }))

    const manifest = await makeManifest({
      dir,
      product: 'remote',
      version: '1.0.0',
      channel: 'production',
      signed: true,
    })

    assert.equal(manifest.files[0].signed, false, 'the file has no certificate table')
  })

  it('believes a signed binary for the same reason', async () => {
    const dir = await release({})
    await writeFile(join(dir, 'Remote_1.0.0_x64-setup.exe'), fakePe({ certSize: 9000 }))

    const manifest = await makeManifest({
      dir,
      product: 'remote',
      version: '1.0.0',
      channel: 'sandbox',
      signed: false,
    })

    assert.equal(manifest.files[0].signed, true)
  })

  /**
   * A .dmg cannot answer for itself, so the caller's word is not enough: it
   * was "signed" for every beta, and every unsigned Mac build was published as
   * signed, with no warning beside it on the download page.
   */
  it('never calls a disk image signed on the caller’s word alone', async () => {
    const dir = await release({
      'Aicountly-Remote-1.0.0-b202610300826-arm64.dmg': 'disk image bytes',
      'UNSIGNED-macos.txt': 'UNSIGNED, UN-NOTARISED macOS BUILD',
    })

    const manifest = await makeManifest({ dir, product: 'remote', version: '1.0.0', channel: 'beta', signed: true })

    assert.equal(manifest.files[0].signed, false)
  })

  /** Nor when the release says nothing either way — every macOS release before the marker existed. */
  it('calls a disk image with no notarisation marker unsigned', async () => {
    const dir = await release({ 'Remote_1.0.0_aarch64.dmg': 'disk image bytes' })

    const manifest = await makeManifest({ dir, product: 'remote', version: '1.0.0', channel: 'production', signed: true })

    assert.equal(manifest.files[0].signed, false)
  })

  /** The positive word a notarising macOS build writes once codesign, Gatekeeper and stapler all passed. */
  it('calls a disk image signed when its release says it was notarised', async () => {
    const dir = await release({
      'Aicountly-Remote-1.0.0-b202610300826-arm64.dmg': 'disk image bytes',
      'Aicountly-Remote-1.0.0-b202610300826-x64.dmg': 'other disk image bytes',
      'NOTARISED-macos.txt': 'SIGNED AND NOTARISED macOS BUILD',
    })

    const manifest = await makeManifest({ dir, product: 'remote', version: '1.0.0', channel: 'production', signed: true })

    assert.deepEqual(
      manifest.files.map((file) => file.signed),
      [true, true],
    )
  })

  /** A channel that does not sign can take a signature away, never vouch for one. */
  it('lets no sandbox build claim a notarisation', async () => {
    const dir = await release({
      'Remote_1.0.0_aarch64.dmg': 'disk image bytes',
      'NOTARISED-macos.txt': 'SIGNED AND NOTARISED macOS BUILD',
    })

    const manifest = await makeManifest({ dir, product: 'remote', version: '1.0.0', channel: 'sandbox', signed: false })

    assert.equal(manifest.files[0].signed, false)
  })

  /** The marker is about macOS; a Windows installer still answers from its own certificate table. */
  it('reads a Windows installer’s signature off the file even beside a macOS marker', async () => {
    const dir = await release({ 'NOTARISED-macos.txt': 'SIGNED AND NOTARISED macOS BUILD' })
    await writeFile(join(dir, 'Remote_1.0.0_x64-setup.exe'), fakePe({ certSize: 0 }))

    const manifest = await makeManifest({ dir, product: 'remote', version: '1.0.0', channel: 'production', signed: true })

    assert.equal(manifest.files[0].signed, false)
  })

  /**
   * Windows and macOS are built by separate runs, so the newest build of each
   * can be from different commits. Each keeps its own number, in its name and
   * beside it, because each platform's update check compares its own.
   */
  it('keeps each build its own number, in its name and in the manifest', async () => {
    const win = 'windows installer bytes'
    const mac = 'mac disk image bytes'
    const dir = await release({
      'Aicountly-Remote-1.0.0-b202610301030-x64-Setup.exe': win,
      'Aicountly-Remote-1.0.0-b202610290915-arm64.dmg': mac,
      'SHA256SUMS.txt': `${sha(win)}  Aicountly-Remote-1.0.0-b202610301030-x64-Setup.exe\n`,
      'SHA256SUMS-macos.txt': `${sha(mac)}  Aicountly-Remote-1.0.0-b202610290915-arm64.dmg\n`,
    })

    const manifest = await makeManifest({ dir, product: 'remote', version: '1.0.0', channel: 'beta', signed: true })

    assert.deepEqual(
      manifest.files.map(({ file, build }) => ({ file, build })),
      [
        { file: 'Aicountly-Remote-1.0.0-b202610301030-x64-Setup.exe', build: '202610301030' },
        { file: 'Aicountly-Remote-1.0.0-b202610290915-arm64.dmg', build: '202610290915' },
      ],
    )
    assert.equal(
      await readFile(join(dir, 'SHA256SUMS.txt'), 'utf8'),
      `${sha(win)}  Aicountly-Remote-1.0.0-b202610301030-x64-Setup.exe\n` +
        `${sha(mac)}  Aicountly-Remote-1.0.0-b202610290915-arm64.dmg\n`,
    )
  })

  it('refuses two builds of the same thing, rather than offering both', async () => {
    const dir = await release({
      'Aicountly-Remote-1.0.0-b202610290915-x64-Setup.exe': 'older',
      'Aicountly-Remote-1.0.0-b202610301030-x64-Setup.exe': 'newer',
    })

    await assert.rejects(
      makeManifest({ dir, product: 'remote', version: '1.0.0', channel: 'beta', signed: true }),
      /Publish one build of each/,
    )
  })

  it('refuses a directory with nothing installable in it', async () => {
    const dir = await release({ 'SHA256SUMS.txt': '', 'INSTALL.txt': 'read me' })

    await assert.rejects(
      makeManifest({ dir, product: 'remote', version: '1.0.0', channel: 'production', signed: true }),
      /nothing to publish/,
    )
  })

  /** A sandbox build is not signed, and must not be able to say it is. */
  it('records signing as it is told, not as it would prefer', async () => {
    const dir = await release({ 'Remote_1.0.0_x64-setup.exe': 'bytes' })

    const manifest = await makeManifest({
      dir,
      product: 'remote',
      version: '1.0.0',
      channel: 'sandbox',
      signed: false,
    })

    assert.equal(manifest.files[0].signed, false)
  })
})

describe('the Windows installer as a .zip', () => {
  /** The one file in a zip storedZip wrote: its name, and its bytes. */
  function unzip(zip) {
    assert.equal(zip.readUInt32LE(0), 0x04034b50, 'local file header')
    assert.equal(zip.readUInt16LE(8), 0, 'stored, not compressed')
    const crc = zip.readUInt32LE(14)
    const size = zip.readUInt32LE(18)
    const nameLength = zip.readUInt16LE(26)
    const name = zip.subarray(30, 30 + nameLength).toString('utf8')
    const data = zip.subarray(30 + nameLength, 30 + nameLength + size)
    assert.equal(crc32(data), crc)
    const end = zip.subarray(zip.length - 22)
    assert.equal(end.readUInt32LE(0), 0x06054b50, 'end of central directory')
    assert.equal(end.readUInt16LE(10), 1, 'one entry')
    const central = zip.subarray(end.readUInt32LE(16))
    assert.equal(central.readUInt32LE(0), 0x02014b50, 'central directory where the end record says')
    return { name, data }
  }

  it('computes the CRC-32 zip expects', () => {
    assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926)
    assert.equal(crc32(Buffer.alloc(0)), 0)
  })

  it('holds the installer byte for byte, and is the same zip every time', () => {
    const data = Buffer.from('MZ pretend installer \u0000\u00ff', 'latin1')
    const one = storedZip('Aicountly-Remote-1.0.0-b202612061640-x64-Setup.exe', data, '202612061640')
    const two = storedZip('Aicountly-Remote-1.0.0-b202612061640-x64-Setup.exe', Buffer.from(data), '202612061640')
    assert.deepEqual(one, two)
    const { name, data: inside } = unzip(one)
    assert.equal(name, 'Aicountly-Remote-1.0.0-b202612061640-x64-Setup.exe')
    assert.deepEqual(inside, data)
    // 2026-12-06 16:40, in DOS form.
    assert.equal(one.readUInt16LE(12), ((2026 - 1980) << 9) | (12 << 5) | 6)
    assert.equal(one.readUInt16LE(10), (16 << 11) | (40 << 5))
  })

  it('is named like the installer, as a zip', () => {
    assert.equal(
      canonicalName({ product: 'remote', version: '1.0.0', build: '202612061640', platform: 'windows', arch: 'x64', kind: ZIPPED_INSTALLER }),
      'Aicountly-Remote-1.0.0-b202612061640-x64-Setup.zip',
    )
    assert.throws(() =>
      canonicalName({ product: 'remote', version: '1.0.0', platform: 'macos', arch: 'x64', kind: ZIPPED_INSTALLER }),
    )
  })

  it('is only made when asked for', async () => {
    const dir = await release({ 'Remote_1.0.0-b202612061640-x64-setup.exe': fakePe({ certSize: 9000 }) })
    const manifest = await makeManifest({ dir, product: 'remote', version: '1.0.0', channel: 'beta', signed: true })
    assert.deepEqual(manifest.files.map((file) => file.kind), ['installer'])
    assert.ok(!(await readdir(dir)).some((name) => name.endsWith('.zip')))
  })

  it('adds a row beside each Windows installer, leaving the installer row as it was', async () => {
    const exe = fakePe({ certSize: 9000 })
    const files = {
      'Remote_1.0.0-b202612061640-x64-setup.exe': exe,
      'Remote_1.0.0-b202611140155-arm64.dmg': 'disk image',
    }
    const without = await makeManifest({ dir: await release(files), product: 'remote', version: '1.0.0', channel: 'beta', signed: true })
    const dir = await release(files)
    const manifest = await makeManifest({ dir, product: 'remote', version: '1.0.0', channel: 'beta', signed: true, zipWindows: true })

    assert.deepEqual(
      manifest.files.map((file) => `${file.platform}-${file.arch}-${file.kind}`),
      ['windows-x64-installer', `windows-x64-${ZIPPED_INSTALLER}`, 'macos-arm64-disk-image'],
    )
    // What the updater reads is untouched.
    assert.deepEqual(manifest.files[0], without.files[0])

    const zipRow = manifest.files[1]
    assert.equal(zipRow.file, 'Aicountly-Remote-1.0.0-b202612061640-x64-Setup.zip')
    assert.equal(zipRow.build, '202612061640')
    assert.equal(zipRow.label, '64-bit (most PCs)')
    assert.equal(zipRow.signed, true)

    const zip = await readFile(join(dir, zipRow.file))
    assert.equal(zipRow.size, zip.length)
    assert.equal(zipRow.sha256, sha(zip))
    const { name, data } = unzip(zip)
    assert.equal(name, manifest.files[0].file)
    assert.deepEqual(data, exe)

    // And the checksum file a person downloads names both.
    const sums = await readFile(join(dir, 'SHA256SUMS.txt'), 'utf8')
    assert.match(sums, new RegExp(`${manifest.files[0].sha256}  ${manifest.files[0].file}`))
    assert.match(sums, new RegExp(`${zipRow.sha256}  ${zipRow.file}`))
  })

  it('makes the same zip on a second run, so a manifest-only re-run matches the host', async () => {
    const exe = fakePe({ certSize: 9000 })
    const first = await makeManifest({ dir: await release({ 'R-b202612061640-x64-setup.exe': exe }), product: 'remote', version: '1.0.0', channel: 'beta', signed: true, zipWindows: true })
    const second = await makeManifest({ dir: await release({ 'R-b202612061640-x64-setup.exe': exe }), product: 'remote', version: '1.0.0', channel: 'beta', signed: true, zipWindows: true })
    assert.deepEqual(
      first.files.map(({ size, sha256 }) => ({ size, sha256 })),
      second.files.map(({ size, sha256 }) => ({ size, sha256 })),
    )
  })
})
