#!/usr/bin/env node
/**
 * Bump the application version.
 *
 * `package.json` is the single source: `scripts/build-info.mjs` freezes it into
 * `build-info.json` at build time, and the release workflow refuses a pushed tag
 * that is not `v` + this value. The three user-facing READMEs are scanned for
 * that same number too — the release badge is dynamic, so any literal version in
 * them was typed by hand and would otherwise go stale. The script refuses to go
 * backwards and prints the commit/tag commands that start a release. `--check`
 * reports the state without writing anything.
 *
 * Usage:
 *   pnpm bump                     prompt, next patch suggested
 *   pnpm bump patch|minor|major   relative bump
 *   pnpm bump 1.2.0 | v1.2.0      explicit version
 *   pnpm bump --set 1.2.0 --dry-run
 *   pnpm bump --check
 */
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { createInterface } from 'node:readline/promises'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const MANIFEST = 'package.json'

// The one definition, matched by pattern rather than line number. Exactly one
// match is required: a second top-level `"version"` (hand-edited JSON, a nested
// object) means the file is not the shape this tool assumes, and guessing which
// one counts is how the release ends up tagged with the wrong number.
const DEFINITION = /(^[ \t]*"version"[ \t]*:[ \t]*")([^"]+)(")/gm

// The three user-facing READMEs, scanned for the same version. Only a whole
// number equal to the current version is touched — never a dependency, an
// ffmpeg version or another release's number that happens to sit nearby.
const DOCUMENTS = ['README.md', 'docs/README.en.md', 'docs/README.ja.md']

// Full semantic version: 1.2.3, 1.2.3-rc.1, 1.2.3+build.5. Prerelease suffixes
// are accepted so an explicit version can carry one, but the relative keywords
// (patch / minor / major) refuse a current version that has one.
const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/

let prompt = null

function usage() {
  console.log(`Usage: pnpm bump [options] [version]

Bump the version in ${MANIFEST} and in the three READMEs that quote it, then
print the commit/tag commands that follow.

Arguments:
  <version>       explicit version (1.2.0 or v1.2.0), or patch / minor / major

Options:
  --set <version> skip the prompt (same values as <version>)
  --dry-run       print the planned change without writing
  --yes, -y       skip the confirmation prompt
  --check         list version references and validate the tag state; write nothing
  --help, -h      show this help

Examples:
  pnpm bump
  pnpm bump patch
  pnpm bump --set v1.2.0 --dry-run
  pnpm bump --check`)
}

function parseOptions(argv) {
  const options = { set: null, check: false, dryRun: false, yes: false, help: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--') continue
    if (arg === '--check') {
      options.check = true
    } else if (arg === '--dry-run') {
      options.dryRun = true
    } else if (arg === '--yes' || arg === '-y') {
      options.yes = true
    } else if (arg === '--help' || arg === '-h') {
      options.help = true
    } else if (arg === '--set') {
      options.set = argv[index + 1] ?? ''
      if (!options.set) throw new Error('--set requires a version')
      index += 1
    } else if (arg.startsWith('--set=')) {
      options.set = arg.slice('--set='.length)
      if (!options.set) throw new Error('--set requires a version')
    } else if (!arg.startsWith('-')) {
      if (options.set) throw new Error(`unexpected extra version: ${arg}`)
      options.set = arg
    } else {
      throw new Error(`unknown argument: ${arg}`)
    }
  }
  if (options.check && (options.set || options.dryRun || options.yes)) {
    throw new Error('--check cannot be combined with --set, --dry-run or --yes')
  }
  return options
}

function readText(relative) {
  try {
    return readFileSync(path.join(root, relative), 'utf8')
  } catch (error) {
    throw new Error(`cannot read ${relative}: ${error.message}`)
  }
}

function parseVersion(value, source = 'version') {
  const raw = String(value ?? '').trim().replace(/^v/i, '')
  const match = SEMVER.exec(raw)
  if (!match) throw new Error(`${source} is not a valid semver: ${JSON.stringify(value)}`)
  return {
    raw,
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] || null
  }
}

