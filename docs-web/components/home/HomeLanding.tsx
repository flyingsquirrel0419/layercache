"use client";

import { Link } from "@rspress/core/theme-original";
import styles from "./home.module.css";

const CAPABILITIES = [
  {
    title: "Multi-layer stack",
    detail:
      "Memory, Redis, disk, and Memcached work behind one API. A hit in a lower layer refills the ones above.",
    link: "/docs/layers",
  },
  {
    title: "Single-flight fetches",
    detail:
      "Concurrent requests for the same key share one fetch. A Redis lock extends this across processes.",
    link: "/docs/resilience",
  },
  {
    title: "Invalidation",
    detail:
      "Delete keys by tag, prefix, or pattern, or expire them and keep serving the old values as stale.",
    link: "/docs/invalidation",
  },
  {
    title: "Resilience and metrics",
    detail:
      "Circuit breakers and timeouts for failing origins. Prometheus metrics, OpenTelemetry spans, and a CLI.",
    link: "/docs/observability",
  },
  {
    title: "Framework integrations",
    detail:
      "Middleware and helpers for Express, Fastify, Hono, tRPC, GraphQL, and OpenTelemetry.",
    link: "/docs/integrations",
  },
  {
    title: "Browser playground",
    detail:
      "Run Layercache examples in a sandboxed worker on this site.",
    link: "/playground",
  },
];

function QuickStartCode() {
  const kw = styles.tokKeyword;
  const str = styles.tokString;
  const num = styles.tokNumber;
  const fn = styles.tokFn;
  const cm = styles.tokComment;
  return (
    <pre className={styles.code}>
      <code>
        <span className={kw}>import</span> {"{ CacheStack, MemoryLayer, RedisLayer }"} <span className={kw}>from</span> <span className={str}>'layercache'</span>{"\n"}
        <span className={kw}>import</span> Redis <span className={kw}>from</span> <span className={str}>'ioredis'</span>{"\n\n"}
        <span className={kw}>const</span> cache = <span className={kw}>new</span> <span className={fn}>CacheStack</span>([{"\n"}
        {"  "}<span className={kw}>new</span> <span className={fn}>MemoryLayer</span>({"{ ttl: "}<span className={num}>60_000</span>{", maxSize: "}<span className={num}>1_000</span>{" }"}),{"       "}<span className={cm}>// L1: in-process</span>{"\n"}
        {"  "}<span className={kw}>new</span> <span className={fn}>RedisLayer</span>({"{ client: "}<span className={kw}>new</span> <span className={fn}>Redis</span>(){", ttl: "}<span className={num}>3_600_000</span>{" }"}),{"  "}<span className={cm}>// L2: shared</span>{"\n"}
        ]){"\n\n"}
        <span className={cm}>{"// Read-through: fetcher runs once, all layers filled"}</span>{"\n"}
        <span className={kw}>const</span> user = <span className={kw}>await</span> cache.<span className={fn}>get</span>(<span className={str}>'user:123'</span>, () {"=>"} db.<span className={fn}>findUser</span>(<span className={num}>123</span>))
      </code>
    </pre>
  );
}

export function HomeLanding() {
  return (
    <main className={styles.landing}>
      <section className={styles.section}>
        <h2 className={styles.sectionTitle}>Features</h2>
        <div className={styles.cards}>
          {CAPABILITIES.map((cap) => (
            <Link key={cap.link} className={styles.card} href={cap.link}>
              <h3 className={styles.cardTitle}>{cap.title}</h3>
              <p className={styles.cardDetail}>{cap.detail}</p>
            </Link>
          ))}
        </div>
      </section>

      <section className={styles.section}>
        <h2 className={styles.sectionTitle}>Quick start</h2>
        <div className={styles.codeWrap}>
          <QuickStartCode />
        </div>
      </section>

      <section className={styles.section}>
        <h2 className={styles.sectionTitle}>Add Layercache to your project</h2>
        <div className={styles.actions}>
          <Link className={styles.ctaPrimary} href="/docs/getting-started">
            Get started
          </Link>
          <a
            className={styles.ctaGhost}
            href="https://github.com/flyingsquirrel0419/layercache"
            target="_blank"
            rel="noreferrer"
          >
            View on GitHub
          </a>
        </div>
        <p className={styles.footerNote}>Apache-2.0 license. Requires Node.js 20 or later.</p>
      </section>
    </main>
  );
}
