<h1 align="center">layercache</h1>

<p align="center">
  <strong>One cache API for memory, Redis, and disk.</strong><br>
  Reuse one fetch when requests miss the same key together.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/layercache"><img src="https://img.shields.io/npm/v/layercache?label=npm" alt="Published npm version"></a>
  <a href="https://github.com/flyingsquirrel0419/layercache/actions/workflows/validate.yml"><img src="https://github.com/flyingsquirrel0419/layercache/actions/workflows/validate.yml/badge.svg?branch=main" alt="CI on main"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-Apache%202.0-blue" alt="Apache 2.0 license"></a>
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> · <a href="https://layercache.flyingsquirrel.me/demo">▶ Try the live demo</a> · <a href="./docs/api.md">API reference</a> · <a href="./docs/migration-guide.md">Migration</a>
</p>

<p align="center">
  <strong>English</strong> · <a href="./docs/i18n/README.ko.md">한국어</a> · <a href="./docs/i18n/README.zh-CN.md">简体中文</a> · <a href="./docs/i18n/README.ja.md">日本語</a> · <a href="./docs/i18n/README.es.md">Español</a>
</p>

## Quick start

Start with memory, no Redis required. Requires Node.js 20 or newer.

```sh
npm install layercache
```

Run this as an ES module, for example as `demo.mjs` with `node demo.mjs`:

```js
import { CacheStack, MemoryLayer } from 'layercache'

const cache = new CacheStack([new MemoryLayer({ ttl: 60_000 })])
let originCalls = 0

async function fetchUser() {
  originCalls++
  await new Promise((resolve) => setTimeout(resolve, 20))
  return { id: 42, name: 'Ada' }
}

await Promise.all(Array.from({ length: 100 }, () => cache.get('user:42', fetchUser)))
console.log(originCalls) // 1 in this single-process example
await cache.disconnect()
```

## Demo

[Run 100 simultaneous requests in your browser](https://layercache.flyingsquirrel.me/demo) and compare how many calls reach the origin with and without single-flight. No installation or sign-in.

<details>
<summary>Watch the cache stampede demo</summary>

<img src="./layercache-stampede.gif" width="720" alt="Recorded demonstration of concurrent requests sharing one origin fetch">

</details>

## Add Redis

Keep hot keys in memory and use Redis as the shared second layer. A Redis hit can refill memory automatically. Add [DiskLayer](./docs/api.md#disklayer) if you also want local disk storage.

```sh
npm install layercache ioredis
```

```js
import Redis from 'ioredis'
import { CacheStack, MemoryLayer, RedisLayer } from 'layercache'

const redis = new Redis(process.env.REDIS_URL ?? 'redis://127.0.0.1:6379')
const cache = new CacheStack([
  new MemoryLayer({ ttl: 30_000 }),
  new RedisLayer({ client: redis, ttl: 300_000 }),
])
```

Default request deduplication is per process. For multiple instances, configure [Redis single-flight](./docs/api.md#distributed-single-flight) to coordinate misses and a [Redis invalidation bus](./docs/api.md#cross-server-l1-invalidation) to invalidate remote memory copies.

## Features

- **Layered reads:** compose memory, Redis, and disk, and refill earlier layers after a hit deeper in the stack.
- **Tag invalidation:** group related keys and invalidate the group when its source data changes.
- **Freshness policies:** refresh stale entries in the background or serve them temporarily when the origin fails.
- **Integration and visibility:** adapters for Express, Fastify, Hono, tRPC, and GraphQL, plus OpenTelemetry and Prometheus support.

## Documentation

- [Website](https://layercache.flyingsquirrel.me/) · [API reference](./docs/api.md) · [Tutorial](./docs/tutorial.md) · [Runnable examples](./examples/)
- [Benchmarks and methodology](./docs/benchmarking.md) · [Comparison](./docs/comparison.md)
- [Migration guide](./docs/migration-guide.md) · [Changelog](./CHANGELOG.md)

The npm badge shows the published version. The default branch may contain changes that have not been released yet.

## Contributing

See [CONTRIBUTING.md](./CONTRIBUTING.md) to run tests, report bugs, or propose a change.

## License

[Apache 2.0](./LICENSE)