// Standard semver precedence: numeric parts first, then prerelease ordering
// (a version without a prerelease outranks one with it).
function compareVersions(left, right) {
  for (const key of ['major', 'minor', 'patch']) {
    if (left[key] !== right[key]) return left[key] < right[key] ? -1 : 1
  }
  if (!left.prerelease && !right.prerelease) return 0
  if (!left.prerelease) return 1
  if (!right.prerelease) return -1
  const leftParts = left.prerelease.split('.')
  const rightParts = right.prerelease.split('.')
  for (let index = 0; index < Math.max(leftParts.length, rightParts.length); index += 1) {
    if (leftParts[index] === undefined) return -1
    if (rightParts[index] === undefined) return 1
    const leftNumeric = /^\d+$/.test(leftParts[index])
    const rightNumeric = /^\d+$/.test(rightParts[index])
    if (leftNumeric && rightNumeric) {
      const difference = Number(leftParts[index]) - Number(rightParts[index])
      if (difference !== 0) return difference < 0 ? -1 : 1
    } else if (leftNumeric) {
      return -1
    } else if (rightNumeric) {
      return 1
    } else if (leftParts[index] !== rightParts[index]) {
      return leftParts[index] < rightParts[index] ? -1 : 1
    }
  }
  return 0
}

function definitionMatch(text) {
  const matches = [...text.matchAll(DEFINITION)]
  if (matches.length !== 1) {
    throw new Error(`${MANIFEST}: expected exactly one "version" field, found ${matches.length}`)
  }
  return matches[0]
}

function definitionValue(text) {
  return definitionMatch(text)[2]
}

function withVersion(text, version) {
  const match = definitionMatch(text)
  const before = text.slice(0, match.index)
  const after = text.slice(match.index + match[0].length)
  return before + match[1] + version + match[3] + after
}

function readManifest() {
  const text = readText(MANIFEST)
  let json
  try {
    json = JSON.parse(text)
  } catch (error) {
    throw new Error(`${MANIFEST} is not valid JSON: ${error.message}`)
  }
  const value = definitionValue(text)
  if (json.version !== value) {
    throw new Error(`${MANIFEST}: the "version" line reads ${JSON.stringify(value)}, JSON reports ${JSON.stringify(json.version)}`)
  }
  return { text, version: value }
}

