import { ContainerManager } from "./manager.js";
import {
  DEFAULT_IMAGE,
  DEFAULT_HARDENING,
  type SandboxHardening,
} from "./docker.js";

/**
 * Global container registry (module singleton). Reuses ContainerManager per peerId.
 * Used by both App and cleanup (index.ts) to ensure a single source of truth.
 */
export class ContainerRegistry {
  private managers = new Map<number, ContainerManager>();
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

  get(peerId: number): ContainerManager {
    let m = this.managers.get(peerId);
    if (!m) {
      m = new ContainerManager(peerId, this.image, this.hardening);
      this.managers.set(peerId, m);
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
