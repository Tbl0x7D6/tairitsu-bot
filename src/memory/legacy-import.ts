import { cp, mkdir, readdir, readFile, stat } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type {
  ConversationObservation,
  GroupReflection,
  MemoryObservation,
  MemoryReflection,
  ReflectionScope,
} from "./types.js";
import type { MemoryStore, MemoryTableCounts } from "./store.js";

const fact = z.object({ text: z.string(), ts: z.number() });
const observationSchema = z.object({
  runId: z.string(),
  peerId: z.number(),
  seq: z.number(),
  senderId: z.number(),
  senderName: z.string(),
  scene: z.enum(["group", "friend"]),
  ts: z.number(),
  summary: z.string(),
  reflected: z.boolean(),
  transcript: z.array(z.unknown()),
});
const conversationSchema = z.object({
  peerId: z.number(),
  endSeq: z.number(),
  startSeq: z.number(),
  ts: z.number(),
  summary: z.string(),
  reflected: z.boolean(),
  messages: z.array(
    z.object({
      senderId: z.number(),
      senderName: z.string(),
      content: z.string(),
      seq: z.number(),
      ts: z.number(),
    }),
  ),
});
const personReflectionSchema = z.object({
  senderId: z.number(),
  updatedAt: z.number(),
  facts: z.array(fact),
  basedOn: z.array(z.string()),
  version: z.number(),
});
const groupReflectionSchema = z.object({
  peerId: z.number(),
  updatedAt: z.number(),
  facts: z.array(fact),
  basedOn: z.array(z.string()),
  version: z.number(),
});

export interface LegacyImportReport {
  sourceDir: string;
  backupDir?: string;
  skipped: boolean;
  databaseBefore: MemoryTableCounts;
  imported: MemoryTableCounts;
  databaseAfter: MemoryTableCounts;
  errors: string[];
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function jsonFiles(root: string): Promise<string[]> {
  if (!(await exists(root))) return [];
  const files: string[] = [];
  const walk = async (dir: string) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile() && entry.name.endsWith(".json")) files.push(path);
    }
  };
  await walk(root);
  return files.sort();
}

