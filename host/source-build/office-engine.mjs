/** Resolve the Office engine declared by the installed Kit and pinned by the official build's lockfile. */
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, createReadStream } from 'node:fs'
import { mkdir, mkdtemp, readFile, rename, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const prefix = '@deepseek-ai/libreoffice-kit'
const json = async path => JSON.parse(await readFile(path, 'utf8'))

export function selectEngine(optional, resolution, arch) {
  if (!['arm64', 'x64'].includes(arch)) throw Error('Unsupported Office engine architecture')
  const names = [prefix + '-linux-' + arch + '-glibc', prefix + '-linux-' + arch, prefix + '-wasm']
  const name = names.find(key => Object.hasOwn(optional, key))
  const version = optional[name]
  if (!name || typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version)) {
    throw Error('The upstream Kit does not declare an exact Office engine for this target')
  }
  const integrity = resolution[name + '@' + version]?.resolution?.integrity
  if (typeof integrity !== 'string' || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(integrity)) {
    throw Error('The upstream lockfile does not pin the Office engine integrity')
  }
  return {name, version, integrity}
}

export async function engineFor(workspace, consumer) {
  if (process.platform !== 'linux' || !process.report.getReport().header.glibcVersionRuntime) {
    throw Error('The Office build requires Linux with glibc')
  }
  const fromWorkspace = createRequire(join(workspace, 'package.json'))
  const {load} = fromWorkspace('js-yaml')
  const lock = load(await readFile(join(workspace, 'pnpm-lock.yaml'), 'utf8'))
  const entry = createRequire(consumer).resolve(prefix)
  let kit = dirname(entry)
  while (true) {
    if (existsSync(join(kit, 'package.json'))) {
      const manifest = await json(join(kit, 'package.json'))
      if (manifest.name === prefix) {
        return {entry, kit, ...selectEngine(manifest.optionalDependencies ?? {}, lock.packages, process.arch)}
      }
    }
    if (kit === dirname(kit)) throw Error('Cannot find the installed Office Kit manifest')
    kit = dirname(kit)
  }
}

export async function ensureEngine(workspace, consumer) {
  const {entry, kit, name, version, integrity} = await engineFor(workspace, consumer)
  const locate = () => createRequire(entry).resolve(name + '/package.json')
  const validate = async path => {
    const manifest = await json(path)
    if (manifest.name !== name || manifest.version !== version) throw Error('Installed Office engine differs from the upstream declaration')
  }
  let manifest
  try { manifest = locate() } catch (err) { if (err.code !== 'MODULE_NOT_FOUND') throw err }
  if (manifest !== undefined) return validate(manifest)
  const temporary = await mkdtemp(join(tmpdir(), 'dsh-office-engine-'))
  const destination = join(kit, 'node_modules', name)
  let staging
  try {
    const filename = 'engine.tgz'
    const pack = JSON.parse(execFileSync('npm', ['pack', '--json', '--ignore-scripts', '--registry=https://registry.npmjs.org',
      '--pack-destination', temporary, name + '@' + version], {encoding: 'utf8'}))[0]
    const archive = join(temporary, filename)
    await rename(join(temporary, pack.filename), archive)
    const hash = createHash('sha512')
    for await (const bytes of createReadStream(archive)) hash.update(bytes)
    if ('sha512-' + hash.digest('base64') !== integrity) throw Error('Office engine archive differs from upstream lockfile')
    await mkdir(dirname(destination), {recursive: true})
    staging = await mkdtemp(join(dirname(destination), '.dsh-office-'))
    execFileSync('tar', ['-xzf', archive, '--strip-components=1', '--no-same-owner', '-C', staging])
    await validate(join(staging, 'package.json'))
    await rename(staging, destination)
    staging = undefined
    await validate(locate())
  } finally {
    if (staging) await rm(staging, {recursive: true, force: true})
    await rm(temporary, {recursive: true, force: true})
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [, , workspace, consumer] = process.argv
  if (!workspace || !consumer) throw Error('Expected the upstream workspace and Office consumer manifest')
  await ensureEngine(resolve(workspace), resolve(consumer))
}
