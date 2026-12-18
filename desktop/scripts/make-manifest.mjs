#!/usr/bin/env node
/**
 * Describe a release so the website can offer it.
 *
 * The download page on aicountly.com reads one file —
 * `https://downloads.aicountly.com/<product>/manifest.json` — and will not
 * put a button on anything it cannot fully account for. This writes that
 * file, and renames the installers to names that can safely become URLs on
 * the way.
 *
 * The renaming is not tidying. Tauri's NSIS bundle is called
 * `AICountly Remote_1.0.0_x64-setup.exe`, with a space in it; GitHub rewrites
 * spaces in release asset names, so what comes back out of a release is not
 * reliably what went in. The website refuses a file name that is not a single
 * safe path segment, which is the correct rule and would refuse both. So the
 * published name is derived here from the product, version, build and
 * architecture rather than carried over from the build. Authenticode signs a
 * file's contents, not its name, so a rename costs nothing.
 *
 * The build is in the name because the version is not enough. Several builds
 * go out as the same version, and the downloads host serves an installer as
 * immutable for a year (aicountly/aicountly-downloads, `site/.htaccess`):
 * a second build published under the first one's name was never fetched by a
 * browser that had fetched the first, so somebody reinstalling "the latest"
 * was handed the build they were replacing. The release workflows put the
 * build — the commit's time, `yyyyMMddHHmm` — into each installer's name as
 * `-b<build>-`; it is read back out here, kept in the published name and
 * recorded per file, which is what the application's update check compares.
 * A name without one (a release from before builds were numbered) publishes
 * as it always did.
 *
 * `signed` is read from a Windows binary rather than taken on trust: it
 * decides whether the website offers a build at all and whether it prints a
 * SmartScreen warning beside it, so it must not come from a flag somebody can
 * get wrong. A .dmg cannot answer for itself — only Apple's tools can, on a
 * Mac — so a disk image is signed only when its release carries the positive
 * word a notarising macOS build writes once codesign, Gatekeeper and the stapled
 * notarisation ticket have all passed: `NOTARISED-macos.txt` (the ad-hoc
 * desktop-macos-dmgs.yml never writes it). Without it, it
 * is unsigned, whatever the caller says. It used to be the caller's word, and
 * the caller said "signed" for every beta, so every unsigned Mac build so far
 * was published as signed and the download page showed no warning beside it.
 *
 * Hashes are computed from the files themselves rather than read out of a
 * `SHA256SUMS` file. If one is present it is cross-checked and a
 * disagreement is fatal: one of the two is describing a file that is not
 * there any more, and publishing either would be guessing which.
 *
 * There can be more than one. Windows and macOS are built separately
 * (release-local.ps1 on the PC, desktop-macos-dmgs.yml on a Mac runner) and
 * their files meet in one staging folder, so each brings its own sums file
 * under its own name -- if they shared one, the second copy would replace the
 * first and every file it described would look like a mismatch. All of them
 * are read, and all are then replaced by a single `SHA256SUMS.txt` written
 * under the published names, because that is
 * the one a person downloads beside an installer.
 *
 *     node scripts/make-manifest.mjs --dir release --product remote \
 *       --version 1.0.0 --channel production --out release/manifest.json
 */

