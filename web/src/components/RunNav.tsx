import { useEffect, useMemo, useState, type RefObject } from "react";
import type { DashboardClient } from "../api/client.js";
import type { ObsRun } from "../types.js";
import { buildNavNodes } from "../api/nav.js";
import styles from "../styles/run-nav.module.css";

/**
 * 中栏：把选中 run 切成有序段落节点。点击节点 → onNavIndex 通知 App →
 * App 把 navIndex 同时传给右栏 RunPanel（状态提升，不用跨组件事件 hack）。
 *
 * live run 默认跟随最新节点（新 step 到来自动跳到底）；用户手动点过则 pin 住。
 */
export function RunNav({
  runId,
  clientRef,
  navIndex,
  onNavIndex,
}: {
  runId: string;
  clientRef: RefObject<DashboardClient | null>;
  navIndex: number;
  onNavIndex: (i: number) => void;
}) {
  const [run, setRun] = useState<ObsRun | null>(null);
  const [userPinned, setUserPinned] = useState(false);

  useEffect(() => {
    const client = clientRef.current;
    if (!client) return;
    const unsub = client.subscribeDetail(runId, setRun);
    return unsub;
  }, [runId, clientRef]);

  const nodes = useMemo(() => (run ? buildNavNodes(run) : []), [run]);
  const live = run?.endedAt === undefined;

  // live 时跟随最新节点（用户未手动 pin）。
  useEffect(() => {
    if (live && !userPinned && nodes.length > 0) {
      onNavIndex(nodes.length - 1);
    }
  }, [nodes.length, live, userPinned, onNavIndex]);

  return (
    <div className={styles.wrap}>
      {run && (
        <header className={styles.header}>
          <div className={styles.titleRow}>
            <h2 className={styles.userName}>{run.userName ?? "?"}</h2>
            <span className={styles.scene}>
              [{run.scene ?? "?"}:{run.peerId ?? "?"}]
            </span>
            {live ? (
              <span className={styles.badgeLive}>运行中</span>
            ) : run.ok ? (
              <span className={styles.badgeOk}>成功</span>
            ) : (
              <span className={styles.badgeFail}>失败</span>
            )}
          </div>
          <div className={styles.meta}>
            <TraceId id={run.runId} />
            <span>{new Date(run.startedAt).toLocaleString()}</span>
            {run.endedAt !== undefined && (
              <span> · 耗时 {run.endedAt - run.startedAt}ms</span>
            )}
          </div>
        </header>
      )}
      <div className={styles.list}>
        {!run && <div className={styles.loading}>加载中…</div>}
        {nodes.map((n, i) => (
          <button
            key={`${n.kind}-${i}`}
            className={`${styles.node} ${i === navIndex ? styles.active : ""}`}
            onClick={() => {
              setUserPinned(true);
              onNavIndex(i);
            }}
          >
            <span className={styles.nodeLabel}>{n.label}</span>
            {n.hint && <span className={styles.nodeHint}>{n.hint}</span>}
          </button>
        ))}
      </div>
    </div>
  );
}

function TraceId({ id }: { id: string }) {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    navigator.clipboard?.writeText(id).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    });
  };
  return (
    <button className={styles.trace} onClick={copy} title="点击复制 trace id">
      <span className={styles.traceLabel}>trace</span>
      <code className={styles.traceId}>{copied ? "已复制 ✓" : id}</code>
    </button>
  );
}
