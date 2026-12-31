import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const currentFile = fileURLToPath(import.meta.url)
const repositoryRoot = path.resolve(path.dirname(currentFile), '..')
const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u
const SHA256_PATTERN = /^sha256:([a-f0-9]{64})$/u
const PLUGIN_ID_PATTERN = /^[a-z0-9-]+$/u
const COMMIT_PATTERN = /^[a-f0-9]{40}$/u

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

function formatIsoMinute(date) {
  return date.toISOString().replace(/:\d{2}\.\d{3}Z$/u, ':00Z')
}

function addOneYearIso(isoTimestamp) {
  const date = new Date(isoTimestamp)
  date.setUTCFullYear(date.getUTCFullYear() + 1)
  return formatIsoMinute(date)
}

export function normalizePayload(raw) {
  const payload = typeof raw === 'string' ? JSON.parse(raw) : raw
  assert(payload && typeof payload === 'object' && !Array.isArray(payload), 'sync payload must be an object')
  const items = Array.isArray(payload.plugins) ? payload.plugins : [payload]
  assert(items.length > 0, 'sync payload must include at least one plugin entry')

  const normalized = items.map(item => {
    assert(item && typeof item === 'object', 'each plugin entry must be an object')
    assert(
      typeof item.plugin_id === 'string' && PLUGIN_ID_PATTERN.test(item.plugin_id),
      `invalid plugin_id: ${item.plugin_id}`,
    )
    assert(
      typeof item.version === 'string' && SEMVER_PATTERN.test(item.version),
      `invalid version for ${item.plugin_id}: ${item.version}`,
    )
    assert(
      typeof item.download_url === 'string' && item.download_url.startsWith('https://'),
      `invalid download_url for ${item.plugin_id}: ${item.download_url}`,
    )
    assert(
      typeof item.integrity === 'string' && SHA256_PATTERN.test(item.integrity),
      `invalid integrity for ${item.plugin_id}: ${item.integrity}`,
    )
    if (item.compatibility_cordisx !== undefined) {
      assert(
        typeof item.compatibility_cordisx === 'string' && item.compatibility_cordisx.trim().length > 0,
        `invalid compatibility_cordisx for ${item.plugin_id}`,
      )
    }
    if (item.commit_sha !== undefined) {
      assert(
        typeof item.commit_sha === 'string' && COMMIT_PATTERN.test(item.commit_sha),
        `invalid commit_sha for ${item.plugin_id}`,
      )
    }
    return {
      plugin_id: item.plugin_id,
      version: item.version,
      download_url: item.download_url,
      integrity: item.integrity,
      compatibility_cordisx: item.compatibility_cordisx?.trim(),
      commit_sha: item.commit_sha,
    }
  })

  return {
    source_repo: typeof payload.source_repo === 'string' ? payload.source_repo : undefined,
    release_tag: typeof payload.release_tag === 'string' ? payload.release_tag : undefined,
    plugins: normalized,
  }
}

