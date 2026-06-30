import { useEffect, useMemo, useRef, useState } from "react";
import { DashboardClient } from "./api/client.js";
import type { RunSummary } from "./types.js";
import { RunList } from "./components/RunList.js";
import { RunNav } from "./components/RunNav.js";
import { RunPanel } from "./components/RunPanel.js";
import { MemoryManager } from "./components/MemoryManager.js";
import styles from "./styles/app.module.css";

export function App() {
  // 顶层页签：观测台（trace 三栏）/ 记忆管理（列表+编辑器）。
  const [tab, setTab] = useState<"obs" | "memory">("obs");
  const [runs, setRuns] = useState<RunSummary[]>([]);
  const [connected, setConnected] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState<string | null>(null);
  // 批量删除：选中的 runId 集合。空集=非选择模式（点 trace 切详情）。
  const [selected, setSelected] = useState<Set<string>>(new Set());
  // 中栏选中的段落节点索引（提升到 App，供 RunNav 写、RunPanel 读）。
  const [navIndex, setNavIndex] = useState(0);

  const clientRef = useRef<DashboardClient | null>(null);
  useEffect(() => {
    const client = new DashboardClient();
    clientRef.current = client;
    const unsub = client.subscribe(({ runs }) => {
      setRuns(runs);
      setConnected(true);
    });
    client.connect().catch((e) => {
      console.error("dashboard connect failed", e);
      setConnected(false);
    });
    return () => {
      unsub();
      client.close();
    };
  }, []);

  // 进行中的 run 自动聚焦（仅当未手动选中，且不在批量选择模式时）。
  const liveRun = runs.find((r) => r.endedAt === undefined);
  const effectiveActive =
    selected.size > 0
      ? null
      : active && runs.some((r) => r.runId === active)
        ? active
        : (liveRun?.runId ?? active);

  const filtered = useMemo(
    () =>
      query
        ? runs.filter((r) =>
            `${r.userName ?? ""} ${r.peerId ?? ""} ${r.input ?? ""}`
              .toLowerCase()
              .includes(query.toLowerCase()),
          )
        : runs,
    [runs, query],
  );

  const selectMode = selected.size > 0;
  const toggleSelect = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });

  // 切换 active run 时重置段落选中（回到初始上下文节点）。
  useEffect(() => {
    setNavIndex(0);
  }, [effectiveActive]);

  const selectAllVisible = () =>
    setSelected(new Set(filtered.map((r) => r.runId)));
  const clearSelection = () => setSelected(new Set());

  const handleDeleteSelected = async () => {
    const ids = [...selected];
    if (ids.length === 0) return;
    const client = clientRef.current;
    if (!client) return;
    if (!confirm(`确认删除选中的 ${ids.length} 条 trace？此操作不可撤销。`))
      return;
    // 清选中态；列表项会在 run.delete 事件到达后逐个消失。
    setSelected(new Set());
    if (active && ids.includes(active)) setActive(null);
    await client.deleteRuns(ids);
  };

  return (
    <div className={styles.app}>
      <aside className={styles.sidebar}>
        <div className={styles.sidebarHead}>
          <div className={styles.tabs}>
            <button
              className={`${styles.tab} ${tab === "obs" ? styles.tabActive : ""}`}
              onClick={() => setTab("obs")}
            >
              观测台
            </button>
            <button
              className={`${styles.tab} ${tab === "memory" ? styles.tabActive : ""}`}
              onClick={() => setTab("memory")}
            >
              记忆
            </button>
          </div>
          {tab === "obs" && (
            <span
              className={`${styles.conn} ${connected ? styles.on : styles.off}`}
            >
              {connected ? "已连接" : "连接中…"}
            </span>
          )}
        </div>
        {tab === "memory" ? null : (
          <>
            <input
              className={styles.search}
              placeholder="过滤：发言人 / 会话 / 内容"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            {selectMode && (
              <div className={styles.bulkBar}>
                <span className={styles.bulkCount}>已选 {selected.size}</span>
                <button className={styles.bulkBtn} onClick={selectAllVisible}>
                  全选当前
                </button>
                <button className={styles.bulkBtn} onClick={clearSelection}>
                  取消
                </button>
                <button
                  className={`${styles.bulkBtn} ${styles.bulkDanger}`}
                  onClick={handleDeleteSelected}
                >
                  删除
                </button>
              </div>
            )}
            <RunList
              runs={filtered}
              active={effectiveActive}
              selectMode={selectMode}
              selected={selected}
              onSelect={(id) => (selectMode ? toggleSelect(id) : setActive(id))}
              onToggleSelect={toggleSelect}
              onDelete={async (id) => {
                const client = clientRef.current;
                if (!client) return;
                if (active === id) setActive(null);
                await client.deleteRun(id);
              }}
            />
          </>
        )}
      </aside>
      {tab === "memory" ? (
        <MemoryManager />
      ) : (
        <>
          <section className={styles.nav}>
            {effectiveActive ? (
              <RunNav
                runId={effectiveActive}
                clientRef={clientRef}
                navIndex={navIndex}
                onNavIndex={setNavIndex}
              />
            ) : (
              <div className={styles.placeholder}>
                {selectMode ? "批量选择中" : "选择左侧一次运行"}
              </div>
            )}
          </section>
          <main className={styles.main}>
            {effectiveActive ? (
              <RunPanel
                runId={effectiveActive}
                clientRef={clientRef}
                navIndex={navIndex}
              />
            ) : (
              <div className={styles.placeholder} />
            )}
          </main>
        </>
      )}
    </div>
  );
}