async function parseFile<T>(
  path: string,
  schema: z.ZodType<T>,
  sourceDir: string,
  errors: string[],
): Promise<T | undefined> {
  try {
    const parsed = JSON.parse(await readFile(path, "utf8"));
    return schema.parse(parsed);
  } catch (error) {
    errors.push(
      `${relative(sourceDir, path)}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return undefined;
  }
}

function reflectionLocation(key: string): {
  scope: ReflectionScope;
  peerId?: number;
} {
  const separator = key.indexOf("_");
  if (separator < 1) return { scope: "global" };
  const peerId = Number(key.slice(0, separator));
  if (!Number.isFinite(peerId))
    throw new Error(`invalid per-session reflection key: ${key}`);
  return { scope: "per_session", peerId };
}

function emptyCounts(): MemoryTableCounts {
  return {
    observations: 0,
    conversations: 0,
    personReflections: 0,
    groupReflections: 0,
  };
}

/**
 * Import the legacy JSON tree once. The source is copied before any parse/write, every bad file is
 * reported, and upserts plus stable keys make retries idempotent. Legacy files are never deleted.
 */
export async function importLegacyMemory(options: {
  sourceDir: string;
  store: MemoryStore;
  backupRoot?: string;
}): Promise<LegacyImportReport> {
  const sourceDir = resolve(options.sourceDir);
  const databaseBefore = await options.store.counts();
  const emptyReport = (): LegacyImportReport => ({
    sourceDir,
    skipped: true,
    databaseBefore,
    imported: emptyCounts(),
    databaseAfter: databaseBefore,
    errors: [],
  });

  if (!(await exists(sourceDir))) return emptyReport();
  if (await options.store.hasCompletedLegacyImport(sourceDir))
    return emptyReport();

  const allFiles = await jsonFiles(sourceDir);
  if (allFiles.length === 0) return emptyReport();

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupRoot =
    options.backupRoot ??
    join(dirname(sourceDir), `${basename(sourceDir)}-backups`);
  const backupDir = join(backupRoot, `${stamp}-${randomUUID().slice(0, 8)}`);
  await mkdir(backupRoot, { recursive: true });
  await cp(sourceDir, backupDir, { recursive: true, errorOnExist: true });

  const imported = emptyCounts();
  const errors: string[] = [];

  for (const path of await jsonFiles(join(sourceDir, "observations"))) {
    const observation = await parseFile(
      path,
      observationSchema,
      sourceDir,
      errors,
    );
    if (!observation) continue;
    await options.store.writeObservation(observation as MemoryObservation);
    const saved = await options.store.readFull(
      observation.peerId,
      observation.seq,
    );
    if (
      !saved ||
      saved.ts !== observation.ts ||
      saved.reflected !== observation.reflected ||
      JSON.stringify(saved.transcript) !==
        JSON.stringify(observation.transcript)
    ) {
      errors.push(`${relative(sourceDir, path)}: verification failed`);
      continue;
    }
    imported.observations += 1;
  }

  for (const path of await jsonFiles(join(sourceDir, "conversations"))) {
    const conversation = await parseFile(
      path,
      conversationSchema,
      sourceDir,
      errors,
    );
    if (!conversation) continue;
    await options.store.writeConversation(
      conversation as ConversationObservation,
    );
    const saved = await options.store.readConversation(
      conversation.peerId,
      conversation.endSeq,
    );
    if (
      !saved ||
      saved.ts !== conversation.ts ||
      saved.reflected !== conversation.reflected ||
      JSON.stringify(saved.messages) !== JSON.stringify(conversation.messages)
    ) {
      errors.push(`${relative(sourceDir, path)}: verification failed`);
      continue;
    }
    imported.conversations += 1;
  }

  for (const path of await jsonFiles(join(sourceDir, "reflections"))) {
    const reflection = await parseFile(
      path,
      personReflectionSchema,
      sourceDir,
      errors,
    );
    if (!reflection) continue;
    const key = basename(path, ".json");
    let location;
    try {
      location = reflectionLocation(key);
    } catch (error) {
      errors.push(
        `${relative(sourceDir, path)}: ${error instanceof Error ? error.message : String(error)}`,
      );
      continue;
    }
    await options.store.writeReflection(
      reflection as MemoryReflection,
      location.peerId,
      location.scope,
    );
    const saved = await options.store.readReflectionByKey(key);
    if (
      !saved ||
      saved.updatedAt !== reflection.updatedAt ||
      JSON.stringify(saved.facts) !== JSON.stringify(reflection.facts)
    ) {
      errors.push(`${relative(sourceDir, path)}: verification failed`);
      continue;
    }
    imported.personReflections += 1;
  }

  for (const path of await jsonFiles(join(sourceDir, "groups"))) {
    const reflection = await parseFile(
      path,
      groupReflectionSchema,
      sourceDir,
      errors,
    );
    if (!reflection) continue;
    await options.store.writeGroupReflection(reflection as GroupReflection);
    const saved = await options.store.readGroupReflection(reflection.peerId);
    if (
      !saved ||
      saved.updatedAt !== reflection.updatedAt ||
      JSON.stringify(saved.facts) !== JSON.stringify(reflection.facts)
    ) {
      errors.push(`${relative(sourceDir, path)}: verification failed`);
      continue;
    }
    imported.groupReflections += 1;
  }

  const databaseAfter = await options.store.counts();
  await options.store.recordLegacyImport(
    sourceDir,
    backupDir,
    databaseAfter,
    errors,
  );
  return {
    sourceDir,
    backupDir,
    skipped: false,
    databaseBefore,
    imported,
    databaseAfter,
    errors,
  };
}

/** Restore helper for an operator-controlled rollback. Refuses to overwrite an existing target. */
export async function restoreLegacyBackup(
  backupDir: string,
  targetDir: string,
): Promise<void> {
  if (await exists(targetDir))
    throw new Error(`rollback target already exists: ${targetDir}`);
  await mkdir(dirname(targetDir), { recursive: true });
  await cp(backupDir, targetDir, { recursive: true, errorOnExist: true });
}
