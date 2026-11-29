// Checks a source folder, builds a copy of it, and collects the few files a
// deploy needs.
//
// Build scripts are written by a model and run as the person's own macOS
// user. Their environment has no login in it, but that is NOT a security
// boundary: a script can still read any file that user can read.
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { checkConfig, parseJsonc } from './config.mjs'
import { PublishError, refuseWith } from './errors.mjs'
import { comparePublished, readMigrations } from './migrations.mjs'
import { findNpm, npmEnv, run } from './processes.mjs'

const STEP_TIMEOUT_MS = 10 * 60_000
const MAX_CONFIG_BYTES = 1024 * 1024
const MAX_ASSET_BYTES = 25 * 1024 * 1024 // Wrangler refuses anything larger.
const MARKER_DIR = 'tars-publish'
// Redirects run before files, so one could hide the marker.
const NEVER_AT_ROOT = [MARKER_DIR, '_redirects', '_worker.js']
const POINTER = '.wrangler/deploy/config.json'

// Never copied from the source. A clean install and build make their own.
const SKIP_ANYWHERE = ['node_modules', '.git']
const SKIP_AT_ROOT = ['dist', '.wrangler']

// macOS treats some different names as the same file, such as `_Redirects`
// and one with a long s. Checks compare names in this form.
const fold = (name) => name.normalize('NFKC').toLowerCase().normalize('NFKC')
const isSecretFile = (name) => /^\.(env|dev\.vars)(\.|$)/.test(fold(name)) && !fold(name).endsWith('.example')
const label = (file) => (file.length <= 200 && !/[\p{C}\p{Zl}\p{Zp}]/u.test(file) ? file : '(unnamed)')

function isReadable(file, also = 0) {
  try {
    fs.accessSync(file, fs.constants.R_OK | also)
    return true
  } catch {
    return false
  }
}

/** Every file under `dir`. `decide` answers 'keep', 'skip' or a problem code. */
function walk(dir, decide) {
  const files = []
  const problems = []
  const visit = (relative) => {
    let entries
    try {
      entries = fs.readdirSync(path.join(dir, relative), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))
    } catch {
      problems.push({ code: 'file_unreadable', file: label(relative || '.') })
      return
    }
    for (const entry of entries) {
      const file = path.join(relative, entry.name)
      const verdict = decide(file, entry)
      if (verdict === 'skip') continue
      if (verdict !== 'keep') problems.push({ code: verdict, file: label(file) })
      else if (entry.isDirectory()) visit(file)
      else if (!isReadable(path.join(dir, file))) problems.push({ code: 'file_unreadable', file: label(file) })
      else files.push(file)
    }
  }
  visit('')
  return { files, problems }
}

