import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// We test the exported `main` function with mocked ioredis
let connectImpl = async () => undefined
let scanImpl = async () => ['0', ['key:1', 'key:2']] as [string, string[]]
let connectCalls = 0
let delCalls: string[][] = []
let migrateCalls = 0
let tagIndexOptions: unknown[] = []
let clusterInfo = 'cluster_enabled:0\r\n'
let redisRole = 'master'
let pruneCalls: string[] = []
let pruneNext: string | null = '1:0'
const pruneArgs = [
  'prune-tag-index',
  '--redis',
  'redis://localhost:6379',
  '--tag-index-prefix',
  'index',
  '--value-prefix',
  'value:',
  '--force'
]

vi.mock('ioredis', () => {
  function makeClient() {
    return {
      connect: async () => {
        connectCalls += 1
        return connectImpl()
      },
      scan: async () => scanImpl(),
      info: async () => clusterInfo,
      role: async () => [redisRole],
      del: async (...keys: string[]) => {
        delCalls.push(keys)
        return keys.length
      },
      getBuffer: async () => Buffer.from(JSON.stringify({ ok: true })),
      ttl: async () => 42,
      pttl: async () => 42,
      disconnect: () => undefined,
      smembers: async () => [],
      pipeline: () => ({ exec: async () => [] })
    }
  }
  function Redis() {
    return makeClient()
  }
  return { default: Redis }
})

// Mock RedisTagIndex to avoid complex setup
vi.mock('../src/invalidation/RedisTagIndex', () => ({
  RedisTagIndex: function RedisTagIndex(options: unknown) {
    tagIndexOptions.push(options)
    return {
      keysForTag: async () => ['tag:key:1', 'tag:key:2'],
      pruneMissingKeys: async (cursor: string) => {
        pruneCalls.push(cursor)
        return { cursor: pruneNext, scanned: 3, missing: 1 }
      },
      migrateLegacyKnownKeys: async () => {
        migrateCalls += 1
        return { migratedKeys: 2 }
      }
    }
  }
}))

