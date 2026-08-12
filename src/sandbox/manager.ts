import { rm } from "node:fs/promises";
import {
  docker,
  DockerSandbox,
  DEFAULT_HARDENING,
  type SandboxHardening,
} from "./docker.js";
import {
  sessionKey,
  type SessionKey,
  type SessionScene,
} from "../session/key.js";

/**
 * Container inventory manager for a single peer (group/friend session).
 *
 * Tracks which containers exist (short IDs), but does not hold "current container" —
 * that belongs to RunScope. Shared across peer for switch_container lookups and
 * unified cleanup on exit. Concurrent runs create/switch independently.
 */
export class ContainerManager {
  readonly scene: SessionScene;
  readonly peerId: number;
  readonly sessionKey: SessionKey;
  /** All container short IDs (12 hex chars) for this peer. */
  private entries: string[] = [];
  private readonly image: string;
  private readonly hardening: SandboxHardening;

  constructor(
    scene: SessionScene,
    peerId: number,
    image: string,
    hardening: SandboxHardening = DEFAULT_HARDENING,
  ) {
    this.scene = scene;
    this.peerId = peerId;
    this.sessionKey = sessionKey(scene, peerId);
    this.image = image;
    this.hardening = hardening;
  }

  has(id: string): boolean {
    return this.entries.includes(id);
  }

  ids(): readonly string[] {
    return this.entries;
  }

  /** Create a new container, register it, and return the sandbox. */
  async create(labels: Record<string, string> = {}): Promise<DockerSandbox> {
    const sb = new DockerSandbox({
      image: this.image,
      labels: {
        session: this.sessionKey,
        scene: this.scene,
        peer: String(this.peerId),
        ...labels,
      },
      hardening: this.hardening,
    });
    const id = await sb.ensureContainer();
    this.entries.push(id);
    return sb;
  }

  /** Attach to an existing container (must already be in entries). */
  async attach(id: string): Promise<DockerSandbox> {
    if (!this.has(id)) throw new Error(`容器不存在: ${id}`);
    return DockerSandbox.attach(id);
  }

  /** Shut down all containers for this peer and remove host workspace directories. */
  async shutdown(): Promise<void> {
    const ids = this.entries;
    this.entries = [];
    await Promise.allSettled(
      ids.map(async (id) => {
        const c = docker.getContainer(id);
        let hostPath: string | undefined;
        try {
          const info = await c.inspect();
          hostPath = info.Mounts?.find(
            (m) => m.Destination === "/workspace",
          )?.Source;
        } catch {}
        try {
          await c.remove({ force: true });
        } catch {}
        if (hostPath) {
          try {
            await rm(hostPath, { recursive: true, force: true });
          } catch {}
        }
      }),
    );
  }
}

/**
 * Container scope for a single message (one run). Holds the current container,
 * lazily created, switchable, and concurrency-safe for parallel tool calls within a step.
 */
export class RunScope {
  private current: DockerSandbox | null = null;
  private createPromise: Promise<DockerSandbox> | null = null;

  constructor(private readonly manager: ContainerManager) {}

  get currentId(): string | null {
    return this.current?.id ?? null;
  }

  /**
   * Get the current container. Returns immediately if already attached; otherwise creates.
   * Concurrency-safe: createPromise ensures multiple parallel calls only create one container.
   */
  async getSandbox(): Promise<DockerSandbox> {
    if (this.current) return this.current;
    if (!this.createPromise) {
      this.createPromise = (async () => {
        const sb = await this.manager.create();
        this.current = sb;
        return sb;
      })().finally(() => {
        this.createPromise = null;
      });
    }
    return this.createPromise;
  }

  /**
   * Switch to an existing container (must be in manager.entries and still running).
   * If an implicit creation is in-flight, waits for it to complete first.
   * After switch, current points to the new container; the old one is just detached.
   */
  async switchTo(id: string): Promise<string> {
    if (this.createPromise) {
      try {
        await this.createPromise;
      } catch {}
    }
    const sb = await this.manager.attach(id);
    this.current = sb;
    return id;
  }

  /** Detach current reference; container continues running. */
  detach(): void {
    this.current?.detach();
    this.current = null;
  }
}
