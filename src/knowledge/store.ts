import { readFileSync, statSync } from "node:fs";
import type { KnowledgeConfig } from "../config.js";

const MAX_FILE_BYTES = 64 * 1024 * 1024;
const MAX_CHUNKS = 100_000;
const MAX_CHUNK_TEXT = 20_000;
const MAX_RETURN_TEXT = 2_000;

export interface KnowledgeSearchResult {
  title: string;
  headings: string[];
  text: string;
}

interface IndexedChunk extends KnowledgeSearchResult {
  id: string;
  titleSearch: string;
  headingsSearch: string;
  textSearch: string;
  order: number;
}

/** A dependency-free, read-only JSONL knowledge base suitable for small corpora. */
export class KnowledgeBase {
  private constructor(
    readonly id: string,
    private readonly chunks: IndexedChunk[],
  ) {}

  static load(id: string, path: string): KnowledgeBase {
    const size = statSync(path).size;
    if (size > MAX_FILE_BYTES) {
      throw new Error(
        `knowledge base "${id}" exceeds ${MAX_FILE_BYTES} bytes: ${path}`,
      );
    }

    const contents = readFileSync(path, "utf8");
    const chunks: IndexedChunk[] = [];
    const ids = new Set<string>();
    for (const [lineIndex, line] of contents.split(/\r?\n/).entries()) {
      if (!line.trim()) continue;
      if (chunks.length >= MAX_CHUNKS) {
        throw new Error(`knowledge base "${id}" exceeds ${MAX_CHUNKS} chunks`);
      }

      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch (error) {
        throw new Error(
          `knowledge base "${id}" has invalid JSON at line ${lineIndex + 1}: ${errorMessage(error)}`,
        );
      }
      const chunk = parseChunk(id, value, lineIndex + 1);
      if (ids.has(chunk.id)) {
        throw new Error(
          `knowledge base "${id}" has duplicate chunk id "${chunk.id}"`,
        );
      }
      ids.add(chunk.id);
      chunks.push({
        ...chunk,
        titleSearch: normalizeForSearch(chunk.title),
        headingsSearch: normalizeForSearch(chunk.headings.join(" ")),
        textSearch: normalizeForSearch(chunk.text),
        order: chunks.length,
      });
    }

    if (chunks.length === 0) {
      throw new Error(`knowledge base "${id}" contains no chunks: ${path}`);
    }
    return new KnowledgeBase(id, chunks);
  }

  search(queries: readonly string[], limit: number): KnowledgeSearchResult[] {
    const terms = [
      ...new Set(
        queries.map(normalizeForSearch).filter((query) => query.length > 0),
      ),
    ];
    if (terms.length === 0) return [];

    return this.chunks
      .map((chunk) => scoreChunk(chunk, terms))
      .filter((candidate) => candidate.matchedTerms > 0)
      .sort(
        (left, right) =>
          right.matchedTerms - left.matchedTerms ||
          right.score - left.score ||
          left.chunk.order - right.chunk.order,
      )
      .slice(0, limit)
      .map(({ chunk }) => ({
        title: stripUrls(chunk.title),
        headings: chunk.headings.map(stripUrls).filter(Boolean),
        text:
          stripUrls(chunk.text).slice(0, MAX_RETURN_TEXT).trim() ||
          "（原资料仅包含链接，已省略）",
      }));
  }
}

export class KnowledgeRegistry {
  private readonly bases = new Map<string, KnowledgeBase>();

  constructor(
    config: KnowledgeConfig,
    selectedIds: Iterable<string> = Object.keys(config.bases),
  ) {
    for (const id of new Set(selectedIds)) {
      const base = config.bases[id];
      if (!base) continue;
      this.bases.set(id, KnowledgeBase.load(id, base.path));
    }
  }

  get(id: string): KnowledgeBase | undefined {
    return this.bases.get(id);
  }
}

function parseChunk(
  baseId: string,
  value: unknown,
  line: number,
): Pick<IndexedChunk, "id" | "title" | "headings" | "text"> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw invalidChunk(baseId, line, "must be an object");
  }
  const record = value as Record<string, unknown>;
  const id = stringField(record, "id", baseId, line);
  const title = stringField(record, "title", baseId, line);
  const text = stringField(record, "text", baseId, line);
  if (text.length > MAX_CHUNK_TEXT) {
    throw invalidChunk(
      baseId,
      line,
      `text exceeds ${MAX_CHUNK_TEXT} characters`,
    );
  }
  const headingsValue = record.headings;
  if (
    !Array.isArray(headingsValue) ||
    headingsValue.some((heading) => typeof heading !== "string")
  ) {
    throw invalidChunk(baseId, line, "headings must be an array of strings");
  }
  const headings = headingsValue
    .map((heading) => heading.trim())
    .filter(Boolean);
  return { id, title, headings, text };
}

function stringField(
  record: Record<string, unknown>,
  field: string,
  baseId: string,
  line: number,
): string {
  const value = record[field];
  if (typeof value !== "string" || !value.trim()) {
    throw invalidChunk(baseId, line, `${field} must be a non-empty string`);
  }
  return value.trim();
}

function invalidChunk(baseId: string, line: number, message: string): Error {
  return new Error(`knowledge base "${baseId}" line ${line}: ${message}`);
}

function scoreChunk(
  chunk: IndexedChunk,
  terms: readonly string[],
): {
  chunk: IndexedChunk;
  matchedTerms: number;
  score: number;
} {
  let matchedTerms = 0;
  let score = 0;
  for (const term of terms) {
    const titleHits = countOccurrences(chunk.titleSearch, term);
    const headingHits = countOccurrences(chunk.headingsSearch, term);
    const textHits = countOccurrences(chunk.textSearch, term);
    const exactScore = titleHits * 120 + headingHits * 60 + textHits * 8;
    if (exactScore <= 0) continue;
    matchedTerms += 1;
    score += exactScore;
  }
  return { chunk, matchedTerms, score };
}

function normalizeForSearch(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let offset = 0;
  while ((offset = haystack.indexOf(needle, offset)) >= 0) {
    count += 1;
    offset += Math.max(needle.length, 1);
  }
  return count;
}

/** Remove link targets defensively so the model cannot follow or re-crawl them. */
export function stripUrls(value: string): string {
  return value
    .replace(/\[([^\]]+)]\((?:https?:\/\/|www\.)[^)]+\)/gi, "$1")
    .replace(/<(?:https?:\/\/|www\.)[^>]+>/gi, "")
    .replace(/(?:https?:\/\/|www\.)[^\s<>()\[\]{}]+/gi, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
