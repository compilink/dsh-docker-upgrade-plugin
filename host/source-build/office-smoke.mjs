/** Render a synthetic document with the Kit resolved from the installed DSH Office provider. */
import { readFile, mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'

const [, , cliManifest, inputPath] = process.argv
const fromCli = createRequire(cliManifest)
let provider
for (const name of ['@deepseek-ai/dsh-office-kit', '@deepseek-ai/dsh-office-to-pdf']) {
  try {
    provider = fromCli.resolve(name + '/package.json')
    break
  } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error
  }
}
if (!provider) throw Error('Missing DSH Office provider')
const kit = createRequire(provider).resolve('@deepseek-ai/libreoffice-kit')
const fromKit = createRequire(kit)
const {createConverter} = await import(pathToFileURL(kit))
const directory = await mkdtemp(join(tmpdir(), 'dsh-office-smoke-'))
try {
  const outputPath = join(directory, 'result.pdf')
  const converter = await createConverter({resolveEnginePackage: name => fromKit.resolve(name + '/package.json')})
  try {
    await converter.render({inputPath, outputPath}, AbortSignal.timeout(90000))
    const pdf = await readFile(outputPath)
    if (!pdf.subarray(0, 5).equals(Buffer.from('%PDF-')) || !pdf.subarray(-1024).toString().trimEnd().endsWith('%%EOF')) {
      throw Error('DSH Office conversion did not produce a complete PDF')
    }
  } finally { await converter.dispose() }
} finally { await rm(directory, {recursive: true, force: true}) }
