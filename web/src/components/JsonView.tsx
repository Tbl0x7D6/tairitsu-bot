import { useState } from "react";
import styles from "../styles/json.module.css";

/** 折叠式 JSON 查看器（工具 input/output 用）。超长字符串截断展示。 */
export function JsonView({ value }: { value: unknown }) {
  const [open, setOpen] = useState(true);
  return (
    <div className={styles.wrap}>
      <button className={styles.toggle} onClick={() => setOpen((v) => !v)}>
        {open ? "▼" : "▶"} JSON
      </button>
      {open && <pre className={styles.pre}>{formatJson(value)}</pre>}
    </div>
  );
}

function formatJson(v: unknown): string {
  try {
    return JSON.stringify(v, null, 2);
  } catch {
    return String(v);
  }
}
