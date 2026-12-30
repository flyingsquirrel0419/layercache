import Redis from 'ioredis'
import { validateCacheKey, validatePattern, validateTag } from './internal/CacheStackValidation'
import { isStoredValueEnvelope, resolveStoredValue } from './internal/StoredValue'
import { RedisTagIndex } from './invalidation/RedisTagIndex'

const CONNECT_TIMEOUT_MS = 5_000
const MAX_PRUNE_PAGES = 100
const PRUNE_FLAGS = new Set([
  '--redis',
  '--tag-index-prefix',
  '--value-prefix',
  '--cursor',
  '--pages',
  '--known-key-shards',
  '--previous-known-key-shards',
  '--force',
  '--require-tls',
  '--allow-plaintext'
])

interface ParsedArgs {
  command?: string
  redisUrl?: string
  pattern?: string
  tag?: string
  key?: string
  tagIndexPrefix?: string
  knownKeysShards?: number
  previousKnownKeysShards?: number
  valuePrefix?: string
  pruneCursor?: string
  prunePages?: number
  scanLimit?: number
  requireTls?: boolean
  allowPlaintext?: boolean
  force?: boolean
  parseError?: boolean
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  process.exitCode = undefined
  if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) {
    printUsage()
    return
  }

  const args = parseArgs(argv)
  if (args.parseError) {
    return
  }
  if (!args.command || !args.redisUrl) {
    printUsage()
    process.exitCode = 1
    return
  }

  const prune = args.command === 'prune-tag-index'
  if (prune) {
    const { tagIndexPrefix, valuePrefix } = args
    if (!args.force || !tagIndexPrefix?.trim() || !valuePrefix?.trim()) {
      argumentError('prune-tag-index requires --force, --tag-index-prefix, and --value-prefix.')
      return
    }
    const indexNamespace = `${tagIndexPrefix}:`
    if (indexNamespace.startsWith(valuePrefix) || valuePrefix.startsWith(indexNamespace)) {
      argumentError('prune-tag-index requires disjoint cache value and tag index prefixes.')
      return
    }
  }

  const redisUrl = validateRedisUrl(args.redisUrl)
  if (!redisUrl) {
    process.stderr.write('Error: invalid Redis URL. Expected format: redis://[user:password@]host[:port][/db]\n')
    process.exitCode = 1
    return
  }

  if (isPlaintextRedisUrl(redisUrl)) {
    if (args.requireTls) {
      process.stderr.write(
        'Error: --require-tls is set but the URL uses redis:// (plaintext). ' +
          'Use rediss:// for TLS-encrypted connections.\n'
      )
      process.exitCode = 1
      return
    }
    if (process.env.NODE_ENV === 'production' && !args.allowPlaintext) {
      process.stderr.write(
        'Error: refusing plaintext redis:// connection because NODE_ENV=production. ' +
          'Use rediss:// for TLS-encrypted connections, or pass --allow-plaintext to explicitly override.\n'
      )
      process.exitCode = 1
      return
    }
    process.stderr.write(
      'Warning: connecting to Redis without TLS (redis://). All data including cached values and credentials ' +
        'will be transmitted in plaintext. Use rediss:// in production environments, or set --require-tls.\n'
    )
  }

  const redis = new Redis(redisUrl, {
    connectTimeout: CONNECT_TIMEOUT_MS,
    lazyConnect: true,
    enableReadyCheck: false
  })

  try {
    await redis.connect().catch((error: unknown) => {
      const message = maskRedisUrlsInText(error instanceof Error ? error.message : String(error))
      throw new Error(`Failed to connect to Redis at ${maskRedisUrl(redisUrl)}: ${message}`)
    })

    if (args.command === 'stats') {
      const pattern = args.pattern ?? '*'
      if (args.pattern && !validateCliInput(args.pattern, validatePattern)) return
      const keys = await scanKeys(redis, pattern, args.scanLimit ?? DEFAULT_SCAN_MAX_KEYS)
      process.stdout.write(`${JSON.stringify({ totalKeys: keys.length, pattern }, null, 2)}\n`)
      return
    }

    if (args.command === 'keys') {
      const pattern = args.pattern ?? '*'
      if (args.pattern && !validateCliInput(args.pattern, validatePattern)) return
      const keys = await scanKeys(redis, pattern, args.scanLimit ?? DEFAULT_SCAN_MAX_KEYS)
      if (keys.length > 0) {
        process.stdout.write(`${keys.join('\n')}\n`)
      }
      return
    }

    if (args.command === 'invalidate') {
      if (args.tag) {
        if (!validateCliInput(args.tag, validateTag)) return

        const tagIndex = new RedisTagIndex({ client: redis, prefix: args.tagIndexPrefix ?? 'layercache:tag-index' })
        const keys = await tagIndex.keysForTag(args.tag)
        if (keys.length > 0) {
          await batchDelete(redis, keys)
        }
        process.stdout.write(`${JSON.stringify({ deletedKeys: keys.length, tag: args.tag }, null, 2)}\n`)
        return
      }

      const effectivePattern = args.pattern ?? '*'
      if (args.pattern && !validateCliInput(args.pattern, validatePattern)) return

      const keys = await scanKeys(redis, effectivePattern, args.scanLimit ?? DEFAULT_SCAN_MAX_KEYS)

      // Require --force to invalidate everything or use a wildcard-only pattern.
      if (requiresForceForInvalidationPattern(effectivePattern) && !args.force && keys.length > 0) {
        process.stderr.write(`Warning: this operation will invalidate ${keys.length} keys. Use --force to confirm.\n`)
        return
      }

      if (keys.length > 0) {
        await batchDelete(redis, keys)
      }
      process.stdout.write(`${JSON.stringify({ deletedKeys: keys.length, pattern: effectivePattern }, null, 2)}\n`)
      return
    }

    if (args.command === 'migrate-tag-index') {
      const tagIndex = new RedisTagIndex({
        client: redis,
        prefix: args.tagIndexPrefix ?? 'layercache:tag-index',
        knownKeysShards: args.knownKeysShards
      })
      const result = await tagIndex.migrateLegacyKnownKeys()
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
      return
    }

    if (prune) {
      const cluster = await redis.info('cluster')
      if (!/^cluster_enabled:0\r?$/m.test(cluster)) {
        throw new Error('prune-tag-index requires a non-cluster Redis primary.')
      }
      const role = await redis.role()
      if (!Array.isArray(role) || role[0] !== 'master') {
        throw new Error('prune-tag-index requires a non-cluster Redis primary.')
      }
      const tagIndex = new RedisTagIndex({
        client: redis,
        prefix: args.tagIndexPrefix,
        authoritativeValuePrefix: args.valuePrefix,
        knownKeysShards: args.knownKeysShards,
        previousKnownKeysShards: args.previousKnownKeysShards
      })
      let cursor: string | null = args.pruneCursor ?? '0:0'
      let pages = 0
      let scanned = 0
      let missing = 0
      while (cursor !== null && pages < (args.prunePages ?? 1)) {
        const page = await tagIndex.pruneMissingKeys(cursor)
        cursor = page.cursor
        scanned += page.scanned
        missing += page.missing
        pages++
      }
      process.stdout.write(`${JSON.stringify({ cursor, pages, scanned, missing }, null, 2)}\n`)
      return
    }

    if (args.command === 'inspect') {
      if (!args.key) {
        throw new Error('inspect requires --key <key>.')
      }

      if (!validateCliInput(args.key, validateCacheKey)) return

      const payload = await redis.getBuffer(args.key)
      const ttl = await redis.pttl(args.key)
      const decoded = decodeInspectablePayload(payload)
      process.stdout.write(
        `${JSON.stringify(
          {
            key: args.key,
            exists: payload !== null,
            ttlMs: ttl >= 0 ? ttl : null,
            sizeBytes: payload?.byteLength ?? 0,
            isEnvelope: isStoredValueEnvelope(decoded),
            state: payload === null ? null : resolveStoredValue(decoded).state,
            preview: summarizeInspectableValue(decoded)
          },
          null,
          2
        )}\n`
      )
      return
    }

    printUsage()
    process.exitCode = 1
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error)
    process.stderr.write(`Error: ${maskRedisUrlsInText(message)}\n`)
    process.exitCode = 1
  } finally {
    redis.disconnect()
  }
}