/** Copies plain files. If one has become a link since the walk, the open fails. */
function copyFiles(from, to, files) {
  const buffer = Buffer.alloc(1024 * 1024)
  for (const file of files) {
    const target = path.join(to, file)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    const fd = fs.openSync(path.join(from, file), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
    try {
      const out = fs.openSync(target, 'wx', fs.fstatSync(fd).mode & 0o100 ? 0o700 : 0o600)
      try {
        for (let size = fs.readSync(fd, buffer); size > 0; size = fs.readSync(fd, buffer)) {
          for (let sent = 0; sent < size;) sent += fs.writeSync(out, buffer, sent, size - sent)
        }
      } finally {
        fs.closeSync(out)
      }
    } finally {
      fs.closeSync(fd)
    }
  }
}

function readSmallFile(file) {
  try {
    const stat = fs.lstatSync(file)
    return stat.isFile() && stat.size <= MAX_CONFIG_BYTES ? fs.readFileSync(file, 'utf8') : null
  } catch {
    return null
  }
}

function readJson(file) {
  try {
    return parseJsonc(readSmallFile(file))
  } catch {
    return undefined
  }
}

function checkPackage(source) {
  if (readSmallFile(path.join(source, 'package.json')) === null) return [{ code: 'file_missing', file: 'package.json' }]
  if (!fs.lstatSync(path.join(source, 'package-lock.json'), { throwIfNoEntry: false })?.isFile()) return [{ code: 'file_missing', file: 'package-lock.json' }]
  const manifest = readJson(path.join(source, 'package.json'))
  return typeof manifest?.scripts?.build === 'string' ? [] : [{ code: 'build_script_missing', file: 'package.json' }]
}

function checkSourceConfig(source) {
  const unsupported = (file) => ({ problems: [{ code: 'config_not_supported', file }], settings: null })
  const exists = (file) => fs.lstatSync(path.join(source, file), { throwIfNoEntry: false }) !== undefined
  if (exists('wrangler.toml')) return unsupported('wrangler.toml')
  if (exists('wrangler.json') && exists('wrangler.jsonc')) return unsupported('wrangler.json')
  const file = exists('wrangler.json') ? 'wrangler.json' : 'wrangler.jsonc'
  const config = readJson(path.join(source, file))
  return config === undefined ? unsupported(file) : checkConfig(config, 'source')
}

/** Checks everything that needs no login, and lists every problem it finds. */
export function checkSource(source, state) {
  if (!fs.lstatSync(source, { throwIfNoEntry: false })?.isDirectory() || !isReadable(source, fs.constants.X_OK)) throw new PublishError('source_not_found')
  const { files, problems } = walk(source, (file, entry) => {
    if (SKIP_ANYWHERE.includes(fold(entry.name)) || SKIP_AT_ROOT.includes(fold(file))) return 'skip'
    if (!entry.isDirectory() && !entry.isFile()) return 'link_not_allowed'
    // It would be in the build's folder, where every package can read it.
    if (fold(file) === '.npmrc' && /_auth|_password/i.test(readSmallFile(path.join(source, file)) ?? '_auth')) return 'secret_file_not_allowed'
    return isSecretFile(entry.name) ? 'secret_file_not_allowed' : 'keep'
  })
  problems.push(...checkPackage(source))

  const config = checkSourceConfig(source)
  problems.push(...config.problems)

  const read = readMigrations(source)
  problems.push(...read.problems.map((p) => ({ ...p, file: label(p.file) })))
  // A refused file is missing from the list, so comparing would blame it twice.
  const saved = state?.migrations ?? []
  const applied = saved.filter((m) => m.status === 'applied')
  // Only the database can say what happened to the others. `publish` asks it.
  const unsettled = saved.filter((m) => m.status === 'applying').map((m) => m.name)
  const compared = read.problems.length ? { problems: [], pending: [] } : comparePublished(read.migrations, applied)
  problems.push(...compared.problems)

  if (config.settings) {
    if (read.migrations.length && !config.settings.database) problems.push({ code: 'database_missing', file: 'migrations' })
    if (state?.database && !config.settings.database) problems.push({ code: 'database_removed', setting: 'd1_databases' })
  }
  refuseWith('source_refused', problems)
  return { files, migrations: read.migrations, pending: compared.pending, unsettled, database: config.settings.database }
}

/** Installs and builds a copy of the source in `dir`. Returns the copy's path. */
export async function build(source, files, dir) {
  const app = path.join(dir, 'app')
  fs.mkdirSync(app, { recursive: true })
  copyFiles(source, app, files)
  for (const old of SKIP_AT_ROOT) fs.rmSync(path.join(app, old), { recursive: true, force: true })
  const npm = findNpm()
  const options = { env: npmEnv(dir, npm), cwd: app, timeoutMs: STEP_TIMEOUT_MS }
  const install = await run([npm.script, 'ci', '--include=dev', '--no-audit', '--no-fund'], options)
  if (!install.ok) throw new PublishError('install_failed', { timed_out: install.timedOut })
  const built = await run([npm.script, 'run', 'build'], options)
  if (!built.ok) throw new PublishError('build_failed', { timed_out: built.timedOut })
  return app
}

/** `target` from `base`, if it is strictly inside dist/ with no link on the way. */
function insideDist(app, base, target) {
  if (typeof target !== 'string' || target.includes('\0') || path.isAbsolute(target)) return null
  const full = path.resolve(base, target)
  if (!full.startsWith(path.join(app, 'dist') + path.sep)) return null
  try {
    // The native call also returns the spelling on disk, so another case is refused.
    return fs.realpathSync.native(full) === full ? { path: full, stat: fs.lstatSync(full) } : null
  } catch {
    return null
  }
}

const overlaps = (a, b) => `${a}/`.startsWith(`${b}/`) || `${b}/`.startsWith(`${a}/`)

const refuseBuild = (problems) => refuseWith('build_refused', problems)

function decideWorker(file, entry) {
  if (file === '.vite' || file === 'wrangler.json' || file.endsWith('.map')) return entry.isSymbolicLink() ? 'build_file_not_allowed' : 'skip'
  return entry.isDirectory() || (entry.isFile() && /\.m?js$/.test(file)) ? 'keep' : 'build_file_not_allowed'
}

function decideAsset(dir) {
  return (file, entry) => {
    const name = fold(entry.name)
    if ((!entry.isDirectory() && !entry.isFile()) || isSecretFile(name)) return 'build_file_not_allowed'
    if (entry.isFile() && (fs.lstatSync(path.join(dir, file), { throwIfNoEntry: false })?.size ?? 0) > MAX_ASSET_BYTES) return 'file_too_large'
    if (name === 'wrangler.json' || name === '.ds_store' || /\.(m?js|cjs|css)\.map$/.test(name)) return entry.isFile() ? 'skip' : 'keep'
    if (file !== entry.name) return 'keep'
    if (NEVER_AT_ROOT.includes(name)) return 'build_file_not_allowed'
    if (name === '.assetsignore') {
      // These are the two lines the Vite plugin adds. Both are handled above.
      const lines = (readSmallFile(path.join(dir, file)) ?? '?').split(/\r?\n/)
      return lines.every((line) => ['', 'wrangler.json', '.dev.vars'].includes(line)) ? 'skip' : 'build_file_not_allowed'
    }
    return name === '.vite' ? 'skip' : 'keep'
  }
}

/**
 * Copies the allowed build output to `stage`, as worker/ and assets/, and
 * adds this publish's marker. Returns the settings and the marker.
 *
 * `stage` must be a new folder made after the build ended, so that the build
 * could not put anything in it.
 */
export function collectBuild(app, stage, expectsDatabase) {
  const badPath = (where) => refuseBuild([{ code: 'build_path_not_allowed', ...where }])

  // The build copy starts without this file, so this build wrote it.
  const pointer = readJson(path.join(app, POINTER)) ?? {}
  const found = insideDist(app, path.dirname(path.join(app, POINTER)), pointer.configPath)
  if (!found?.stat.isFile() || pointer.auxiliaryWorkers?.length || pointer.prerenderWorkerConfigPath) badPath({ file: POINTER })

  const { settings, problems } = checkConfig(readJson(found.path), 'built')
  refuseBuild(problems)
  if (settings.database !== expectsDatabase) refuseBuild([{ code: 'database_changed', setting: 'd1_databases' }])

  const workerDir = path.dirname(found.path)
  if (settings.main) {
    const main = insideDist(app, workerDir, settings.main)
    const plain = path.posix.normalize(settings.main) === settings.main && !settings.main.startsWith('../')
    if (!plain || !main?.stat.isFile() || !/\.m?js$/.test(settings.main)) badPath({ setting: 'main' })
  }
  const assets = insideDist(app, workerDir, settings.assetsDirectory)
  // If one folder held the other, server code could be published as a file.
  if (!assets?.stat.isDirectory() || (settings.main && overlaps(assets.path, workerDir))) badPath({ setting: 'assets.directory' })

  const worker = settings.main ? walk(workerDir, decideWorker) : { files: [], problems: [] }
  const files = walk(assets.path, decideAsset(assets.path))
  const inFolder = (folder) => (p) => ({ ...p, file: p.file === '(unnamed)' ? p.file : `${folder}/${p.file}` })
  refuseBuild([...worker.problems.map(inFolder('worker')), ...files.problems.map(inFolder('assets'))])

  const stagedAssets = path.join(stage, 'assets')
  fs.mkdirSync(stagedAssets) // Not recursive: it must not exist yet.
  copyFiles(assets.path, stagedAssets, files.files)
  if (settings.main) {
    fs.mkdirSync(path.join(stage, 'worker'))
    copyFiles(workerDir, path.join(stage, 'worker'), worker.files)
  }
  // Asks the file system itself, in case it matches names that `fold` does not.
  for (const name of [...NEVER_AT_ROOT, '.assetsignore']) {
    if (fs.lstatSync(path.join(stagedAssets, name), { throwIfNoEntry: false })) refuseBuild([{ code: 'build_file_not_allowed', file: `assets/${name}` }])
  }

  // The value is not in the path, so an app that echoes the address cannot
  // produce it. 'wx' refuses to replace a file that is already there.
  const marker = { path: `/${MARKER_DIR}/${randomBytes(16).toString('hex')}.txt`, value: randomBytes(16).toString('hex') }
  const markerFile = path.join(stagedAssets, marker.path)
  fs.mkdirSync(path.dirname(markerFile))
  fs.writeFileSync(markerFile, marker.value, { flag: 'wx' })
  return { settings, marker }
}
