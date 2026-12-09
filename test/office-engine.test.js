import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { selectEngine } from '../host/source-build/office-engine.mjs'

const prefix = '@deepseek-ai/libreoffice-kit-'
const integrity = 'sha512-' + Buffer.alloc(64, 17).toString('base64')

function inputs(names) {
  const optional = Object.fromEntries(names.map(name => [prefix + name, '0.2.4']))
  const lock = Object.fromEntries(Object.keys(optional).map(name => [name + '@0.2.4', {resolution: {integrity}}]))
  return [optional, lock]
}

test('chooses the declared glibc engine matching the build CPU', () => {
  const args = inputs(['linux-arm64-glibc', 'linux-x64-glibc', 'linux-arm64', 'wasm'])
  for (const arch of ['arm64', 'x64']) {
    assert.deepEqual(selectEngine(...args, arch), {name: prefix + 'linux-' + arch + '-glibc', version: '0.2.4', integrity})
  }
})

test('retains older declared engine names, preferring the native build over WASM', () => {
  assert.equal(selectEngine(...inputs(['wasm', 'linux-x64']), 'x64').name, prefix + 'linux-x64')
  assert.equal(selectEngine(...inputs(['wasm']), 'arm64').name, prefix + 'wasm')
})

test('rejects an unsupported target and unpinned or invalid declarations', () => {
  assert.throws(() => selectEngine(...inputs(['linux-arm64-glibc']), 'x64'), /declare/)
  assert.throws(() => selectEngine(...inputs(['wasm']), 'riscv64'), /architecture/)
  const [optional, lock] = inputs(['linux-arm64-glibc', 'wasm'])
  const key = prefix + 'linux-arm64-glibc'
  delete lock[key + '@0.2.4']
  assert.throws(() => selectEngine(optional, lock, 'arm64'), /integrity/)
  optional[key] = '^0.2.4'
  assert.throws(() => selectEngine(optional, lock, 'arm64'), /exact/)
})
