import { useCallback, useEffect, useMemo, useState } from "react";
import { MemoryClient } from "../api/memory.js";
import type { MemoryFact, ReflectionEntry } from "../types.js";
import styles from "../styles/memory.module.css";
import { TimeAgo } from "./RunList.js";

/**
 * 记忆管理页：列表（左）+ 编辑器（右）。
 *
 * 列表按 kind 分两个子页签（个人 / 群聊），每条带场景标签（群/私聊）。
 * 编辑器把每条 fact 渲染成一行（日期 + 文本 + 删除），整个数组一次性提交保存（决策 A）。
 * 增删某条 fact = 加/删一行；保存即整体覆盖。
 *
 * 每条 fact 带 ts（发生日期），与后端 MemoryFact 对齐。
 * 操作逻辑全部在后端 Memory 门面，此处仅薄 UI——未来 QQ 命令复用同一套后端方法。
 */
export function MemoryManager() {
  const client = useMemo(() => new MemoryClient(), []);
  const [subtab, setSubtab] = useState<"person" | "group">("person");
  const [people, setPeople] = useState<ReflectionEntry[]>([]);
  const [groups, setGroups] = useState<ReflectionEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  // 选中条目：个人存 key，群存 "g:<peerId>"（命名空间隔离两种 key 都是数字/含下划线）
  const [selectedKey, setSelectedKey] = useState<string | null>(null);

  const reload = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [p, g] = await Promise.all([
        client.listReflections(),
        client.listGroups(),
      ]);
      setPeople(p);
      setGroups(g);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [client]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const list = subtab === "person" ? people : groups;
  const filtered = useMemo(
    () =>
      query
        ? list.filter((e) => {
            const id = e.kind === "group" ? e.peerId : e.senderId;
            return `${id ?? ""} ${e.peerId ?? ""}`.includes(query);
          })
        : list,
    [list, query],
  );

  return (
    <div className={styles.wrap}>
      <aside className={styles.listPane}>
        <div className={styles.listHead}>
          <div className={styles.subtabs}>
            <button
              className={`${styles.subtab} ${subtab === "person" ? styles.subtabActive : ""}`}
              onClick={() => {
                setSubtab("person");
                setSelectedKey(null);
              }}
            >
              个人（{people.length}）
            </button>
            <button
              className={`${styles.subtab} ${subtab === "group" ? styles.subtabActive : ""}`}
              onClick={() => {
                setSubtab("group");
                setSelectedKey(null);
              }}
            >
              群聊（{groups.length}）
            </button>
          </div>
          <button
            className={styles.refresh}
            onClick={() => void reload()}
            title="刷新列表"
          >
            ↻
          </button>
        </div>
        <input
          className={styles.search}
          placeholder="过滤 QQ / 群号"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        {error && <div className={styles.error}>⚠ {error}</div>}
        <div className={styles.list}>
          {loading && list.length === 0 && (
            <div className={styles.empty}>加载中…</div>
          )}
          {!loading && filtered.length === 0 && (
            <div className={styles.empty}>无记忆</div>
          )}
          {filtered.map((e) => {
            const selKey = e.kind === "group" ? `g:${e.peerId}` : e.key;
            return (
              <button
                key={e.key}
                className={`${styles.item} ${selKey === selectedKey ? styles.itemActive : ""}`}
                onClick={() => setSelectedKey(selKey)}
              >
                <div className={styles.itemLine1}>
                  <span className={styles.itemScene}>{sceneLabel(e)}</span>
                  <span className={styles.factCount}>{e.factCount} 条</span>
                </div>
                <div className={styles.itemMeta}>
                  <TimeAgo ts={e.updatedAt} />
                  <span className={styles.itemKey}> · {e.key}</span>
                </div>
              </button>
            );
          })}
        </div>
      </aside>
      <main className={styles.editorPane}>
        {selectedKey ? (
          <Editor
            client={client}
            selKey={selectedKey}
            onChanged={() => void reload()}
          />
        ) : (
          <div className={styles.placeholder}>选择左侧一条记忆编辑</div>
        )}
      </main>
    </div>
  );
}

/** 场景标签：群 →「群 N · 成员」；私聊 →「私聊 N」；跨场景 →「跨场景 N」；群条目 →「群 N」。 */
function sceneLabel(e: ReflectionEntry): string {
  if (e.kind === "group") return `群 ${e.peerId}`;
  if (e.scope === "global") return `跨场景 ${e.senderId}`;
  if (e.scene === "friend") return `私聊 ${e.peerId}`;
  return `群 ${e.peerId} · ${e.senderId}`;
}

/** ts → YYYY-MM-DD（UTC 日期面，与后端 round-trip 对齐）。 */
const ymd = (ts: number) => new Date(ts).toISOString().slice(0, 10);
/** YYYY-MM-DD → ms（UTC 面）。非法回退到今天。 */
const msFromYmd = (s: string) => {
  const t = Date.parse(`${s}T00:00:00Z`);
  return Number.isFinite(t) ? t : Date.now();
};

