import type { MemoryFact, ReflectionEntry, ReflectionFacts } from "../types.js";

/**
 * 记忆管理 API 客户端。封装与后端 /api/memory/* 的交互。
 * 与 DashboardClient（观测台）分开：记忆无实时增量，纯请求/响应。
 *
 * 后端端点（与 Memory 门面方法一一对应，HTTP / 未来 QQ 命令共用操作逻辑）：
 *   GET/PUT/DELETE /api/memory/reflections/:key   个人记忆
 *   GET/PUT/DELETE /api/memory/groups/:peerId      群画像
 */
export class MemoryClient {
  async listReflections(): Promise<ReflectionEntry[]> {
    const r = await fetch("/api/memory/reflections");
    if (!r.ok) throw new Error(`listReflections ${r.status}`);
    return (await r.json()) as ReflectionEntry[];
  }

  async listGroups(): Promise<ReflectionEntry[]> {
    const r = await fetch("/api/memory/groups");
    if (!r.ok) throw new Error(`listGroups ${r.status}`);
    return (await r.json()) as ReflectionEntry[];
  }

  async getReflection(key: string): Promise<ReflectionFacts> {
    const r = await fetch(`/api/memory/reflections/${encodeURIComponent(key)}`);
    if (!r.ok) throw new Error(`getReflection ${r.status}`);
    return (await r.json()) as ReflectionFacts;
  }

  async getGroup(peerId: number): Promise<ReflectionFacts> {
    const r = await fetch(`/api/memory/groups/${peerId}`);
    if (!r.ok) throw new Error(`getGroup ${r.status}`);
    return (await r.json()) as ReflectionFacts;
  }

  async updateReflection(key: string, facts: MemoryFact[]): Promise<boolean> {
    const r = await fetch(
      `/api/memory/reflections/${encodeURIComponent(key)}`,
      {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ facts }),
      },
    );
    return (await r.json()).ok === true;
  }

  async updateGroup(peerId: number, facts: MemoryFact[]): Promise<boolean> {
    const r = await fetch(`/api/memory/groups/${peerId}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ facts }),
    });
    return (await r.json()).ok === true;
  }

  async deleteReflection(key: string): Promise<boolean> {
    const r = await fetch(
      `/api/memory/reflections/${encodeURIComponent(key)}`,
      { method: "DELETE" },
    );
    return (await r.json()).deleted === true;
  }

  async deleteGroup(peerId: number): Promise<boolean> {
    const r = await fetch(`/api/memory/groups/${peerId}`, {
      method: "DELETE",
    });
    return (await r.json()).deleted === true;
  }
}