function readDocuments(version) {
  return DOCUMENTS.map((file) => {
    const text = readText(file)
    return { file, text, count: countVersionOccurrences(text, version) }
  })
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

// A whole version with an optional `v`, which cannot match a longer number
// (1.1.9 must not match 1.1.90 or 1.1.9.1) or bleed into another version's
// suffix. The `v` is preserved on the way back so links and tags keep working.
function versionPattern(version) {
  return new RegExp(
    `(?<![\\w.])v?${escapeRegExp(version)}(?![\\w])(?!\\.[0-9])(?!-[0-9A-Za-z])(?!\\+[0-9A-Za-z])`,
    'g'
  )
}

function countVersionOccurrences(text, version) {
  return [...text.matchAll(versionPattern(version))].length
}

function withDocumentVersion(documents, version, next) {
  return documents.map((document) => ({
    ...document,
    next: document.text.replace(versionPattern(version), (match) => (match.startsWith('v') ? `v${next}` : next))
  }))
}

// Best-effort: used for `--check` reporting only. A shallow CI clone without
// tags, or a machine without git, simply reports "none" instead of failing.
function latestTag() {
  try {
    return execFileSync('git', ['describe', '--tags', '--abbrev=0', '--match', 'v*'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim()
  } catch {
    return ''
  }
}

function clip(value, max = 200) {
  const text = String(value).replace(/\s+/g, ' ').trim()
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

// Shows only the lines that differ, with their line numbers, so the one edit is
// visible before anything is written.
function printChange(entry) {
  const before = entry.text.split('\n')
  const after = entry.next.split('\n')
  for (let index = 0; index < before.length; index += 1) {
    if (before[index] === after[index]) continue
    console.log(`  ${entry.file}:${index + 1}`)
    console.log(`    - ${clip(before[index])}`)
    console.log(`    + ${clip(after[index])}`)
  }
}

function nextVersion(value, current) {
  const keyword = String(value).trim().toLowerCase()
  if (keyword === 'patch' || keyword === 'minor' || keyword === 'major') {
    const parsed = parseVersion(current, 'current version')
    if (parsed.prerelease) {
      throw new Error(`current version ${current} has a prerelease suffix; enter an explicit version`)
    }
    if (keyword === 'major') return `${parsed.major + 1}.0.0`
    if (keyword === 'minor') return `${parsed.major}.${parsed.minor + 1}.0`
    return `${parsed.major}.${parsed.minor}.${parsed.patch + 1}`
  }
  return parseVersion(value, 'new version').raw
}

function ensureNewer(next, current) {
  if (compareVersions(parseVersion(next, 'new version'), parseVersion(current, 'current version')) <= 0) {
    throw new Error(`new version ${next} must be greater than current ${current}`)
  }
}

function suggestPatch(current) {
  try {
    const parsed = parseVersion(current)
    if (parsed.prerelease) return ''
    return `${parsed.major}.${parsed.minor}.${parsed.patch + 1}`
  } catch {
    return ''
  }
}

function ask(question) {
  if (!prompt) prompt = createInterface({ input: process.stdin, output: process.stdout })
  return prompt.question(question).then((answer) => answer.trim())
}

function closePrompt() {
  if (prompt) {
    prompt.close()
    prompt = null
  }
}

async function chooseVersion(current, options) {
  if (options.set) {
    const next = nextVersion(options.set, current)
    ensureNewer(next, current)
    return next
  }
  if (!process.stdin.isTTY) {
    throw new Error('no interactive terminal; pass a version, e.g. `pnpm bump patch`')
  }
  console.log(`Current version: ${current}\n`)
  console.log('Enter patch, minor, major, or an explicit version such as 1.2.3.\n')
  const suggested = suggestPatch(current)
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const answer = await ask(suggested ? `New version [${suggested}]: ` : 'New version: ')
    if (!answer && suggested) return suggested
    if (!answer) {
      console.log('Enter a version, for example 1.2.3.')
      continue
    }
    try {
      const next = nextVersion(answer, current)
      ensureNewer(next, current)
      return next
    } catch (error) {
      console.log(error.message)
    }
  }
  throw new Error('no version selected')
}

async function confirmWrite() {
  if (!process.stdin.isTTY) {
    throw new Error('no interactive terminal; pass --yes to write the changes')
  }
  return /^(y|yes)$/i.test(await ask('Write this change? [y/N] '))
}

// Reads the rewritten file back: JSON validity plus the field this tool owns.
// Anything else means the write did not land as intended and is rolled back.
// Reads every rewritten file back: JSON validity plus the field this tool owns,
// and for the READMEs the old number must be gone while the new one appears as
// often as the old one did. Anything else means a write did not land as
// intended, and every file is rolled back.
function verifyWritten(current, next, documents) {
  const text = readText(MANIFEST)
  let json
  try {
    json = JSON.parse(text)
  } catch (error) {
    throw new Error(`${MANIFEST} is not valid JSON after writing: ${error.message}`)
  }
  if (json.version !== next) throw new Error(`${MANIFEST}: wrote ${json.version}, expected ${next}`)
  if (definitionValue(text) !== next) throw new Error(`${MANIFEST}: the "version" line does not read back as ${next}`)
  for (const document of documents) {
    const updated = readText(document.file)
    if (countVersionOccurrences(updated, current) > 0) throw new Error(`${document.file}: still contains ${current}`)
    if (document.count > 0 && countVersionOccurrences(updated, next) < document.count) {
      throw new Error(`${document.file}: expected ${document.count} reference(s) to ${next}`)
    }
  }
}

function checkState(current, documents) {
  console.log(`Version: ${current} (${MANIFEST})`)
  console.log('\nDocuments:')
  for (const document of documents) {
    const label = document.count === 1 ? 'reference' : 'references'
    console.log(`  ${document.count === 0 ? '·' : '•'} ${document.file}: ${document.count} ${label}`)
  }
  console.log('')
  const tag = latestTag()
  if (!tag) {
    console.log('Latest tag: none reachable — this would be the first release')
    console.log('\nVersion check OK.')
    return true
  }
  let tagVersion
  try {
    tagVersion = parseVersion(tag, `latest tag ${tag}`)
  } catch {
    console.log(`Latest tag: ${tag} (not a plain semver; skipping the comparison)`)
    console.log('\nVersion check OK.')
    return true
  }
  const difference = compareVersions(parseVersion(current), tagVersion)
  if (difference > 0) {
    console.log(`Latest tag: ${tag} — ${MANIFEST} ${current} is ahead of it (next release: v${current})`)
    console.log('\nVersion check OK.')
    return true
  }
  if (difference === 0) {
    console.log(`Latest tag: ${tag} — ${MANIFEST} ${current} matches it; bump before tagging again`)
    console.log('\nVersion check OK.')
    return true
  }
  console.log(`Latest tag: ${tag} — ${MANIFEST} ${current} is behind it`)
  console.log('\nVersion check failed: the next release must be newer than the latest tag.')
  return false
}

function printSuccess(current, next, changed) {
  console.log(`\nBumped ${current} -> ${next}.`)
  console.log('\nChanged:')
  for (const file of changed) console.log(`  ${file}`)
  console.log(`
Next:
  pnpm test:unit
  git add ${changed.join(' ')}
  git commit -m "Chore: bump version to v${next}"
  git tag v${next}
  git push origin main v${next}

Pushing the tag is what starts the release workflow: it packs and attests all
six archives, then opens a draft release for v${next} to write the notes in.`)
}

async function main() {
  const options = parseOptions(process.argv.slice(2))
  if (options.help) {
    usage()
    return
  }

  const manifest = readManifest()
  const current = parseVersion(manifest.version, MANIFEST).raw
  const documents = readDocuments(current)

  if (options.check) {
    if (!checkState(current, documents)) process.exitCode = 1
    return
  }

  const next = await chooseVersion(current, options)
  const manifestEdit = { file: MANIFEST, text: manifest.text, next: withVersion(manifest.text, next) }
  const documentEdits = withDocumentVersion(documents, current, next)

  console.log(`${current} -> ${next}\n`)
  printChange(manifestEdit)
  console.log('\nDocuments:')
  for (const edit of documentEdits) {
    if (edit.count === 0) {
      console.log(`  · ${edit.file}: no ${current} references`)
      continue
    }
    const label = edit.count === 1 ? 'reference' : 'references'
    console.log(`  • ${edit.file}: ${edit.count} ${label}`)
    printChange(edit)
  }

  if (options.dryRun) {
    console.log('\nDry run: no files written.')
    return
  }
  if (!options.yes && !(await confirmWrite())) {
    console.log('Cancelled; no files written.')
    return
  }

  // Only files that actually change are written, and every one of them keeps a
  // backup so a failure part-way through restores the whole set.
  const edits = [manifestEdit, ...documentEdits.filter((edit) => edit.count > 0)]
  const backups = edits.map((edit) => ({ file: edit.file, text: edit.text }))
  try {
    for (const edit of edits) writeFileSync(path.join(root, edit.file), edit.next, 'utf8')
    verifyWritten(current, next, documents)
  } catch (error) {
    for (const backup of backups) {
      try {
        writeFileSync(path.join(root, backup.file), backup.text, 'utf8')
      } catch {
        // A failed rollback must not hide the error that caused it.
      }
    }
    throw error
  }
  printSuccess(current, next, edits.map((edit) => edit.file))
}

process.on('SIGINT', () => {
  closePrompt()
  console.error('\nCancelled.')
  process.exit(130)
})

try {
  await main()
} catch (error) {
  if (error && (error.code === 'ABORT_ERR' || error.name === 'AbortError')) {
    console.error('\nCancelled.')
    process.exitCode = 130
  } else {
    console.error(`bump-version: ${error.message}`)
    process.exitCode = 1
  }
} finally {
  closePrompt()
}