import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import * as zlib from 'node:zlib'
import { open, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'

/** What a person downloads, and what is only ever for an updater. */
const INSTALLABLE = new Set(['installer', 'disk-image'])

/**
 * A Windows installer, byte for byte, inside a .zip.
 *
 * Not something new to install: the website offers it as a second link under
 * the installer's button, for a browser that holds back a newly signed .exe as
 * "not commonly downloaded" while the certificate's reputation builds -- the
 * owner found the same installer in a zip downloads cleanly. The updater only
 * ever fetches `installer` and `disk-image`, so this kind is invisible to it.
 */
export const ZIPPED_INSTALLER = 'zipped-installer'

/** Names that belong to a release but are not part of it. */
const NOT_A_BUILD = [
  /^SHA256SUMS.*\.txt$/i,
  /^manifest\.json$/i,
  /^UNSIGNED/i,
  /^NOTARISED/i,
  /^INSTALL\.txt$/i,
  /\.blockmap$/i,
  /\.sig$/i,
  /\.pdb$/i,
  /__uninstaller/i,
]

/** `-b202610301030-`: a build number, as the release workflows write it into a name. */
const BUILD_IN_NAME = /(?:^|[-_.])b(\d{12})(?=[-_.])/

/** How a product's files are named once published. */
const PRODUCT_PREFIX = {
  remote: 'Aicountly-Remote',
  connect: 'Aicountly-Connect',
}

/**
 * What a build artefact is, from its name alone.
 *
 * @param {string} name
 * @returns {{platform: string, arch: string, kind: string} | null}
 */
export function classify(name) {
  if (NOT_A_BUILD.some((pattern) => pattern.test(name))) {
    return null
  }

  const lower = name.toLowerCase()

  const kind = lower.endsWith('.exe')
    ? 'installer'
    : lower.endsWith('.msi')
      ? 'installer'
      : lower.endsWith('.dmg')
        ? 'disk-image'
        : lower.endsWith('.zip') || lower.endsWith('.tar.gz')
          ? 'archive'
          : null

  if (kind === null) {
    return null
  }

  const platform = kind === 'disk-image' || /mac|darwin|osx/.test(lower) ? 'macos' : 'windows'

  // Tauri, electron-builder and Rust target triples all spell the two
  // architectures differently, and a release directory can hold any of them.
  const arch = /arm64|aarch64/.test(lower)
    ? 'arm64'
    : /x64|x86_64|amd64|win64/.test(lower)
      ? 'x64'
      : ''

  return { platform, arch, kind }
}

/**
 * The build number carried in an artefact's name, or '' for one from before
 * builds were numbered.
 *
 * @param {string} name
 * @returns {string}
 */
export function buildOf(name) {
  return BUILD_IN_NAME.exec(name)?.[1] ?? ''
}

/**
 * How a build is described on the page, once it has a button.
 *
 * The same words Connect uses (`scripts/make-manifest.mjs` there), because
 * both products' cards are rendered by the same component on the same site
 * and somebody comparing them should not have to work out whether "64-bit"
 * and "64-bit (most PCs)" mean the same machine.
 */
export const ARCH_LABELS = Object.freeze({
  'windows:x64': '64-bit (most PCs)',
  'windows:arm64': 'ARM (Snapdragon, Surface Pro X)',
  'macos:arm64': 'Apple Silicon (M1 and later)',
  'macos:x64': 'Intel',
})

export function labelFor(platform, arch) {
  return ARCH_LABELS[`${platform}:${arch}`] ?? arch
}

/**
 * The name a build is published under: safe in a URL, and different for every
 * build, so a link always fetches the build it names.
 */
export function canonicalName({ product, version, build = '', platform, arch, kind }) {
  const prefix = PRODUCT_PREFIX[product]
  if (prefix === undefined) {
    throw new Error(`No published naming is defined for product '${product}'.`)
  }
  if (arch === '') {
    throw new Error('A build whose architecture cannot be read from its name cannot be published.')
  }
  if (build !== '' && !/^\d{12}$/.test(build)) {
    throw new Error(`'${build}' is not a build number (yyyyMMddHHmm).`)
  }

  const stem = `${prefix}-${version}${build === '' ? '' : `-b${build}`}-${arch}`

  if (kind === 'installer' && platform === 'windows') {
    return `${stem}-Setup.exe`
  }
  if (kind === 'disk-image') {
    return `${stem}.dmg`
  }
  if (kind === 'archive') {
    return `${stem}.zip`
  }
  if (kind === ZIPPED_INSTALLER && platform === 'windows') {
    return `${stem}-Setup.zip`
  }

  throw new Error(`No published naming is defined for a ${platform} ${kind}.`)
}

/**
 * Whether a Windows binary carries an Authenticode signature, read from the
 * file rather than taken on trust.
 *
 * `signed` decides whether the website offers a build at all and whether it
 * prints a SmartScreen warning beside it, so it is the one field that must
 * not come from a flag somebody can get wrong or a marker file that can go
 * missing. A signature lives in the PE certificate table -- data directory
 * entry 4 -- and a non-zero size there is the whole question.
 *
 * Returns null when the bytes are not a PE at all, so the caller can fall
 * back rather than silently report "unsigned" for a .dmg.
 *
 * @param {Buffer} head the first few KB of the file; headers live at the front
 * @returns {boolean | null}
 */
export function peIsSigned(head) {
  // DOS header: "MZ", with the PE offset at 0x3C.
  if (head.length < 0x40 || head.readUInt16LE(0) !== 0x5a4d) {
    return null
  }

  const peOffset = head.readUInt32LE(0x3c)
  if (peOffset + 24 > head.length || head.readUInt32LE(peOffset) !== 0x00004550) {
    return null
  }

  // COFF header is 20 bytes after the "PE\0\0" signature; the optional
  // header follows, and its magic says how far in the data directory sits.
  const optional = peOffset + 24
  if (optional + 2 > head.length) {
    return null
  }

  const magic = head.readUInt16LE(optional)
  const directories =
    magic === 0x20b ? optional + 112 : magic === 0x10b ? optional + 96 : null

  if (directories === null) {
    return null
  }

  // Entry 4 is the certificate table: 4 bytes of address, then 4 of size.
  const entry = directories + 4 * 8
  if (entry + 8 > head.length) {
    return null
  }

  return head.readUInt32LE(entry + 4) > 0
}

/** SHA-256 of a file, streamed, because these are over a hundred megabytes. */
async function sha256(path) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk)
  }
  return hash.digest('hex')
}

