import Docker from "dockerode";
import { pack as tarPack, extract as tarExtract } from "tar-stream";
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Readable } from "node:stream";

/**
 * Default sandbox image: custom image with Python + common libraries.
 * See sandbox/Dockerfile. Build with `pnpm sandbox:build`.
 * Override via config.json sandbox.image to use a different image.
 */
export const DEFAULT_IMAGE = "tairitsu-sandbox:latest";
const CONTAINER_START_TIMEOUT_MS = 60_000;
const DEFAULT_EXEC_TIMEOUT_MS = 30_000;
const MAX_EXEC_OUTPUT_BYTES = 4 * 1024 * 1024;

/**
 * Hardening options passed through to Docker HostConfig.
 * Injected from config.sandbox at startup via registry → ContainerManager → DockerSandbox.
 */
export interface SandboxHardening {
  resources: {
    memoryMb: number;
    disableSwap: boolean;
    cpus: number;
    pidsLimit: number;
  } | null;
  networkMode: "bridge" | "none" | "host";
  dropAllCaps: boolean;
  noNewPrivileges: boolean;
}

/** Default hardening, aligned with config DEFAULTS.sandbox. Used as fallback by the registry singleton. */
export const DEFAULT_HARDENING: SandboxHardening = {
  resources: { memoryMb: 1536, disableSwap: true, cpus: 1, pidsLimit: 256 },
  networkMode: "bridge",
  dropAllCaps: true,
  noNewPrivileges: true,
};

/** Docker short ID length (12 hex chars, as shown by `docker ps`). */
const SHORT_ID_LEN = 12;
const SHORT_ID_RE = /^[0-9a-f]{12}$/;

function shortId(full: string): string {
  return full.slice(0, SHORT_ID_LEN);
}

export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface DockerSandboxOptions {
  image?: string;
  workspaceHostPath?: string;
  extraMounts?: {
    hostPath: string;
    containerPath: string;
    readOnly?: boolean;
  }[];
  /** Labels attached at container creation (e.g. for crash cleanup by app=tairitsu). */
  labels?: Record<string, string>;
  /** Container hardening (cgroup limits + cap drop + network). Defaults to DEFAULT_HARDENING. */
  hardening?: SandboxHardening;
}

export const docker = new Docker();

export class DockerSandbox {
  private container: Docker.Container | null = null;
  private containerIdCache: string | null = null;
  readonly workspaceHostPath: string;
  readonly workspaceContainerPath = "/workspace";
  private readonly image: string;
  private readonly extraMounts: {
    hostPath: string;
    containerPath: string;
    readOnly?: boolean;
  }[];
  /** Whether this instance created the host workspace dir via mkdtemp (decides if destroy removes it). */
  private ownsWorkspace = false;
  /** Labels attached at container creation. */
  private readonly labels: Record<string, string>;
  /** Container hardening options. */
  private readonly hardening: SandboxHardening;

  constructor(options: DockerSandboxOptions = {}) {
    this.image = options.image ?? DEFAULT_IMAGE;
    this.workspaceHostPath = options.workspaceHostPath ?? "";
    this.extraMounts = options.extraMounts ?? [];
    this.labels = options.labels ?? {};
    this.hardening = options.hardening ?? DEFAULT_HARDENING;
  }

  get id(): string | null {
    return this.containerIdCache;
  }

  /**
   * Attach to an existing running container. Validates ID format, running state, and /workspace mount.
   * The returned sandbox does not own the host workspace dir (destroy won't remove it).
   */
  static async attach(containerId: string): Promise<DockerSandbox> {
    if (!SHORT_ID_RE.test(containerId)) {
      throw new Error(`非法容器 ID（需 12 位 hex）: ${containerId}`);
    }
    const c = docker.getContainer(containerId);
    const inspect = await c.inspect(); // throws if not found
    if (!inspect.State?.Running) {
      throw new Error(`容器未运行: ${containerId}`);
    }
    const wsMount = inspect.Mounts?.find((m) => m.Destination === "/workspace");
    if (!wsMount) {
      throw new Error(`容器 ${containerId} 无 /workspace 挂载`);
    }
    const sandbox = new DockerSandbox({
      workspaceHostPath: wsMount.Source,
      labels: inspect.Config?.Labels ?? {},
    });
    sandbox.ownsWorkspace = false;
    sandbox.container = c;
    sandbox.containerIdCache = containerId;
    return sandbox;
  }

