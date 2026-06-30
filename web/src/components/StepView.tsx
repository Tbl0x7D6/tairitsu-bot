import { useState } from "react";
import type { Step } from "../api/steps.js";
import { totalUsage } from "../api/steps.js";
import { MessageTree } from "./MessageTree.js";
import { JsonView } from "./JsonView.js";
import styles from "../styles/step.module.css";

/** 单步内容面板：Request ⭐ / Reasoning / Output / Tool calls。
 * 在右栏单独展示时调用——没有 step 外壳（编号/折叠 caret/元信息行），
 * 那些已由右栏 header（step 编号）与中栏节点 hint（usage/finishReason/工具）提供，
 * 这里只铺开该步的增量内容。每个 Panel 仍可独立折叠，Request 默认展开。 */
export function StepView({ step }: { step: Step }) {
  return (
    <div className={styles.bareBody}>
      {step.request && (
        <Panel
          title={`Request（${step.request.provider ?? "?"}/${step.request.model}）`}
          star
        >
          <div className={styles.msgCount}>
            {step.request.messages.length} messages
          </div>
          <MessageTree messages={step.request.messages} />
        </Panel>
      )}
      {step.reasoning.length > 0 && (
        <Panel title="Reasoning">
          <pre className={styles.reasoning}>{step.reasoning.join("")}</pre>
        </Panel>
      )}
      {step.text.length > 0 && (
        <Panel title="Output">
          <pre className={styles.output}>{step.text.join("")}</pre>
        </Panel>
      )}
      {step.tools.length > 0 && (
        <Panel title="Tool calls">
          {step.tools.map((t) => (
            <div key={t.callId} className={styles.tool}>
              <div className={styles.toolName}>
                🔧 {t.toolName}
                {t.result && (
                  <span
                    className={`${styles.toolStatus} ${
                      t.result.ok ? styles.ok : styles.err
                    }`}
                  >
                    {t.result.ok ? "ok" : "err"} · {t.result.durationMs}ms
                  </span>
                )}
              </div>
              {t.input !== undefined && (
                <div className={styles.toolIO}>
                  <div className={styles.toolIOLabel}>input</div>
                  <JsonView value={t.input} />
                </div>
              )}
              {t.result && (
                <div className={styles.toolIO}>
                  <div className={styles.toolIOLabel}>result</div>
                  <JsonView value={t.result.output} />
                </div>
              )}
            </div>
          ))}
        </Panel>
      )}
    </div>
  );
}

function Panel({
  title,
  star,
  children,
}: {
  title: string;
  star?: boolean;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(star ?? false);
  return (
    <div className={styles.panel}>
      <button
        className={`${styles.panelHead} ${star ? styles.panelStar : ""}`}
        onClick={() => setOpen((v) => !v)}
      >
        {open ? "▾" : "▸"} {title}
      </button>
      {open && <div className={styles.panelBody}>{children}</div>}
    </div>
  );
}

export { totalUsage };