/** CRC-32 as zip wants it. zlib.crc32 is Node 22.2 and later; the workflow runs 22. */
export function crc32(bytes) {
  if (typeof zlib.crc32 !== 'function') {
    throw new Error(`Node ${process.version} has no zlib.crc32; zipping the installer needs Node 22.2 or later.`)
  }
  return zlib.crc32(bytes) >>> 0
}

/**
 * A .zip holding one file, stored rather than compressed, and the same bytes
 * every time it is made from the same file.
 *
 * Determinism is the point. The publish workflow makes this zip on every run,
 * including a manifest-only re-run, and then checks the copy on the host is
 * the size the manifest claims -- so two runs over one installer must produce
 * one zip, not two that differ by a timestamp or a zlib version. Stored, with
 * the timestamp taken from the build number (or a fixed date without one),
 * leaves nothing that can vary. Compression would save next to nothing: an
 * NSIS installer is already compressed.
 *
 * @param {string} name   the name the file has inside the zip
 * @param {Buffer} data
 * @param {string} build  yyyyMMddHHmm, or ''
 * @returns {Buffer}
 */
export function storedZip(name, data, build = '') {
  if (data.length >= 0xffffffff) {
    throw new Error(`${name} is too large for a zip without ZIP64.`)
  }

  const nameBytes = Buffer.from(name, 'utf8')
  const match = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(build)
  const [year, month, day, hour, minute] = match ? match.slice(1).map(Number) : [2020, 1, 1, 0, 0]
  const dosTime = (hour << 11) | (minute << 5)
  const dosDate = ((year - 1980) << 9) | (month << 5) | day
  const crc = crc32(data)

  const local = Buffer.alloc(30)
  local.writeUInt32LE(0x04034b50, 0)
  local.writeUInt16LE(20, 4) // version needed
  local.writeUInt16LE(0x0800, 6) // UTF-8 name
  local.writeUInt16LE(0, 8) // stored
  local.writeUInt16LE(dosTime, 10)
  local.writeUInt16LE(dosDate, 12)
  local.writeUInt32LE(crc, 14)
  local.writeUInt32LE(data.length, 18)
  local.writeUInt32LE(data.length, 22)
  local.writeUInt16LE(nameBytes.length, 26)
  local.writeUInt16LE(0, 28)

  const central = Buffer.alloc(46)
  central.writeUInt32LE(0x02014b50, 0)
  central.writeUInt16LE(20, 4) // made by: MS-DOS, 2.0
  central.writeUInt16LE(20, 6)
  central.writeUInt16LE(0x0800, 8)
  central.writeUInt16LE(0, 10)
  central.writeUInt16LE(dosTime, 12)
  central.writeUInt16LE(dosDate, 14)
  central.writeUInt32LE(crc, 16)
  central.writeUInt32LE(data.length, 20)
  central.writeUInt32LE(data.length, 24)
  central.writeUInt16LE(nameBytes.length, 28)
  // extra, comment, disk, internal attributes: 0
  central.writeUInt32LE(0x20, 38) // external: archive bit
  central.writeUInt32LE(0, 42) // local header offset

  const centralOffset = local.length + nameBytes.length + data.length
  const centralSize = central.length + nameBytes.length

  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(1, 8)
  end.writeUInt16LE(1, 10)
  end.writeUInt32LE(centralSize, 12)
  end.writeUInt32LE(centralOffset, 16)

  return Buffer.concat([local, nameBytes, data, central, nameBytes, end])
}