describe('CLI — main()', () => {
  let stdoutOutput: string[]
  let stderrOutput: string[]
  let originalNodeEnv: string | undefined

  beforeEach(() => {
    connectImpl = async () => undefined
    scanImpl = async () => ['0', ['key:1', 'key:2']]
    connectCalls = 0
    delCalls = []
    migrateCalls = 0
    tagIndexOptions = []
    clusterInfo = 'cluster_enabled:0\r\n'
    redisRole = 'master'
    pruneCalls = []
    pruneNext = '1:0'
    originalNodeEnv = process.env.NODE_ENV
    stdoutOutput = []
    stderrOutput = []
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      stdoutOutput.push(String(chunk))
      return true
    })
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderrOutput.push(String(chunk))
      return true
    })
    process.exitCode = undefined
  })

  afterEach(() => {
    vi.restoreAllMocks()
    process.exitCode = undefined
    process.env.NODE_ENV = originalNodeEnv
  })

  it.each(['--help', '-h'])('prints usage without connecting to Redis for %s', async (flag) => {
    const { main } = await import('../src/cli-main')
    await main([flag])
    expect(process.exitCode).toBeUndefined()
    expect(stdoutOutput.join('')).toContain('Usage:')
    expect(connectCalls).toBe(0)
  })

  it('prints usage and sets exitCode=1 when no arguments', async () => {
    const { main } = await import('../src/cli-main')
    await main([])
    expect(process.exitCode).toBe(1)
    expect(stdoutOutput.join('')).toContain('Usage:')
  })

  it('prints usage and sets exitCode=1 when redis URL is missing', async () => {
    const { main } = await import('../src/cli-main')
    await main(['stats'])
    expect(process.exitCode).toBe(1)
  })

  it('rejects an invalid redis URL', async () => {
    const { main } = await import('../src/cli-main')
    await main(['stats', '--redis', 'not-a-url$$'])
    expect(process.exitCode).toBe(1)
    expect(stderrOutput.join('')).toContain('invalid Redis URL')
  })

  it('stats command outputs totalKeys JSON', async () => {
    const { main } = await import('../src/cli-main')
    await main(['stats', '--redis', 'redis://localhost:6379'])
    const output = stdoutOutput.join('')
    expect(output).toContain('totalKeys')
  })

  it('keys command outputs key list', async () => {
    const { main } = await import('../src/cli-main')
    await main(['keys', '--redis', 'redis://localhost:6379'])
    const output = stdoutOutput.join('')
    expect(output).toContain('key:1')
  })

  it('invalidate command with pattern outputs deletedKeys', async () => {
    const { main } = await import('../src/cli-main')
    await main(['invalidate', '--redis', 'redis://localhost:6379', '--pattern', 'key:*'])
    const output = stdoutOutput.join('')
    expect(output).toContain('deletedKeys')
  })

  it('requires --force for explicit broad invalidate patterns', async () => {
    const { main } = await import('../src/cli-main')
    await main(['invalidate', '--redis', 'redis://localhost:6379', '--pattern', '*'])

    expect(stderrOutput.join('')).toContain('Use --force')
    expect(stdoutOutput.join('')).toBe('')
    expect(delCalls).toEqual([])
  })

  it.each(['**', '***', '?*', '*?*'])('requires --force for wildcard-only broad pattern %s', async (pattern) => {
    const { main } = await import('../src/cli-main')
    await main(['invalidate', '--redis', 'redis://localhost:6379', '--pattern', pattern])

    expect(stderrOutput.join('')).toContain('Use --force')
    expect(stdoutOutput.join('')).toBe('')
    expect(delCalls).toEqual([])
  })

  it('allows explicit broad invalidate patterns when --force is provided', async () => {
    const { main } = await import('../src/cli-main')
    await main(['invalidate', '--redis', 'redis://localhost:6379', '--pattern', '*', '--force'])

    expect(stdoutOutput.join('')).toContain('deletedKeys')
    expect(delCalls).toEqual([['key:1', 'key:2']])
  })

  it('invalidate command with tag outputs deletedKeys', async () => {
    const { main } = await import('../src/cli-main')
    await main(['invalidate', '--redis', 'redis://localhost:6379', '--tag', 'user:1'])
    const output = stdoutOutput.join('')
    expect(output).toContain('deletedKeys')
    expect(output).toContain('user:1')
  })

  it('prunes one page by default and prints its resumable cursor', async () => {
    const { main } = await import('../src/cli-main')
    await main(pruneArgs)
    expect(pruneCalls).toEqual(['0:0'])
    expect(tagIndexOptions).toEqual([expect.objectContaining({ prefix: 'index', authoritativeValuePrefix: 'value:' })])
    expect(JSON.parse(stdoutOutput.join(''))).toEqual({ cursor: '1:0', pages: 1, scanned: 3, missing: 1 })
  })

  it('resumes a supplied cursor, forwards shard settings and respects the page cap', async () => {
    const { main } = await import('../src/cli-main')
    await main([
      ...pruneArgs,
      '--cursor',
      '2:37',
      '--pages',
      '2',
      '--known-key-shards',
      '3',
      '--previous-known-key-shards',
      '16'
    ])
    expect(pruneCalls).toEqual(['2:37', '1:0'])
    expect(tagIndexOptions).toEqual([expect.objectContaining({ knownKeysShards: 3, previousKnownKeysShards: 16 })])
    expect(JSON.parse(stdoutOutput.join(''))).toEqual({ cursor: '1:0', pages: 2, scanned: 6, missing: 2 })
  })

  it('stops at the end of a sweep even when more pages were allowed', async () => {
    const { main } = await import('../src/cli-main')
    pruneNext = null
    await main([...pruneArgs, '--pages', '5'])
    expect(pruneCalls).toEqual(['0:0'])
    expect(JSON.parse(stdoutOutput.join('')).cursor).toBeNull()
  })

  it.each([
    [pruneArgs.slice(0, -1), /requires --force/],
    [pruneArgs.map((v) => (v === 'value:' ? 'index:' : v)), /disjoint/],
    [[...pruneArgs, '--pages', '101'], /between 1 and 100/],
    [[...pruneArgs, '--cursor', 'bad'], /must be a cursor/],
    [[...pruneArgs, '--page', '2'], /unknown or duplicate/],
    [[...pruneArgs, '--redis', 'redis://elsewhere'], /unknown or duplicate/]
  ] as const)('fails closed on invalid prune arguments: %j', async (args, message) => {
    const { main } = await import('../src/cli-main')
    await main([...args])
    expect(process.exitCode).toBe(1)
    expect(stderrOutput.join('')).toMatch(message)
    expect(connectCalls).toBe(0)
    expect(pruneCalls).toEqual([])
  })

  it.each([
    ['cluster_enabled:1', 'master'],
    ['cluster_enabled:0', 'slave']
  ])('refuses prune against topology %s / %s', async (info, role) => {
    const { main } = await import('../src/cli-main')
    clusterInfo = info
    redisRole = role
    await main(pruneArgs)
    expect(process.exitCode).toBe(1)
    expect(stderrOutput.join('')).toContain('non-cluster Redis primary')
    expect(pruneCalls).toEqual([])
  })

  it('inspect command outputs key metadata', async () => {
    const { main } = await import('../src/cli-main')
    await main(['inspect', '--redis', 'redis://localhost:6379', '--key', 'user:1'])
    const output = stdoutOutput.join('')
    expect(output).toContain('"key": "user:1"')
    expect(output).toContain('"ttlMs": 42')
  })

  it('masks Redis credentials in connection failures', async () => {
    connectImpl = async () => {
      throw new Error('auth failed')
    }

    const { main } = await import('../src/cli-main')
    await main(['stats', '--redis', 'redis://default:secret@localhost:6379'])

    expect(stderrOutput.join('')).toContain('redis://default:***@localhost:6379')
    expect(stderrOutput.join('')).not.toContain('secret')
  })

  it('masks Redis credentials embedded in nested connection error messages', async () => {
    connectImpl = async () => {
      throw new Error('failed for redis://default:secret@localhost:6379/0')
    }

    const { main } = await import('../src/cli-main')
    await main(['stats', '--redis', 'redis://default:secret@localhost:6379/0'])

    expect(stderrOutput.join('')).toContain('redis://default:***@localhost:6379/0')
    expect(stderrOutput.join('')).not.toContain('secret')
  })

  it('rejects plaintext redis:// when --require-tls is set', async () => {
    const { main } = await import('../src/cli-main')
    await main(['stats', '--redis', 'redis://localhost:6379', '--require-tls'])
    expect(process.exitCode).toBe(1)
    expect(stderrOutput.join('')).toContain('--require-tls')
  })

  it('allows rediss:// when --require-tls is set', async () => {
    const { main } = await import('../src/cli-main')
    await main(['stats', '--redis', 'rediss://localhost:6379', '--require-tls'])
    expect(process.exitCode).toBeUndefined()
    expect(stdoutOutput.join('')).toContain('totalKeys')
  })

  it('warns about plaintext redis:// without --require-tls', async () => {
    const { main } = await import('../src/cli-main')
    await main(['stats', '--redis', 'redis://localhost:6379'])
    expect(stderrOutput.join('')).toContain('Warning')
    expect(stderrOutput.join('')).toContain('redis://')
  })

  it('limits Redis scans to 100000 keys by default and warns when truncated', async () => {
    const firstBatch = Array.from({ length: 60_000 }, (_, index) => `key:${index}`)
    const secondBatch = Array.from({ length: 60_000 }, (_, index) => `key:${index + firstBatch.length}`)
    let scanCalls = 0
    scanImpl = async () => {
      scanCalls += 1
      return scanCalls === 1 ? ['1', firstBatch] : ['0', secondBatch]
    }

    const { main } = await import('../src/cli-main')
    await main(['stats', '--redis', 'redis://localhost:6379'])

    const output = stdoutOutput.join('')
    expect(output).toContain('"totalKeys": 100000')
    expect(stderrOutput.join('')).toContain('stopped scanning after 100000 keys')
  })

  it('supports a custom Redis scan limit', async () => {
    let scanCalls = 0
    scanImpl = async () => {
      scanCalls += 1
      return scanCalls === 1 ? ['1', ['key:1', 'key:2']] : ['0', ['key:3', 'key:4']]
    }

    const { main } = await import('../src/cli-main')
    await main(['stats', '--redis', 'redis://localhost:6379', '--limit', '3'])

    const output = stdoutOutput.join('')
    expect(output).toContain('"totalKeys": 3')
    expect(stderrOutput.join('')).toContain('stopped scanning after 3 keys')
  })

  it('does not let one parse error block a later exported main() call', async () => {
    const { main } = await import('../src/cli-main')

    await main(['stats', '--redis', 'redis://localhost:6379', '--limit', 'nope'])
    expect(process.exitCode).toBe(1)

    stdoutOutput = []
    stderrOutput = []
    await main(['stats', '--redis', 'redis://localhost:6379', '--limit', '2'])

    expect(process.exitCode).toBeUndefined()
    expect(stdoutOutput.join('')).toContain('"totalKeys": 2')
    expect(stderrOutput.join('')).toContain('stopped scanning after 2 keys')
  })

  it('rejects plaintext redis:// in production before connecting', async () => {
    process.env.NODE_ENV = 'production'

    const { main } = await import('../src/cli-main')
    await main(['stats', '--redis', 'redis://localhost:6379'])

    expect(process.exitCode).toBe(1)
    expect(connectCalls).toBe(0)
    expect(stderrOutput.join('')).toContain('NODE_ENV=production')
    expect(stderrOutput.join('')).toContain('--allow-plaintext')
  })

  it('allows plaintext redis:// in production when explicitly overridden', async () => {
    process.env.NODE_ENV = 'production'

    const { main } = await import('../src/cli-main')
    await main(['stats', '--redis', 'redis://localhost:6379', '--allow-plaintext'])

    expect(process.exitCode).toBeUndefined()
    expect(connectCalls).toBe(1)
    expect(stderrOutput.join('')).toContain('Warning')
    expect(stdoutOutput.join('')).toContain('totalKeys')
  })

  it('runs RedisTagIndex legacy known-key migrations', async () => {
    const { main } = await import('../src/cli-main')
    await main([
      'migrate-tag-index',
      '--redis',
      'redis://localhost:6379',
      '--tag-index-prefix',
      'tags:migrate',
      '--known-key-shards',
      '8'
    ])

    expect(migrateCalls).toBe(1)
    expect(tagIndexOptions).toEqual([expect.objectContaining({ prefix: 'tags:migrate', knownKeysShards: 8 })])
    expect(stdoutOutput.join('')).toContain('"migratedKeys": 2')
  })
})
