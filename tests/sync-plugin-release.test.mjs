import assert from 'node:assert/strict'
import { cp, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { assertMonotonicFeedGeneratedAt } from '../scripts/check-monotonic-generated-at.mjs'
import { applyPluginReleaseSync, normalizePayload } from '../scripts/sync-plugin-release.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))

async function createTempCatalog(initialGeneratedAt = '2026-12-20T00:00:00Z') {
  const dir = await mkdtemp(path.join(tmpdir(), 'cordisx-marketplace-sync-'))
  await cp(path.join(root, 'plugins'), path.join(dir, 'plugins'), { recursive: true })
  await cp(path.join(root, 'trust'), path.join(dir, 'trust'), { recursive: true })
  const feedConfigPath = path.join(dir, 'feed.config.json')
  const feedConfig = JSON.parse(await readFile(path.join(root, 'feed.config.json'), 'utf8'))
  feedConfig.generatedAt = initialGeneratedAt
  await writeFile(feedConfigPath, `${JSON.stringify(feedConfig, null, 2)}\n`, 'utf8')
  return dir
}

async function listFilesRecursive(directory) {
  const results = []
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const fullPath = path.join(directory, entry.name)
    if (entry.isDirectory()) results.push(...await listFilesRecursive(fullPath))
    else results.push(fullPath)
  }
  return results.sort()
}

