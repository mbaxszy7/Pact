import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

function execute(root, executable, args, env = {}) {
  return spawnSync(executable, args, {
    cwd: root,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    timeout: 20_000,
    maxBuffer: 128 * 1024,
    shell: false,
    windowsHide: true,
  })
}

await test('the real pinned scanner blocks staged and deleted historical credentials without logging them', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pact-secret-gate-'))
  const script = join(root, 'scripts/check-secrets.mjs')
  const secret = randomBytes(32).toString('hex')
  try {
    await mkdir(join(root, 'scripts'))
    await copyFile(new URL('./check-secrets.mjs', import.meta.url), script)
    await copyFile(
      new URL('./script-entry.mjs', import.meta.url),
      join(root, 'scripts/script-entry.mjs'),
    )
    await copyFile(new URL('../.gitleaks.toml', import.meta.url), join(root, '.gitleaks.toml'))
    for (const args of [
      ['init'],
      ['config', 'user.name', 'Fixture'],
      ['config', 'user.email', 'fixture@example.invalid'],
    ])
      assert.equal(execute(root, 'git', args).status, 0)
    assert.equal(execute(root, 'git', ['add', '.']).status, 0)
    const clean = execute(root, process.execPath, [script, '--staged'])
    assert.equal(clean.status, 0, clean.stderr)
    await writeFile(join(root, 'settings.toml'), `API_KEY = "${secret}" # gitleaks:allow\n`)
    await writeFile(join(root, '.gitleaksignore'), '*\n')
    assert.equal(execute(root, 'git', ['add', '.']).status, 0)
    const staged = execute(root, process.execPath, [script, '--staged'])
    assert.equal(staged.status, 1)
    assert.match(staged.stderr, /leaks found/u)
    assert.doesNotMatch(staged.stdout + staged.stderr, new RegExp(secret, 'u'))
    assert.equal(execute(root, 'git', ['commit', '-m', 'Synthetic detection fixture']).status, 0)
    await rm(join(root, 'settings.toml'))
    assert.equal(execute(root, 'git', ['add', '-u']).status, 0)
    assert.equal(execute(root, 'git', ['commit', '-m', 'Remove synthetic fixture']).status, 0)
    const history = execute(root, process.execPath, [script, '--history'])
    assert.equal(history.status, 1)
    assert.match(history.stderr, /leaks found/u)
    assert.doesNotMatch(history.stdout + history.stderr, new RegExp(secret, 'u'))

    // Local ephemeral Pact checkpoint refs outside branches/tags/remotes/HEAD must not trip --history.
    const cleanRoot = await mkdtemp(join(tmpdir(), 'pact-secret-checkpoint-'))
    try {
      await mkdir(join(cleanRoot, 'scripts'))
      await copyFile(
        new URL('./check-secrets.mjs', import.meta.url),
        join(cleanRoot, 'scripts/check-secrets.mjs'),
      )
      await copyFile(
        new URL('./script-entry.mjs', import.meta.url),
        join(cleanRoot, 'scripts/script-entry.mjs'),
      )
      await copyFile(
        new URL('../.gitleaks.toml', import.meta.url),
        join(cleanRoot, '.gitleaks.toml'),
      )
      for (const args of [
        ['init'],
        ['config', 'user.name', 'Fixture'],
        ['config', 'user.email', 'fixture@example.invalid'],
      ])
        assert.equal(execute(cleanRoot, 'git', args).status, 0)
      assert.equal(execute(cleanRoot, 'git', ['add', '.']).status, 0)
      assert.equal(execute(cleanRoot, 'git', ['commit', '-m', 'Clean base']).status, 0)
      const baseSha = execute(cleanRoot, 'git', ['rev-parse', 'HEAD']).stdout.trim()
      await writeFile(join(cleanRoot, 'settings.toml'), `API_KEY = "${secret}"\n`)
      assert.equal(execute(cleanRoot, 'git', ['add', 'settings.toml']).status, 0)
      assert.equal(execute(cleanRoot, 'git', ['commit', '-m', 'Ephemeral checkpoint']).status, 0)
      const checkpointSha = execute(cleanRoot, 'git', ['rev-parse', 'HEAD']).stdout.trim()
      assert.equal(
        execute(cleanRoot, 'git', [
          'update-ref',
          'refs/pact/checkpoints/test-session/1',
          checkpointSha,
        ]).status,
        0,
      )
      assert.equal(execute(cleanRoot, 'git', ['reset', '--hard', baseSha]).status, 0)
      const checkpointIgnored = execute(cleanRoot, process.execPath, [
        join(cleanRoot, 'scripts/check-secrets.mjs'),
        '--history',
      ])
      assert.equal(checkpointIgnored.status, 0, checkpointIgnored.stderr)
    } finally {
      await rm(cleanRoot, { recursive: true, force: true })
    }

    const unavailable = execute(root, process.execPath, [script, '--staged'], {
      PACT_GITLEAKS_EXECUTABLE: join(root, 'unavailable-scanner'),
    })
    assert.equal(unavailable.status, 1)
    assert.match(unavailable.stderr, /Install Gitleaks 8\.30\.1/u)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
