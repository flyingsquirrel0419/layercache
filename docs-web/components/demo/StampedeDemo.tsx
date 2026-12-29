"use client";

import { useState } from "react";
import { StampedeGuard } from "../../../src/stampede/StampedeGuard";
import styles from "./StampedeDemo.module.css";

const TOTAL = 100;
type Counts = { baseline: number; guarded: number; completed: number };

export function StampedeDemo() {
  const [running, setRunning] = useState(false);
  const [counts, setCounts] = useState<Counts>();
  const [failed, setFailed] = useState(false);

  async function run() {
    const guard = new StampedeGuard();
    let baseline = 0;
    let guarded = 0;
    const key = "user:42";
    const origin = async (kind: "baseline" | "guarded") => {
      if (kind === "baseline") baseline++;
      else guarded++;
      await new Promise((resolve) => setTimeout(resolve, 350));
      return 42;
    };
    setRunning(true);
    setFailed(false);
    setCounts(undefined);
    try {
      const [plain, shared] = await Promise.all([
        Promise.all(Array.from({ length: TOTAL }, () => origin("baseline"))),
        Promise.all(Array.from({ length: TOTAL }, () => guard.execute(key, () => origin("guarded")))),
      ]);
      if (plain.some((value) => value !== 42) || shared.some((value) => value !== 42)) {
        throw new Error("Unexpected response");
      }
      setCounts({ baseline, guarded, completed: shared.length });
    } catch {
      setFailed(true);
    } finally {
      setRunning(false);
    }
  }

  return (
    <section className={`${styles.demo} rp-not-doc`} aria-label="Stampede demo">
      <p className={styles.intro}>
        When a popular key expires, every caller can try to fetch it again at once.
        This demo sends 100 requests with and without Layercache’s single-flight guard.
      </p>
      <button
        className={styles.run}
        type="button"
        disabled={running}
        onClick={run}
        onKeyDown={(event) => {
          // Let the native button activate without passing Enter to the docs search shortcut.
          if (event.key === "Enter") event.stopPropagation();
        }}
      >
        {running ? "Running" : counts ? "Run again" : "Run 100 requests"}
      </button>
      <div className={styles.grid}>
        <article className={styles.card}>
          <h2>Without single-flight</h2>
          <p className={styles.number} data-count="baseline">{counts?.baseline ?? "–"}</p>
          <p>Origin calls</p>
          <div className={styles.track} aria-hidden="true">
            <span className={styles.baseline} style={{ width: `${counts?.baseline ?? 0}%` }} />
          </div>
          <p>Each request starts its own fetch.</p>
        </article>
        <article className={styles.card}>
          <h2>With Layercache</h2>
          <p className={styles.number} data-count="guarded">{counts?.guarded ?? "–"}</p>
          <p>Origin calls</p>
          <div className={styles.track} aria-hidden="true">
            <span className={styles.guarded} style={{ width: `${counts?.guarded ?? 0}%` }} />
          </div>
          <p>Requests for the same key share one fetch.</p>
        </article>
      </div>
      <p className={styles.status} role="status">
        {running ? "Sending both bursts" : failed ? "The demo couldn’t finish. Try again." : counts
          ? `${counts.completed} of ${TOTAL} requests completed with Layercache. ${counts.baseline - counts.guarded} origin calls avoided.`
          : null}
      </p>
      <p className={styles.note}>
        Runs Layercache’s real single-flight guard against a simulated origin in this browser.
        All requests use the same key in one process. It does not measure Redis or latency.
      </p>
      <a className={styles.link} href="./playground">Open the playground</a>
    </section>
  );
}
