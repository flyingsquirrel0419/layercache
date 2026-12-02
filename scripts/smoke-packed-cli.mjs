import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const npmCli = process.env.npm_execpath
assert.ok(npmCli, 'Run this check via npm run test:packed-cli')
const project = mkdtempSync(join(tmpdir(), 'layercache-packed-cli-'))

function npm(args, cwd = project) {
  const result = spawnSync(process.execPath, [npmCli, ...args], { cwd, encoding: 'utf8', timeout: 120_000 })
  if (result.error) throw result.error
  return result
}

function expectStatus(result, status) {
  assert.equal(result.status, status, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`)
}

try {
  const packed = npm(['pack', '--ignore-scripts', '--json', '--pack-destination', project], process.cwd())
  expectStatus(packed, 0)
  const [{ filename }] = JSON.parse(packed.stdout)
  writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'packed-cli-smoke', private: true }))
  expectStatus(
    npm(['install', '--ignore-scripts', '--prefer-offline', '--no-audit', '--no-fund', join(project, filename)]),
    0
  )

  for (const flag of ['--help', '-h']) {
    const help = npm(['exec', '--offline', '--', 'layercache', flag])
    expectStatus(help, 0)
    assert.match(help.stdout, /^Usage:/m)
    assert.match(help.stdout, /layercache stats --redis/)
  }
  const missingRedis = npm(['exec', '--offline', '--', 'layercache', 'stats'])
  expectStatus(missingRedis, 1)
  assert.match(missingRedis.stdout, /^Usage:/m)
  console.log('Packed CLI: npm exec shows help and rejects incomplete commands')
} finally {
  rmSync(project, { recursive: true, force: true })
}
