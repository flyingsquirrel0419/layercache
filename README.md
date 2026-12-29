<h1 align="center">layercache</h1>

<p align="center">
  <strong>One cache API for memory, Redis, and disk.</strong><br>
  When many requests miss the same key, only one of them fetches it.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/layercache"><img src="https://img.shields.io/npm/v/layercache?label=npm" alt="Published npm version"></a>
  <a href="https://github.com/flyingsquirrel0419/layercache/actions/workflows/validate.yml"><img src="https://github.com/flyingsquirrel0419/layercache/actions/workflows/validate.yml/badge.svg?branch=main" alt="CI on main"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-Apache%202.0-blue" alt="Apache 2.0 license"></a>
</p>

<p align="center">
  <a href="https://layercache.flyingsquirrel.me/">Website</a> · <a href="https://layercache.flyingsquirrel.me/demo">Demo</a> · <a href="./docs/api.md">API reference</a> · <a href="./docs/migration-guide.md">Migration</a>
</p>

<p align="center">
  <strong>English</strong> · <a href="./docs/i18n/README.ko.md">한국어</a> · <a href="./docs/i18n/README.zh-CN.md">简体中文</a> · <a href="./docs/i18n/README.ja.md">日本語</a> · <a href="./docs/i18n/README.es.md">Español</a>
</p>

## Quick start

You need Node.js 20 or newer.

```sh
npm install layercache
```

Save this as `demo.mjs` and run `node demo.mjs`. It sends 100 requests for one key, using only memory:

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
console.log(originCalls) // 1
await cache.disconnect()
```

## Demo

[Send 100 requests at once in your browser](https://layercache.flyingsquirrel.me/demo) and compare the number of fetches with and without layercache.

<details>
<summary>Watch a recording</summary>

<img src="./layercache-stampede.gif" width="720" alt="Recording of concurrent requests that share one fetch">

</details>

## Add Redis

Use memory as the first layer and Redis as a second layer that all instances share. When Redis has a value that memory does not, layercache copies it to memory. To store values on disk too, add a [DiskLayer](./docs/api.md#disklayer).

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

By default, requests share a fetch only within one process. If you run several instances, add:

- [Redis single-flight](./docs/api.md#distributed-single-flight), so instances share a fetch too.
- [A Redis invalidation bus](./docs/api.md#cross-server-l1-invalidation), so instances drop outdated values from memory.

## Features

- **Tag invalidation.** Tag related keys and delete them all with one call.
- **Stale serving.** Serve an expired value while a new one is fetched, or for a limited time when the fetch fails.
- **Integrations.** Adapters for Express, Fastify, Hono, tRPC, and GraphQL, and exports to OpenTelemetry and Prometheus.

## Documentation

- [API reference](./docs/api.md) · [Tutorial](./docs/tutorial.md) · [Runnable examples](./examples/)
- [Benchmarks](./docs/benchmarking.md) · [Comparison](./docs/comparison.md)
- [Migration guide](./docs/migration-guide.md) · [Changelog](./CHANGELOG.md)

The `main` branch can contain changes that are not on npm yet.

## Contributing

[CONTRIBUTING.md](./CONTRIBUTING.md) explains how to run the tests, report a bug, or propose a change.

## License

[Apache 2.0](./LICENSE)