/**
 * Validates that the given string is an acceptable Redis URL.
 * Returns the URL unchanged if valid, or null if invalid.
 */
function validateRedisUrl(url: string): string | null {
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'redis:' && parsed.protocol !== 'rediss:') {
      return null
    }
    return url
  } catch {
    // Also accept bare host:port or just a host (ioredis accepts these)
    if (/^[A-Za-z0-9._-]+(:\d+)?$/.test(url)) {
      return url
    }
    return null
  }
}

function parseArgs(argv: string[]): ParsedArgs {
  const [command, ...rest] = argv
  const parsed: ParsedArgs = { command }
  const seen = new Set<string>()

  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index]
    const value = rest[index + 1]
    if (command === 'prune-tag-index') {
      if (!PRUNE_FLAGS.has(token) || seen.has(token)) {
        argumentError('prune-tag-index received an unknown or duplicate option.')
        return { ...parsed, parseError: true }
      }
      seen.add(token)
      if (!['--force', '--require-tls', '--allow-plaintext'].includes(token) && (!value || value.startsWith('--'))) {
        argumentError(`${token} requires a value.`)
        return { ...parsed, parseError: true }
      }
    }
    if (token === '--redis') {
      if (!value || value.startsWith('--')) {
        process.stderr.write('Error: --redis requires a value (e.g. redis://localhost:6379)\n')
        process.exitCode = 1
        parsed.parseError = true
        return parsed
      }
      parsed.redisUrl = value
      index += 1
    } else if (token === '--pattern') {
      parsed.pattern = value
      index += 1
    } else if (token === '--tag') {
      parsed.tag = value
      index += 1
    } else if (token === '--key') {
      parsed.key = value
      index += 1
    } else if (token === '--tag-index-prefix') {
      parsed.tagIndexPrefix = value
      index += 1
    } else if (command === 'prune-tag-index' && token === '--value-prefix') {
      parsed.valuePrefix = value
      index += 1
    } else if (command === 'prune-tag-index' && token === '--cursor') {
      if (!/^(0|[1-9]\d*):(0|[1-9]\d*)$/.test(value)) {
        argumentError('--cursor must be a cursor returned by prune-tag-index.')
        return { ...parsed, parseError: true }
      }
      parsed.pruneCursor = value
      index += 1
    } else if (command === 'prune-tag-index' && (token === '--pages' || token === '--previous-known-key-shards')) {
      const count = Number(value)
      const max = token === '--pages' ? MAX_PRUNE_PAGES : 65_536
      if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(count) || count > max) {
        argumentError(`${token} requires an integer between 1 and ${max}.`)
        return { ...parsed, parseError: true }
      }
      if (token === '--pages') parsed.prunePages = count
      else parsed.previousKnownKeysShards = count
      index += 1
    } else if (token === '--known-key-shards') {
      if (!value || value.startsWith('--')) {
        process.stderr.write('Error: --known-key-shards requires a positive integer value.\n')
        process.exitCode = 1
        parsed.parseError = true
        return parsed
      }
      const knownKeysShards = Number(value)
      if (!Number.isSafeInteger(knownKeysShards) || knownKeysShards <= 0) {
        process.stderr.write('Error: --known-key-shards requires a positive integer value.\n')
        process.exitCode = 1
        parsed.parseError = true
        return parsed
      }
      parsed.knownKeysShards = knownKeysShards
      index += 1
    } else if (token === '--limit') {
      if (!value || value.startsWith('--')) {
        process.stderr.write('Error: --limit requires a positive integer value.\n')
        process.exitCode = 1
        parsed.parseError = true
        return parsed
      }
      const limit = Number(value)
      if (!Number.isSafeInteger(limit) || limit <= 0) {
        process.stderr.write('Error: --limit requires a positive integer value.\n')
        process.exitCode = 1
        parsed.parseError = true
        return parsed
      }
      parsed.scanLimit = limit
      index += 1
    } else if (token === '--require-tls') {
      parsed.requireTls = true
    } else if (token === '--allow-plaintext') {
      parsed.allowPlaintext = true
    } else if (token === '--force') {
      parsed.force = true
    }
  }

  return parsed
}