/** 右侧编辑器：每条 fact 一行（日期 + 文本 + 删除），整体保存。 */
function Editor({
  client,
  selKey,
  onChanged,
}: {
  client: MemoryClient;
  selKey: string;
  onChanged: () => void;
}) {
  const isGroup = selKey.startsWith("g:");
  const groupPeerId = isGroup ? Number(selKey.slice(2)) : undefined;
  const personKey = isGroup ? undefined : selKey;

  const [facts, setFacts] = useState<MemoryFact[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setFacts(null);
    setMsg(null);
    setDirty(false);
    (async () => {
      try {
        const data = isGroup
          ? await client.getGroup(groupPeerId!)
          : await client.getReflection(personKey!);
        if (cancelled) return;
        setFacts(data.facts);
      } catch (e) {
        if (!cancelled)
          setMsg(`加载失败：${e instanceof Error ? e.message : e}`);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [client, selKey, isGroup, groupPeerId, personKey]);

  const patchAt = (i: number, patch: Partial<MemoryFact>) => {
    setFacts(
      (prev) =>
        prev?.map((f, idx) => (idx === i ? { ...f, ...patch } : f)) ?? null,
    );
    setDirty(true);
  };
  const removeAt = (i: number) => {
    setFacts((prev) => prev?.filter((_, idx) => idx !== i) ?? null);
    setDirty(true);
  };
  const addRow = () => {
    setFacts((prev) => [...(prev ?? []), { text: "", ts: Date.now() }]);
    setDirty(true);
  };

  const onSave = async () => {
    // 过滤掉纯空白文本行，ts 保留。
    const next = (facts ?? []).filter((f) => f.text.trim());
    setSaving(true);
    setMsg(null);
    try {
      const ok = isGroup
        ? await client.updateGroup(groupPeerId!, next)
        : await client.updateReflection(personKey!, next);
      if (ok) {
        setMsg("已保存 ✓");
        setDirty(false);
        setFacts(next);
        onChanged();
      } else {
        setMsg("保存失败（条目可能已被删除）");
      }
    } catch (e) {
      setMsg(`保存失败：${e instanceof Error ? e.message : e}`);
    } finally {
      setSaving(false);
    }
  };

  const onDelete = async () => {
    if (!confirm("确认删除整条记忆？此操作不可撤销。")) return;
    setSaving(true);
    try {
      const ok = isGroup
        ? await client.deleteGroup(groupPeerId!)
        : await client.deleteReflection(personKey!);
      if (ok) {
        onChanged();
      } else {
        setMsg("删除失败（条目可能已不存在）");
      }
    } catch (e) {
      setMsg(`删除失败：${e instanceof Error ? e.message : e}`);
    } finally {
      setSaving(false);
    }
  };

  if (loading) return <div className={styles.placeholder}>加载中…</div>;

  return (
    <div className={styles.editor}>
      <header className={styles.editorHead}>
        <h2 className={styles.editorTitle}>
          {isGroup
            ? `群 ${groupPeerId}`
            : personKey!.includes("_")
              ? `个人 ${personKey}`
              : `个人（跨场景）${personKey}`}
        </h2>
        <span className={styles.editorSub}>
          {(facts ?? []).length} 条 · 每行一条，可编辑日期
        </span>
      </header>
      <div className={styles.factList}>
        {(facts ?? []).map((f, i) => (
          <div key={i} className={styles.factRow}>
            <input
              type="date"
              className={styles.dateInput}
              value={ymd(f.ts)}
              onChange={(e) => patchAt(i, { ts: msFromYmd(e.target.value) })}
            />
            <input
              className={styles.textInput}
              value={f.text}
              onChange={(e) => patchAt(i, { text: e.target.value })}
              placeholder="一条记忆…"
            />
            <button
              className={styles.rowDel}
              title="删除此条"
              onClick={() => removeAt(i)}
            >
              ×
            </button>
          </div>
        ))}
        {facts?.length === 0 && (
          <div className={styles.empty}>无记忆，点下方添加</div>
        )}
      </div>
      <div className={styles.editorActions}>
        <button className={styles.addBtn} onClick={addRow} disabled={saving}>
          + 添加一条
        </button>
        <button
          className={styles.saveBtn}
          onClick={() => void onSave()}
          disabled={saving || !dirty}
        >
          {saving ? "保存中…" : "保存"}
        </button>
        <button
          className={styles.delBtn}
          onClick={() => void onDelete()}
          disabled={saving}
        >
          删除整条
        </button>
        {msg && <span className={styles.msg}>{msg}</span>}
        {dirty && !msg && <span className={styles.dirtyMark}>未保存</span>}
      </div>
    </div>
  );
}
