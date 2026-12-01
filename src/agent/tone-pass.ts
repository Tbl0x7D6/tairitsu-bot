import { streamText, type LanguageModel } from "ai";
import type { Obs } from "../obs/index.js";
import type { ToneConfig } from "../config.js";

/** Minimal dependency surface of fraq Session.reply (decoupled for testability). */
export interface ReplySession {
  reply(
    text: string,
    opts?: { withQuote?: boolean; withMention?: boolean },
  ): Promise<unknown>;
}

export interface TonePassResult {
  /** Whether the model completed and every content segment was delivered. */
  ok: boolean;
  /** Full polished text (segments joined back with separator). */
  text: string;
  /** Actually-sent segments (after maxSegments cap + merge). */
  segments: string[];
  /** Number of segments successfully sent. */
  sent: number;
  /** Successful content sends with their protocol sequence numbers. */
  deliveries: { text: string; messageSeq: number }[];
  /** Whether generation or delivery degraded. */
  degraded: boolean;
  usage?: { inputTokens: number; outputTokens: number };
  durationMs: number;
}

/** DeepSeek non-thinking providerOptions: tone pass forces non-thinking mode (fast, stable, no fact drift). */
function nonThinkingProviderOptions() {
  return {
    deepseek: { thinking: { type: "disabled" as const } },
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Split a streaming text by separator into segments (async generator).
 * Natural backpressure: the consumer awaiting send pauses pulling, while model output
 * is buffered by SDK/HTTP — zero-cost pipelining.
 *
 * Each raw chunk is passed through onChunk for observability; when a complete separator
 * is encountered, yield one segment. Residual text at stream end is yielded as the final segment.
 */
export async function* segmentStream(
  textStream: AsyncIterable<string>,
  separator: string,
  onChunk: (delta: string) => void,
): AsyncGenerator<string> {
  let buffer = "";
  for await (const chunk of textStream) {
    buffer += chunk;
    onChunk(chunk);
    let idx: number;
    while ((idx = buffer.indexOf(separator)) !== -1) {
      const seg = buffer.slice(0, idx);
      buffer = buffer.slice(idx + separator.length);
      const trimmed = seg.trim();
      if (trimmed) yield trimmed;
    }
  }
  const tail = buffer.trim();
  if (tail) yield tail;
}

/**
 * Run one tone pass: stream-output and send segments concurrently.
 *
 * Streaming + async usage:
 * - Use streamText to get textStream; the first segment is sent as soon as the model
 *   outputs the separator (low latency).
 * - Segments are split via async generator; for-await backpressure naturally throttles
 *   "pull from model" when "send to QQ" is slow.
 * - Enforce minSegmentGapMs between segments to avoid protocol/QQ rate limits.
 * - maxSegments cap: first (maxSegments-1) sent immediately; remainder merged into last.
 *
 * Fault tolerance: any failure in tone pass falls back to "raw draft single send" —
 * never let polishing break the reply capability.
 */
export async function runTonePassAndSend(o: {
  model: LanguageModel;
  draft: string;
  system: string;
  config: ToneConfig;
  session: ReplySession;
  obs: Obs;
  runId: string;
  /** Whether the first segment quotes the trigger message. */
  quote: boolean;
}): Promise<TonePassResult> {
  const started = Date.now();
  const { config, obs, runId } = o;

  obs.emit({
    type: "tone.start",
    runId,
    model: (o.model as { modelId?: string }).modelId ?? "tone",
    draft: o.draft,
    temperature: config.temperature,
  });

  const result = streamText({
    model: o.model,
    system: o.system,
    prompt: o.draft,
    temperature: config.temperature,
    maxOutputTokens: config.maxOutputTokens,
    providerOptions: nonThinkingProviderOptions(),
  });

  const segments: string[] = []; // all split segments (including those not eagerly sent)
  const sentTexts: string[] = []; // actually successfully sent
  const deliveries: { text: string; messageSeq: number }[] = [];
  let fullText = "";
  let eagerSent = 0; // eagerly-sent count
  let sendFailed = false;
  let errored = false;

  // First actually-sent message quotes the trigger message (when quoteFirstOnly).
  const quoteFor = (isFirst: boolean) =>
    o.quote && (!config.quoteFirstOnly || isFirst);

  const sendOne = async (text: string, isFirst: boolean, index: number) => {
    if (!isFirst) await sleep(config.minSegmentGapMs);
    const sendStart = Date.now();
    try {
      const result = await o.session.reply(text, {
        withQuote: quoteFor(isFirst),
      });
      sentTexts.push(text);
      const messageSeq = Number(
        (result as { messageSeq?: number } | undefined)?.messageSeq,
      );
      if (Number.isSafeInteger(messageSeq) && messageSeq > 0)
        deliveries.push({ text, messageSeq });
      obs.emit({
        type: "reply.send",
        runId,
        index,
        text,
        ok: true,
        durationMs: Date.now() - sendStart,
      });
      return true;
    } catch {
      sendFailed = true;
      obs.emit({
        type: "reply.send",
        runId,
        index,
        text,
        ok: false,
        durationMs: Date.now() - sendStart,
      });
      return false;
    }
  };

  try {
    const gen = segmentStream(result.textStream, config.separator, (delta) => {
      fullText += delta;
      obs.emit({ type: "tone.delta", runId, delta });
    });

    for await (const seg of gen) {
      segments.push(seg);
      if (sendFailed) continue; // already failed: only collect, don't send (avoid compounding rate limits)
      // First (maxSegments-1) segments sent immediately; remainder merged into final segment.
      if (eagerSent >= config.maxSegments - 1) continue;
      const ok = await sendOne(seg, eagerSent === 0, eagerSent);
      if (ok) eagerSent += 1;
    }

    // Tail: segments not sent immediately (maxSegments triggered, or single segment when maxSegments==1) merged into last.
    const tailSegs = segments.slice(eagerSent);
    if (tailSegs.length > 0 && !sendFailed) {
      await sendOne(
        tailSegs.join(config.separator),
        eagerSent === 0,
        eagerSent,
      );
    }

    errored = false;
  } catch {
    errored = true;
  }

  // Model/stream error and nothing was sent → fallback: send raw draft as single message.
  if (errored && sentTexts.length === 0) {
    await sendOne(o.draft, true, 0);
  }

  const usage = await Promise.resolve(result.usage).catch(() => undefined);

  const res: TonePassResult = {
    ok: !errored && !sendFailed,
    text: fullText.trim() || o.draft,
    segments:
      sentTexts.length > 0 ? sentTexts : segments.length ? segments : [o.draft],
    sent: sentTexts.length,
    deliveries,
    degraded: errored || sendFailed,
    usage: usage
      ? {
          inputTokens: usage.inputTokens ?? 0,
          outputTokens: usage.outputTokens ?? 0,
        }
      : undefined,
    durationMs: Date.now() - started,
  };
  obs.emit({
    type: "tone.finish",
    runId,
    ok: res.ok,
    text: res.text,
    segments: res.segments,
    sent: res.sent,
    degraded: res.degraded,
    usage: res.usage,
    durationMs: res.durationMs,
  });
  return res;
}

/**
 * Forward-mode tone pass (group chat long texts, avoid flooding).
 *
 * Differences from runTonePassAndSend:
 * - Doesn't send while streaming; collects all segments first (forward must be a single package);
 * - Doesn't apply maxSegments tail merge (each segment is its own sub-message inside forward);
 * - Optionally sends a reply+@ notification (notify, no body) at start to alert users to the card;
 * - Finally emits all segments via forwardSend callback (caller constructs seg.forward + send_group_message).
 *
 * forwardSend returning false means send failure → caller falls back to segmented send. This function only runs the model + collects.
 */
export async function runTonePassAndForward(o: {
  model: LanguageModel;
  draft: string;
  system: string;
  config: ToneConfig;
  obs: Obs;
  runId: string;
  /**
   * Send a reply+@ notification (quoting trigger message + @ user, no body) to alert users
   * to the forward card. Returns success; failure doesn't block subsequent forward. No-op if not provided.
   */
  notify?: () => Promise<boolean>;
  /** Send all segments packed as forward. Returns success. */
  forwardSend: (segments: string[], fullText: string) => Promise<boolean>;
}): Promise<TonePassResult> {
  const started = Date.now();
  const { config, obs, runId } = o;

  obs.emit({
    type: "tone.start",
    runId,
    model: (o.model as { modelId?: string }).modelId ?? "tone",
    draft: o.draft,
    temperature: config.temperature,
  });

  const result = streamText({
    model: o.model,
    system: o.system,
    prompt: o.draft,
    temperature: config.temperature,
    maxOutputTokens: config.maxOutputTokens,
    providerOptions: nonThinkingProviderOptions(),
  });

  // Send reply+@ notification immediately at start (no body, just to alert about forward card); failure doesn't block.
  let notifyOk = false;
  if (o.notify) {
    try {
      notifyOk = await o.notify();
    } catch {
      notifyOk = false;
    }
  }

  const segments: string[] = []; // all segments (forward packs everything)
  let fullText = "";
  let errored = false;
  let forwarded = false;

  try {
    const gen = segmentStream(result.textStream, config.separator, (delta) => {
      fullText += delta;
      obs.emit({ type: "tone.delta", runId, delta });
    });
    for await (const seg of gen) segments.push(seg);
  } catch {
    errored = true;
  }

  // Pack all segments as forward.
  if (!errored && segments.length > 0) {
    try {
      forwarded = await o.forwardSend(segments, fullText.trim());
    } catch {
      forwarded = false;
    }
  }

  const usage = await Promise.resolve(result.usage).catch(() => undefined);

  const res: TonePassResult = {
    // ok = model completed AND forward send succeeded (notify ping doesn't count, it has no content); otherwise caller falls back to raw send.
    ok: !errored && forwarded,
    text: fullText.trim() || o.draft,
    segments: segments.length > 0 ? segments : [o.draft],
    sent: (notifyOk ? 1 : 0) + (forwarded ? 1 : 0),
    deliveries: [],
    // Model failure or forward failure both count as degraded (caller falls back to segmented send); model-OK but forward-failed isn't flagged here
    degraded: errored,
    usage: usage
      ? {
          inputTokens: usage.inputTokens ?? 0,
          outputTokens: usage.outputTokens ?? 0,
        }
      : undefined,
    durationMs: Date.now() - started,
  };
  obs.emit({
    type: "tone.finish",
    runId,
    ok: res.ok,
    text: res.text,
    segments: res.segments,
    sent: res.sent,
    degraded: res.degraded,
    usage: res.usage,
    durationMs: res.durationMs,
  });
  return res;
}