function argumentError(message: string): void {
  process.stderr.write(`Error: ${message}\n`)
  process.exitCode = 1
}

const BATCH_DELETE_SIZE = 500
const DEFAULT_SCAN_MAX_KEYS = 100_000

async function batchDelete(redis: Redis, keys: string[]): Promise<void> {
  for (let i = 0; i < keys.length; i += BATCH_DELETE_SIZE) {
    const batch = keys.slice(i, i + BATCH_DELETE_SIZE)
    await redis.del(...batch)
  }
}

async function scanKeys(redis: Redis, pattern: string, limit: number): Promise<string[]> {
  const keys: string[] = []
  let cursor = '0'

  do {
    const [nextCursor, batch] = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', 100)
    cursor = nextCursor
    const remaining = limit - keys.length
    keys.push(...batch.slice(0, remaining))
    if (keys.length >= limit) {
      process.stderr.write(`Warning: stopped scanning after ${limit} keys. Use --limit to raise the scan cap.\n`)
      return keys
    }
  } while (cursor !== '0')

  return keys
}

function printUsage(): void {
  process.stdout.write(
    'Usage:\n' +
      '  layercache stats --redis <url> [--pattern <glob>]\n' +
      '  layercache keys --redis <url> [--pattern <glob>]\n' +
      '  layercache inspect --redis <url> --key <key>\n' +
      '  layercache invalidate --redis <url> [--pattern <glob> | --tag <tag>] [--tag-index-prefix <prefix>]\n' +
      '  layercache migrate-tag-index --redis <url> [--tag-index-prefix <prefix>] [--known-key-shards <count>]\n' +
      '  layercache prune-tag-index --redis <url> --tag-index-prefix <prefix> --value-prefix <prefix> --force\n' +
      '    [--cursor <cursor>] [--pages <1..100>] [--known-key-shards <count>] [--previous-known-key-shards <count>]\n' +
      '\n' +
      'Options:\n' +
      '  --redis <url>               Redis connection URL (e.g. redis://localhost:6379)\n' +
      '  --pattern <glob>            Glob pattern to filter keys (default: *)\n' +
      '  --key <key>                 Exact cache key to inspect\n' +
      '  --tag <tag>                 Invalidate by tag name\n' +
      '  --tag-index-prefix <prefix> Redis key prefix for tag index (default: layercache:tag-index)\n' +
      '  --known-key-shards <count>  Shard count for RedisTagIndex migration (default: 16)\n' +
      '  --value-prefix <prefix>     Exact authoritative RedisLayer value prefix (prune only)\n' +
      '  --cursor <cursor>           Resume pruning from a previous JSON result\n' +
      '  --pages <1..100>            Maximum prune scan pages (default: 1)\n' +
      '  --force                    Confirm that the prune target/prefixes are correct\n' +
      '  --limit <count>             Maximum Redis keys to scan (default: 100000)\n' +
      '  --require-tls               Reject non-TLS (redis://) connections\n' +
      '  --allow-plaintext          Explicitly allow redis:// when NODE_ENV=production\n'
  )
}