test('sync updates uncertified plugin artifact and feed generatedAt', async () => {
  const dir = await createTempCatalog()
  try {
    const digest = `sha256:${'a'.repeat(64)}`
    const result = await applyPluginReleaseSync(
      {
        source_repo: 'cordisx/plugin-conversations',
        release_tag: 'v1.2.4',
        plugin_id: 'conversations',
        version: '1.2.4',
        download_url:
          'https://github.com/cordisx/plugin-conversations/releases/download/v1.2.4/cordisx-plugin-conversations-1.2.4.tgz',
        integrity: digest,
      },
      { rootDir: dir, now: new Date('2026-12-21T10:15:30Z') },
    )
    assert.equal(result.generatedAt, '2026-12-21T10:15:00Z')
    const plugin = JSON.parse(await readFile(path.join(dir, 'plugins/cordisx/conversations.json'), 'utf8'))
    assert.equal(plugin.version, '1.2.4')
    assert.equal(plugin.artifact.integrity, digest)
    const feedConfig = JSON.parse(await readFile(path.join(dir, 'feed.config.json'), 'utf8'))
    assert.equal(feedConfig.generatedAt, '2026-12-21T10:15:00Z')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('sync updates certified channel plugin, icon SHA, and certification path', async () => {
  const dir = await createTempCatalog()
  try {
    const hex = 'b'.repeat(64)
    const commit = 'c'.repeat(40)
    const result = await applyPluginReleaseSync(
      {
        source_repo: 'cordisx/plugin-channel',
        release_tag: 'v0.1.9',
        plugins: [{
          plugin_id: 'channel',
          version: '0.1.9',
          download_url: 'https://github.com/cordisx/plugin-channel/releases/download/v0.1.9/cordisx-channel-0.1.9.tgz',
          integrity: `sha256:${hex}`,
          commit_sha: commit,
          compatibility_cordisx: '^1.3.4',
        }],
      },
      { rootDir: dir, now: new Date('2026-12-21T10:15:30Z') },
    )
    const plugin = JSON.parse(await readFile(path.join(dir, 'plugins/cordisx/channel.json'), 'utf8'))
    assert.equal(plugin.version, '0.1.9')
    assert.equal(plugin.compatibility.cordisx, '^1.3.4')
    assert.ok(plugin.icon.includes(`/${commit}/assets/channel.png`))

    const certPath = path.join(dir, 'trust/certifications/cordisx/channel/0.1.9', `${hex}.json`)
    const cert = JSON.parse(await readFile(certPath, 'utf8'))
    assert.equal(cert.identity.version, '0.1.9')
    assert.equal(cert.identity.integrity, `sha256:${hex}`)
    assert.equal(cert.reviewedAt, '2026-12-21T10:15:00Z')
    assert.equal(cert.expiresAt, '2027-12-21T10:15:00Z')
    assert.equal(cert.reviewer.evidenceRef, 'https://github.com/cordisx/plugin-channel/releases/tag/v0.1.9')
    assert.equal(result.updated[0].certification, 'trust/certifications/cordisx/channel/0.1.9/' + `${hex}.json`)
    assert.ok((await stat(certPath)).isFile())
    assert.deepEqual(await listFilesRecursive(path.join(dir, 'trust/certifications/cordisx/channel')), [certPath])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('sync advances generatedAt strictly when now is in the same UTC minute or earlier than existing feed', async () => {
  const baseGeneratedAt = '2026-12-30T20:14:00Z'
  for (const nowIso of ['2026-12-30T20:14:45Z', '2026-12-30T20:10:00Z']) {
    const dir = await createTempCatalog(baseGeneratedAt)
    try {
      const hex = 'd'.repeat(64)
      const result = await applyPluginReleaseSync(
        {
          source_repo: 'cordisx/plugin-channel',
          release_tag: 'v0.1.10',
          plugin_id: 'channel',
          version: '0.1.10',
          download_url:
            'https://github.com/cordisx/plugin-channel/releases/download/v0.1.10/cordisx-channel-0.1.10.tgz',
          integrity: `sha256:${hex}`,
        },
        { rootDir: dir, now: new Date(nowIso) },
      )
      assert.equal(result.generatedAt, '2026-12-30T20:15:00Z')
      const feedConfig = JSON.parse(await readFile(path.join(dir, 'feed.config.json'), 'utf8'))
      assert.equal(feedConfig.generatedAt, '2026-12-30T20:15:00Z')
      assert.deepEqual(
        assertMonotonicFeedGeneratedAt(
          JSON.stringify({ generatedAt: baseGeneratedAt, plugins: [{ id: 'channel', version: '0.1.9' }] }),
          JSON.stringify({ generatedAt: feedConfig.generatedAt, plugins: [{ id: 'channel', version: '0.1.10' }] }),
        ),
        { changed: true, baseGeneratedAt, nextGeneratedAt: '2026-12-30T20:15:00Z' },
      )

      const certPath = path.join(dir, 'trust/certifications/cordisx/channel/0.1.10', `${hex}.json`)
      const cert = JSON.parse(await readFile(certPath, 'utf8'))
      assert.equal(cert.reviewedAt, '2026-12-30T20:15:00Z')
      assert.deepEqual(await listFilesRecursive(path.join(dir, 'trust/certifications/cordisx/channel')), [certPath])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }
})

test('rejects invalid integrity or malformed plugin_id', () => {
  assert.throws(() =>
    normalizePayload({
      plugin_id: '../evil',
      version: '1.0.0',
      download_url: 'https://example.com/a.tgz',
      integrity: `sha256:${'a'.repeat(64)}`,
    })
  )
  assert.throws(() =>
    normalizePayload({
      plugin_id: 'channel',
      version: '1.0.0',
      download_url: 'https://example.com/a.tgz',
      integrity: 'sha256:short',
    })
  )
})

test('assertMonotonicFeedGeneratedAt enforces strictly newer generatedAt on feed changes', () => {
  const base = JSON.stringify({ generatedAt: '2026-12-23T21:54:00Z', plugins: [{ id: 'a', version: '1.0.0' }] })
  assert.deepEqual(assertMonotonicFeedGeneratedAt(base, base), { changed: false })

  const sameTsChanged = JSON.stringify({
    generatedAt: '2026-12-23T21:54:00Z',
    plugins: [{ id: 'a', version: '1.0.1' }],
  })
  assert.throws(() => assertMonotonicFeedGeneratedAt(base, sameTsChanged), /without advancing generatedAt/u)

  const olderTsChanged = JSON.stringify({
    generatedAt: '2026-12-22T21:54:00Z',
    plugins: [{ id: 'a', version: '1.0.1' }],
  })
  assert.throws(() => assertMonotonicFeedGeneratedAt(base, olderTsChanged), /without advancing generatedAt/u)

  const newerTsChanged = JSON.stringify({
    generatedAt: '2026-12-30T20:14:00Z',
    plugins: [{ id: 'a', version: '1.0.1' }],
  })
  assert.deepEqual(assertMonotonicFeedGeneratedAt(base, newerTsChanged), {
    changed: true,
    baseGeneratedAt: '2026-12-23T21:54:00Z',
    nextGeneratedAt: '2026-12-30T20:14:00Z',
  })
})
