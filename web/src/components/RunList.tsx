import type { RunSummary } from "../types.js";
import styles from "../styles/run-list.module.css";

/**
 * 左栏 trace 列表（摘要，不含 events，轻量）。
 * 两种交互模式：
 * - 普通模式：点一项切详情（onSelect → App 切 active）。
 * - 选择模式（selected 非空）：点一项勾选/取消勾选（批量删除用）。
 * 每项右侧常驻一个复选框（切选择模式）和一个删除按钮（单条删）。
 */
export function RunList({
  runs,
  active,
  selectMode,
  selected,
  onSelect,
  onToggleSelect,
  onDelete,
}: {
  runs: RunSummary[];
  active: string | null;
  selectMode: boolean;
  selected: Set<string>;
  onSelect: (id: string) => void;
  onToggleSelect: (id: string) => void;
  onDelete: (id: string) => void;
}) {
  return (
    <div className={styles.list}>
      {runs.length === 0 && (
        <div className={styles.empty}>尚无运行（等一条消息进来…）</div>
      )}
      {runs.map((r) => {
        const live = r.endedAt === undefined;
        const checked = selected.has(r.runId);
        return (
          <div
            key={r.runId}
            className={`${styles.run} ${
              !selectMode && r.runId === active ? styles.active : ""
            } ${checked ? styles.checked : ""}`}
            onClick={() => onSelect(r.runId)}
          >
            <div className={styles.line1}>
              <input
                type="checkbox"
                className={styles.checkbox}
                checked={checked}
                // 复选框点击只勾选，不切详情（阻止冒泡到 onSelect）
                onClick={(e) => e.stopPropagation()}
                onChange={() => onToggleSelect(r.runId)}
              />
              <StatusDot ok={r.ok} live={live} />
              <span className={styles.user}>{r.userName ?? "?"}</span>
              <span className={styles.scene}>
                [{r.scene ?? "?"}:{r.peerId ?? "?"}]
              </span>
              {live && <span className={styles.livePulse}>● live</span>}
              {!live && (
                <button
                  className={styles.delBtn}
                  title="删除这条 trace"
                  onClick={(e) => {
                    e.stopPropagation();
                    onDelete(r.runId);
                  }}
                >
                  🗑
                </button>
              )}
            </div>
            <div className={styles.input}>{r.input ?? ""}</div>
            <div className={styles.meta}>
              <TimeAgo ts={r.startedAt} />
              <span> · {r.eventCount} ev</span>
              {r.endedAt !== undefined && r.ok !== undefined && (
                <span> · {r.ok ? "✓" : "✗"}</span>
              )}
              <span className={styles.traceInline} title="trace id">
                · {r.runId}
              </span>
            </div>
          </div>
        );
      })}
    </div>
  );
}

function StatusDot({ ok, live }: { ok?: boolean; live: boolean }) {
  const cls = live ? styles.dotLive : ok ? styles.dotOk : styles.dotFail;
  return <span className={`${styles.dot} ${cls}`} />;
}

export function TimeAgo({ ts }: { ts: number }) {
  const s = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  const txt =
    s < 60
      ? `${s}s`
      : s < 3600
        ? `${Math.floor(s / 60)}m`
        : s < 86400
          ? `${Math.floor(s / 3600)}h`
          : `${Math.floor(s / 86400)}d`;
  return <span>{txt}前</span>;
}
