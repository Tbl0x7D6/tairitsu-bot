import { useEffect, useMemo, useState, type RefObject } from "react";
import type { DashboardClient } from "../api/client.js";
import type { MemoryFact, ObsRun } from "../types.js";
import { buildNavNodes } from "../api/nav.js";
import {
  buildSteps,
  buildMemory,
  buildTonePass,
  buildReplies,
  buildForward,
  totalUsage,
} from "../api/steps.js";
import { StepView } from "./StepView.js";
import styles from "../styles/run-panel.module.css";

/**
 * 右栏：渲染中栏选中的那个段落的增量内容。按 navIndex 从 nodes 取节点。
 * 数据来自 client 的详情缓存（与 RunNav 共享同一份 run），实时增量自动到。
 */
export function RunPanel({
  runId,
  clientRef,
  navIndex,
}: {
  runId: string;
  clientRef: RefObject<DashboardClient | null>;
  navIndex: number;
}) {
  const [run, setRun] = useState<ObsRun | null>(null);

  useEffect(() => {
    const client = clientRef.current;
    if (!client) return;
    const unsub = client.subscribeDetail(runId, setRun);
    return unsub;
  }, [runId, clientRef]);

  const nodes = useMemo(() => (run ? buildNavNodes(run) : []), [run]);
  const idx = Math.min(navIndex, nodes.length - 1);
  const node = nodes[idx];

  if (!run) return <div className={styles.loading}>加载中…</div>;
  if (!node) return <div className={styles.placeholder}>（该 run 无内容）</div>;

  // 段落总览（顶部固定信息）。
  const steps = buildSteps(run.events);
  const usage = totalUsage(steps);

  return (
    <div className={styles.wrap}>
      <header className={styles.header}>
        <div className={styles.kicker}>{node.label}</div>
        <div className={styles.globalMeta}>
          {steps.length} 步 · tokens {usage.inputTokens}/{usage.outputTokens}
        </div>
      </header>
      <div className={styles.body}>
        {node.kind === "context" && <ContextNode run={run} />}
        {node.kind === "step" && <StepView step={node.step} />}
        {node.kind === "tone" && <ToneNode run={run} />}
        {node.kind === "reply" && <ReplyNode run={run} />}
      </div>
    </div>
  );
}

/** 初始上下文：触发消息 + 拼接的 prompt（mergeMessages 产物）+ memory 注入。 */
function ContextNode({ run }: { run: ObsRun }) {
  return (
    <>
      <div className={styles.block}>
        <div className={styles.label}>触发消息</div>
        <pre className={styles.pre}>{run.input ?? "(无)"}</pre>
      </div>
      {run.prompt && <PromptBlock prompt={run.prompt} />}
      <MemoryBlock run={run} />
    </>
  );
}

function PromptBlock({ prompt }: { prompt: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className={styles.block}>
      <button className={styles.toggleHead} onClick={() => setOpen((v) => !v)}>
        <span className={styles.caret}>{open ? "▼" : "▶"}</span>
        <span>app 拼给 agent 的 user 文本（mergeMessages 产物）</span>
        <span className={styles.hint}>
          {open ? "收起" : "展开全文"} · {prompt.length} 字
        </span>
      </button>
      <pre
        className={`${styles.pre} ${open ? styles.promptOpen : styles.promptCollapsed}`}
      >
        {prompt}
      </pre>
    </div>
  );
}

function MemoryBlock({ run }: { run: ObsRun }) {
  const view = buildMemory(run.events);
  const [showRaw, setShowRaw] = useState(false);
  if (!view) {
    return (
      <div className={styles.block}>
        <div className={styles.label}>记忆注入</div>
        <div className={styles.empty}>（本次未注入记忆）</div>
      </div>
    );
  }
  return (
    <div className={`${styles.block} ${styles.memoryBlock}`}>
      <div className={styles.label}>
        🧠 记忆注入
        <span className={styles.meta}>
          {" "}
          · {view.facts.length} facts / {view.observations.length} obs
          {view.groupFacts || view.groupObservations
            ? ` · group ${view.groupFacts?.length ?? 0}gf / ${view.groupObservations?.length ?? 0}co`
            : ""}
          {" · "}
          注入 {view.senderName}
        </span>
      </div>
      {view.groupFacts && view.groupFacts.length > 0 && (
        <FactGroup title="群画像（group reflection）" facts={view.groupFacts} />
      )}
      {view.groupObservations && view.groupObservations.length > 0 && (
        <ObsGroup
          title="群聊近期动态（conversation）"
          obs={view.groupObservations}
        />
      )}
      {view.facts.length > 0 && (
        <FactGroup title="长期记忆（reflection）" facts={view.facts} />
      )}
      {view.observations.length > 0 && (
        <ObsGroup title="近期未消化（observation）" obs={view.observations} />
      )}
      <button
        className={styles.toggleRaw}
        onClick={() => setShowRaw((v) => !v)}
      >
        {showRaw ? "▼ " : "▶ "}注入原文（system prompt 里的段落）
      </button>
      {showRaw && <pre className={styles.pre}>{view.section}</pre>}
    </div>
  );
}

