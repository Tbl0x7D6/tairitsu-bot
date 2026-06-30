import type { PromptPart, SerializedPromptMessage } from "../types.js";
import { JsonView } from "./JsonView.js";
import styles from "../styles/message.module.css";

/**
 * 渲染某一步真正发给模型的消息树（system / 合并历史 / tool 结果…）。
 * 这是 debug 上下文管理的入口：核对哪些历史进来了、tool 结果怎么编码的。
 */
export function MessageTree({
  messages,
}: {
  messages: SerializedPromptMessage[];
}) {
  return (
    <div className={styles.tree}>
      {messages.map((m, i) => (
        <Message key={i} m={m} />
      ))}
    </div>
  );
}

function Message({ m }: { m: SerializedPromptMessage }) {
  return (
    <div className={styles.message}>
      <span className={`${styles.role} ${styles[`role_${m.role}`] ?? ""}`}>
        {m.role}
      </span>
      {typeof m.content === "string" ? (
        <pre className={styles.textContent}>{m.content}</pre>
      ) : (
        <div className={styles.parts}>
          {m.content.map((p, i) => (
            <Part key={i} p={p} />
          ))}
        </div>
      )}
    </div>
  );
}

function Part({ p }: { p: PromptPart }) {
  switch (p.type) {
    case "text":
      return <pre className={styles.partText}>{p.text}</pre>;
    case "reasoning":
      return <pre className={styles.partReasoning}>{p.text}</pre>;
    case "tool-call":
      return (
        <div className={styles.partTool}>
          <span className={styles.partHead}>🔧 {p.toolName}</span>
          <JsonView value={p.input} />
        </div>
      );
    case "tool-result":
      return (
        <div className={styles.partTool}>
          <span className={styles.partHead}>📦 {p.toolName}</span>
          <JsonView value={p.output} />
        </div>
      );
    case "file":
      return (
        <div className={styles.partFile}>
          📎 {p.filename ?? "(file)"} · {p.mediaType}
        </div>
      );
    default:
      return <JsonView value={(p as { raw: unknown }).raw} />;
  }
}