  /** Detach internal reference without touching Docker (container keeps running). */
  detach(): void {
    this.container = null;
    this.containerIdCache = null;
  }

  async ensureContainer(): Promise<string> {
    if (this.containerIdCache) return this.containerIdCache;

    let workspacePath = this.workspaceHostPath;
    if (!workspacePath) {
      workspacePath = await mkdtemp(join(tmpdir(), "tairitsu-sandbox-"));
      (this as { workspaceHostPath: string }).workspaceHostPath = workspacePath;
      this.ownsWorkspace = true;
    }
    await mkdir(workspacePath, { recursive: true });
    // cap_drop ALL removes CAP_DAC_OVERRIDE/FOWNER: container root can't bypass DAC.
    // The host node process runs as non-root (e.g. uid 1000), so mkdtemp creates dirs
    // with owner=1000 mode=0700, blocking container root from /workspace. chmod 0777
    // allows container root (as other) to read/write. Workspace is per-run isolated, so
    // this compromise is acceptable.
    await chmod(workspacePath, 0o777);

    const binds: string[] = [`${workspacePath}:${this.workspaceContainerPath}`];
    for (const m of this.extraMounts) {
      const ro = m.readOnly ?? true;
      binds.push(`${m.hostPath}:${m.containerPath}${ro ? ":ro" : ""}`);
    }

    // Hardening: cgroup resource limits prevent OOM/CPU hog/fork bomb;
    // cap drop + no-new-privileges restrict capabilities; networkMode controls external access.
    const h = this.hardening;
    const memBytes = h.resources ? h.resources.memoryMb * 1024 * 1024 : 0;
    const container = await docker.createContainer({
      Image: this.image,
      Cmd: ["sleep", "infinity"],
      HostConfig: {
        Binds: binds,
        AutoRemove: false,
        // Cgroup resource limits
        ...(h.resources
          ? {
              Memory: memBytes,
              // disableSwap: MemorySwap = Memory means 0 additional swap (container paging writes to host disk).
              MemorySwap: h.resources.disableSwap ? memBytes : -1,
              ...(h.resources.cpus > 0
                ? { NanoCpus: Math.round(h.resources.cpus * 1e9) }
                : {}),
              PidsLimit: h.resources.pidsLimit,
            }
          : {}),
        // Capability hardening
        ...(h.dropAllCaps ? { CapDrop: ["ALL"] } : {}),
        ...(h.noNewPrivileges
          ? { SecurityOpt: ["no-new-privileges:true"] }
          : {}),
        Privileged: false,
        // Network: none = fully isolated (no obscura/pip/apt); bridge = default, external access
        NetworkMode: h.networkMode,
      },
      WorkingDir: this.workspaceContainerPath,
      Labels: { app: "tairitsu", ...this.labels },
    });

    const startTimer = setTimeout(() => {
      container.remove({ force: true }).catch(() => {});
    }, CONTAINER_START_TIMEOUT_MS);

    await container.start();
    clearTimeout(startTimer);

    this.container = container;
    this.containerIdCache = shortId(container.id);
    return this.containerIdCache;
  }

  async exec(
    command: string,
    options?: { timeout?: number; workdir?: string },
  ): Promise<ExecResult> {
    await this.ensureContainer();

    const exec = await this.container!.exec({
      Cmd: ["/bin/sh", "-c", command],
      WorkingDir: options?.workdir,
      AttachStdout: true,
      AttachStderr: true,
      AttachStdin: false,
    });

    const stream = await exec.start({ hijack: true, Detach: false });
    const timeout = options?.timeout ?? DEFAULT_EXEC_TIMEOUT_MS;
    try {
      const { stdout, stderr } = await demuxExec(stream, timeout);
      const inspect = await exec.inspect();
      return { stdout, stderr, exitCode: inspect.ExitCode ?? 1 };
    } catch (err) {
      if (!(err instanceof Error)) throw err;
      const timedOut = err.message.includes("timed out");
      const outputExceeded = err.message.includes("output exceeded");
      if (!timedOut && !outputExceeded) throw err;
      const killed = await this.killExecProcesses().catch(() => false);
      if (!killed) {
        // If an exec-level kill cannot be confirmed, destroy the sandbox rather than
        // leaving an untrusted process consuming host resources after returning.
        await this.destroy();
      }
      return {
        stdout: "",
        stderr: err.message,
        exitCode: timedOut ? 124 : 1,
      };
    }
  }