/** `SHA256SUMS.txt` as a map of name to hash, or an empty map. */
export function parseSums(text) {
  const sums = new Map()
  for (const line of text.split(/\r?\n/)) {
    const match = /^([0-9a-f]{64})\s+\*?(.+?)\s*$/i.exec(line)
    if (match !== null) {
      sums.set(basename(match[2]), match[1].toLowerCase())
    }
  }
  return sums
}

/** Windows before macOS, x64 before arm64: the order the page renders in. */
function compare(a, b) {
  const platform = { windows: 0, macos: 1 }
  const arch = { x64: 0, arm64: 1 }
  return (
    (platform[a.platform] ?? 9) - (platform[b.platform] ?? 9) ||
    (arch[a.arch] ?? 9) - (arch[b.arch] ?? 9) ||
    a.file.localeCompare(b.file)
  )
}

/**
 * Rename every build in `dir` to its published name, hash it, and return the
 * manifest describing what is now there.
 */
export async function makeManifest({ dir, product, version, channel, signed, zipWindows = false }) {
  const names = await readdir(dir)

  // The platforms whose release said, after verifying it, that they are signed
  // and notarised. Only macOS writes one; Windows answers from the file.
  const notarised = new Set(
    names.map((name) => /^NOTARISED-([a-z]+)\.txt$/i.exec(name)?.[1]?.toLowerCase()).filter(Boolean),
  )

  const sumsFiles = names.filter((name) => /^SHA256SUMS.*\.txt$/i.test(name))

  const claimed = new Map()
  for (const name of sumsFiles) {
    for (const [file, hash] of parseSums(await readFile(join(dir, name), 'utf8'))) {
      const existing = claimed.get(file)
      if (existing !== undefined && existing !== hash) {
        throw new Error(
          `Two checksum files disagree about ${file}: ${existing} and ${hash}. ` +
            'Refusing to publish either.',
        )
      }
      claimed.set(file, hash)
    }
  }

  const files = []

  for (const name of names.sort()) {
    const what = classify(name)
    if (what === null) {
      continue
    }

    const from = join(dir, name)
    if (!(await stat(from)).isFile()) {
      continue
    }

    const build = buildOf(name)
    const published = canonicalName({ product, version, build, ...what })
    const to = join(dir, published)

    // Two builds that would publish under one name means one of them is
    // about to be silently overwritten, and the manifest would describe
    // whichever won. Neither is publishable until somebody looks.
    const clash = files.find((file) => file.file === published)
    if (clash !== undefined) {
      throw new Error(
        `${name} and ${clash.source} would both be published as ${published}. ` +
          'Refusing to overwrite one with the other.',
      )
    }

    // Two builds of one thing — say an older Windows installer left beside a
    // newer one — would both get a button, and an update check would take
    // whichever it met first. One of each, or nothing.
    const twin = files.find(
      (file) => file.platform === what.platform && file.arch === what.arch && file.kind === what.kind,
    )
    if (twin !== undefined) {
      throw new Error(
        `${name} and ${twin.source} are both a ${what.platform} ${what.arch} ${what.kind}. ` +
          'Publish one build of each.',
      )
    }

    const digest = await sha256(from)

    const claim = claimed.get(name)
    if (claim !== undefined && claim !== digest) {
      throw new Error(
        `SHA256SUMS.txt says ${name} is ${claim} but it is ${digest}. ` +
          'One of them is describing a file that is no longer there; refusing to publish either.',
      )
    }

    if (to !== from) {
      await rename(from, to)
    }

    // Windows answers for itself, below. Everything else -- a .dmg, where only
    // Apple's tools can say -- is signed only with its release's notarisation
    // marker, and never on the caller's word alone: the caller can only take
    // a signature away (a sandbox channel), never vouch for one.
    let fileSigned = what.platform === 'windows' ? signed : signed && notarised.has(what.platform)
    if (what.platform === 'windows') {
      const handle = await open(to, 'r')
      try {
        const head = Buffer.alloc(4096)
        const { bytesRead } = await handle.read(head, 0, head.length, 0)
        const fromFile = peIsSigned(head.subarray(0, bytesRead))
        if (fromFile !== null) {
          fileSigned = fromFile
        }
      } finally {
        await handle.close()
      }
    }

    files.push({
      source: name,
      platform: what.platform,
      arch: what.arch,
      kind: what.kind,
      label: labelFor(what.platform, what.arch),
      file: published,
      ...(build === '' ? {} : { build }),
      size: (await stat(to)).size,
      sha256: digest,
      signed: fileSigned,
    })
  }

  if (!files.some((file) => INSTALLABLE.has(file.kind))) {
    throw new Error(`No installer or disk image was found in ${dir}; there is nothing to publish.`)
  }

  // Each Windows installer, also as a .zip (see ZIPPED_INSTALLER). Made from
  // the renamed, hashed installer, so the zip holds exactly the file the
  // manifest's installer row describes, under that row's name.
  if (zipWindows) {
    for (const installer of files.filter((file) => file.platform === 'windows' && file.kind === 'installer')) {
      const zipName = canonicalName({
        product,
        version,
        build: installer.build ?? '',
        platform: 'windows',
        arch: installer.arch,
        kind: ZIPPED_INSTALLER,
      })
      const data = await readFile(join(dir, installer.file))
      if (createHash('sha256').update(data).digest('hex') !== installer.sha256) {
        throw new Error(`${installer.file} changed while it was being described; refusing to zip it.`)
      }
      const zip = storedZip(installer.file, data, installer.build ?? '')
      await writeFile(join(dir, zipName), zip)

      files.push({
        source: zipName,
        platform: 'windows',
        arch: installer.arch,
        kind: ZIPPED_INSTALLER,
        label: installer.label,
        file: zipName,
        ...(installer.build === undefined ? {} : { build: installer.build }),
        size: zip.length,
        sha256: createHash('sha256').update(zip).digest('hex'),
        // The zip is as signed as the one file in it.
        signed: installer.signed,
      })
    }
  }

  files.sort(compare)

  // `source` was only ever for the collision message above; the manifest
  // describes what is published, not what the build called it.
  for (const file of files) {
    delete file.source
  }

  // The per-platform ones go, so what is uploaded is one checksum file under
  // the published names: a person downloading an installer gets a sums file
  // that names the installer they downloaded.
  for (const name of sumsFiles) {
    if (name !== 'SHA256SUMS.txt') {
      await rm(join(dir, name))
    }
  }

  // Rewritten for the published names, so a checksum file downloaded beside
  // an installer names the installer that was downloaded.
  await writeFile(
    join(dir, 'SHA256SUMS.txt'),
    files.map((file) => `${file.sha256}  ${file.file}`).join('\n') + '\n',
    'utf8',
  )

  return {
    product,
    version,
    channel,
    generated: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    files,
  }
}