function decodeInspectablePayload(payload: Buffer | null): unknown {
  if (payload === null) {
    return null
  }

  const text = payload.toString('utf8')
  try {
    return JSON.parse(text)
  } catch {
    return text.length > 256 ? `${text.slice(0, 256)}...` : text
  }
}

function summarizeInspectableValue(value: unknown): unknown {
  if (isStoredValueEnvelope(value)) {
    return {
      kind: value.kind,
      value: value.value,
      freshUntil: value.freshUntil,
      staleUntil: value.staleUntil,
      errorUntil: value.errorUntil
    }
  }

  return value
}

function isPlaintextRedisUrl(url: string): boolean {
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'redis:'
  } catch {
    // A bare host:port has no TLS.
    return true
  }
}

function maskRedisUrl(url: string): string {
  try {
    const parsed = new URL(url)
    if (parsed.password) {
      parsed.password = '***'
    }
    return parsed.toString()
  } catch {
    // Not a parsable URL. Mask a password if there is one.
    return url.replace(/:([^@/]+)@/, ':***@')
  }
}

function maskRedisUrlsInText(text: string): string {
  return text.replace(/rediss?:\/\/[^\s"'<>]+/gi, (match) => maskRedisUrl(match))
}

function requiresForceForInvalidationPattern(pattern: string): boolean {
  return /^[*?]+$/.test(pattern.trim())
}

function validateCliInput(value: string, validator: (v: string) => void): boolean {
  try {
    validator(value)
    return true
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error)
    process.stderr.write(`Error: ${message}\n`)
    process.exitCode = 1
    return false
  }
}
