"use client";

import styles from "./PlaygroundClient.module.css";

interface LogEntry {
  type: "log" | "error" | "cache";
  message: string;
  timestamp: number;
}

interface LayerInfo {
  name: string;
  latencyMs: number;
  size: number;
  keys: string[];
}

interface ResultPanelProps {
  logs: LogEntry[];
  layerInfo?: LayerInfo[];
  isRunning: boolean;
  activeTab: "logs" | "layers";
  onTabChange: (tab: "logs" | "layers") => void;
}

export function ResultPanel({
  logs,
  layerInfo,
  isRunning,
  activeTab,
  onTabChange,
}: ResultPanelProps) {
  const startTime = logs.length > 0 ? logs[0].timestamp : Date.now();

  const getLogClassName = (type: LogEntry["type"]): string => {
    switch (type) {
      case "log":
        return styles.logLineLog;
      case "error":
        return styles.logLineError;
      case "cache":
        return styles.logLineCache;
      default:
        return styles.logLineLog;
    }
  };

  const formatTimestamp = (timestamp: number): string => {
    const elapsed = timestamp - startTime;
    return `[${elapsed} ms]`;
  };

  return (
    <div className={styles.resultRoot}>
      <div className={styles.resultTabs} role="group" aria-label="Output">
        <button
          type="button"
          aria-pressed={activeTab === "logs"}
          onClick={() => onTabChange("logs")}
          className={`${styles.resultTabButton} ${
            activeTab === "logs"
              ? styles.resultTabButtonActive
              : styles.resultTabButtonInactive
          }`}
        >
          Logs
        </button>
        <button
          type="button"
          aria-pressed={activeTab === "layers"}
          onClick={() => onTabChange("layers")}
          className={`${styles.resultTabButton} ${
            activeTab === "layers"
              ? styles.resultTabButtonActive
              : styles.resultTabButtonInactive
          }`}
        >
          Layers
        </button>
      </div>

      <div className={styles.resultBody}>
        {activeTab === "logs" ? (
          logs.length === 0 ? (
            <div className={styles.resultPlaceholder}>
              {isRunning ? "Running" : layerInfo ? "The code ran without output" : "Run the code to see its output"}
            </div>
          ) : (
            <div className={styles.logList}>
              {logs.map((log, index) => (
                <div
                  key={index}
                  className={`${styles.logLine} ${getLogClassName(log.type)}`}
                >
                  <span className={styles.logTimestamp}>
                    {formatTimestamp(log.timestamp)}
                  </span>{" "}
                  {log.message}
                </div>
              ))}
            </div>
          )
        ) : !layerInfo || layerInfo.length === 0 ? (
          <div className={styles.resultPlaceholder}>
            {isRunning ? "Running" : "Run the code to see what each layer holds"}
          </div>
        ) : (
          <div className={styles.layerGrid}>
            {layerInfo.map((layer) => (
              <div key={layer.name}>
                <div className={styles.layerCardHeader}>
                  <strong className={styles.layerName}>{layer.name}</strong>
                  <span className={styles.layerMeta}>
                    {layer.size} {layer.size === 1 ? "item" : "items"}
                  </span>
                </div>
                <div className={styles.layerMetaLine}>
                  Latency: {layer.latencyMs} ms
                </div>
                {layer.keys.length > 0 && (
                  <div className={styles.layerMetaLineKeys}>
                    Keys: {layer.keys.join(", ")}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