  /** Docker has no exec-stop endpoint; kill every process belonging to this container except PID 1. */
  private async killExecProcesses(): Promise<boolean> {
    if (!this.container) return false;
    const top = await this.container.top({ ps_args: "-eo pid=" });
    const pids = (top.Processes as string[][]).flatMap((row: string[]) => {
      const pid = Number(row[0]?.trim());
      return Number.isSafeInteger(pid) && pid > 1 ? [pid] : [];
    });
    if (pids.length === 0) return false;
    const killer = await this.container.exec({
      Cmd: ["/bin/kill", "-KILL", ...pids.map(String)],
      AttachStdout: false,
      AttachStderr: false,
    });
    await killer.start({ Detach: true });
    return true;
  }

  async readFile(path: string): Promise<Uint8Array> {
    await this.ensureContainer();
    const tarStream = (await this.container!.getArchive({
      path: path.replace(/^\//, ""),
    })) as Readable;
    return readFileFromTar(tarStream, path);
  }

  async writeFile(path: string, content: string): Promise<void> {
    await this.ensureContainer();
    const relative = path.replace(/^\/workspace\//, "");
    const tar = createFileTar(relative, content);
    await this.container!.putArchive(tar, { path: "/workspace" });
  }

  async pathExists(path: string): Promise<boolean> {
    await this.ensureContainer();
    const result = await this.exec(`test -e ${path}`);
    return result.exitCode === 0;
  }

  async destroy(): Promise<void> {
    const c = this.container;
    this.container = null;
    this.containerIdCache = null;
    if (c) {
      try {
        await c.remove({ force: true });
      } catch {}
    }
    // Only clean up directories created by this instance's mkdtemp (attached dirs are not removed)
    if (this.ownsWorkspace && this.workspaceHostPath) {
      try {
        await rm(this.workspaceHostPath, { recursive: true, force: true });
      } catch {}
    }
  }
}

function demuxExec(
  stream: NodeJS.ReadWriteStream,
  timeout: number,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let buffer = Buffer.alloc(0);
    let outputBytes = 0;
    let settled = false;

    let timer: NodeJS.Timeout;
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stream.removeAllListeners();
      (stream as NodeJS.ReadWriteStream & { destroy?: () => void }).destroy?.();
      reject(error);
    };

    timer = setTimeout(() => {
      fail(new Error(`exec timed out after ${timeout}ms`));
    }, timeout);

    stream.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);

      while (buffer.length >= 8) {
        const type = buffer[0];
        const size = buffer.readUInt32BE(4);
        if (buffer.length < 8 + size) break;

        const payload = buffer.subarray(8, 8 + size);
        buffer = buffer.subarray(8 + size);

        outputBytes += payload.length;
        if (outputBytes > MAX_EXEC_OUTPUT_BYTES) {
          fail(
            new Error(`exec output exceeded ${MAX_EXEC_OUTPUT_BYTES} bytes`),
          );
          return;
        }

        if (type === 1) stdoutChunks.push(payload);
        else if (type === 2) stderrChunks.push(payload);
      }
    });

    stream.on("end", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        stdout: Buffer.concat(stdoutChunks).toString("utf-8"),
        stderr: Buffer.concat(stderrChunks).toString("utf-8"),
      });
    });

    stream.on("error", (err) => {
      fail(err);
    });
  });
}

function readFileFromTar(
  tarStream: Readable,
  path: string,
): Promise<Uint8Array> {
  const name = path.slice(path.lastIndexOf("/") + 1);
  return new Promise((resolve, reject) => {
    const ext = tarExtract();
    ext.on("entry", (h: { name: string }, s: Readable, next: () => void) => {
      if (h.name === name || h.name.endsWith(`/${name}`)) {
        const chunks: Buffer[] = [];
        s.on("data", (c: Buffer) => chunks.push(c));
        s.on("end", () => resolve(new Uint8Array(Buffer.concat(chunks))));
      }
      s.on("end", next);
      s.resume();
    });
    ext.on("finish", () => reject(new Error(`file not found: ${path}`)));
    ext.on("error", reject);
    tarStream.pipe(ext);
  });
}

function createFileTar(name: string, content: string): Readable {
  const p = tarPack();
  p.entry({ name }, content);
  p.finalize();
  return p;
}