function FactGroup({ title, facts }: { title: string; facts: MemoryFact[] }) {
  const ymd = (ts: number) => new Date(ts).toISOString().slice(0, 10);
  return (
    <div className={styles.memGroup}>
      <div className={styles.memGroupLabel}>{title}</div>
      {facts.map((f, i) => (
        <div key={i} className={styles.memFact}>
          · <span className={styles.memDate}>{ymd(f.ts)}</span> {f.text}
        </div>
      ))}
    </div>
  );
}

function ObsGroup({
  title,
  obs,
}: {
  title: string;
  obs: { ts: number; summary: string }[];
}) {
  return (
    <div className={styles.memGroup}>
      <div className={styles.memGroupLabel}>{title}</div>
      {obs.map((o, i) => (
        <div key={i} className={styles.memObs}>
          <span className={styles.memTime}>
            [{new Date(o.ts).toTimeString().slice(0, 5)}]
          </span>{" "}
          {o.summary}
        </div>
      ))}
    </div>
  );
}

function ToneNode({ run }: { run: ObsRun }) {
  const view = buildTonePass(run.events);
  const [showDraft, setShowDraft] = useState(false);
  if (!view) return <div className={styles.empty}>（无语气润色）</div>;
  const finalText = view.text ?? view.segments.join("\n\n");
  const headerExtra = [
    view.model,
    view.temperature !== undefined ? `temp=${view.temperature}` : null,
    view.durationMs !== undefined ? `${view.durationMs}ms` : null,
    view.usage
      ? `${view.usage.inputTokens}/${view.usage.outputTokens} tok`
      : null,
    view.degraded ? "回退草稿" : null,
    view.live ? "生成中…" : null,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <div className={styles.block}>
      <div className={styles.label}>
        语气润色{view.ok === false ? "（失败）" : ""}
        {headerExtra && <span className={styles.meta}> · {headerExtra}</span>}
      </div>
      <button
        className={styles.toggleRaw}
        onClick={() => setShowDraft((v) => !v)}
      >
        {showDraft ? "▼ " : "▶ "}草稿（主 agent 原始输出）
      </button>
      {showDraft && <pre className={styles.pre}>{view.draft ?? "(无)"}</pre>}
      <div className={styles.arrow}>↓ 润色后</div>
      <pre className={styles.pre}>{finalText || "(空)"}</pre>
    </div>
  );
}

function ReplyNode({ run }: { run: ObsRun }) {
  const fwd = buildForward(run.events);
  const replies = buildReplies(run.events);
  if (!fwd && replies.length === 0) {
    if (!run.reply) return <div className={styles.empty}>（无回复）</div>;
    return (
      <div className={styles.block}>
        <div className={styles.label}>最终回复</div>
        <pre className={styles.pre}>{run.reply}</pre>
      </div>
    );
  }
  return (
    <div className={styles.block}>
      <div className={styles.label}>
        最终回复
        {fwd
          ? ` · 合并转发${fwd.ok ? "" : "（失败）"}`
          : ` · ${replies.length} 条`}
      </div>
      {fwd && (
        <div className={`${styles.seg} ${fwd.ok ? "" : styles.segFail}`}>
          <span className={styles.segIndex}>↧ forward</span>
          <span className={styles.segDur}>
            {fwd.segments}条 / {fwd.totalChars}字
          </span>
          {!fwd.ok && <span className={styles.failTag}>已回退分段发送</span>}
          <pre className={styles.pre}>{fwd.title}</pre>
        </div>
      )}
      {replies.map((r) => (
        <div
          key={r.index}
          className={`${styles.seg} ${r.ok ? "" : styles.segFail}`}
        >
          <span className={styles.segIndex}>#{r.index + 1}</span>
          {r.durationMs !== undefined && (
            <span className={styles.segDur}>{r.durationMs}ms</span>
          )}
          {!r.ok && <span className={styles.failTag}>发送失败</span>}
          <pre className={styles.pre}>{r.text}</pre>
        </div>
      ))}
    </div>
  );
}
