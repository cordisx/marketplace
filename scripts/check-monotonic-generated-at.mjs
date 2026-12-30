import { execFileSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const currentFile = fileURLToPath(import.meta.url)
const repositoryRoot = path.resolve(path.dirname(currentFile), '..')

function parseGeneratedAtMs(rawText, label) {
  let parsed
  try {
    parsed = JSON.parse(rawText)
  } catch (error) {
    throw new Error(`${label} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
  }
  const value = parsed?.generatedAt
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${label} is missing a non-empty generatedAt timestamp`)
  }
  const ms = Date.parse(value)
  if (!Number.isFinite(ms)) {
    throw new Error(`${label} generatedAt is invalid: ${value}`)
  }
  return { value, ms }
}

export function assertMonotonicFeedGeneratedAt(baseFeedText, nextFeedText) {
  if (baseFeedText === nextFeedText) {
    return { changed: false }
  }
  const base = parseGeneratedAtMs(baseFeedText, 'base marketplace.json')
  const next = parseGeneratedAtMs(nextFeedText, 'next marketplace.json')
  if (next.ms <= base.ms) {
    throw new Error(
      `marketplace.json changed without advancing generatedAt (${base.value} -> ${next.value}). `
        + 'Bump feed.config.json generatedAt and run npm run build so Hosts do not reject the updated feed as stale.',
    )
  }
  return { changed: true, baseGeneratedAt: base.value, nextGeneratedAt: next.value }
}

if (process.argv[1] && path.resolve(process.argv[1]) === currentFile) {
  const baseFlagIndex = process.argv.indexOf('--base-ref')
  const baseRef = baseFlagIndex !== -1 ? process.argv[baseFlagIndex + 1] : undefined
  if (!baseRef || baseRef.trim().length === 0) {
    throw new Error('missing --base-ref <git-ref>')
  }
  const baseFeedText = execFileSync('git', ['show', `${baseRef}:marketplace.json`], {
    cwd: repositoryRoot,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  })
  const nextFeedText = await readFile(path.join(repositoryRoot, 'marketplace.json'), 'utf8')
  const result = assertMonotonicFeedGeneratedAt(baseFeedText, nextFeedText)
  if (result.changed) {
    console.log(`marketplace generatedAt advanced: ${result.baseGeneratedAt} -> ${result.nextGeneratedAt}`)
  } else {
    console.log('marketplace.json unchanged; generatedAt guard passed')
  }
}