async function listJsonFiles(directory) {
  const results = []
  let entries
  try {
    entries = await readdir(directory, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT') return results
    throw error
  }
  for (const entry of entries) {
    const fullPath = path.join(directory, entry.name)
    if (entry.isDirectory()) results.push(...await listJsonFiles(fullPath))
    else if (entry.isFile() && entry.name.endsWith('.json')) results.push(fullPath)
  }
  return results.sort()
}

async function updateCertificationIfPresent({ rootDir, plugin, item, generatedAt, evidenceRef }) {
  const certBase = path.join(rootDir, 'trust/certifications/cordisx', item.plugin_id)
  const existingFiles = await listJsonFiles(certBase)
  if (existingFiles.length === 0) return undefined

  const template = JSON.parse(await readFile(existingFiles.at(-1), 'utf8'))
  const digestHex = SHA256_PATTERN.exec(item.integrity)[1]
  const nextRecord = {
    ...template,
    identity: {
      ...template.identity,
      pluginId: item.plugin_id,
      version: item.version,
      canonicalSource: plugin.source,
      integrity: item.integrity,
    },
    reviewedAt: generatedAt,
    expiresAt: addOneYearIso(generatedAt),
    reviewer: {
      ...template.reviewer,
      ...(evidenceRef ? { evidenceRef } : {}),
    },
    status: 'active',
    description: {
      ...template.description,
      fallback: `${plugin.name} ${item.version} artifact reviewed under policy ${
        template.reviewPolicy?.version ?? '1.0.0'
      }.`,
    },
  }

  for (const oldFile of existingFiles) {
    await rm(oldFile, { force: true })
  }
  for (const entry of await readdir(certBase, { withFileTypes: true })) {
    if (entry.isDirectory() && entry.name !== item.version) {
      await rm(path.join(certBase, entry.name), { recursive: true, force: true })
    }
  }
  const nextPath = path.join(certBase, item.version, `${digestHex}.json`)
  await mkdir(path.dirname(nextPath), { recursive: true })
  await writeFile(nextPath, `${JSON.stringify(nextRecord, null, 2)}\n`, 'utf8')
  return path.relative(rootDir, nextPath)
}

export async function applyPluginReleaseSync(rawPayload, options = {}) {
  const rootDir = options.rootDir ?? repositoryRoot
  const now = options.now ?? new Date()
  const payload = normalizePayload(rawPayload)
  const feedConfigPath = path.join(rootDir, 'feed.config.json')
  const feedConfig = JSON.parse(await readFile(feedConfigPath, 'utf8'))
  const candidateGeneratedAt = formatIsoMinute(now)
  const previousMs = typeof feedConfig.generatedAt === 'string' ? Date.parse(feedConfig.generatedAt) : Number.NaN
  const generatedAt = Number.isFinite(previousMs) && Date.parse(candidateGeneratedAt) <= previousMs
    ? formatIsoMinute(new Date(previousMs + 60_000))
    : candidateGeneratedAt
  const evidenceRef = payload.source_repo && payload.release_tag
    ? `https://github.com/${payload.source_repo}/releases/tag/${payload.release_tag}`
    : undefined

  const updated = []
  for (const item of payload.plugins) {
    const pluginFile = path.join(rootDir, 'plugins/cordisx', `${item.plugin_id}.json`)
    const plugin = JSON.parse(await readFile(pluginFile, 'utf8'))
    assert(plugin.artifact && typeof plugin.artifact === 'object', `${item.plugin_id} does not declare an artifact`)

    plugin.version = item.version
    plugin.artifact.downloadUrl = item.download_url
    plugin.artifact.integrity = item.integrity
    if (item.compatibility_cordisx) {
      plugin.compatibility = { ...(plugin.compatibility ?? {}), cordisx: item.compatibility_cordisx }
    }
    if (item.commit_sha && typeof plugin.icon === 'string') {
      plugin.icon = plugin.icon.replace(
        /^(https:\/\/raw\.githubusercontent\.com\/cordisx\/[^/]+)\/[a-f0-9]{40}(\/.+)$/u,
        `$1/${item.commit_sha}$2`,
      )
    }

    await writeFile(pluginFile, `${JSON.stringify(plugin, null, 2)}\n`, 'utf8')
    const certPath = await updateCertificationIfPresent({ rootDir, plugin, item, generatedAt, evidenceRef })
    updated.push({
      plugin_id: item.plugin_id,
      version: item.version,
      integrity: item.integrity,
      certification: certPath,
    })
  }

  feedConfig.generatedAt = generatedAt
  await writeFile(feedConfigPath, `${JSON.stringify(feedConfig, null, 2)}\n`, 'utf8')

  return { generatedAt, updated }
}

if (process.argv[1] && path.resolve(process.argv[1]) === currentFile) {
  const payloadFlagIndex = process.argv.indexOf('--payload')
  const rawPayload = payloadFlagIndex !== -1 ? process.argv[payloadFlagIndex + 1] : process.env.SYNC_PAYLOAD
  assert(typeof rawPayload === 'string' && rawPayload.trim().length > 0, 'missing --payload or SYNC_PAYLOAD')
  const result = await applyPluginReleaseSync(rawPayload)
  console.log(JSON.stringify(result, null, 2))
}