function arg(name, fallback = undefined) {
  const index = process.argv.indexOf(`--${name}`)
  if (index !== -1 && index + 1 < process.argv.length) {
    return process.argv[index + 1]
  }
  if (fallback === undefined) {
    throw new Error(`--${name} is required.`)
  }
  return fallback
}

// `import.meta.main` is Node 24; this is the form that works on 22 as well.
if (process.argv[1] !== undefined && process.argv[1].endsWith('make-manifest.mjs')) {
  const dir = arg('dir')
  const product = arg('product')
  const version = arg('version')
  const channel = arg('channel', 'production')
  const out = arg('out', join(dir, 'manifest.json'))

  // Only a channel that signs may claim to be signed. The release workflow
  // refuses to produce an unsigned build on these channels at all, so this is
  // the second lock rather than the first.
  const signed = channel !== 'sandbox'

  // Also publish each Windows installer as a .zip (ZIPPED_INSTALLER).
  const zipWindows = process.argv.includes('--zip-windows')

  const manifest = await makeManifest({ dir, product, version, channel, signed, zipWindows })

  // --minimum-build yyyyMMddHHmm: builds older than this must update before they are used again
  // (remote-core update.rs `required`). Empty or absent: updating stays a choice.
  const minimumBuild = arg('minimum-build', '').trim()
  if (minimumBuild !== '') {
    if (!/^\d{12}$/.test(minimumBuild)) {
      throw new Error(`--minimum-build must be a build number like 202612091200, not '${minimumBuild}'.`)
    }
    const builds = manifest.files.map((file) => file.build).filter(Boolean)
    if (!builds.some((build) => build >= minimumBuild)) {
      throw new Error(`--minimum-build ${minimumBuild} is newer than every build published here (${builds.join(', ')}): nobody could meet it.`)
    }
    manifest.minimumBuild = minimumBuild
  }

  await writeFile(out, JSON.stringify(manifest, null, 2) + '\n', 'utf8')

  console.log(`${out}:`)
  console.log(JSON.stringify(manifest, null, 2))
}
