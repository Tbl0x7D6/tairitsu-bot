import { ContainerManager } from "./manager.js";
import {
  DEFAULT_IMAGE,
  DEFAULT_HARDENING,
  type SandboxHardening,
} from "./docker.js";
import {
  sessionKey,
  type SessionKey,
  type SessionScene,
} from "../session/key.js";

/**
 * Global container registry (module singleton). Reuses ContainerManager per scene + peerId.
 * Used by both App and cleanup (index.ts) to ensure a single source of truth.
 */
export class ContainerRegistry {
  private managers = new Map<SessionKey, ContainerManager>();
  /** Global image + hardening (set once at startup from config.sandbox). */
  private image: string;
  private hardening: SandboxHardening;

  constructor(image: string, hardening: SandboxHardening = DEFAULT_HARDENING) {
    this.image = image;
    this.hardening = hardening;
  }

  /** Configure image + hardening once at startup (affects only new managers; existing peers keep old values). */
  configure(image: string, hardening: SandboxHardening): void {
    this.image = image;
    this.hardening = hardening;
  }

  get(scene: SessionScene, peerId: number): ContainerManager {
    const key = sessionKey(scene, peerId);
    let m = this.managers.get(key);
    if (!m) {
      m = new ContainerManager(scene, peerId, this.image, this.hardening);
      this.managers.set(key, m);
    }
    return m;
  }

  async shutdownAll(): Promise<void> {
    await Promise.allSettled(
      [...this.managers.values()].map((m) => m.shutdown()),
    );
    this.managers.clear();
  }
}

export const containerRegistry = new ContainerRegistry(DEFAULT_IMAGE);
