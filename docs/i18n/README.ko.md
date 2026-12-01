<h1 align="center">layercache</h1>

<p align="center">
  <strong>메모리, Redis, 디스크를 하나의 캐시 API로.</strong><br>
  같은 키에 동시 요청이 몰려도, 한 번 가져온 결과를 나눠 씁니다.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/layercache"><img src="https://img.shields.io/npm/v/layercache?label=npm" alt="npm 배포 버전"></a>
  <a href="https://github.com/flyingsquirrel0419/layercache/actions/workflows/validate.yml"><img src="https://github.com/flyingsquirrel0419/layercache/actions/workflows/validate.yml/badge.svg?branch=main" alt="main CI 상태"></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/license-Apache%202.0-blue" alt="Apache 2.0 라이선스"></a>
</p>

<p align="center">
  <a href="#빠른-시작">빠른 시작</a> · <a href="#데모">데모</a> · <a href="../api.md">API 문서</a> · <a href="../migration-guide.md">업그레이드</a>
</p>

<p align="center">
  <a href="../../README.md">English</a> · <strong>한국어</strong> · <a href="./README.zh-CN.md">简体中文</a> · <a href="./README.ja.md">日本語</a> · <a href="./README.es.md">Español</a>
</p>

## 빠른 시작

Redis 없이 메모리 캐시부터 시작할 수 있어요. Node.js 20 이상이 필요합니다.

```sh
npm install layercache
```

아래 코드를 `demo.mjs`로 저장하고 `node demo.mjs`로 실행해 보세요.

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
console.log(originCalls) // 1 이 단일 프로세스 예제의 결과
await cache.disconnect()
```

## 데모

<details>
<summary>동시 요청이 하나의 원본 호출을 공유하는 데모 보기</summary>

<img src="../../layercache-stampede.gif" width="720" alt="동시 요청이 하나의 원본 호출을 공유하는 실제 실행 데모">

</details>

## Redis 연결

자주 쓰는 값은 메모리에, 여러 프로세스가 공유할 값은 Redis에 둘 수 있어요. Redis에서 찾은 값은 메모리에도 채워집니다. 로컬 디스크가 필요하면 [DiskLayer](../api.md#disklayer)를 추가할 수 있습니다.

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

기본적으로 중복 요청을 합치는 범위는 프로세스 하나입니다. 여러 인스턴스 사이에서 요청을 합치려면 [Redis single-flight](../api.md#distributed-single-flight)를, 다른 인스턴스의 메모리 캐시도 비우려면 [Redis invalidation bus](../api.md#cross-server-l1-invalidation)를 설정하세요.

## 주요 기능

- **계층형 읽기:** 메모리, Redis, 디스크를 조합하고 아래 계층에서 값을 찾으면 앞쪽 계층에 다시 채웁니다.
- **태그로 무효화:** 같은 원본 데이터를 참조하는 키를 묶어 한 번에 비울 수 있습니다.
- **갱신 정책:** 이전 값을 먼저 돌려주며 백그라운드에서 갱신하거나, 원본 오류 때 이전 값을 잠시 더 제공할 수 있습니다.
- **연동과 관측:** Express, Fastify, Hono, tRPC, GraphQL과 OpenTelemetry, Prometheus를 지원합니다.

## 문서

- [웹사이트](https://layercache.flyingsquirrel.me/) · [API](../api.md) · [튜토리얼](../tutorial.md) · [실행 예제](../../examples/)
- [벤치마크와 측정 방법](../benchmarking.md) · [비교](../comparison.md)
- [마이그레이션 가이드](../migration-guide.md) · [변경 내역](../../CHANGELOG.md)

npm 배지는 실제 배포된 버전을 표시해요. 기본 브랜치에는 아직 배포되지 않은 변경이 있을 수 있습니다.

## 기여

테스트 실행, 버그 제보, 개선 제안은 [기여 가이드](../../CONTRIBUTING.md)를 참고하세요.

## 라이선스

[Apache 2.0](../../LICENSE)
