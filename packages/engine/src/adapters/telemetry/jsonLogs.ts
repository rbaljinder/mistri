/**
 * Structured NDJSON stdout log sink enabled via `MISTRI_LOG_FORMAT=json`.
 *
 * Installs a non-local `TelemetrySink` on `trace.ts`, so every `log()` call
 * emitted by HTTP, commands, jobs, workflows, and auth is written as one
 * machine-parseable JSON line correlated with `traceId` and `spanId`, while
 * local-only dev lines (`record.local`) and sensitive `detail` payloads never
 * leave the process.
 */
import { addSink, type LogLevel, type LogRecord } from './trace.js';

const LEVEL_RANK: Readonly<Record<LogLevel, number>> = Object.freeze({
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
});

function parseMinLevel(raw: string | undefined): LogLevel {
  const normalized = (raw ?? 'info').trim().toLowerCase();
  if (normalized === 'debug' || normalized === 'info' || normalized === 'warn' || normalized === 'error') {
    return normalized;
  }
  return 'info';
}

/** Whether structured JSON stdout logging is requested by the environment (`MISTRI_LOG_FORMAT=json`). */
export function jsonLogsRequested(env: Readonly<Record<string, string | undefined>>): boolean {
  return (env.MISTRI_LOG_FORMAT ?? '').trim().toLowerCase() === 'json';
}

interface JsonLogSinkOptions {
  readonly minLevel?: LogLevel;
  readonly service?: string;
  readonly version?: string;
  readonly write?: (line: string) => void;
}

/** Format one `LogRecord` as a single NDJSON line (never including `detail` or `local` fields). */
export function formatJsonLogLine(record: LogRecord, meta: { readonly service?: string; readonly version?: string } = {}): string {
  const payload: Record<string, unknown> = {
    timestamp: new Date(record.time).toISOString(),
    level: record.level,
    source: record.source,
    message: record.message,
    ...(meta.service ? { service: meta.service } : {}),
    ...(meta.version ? { version: meta.version } : {}),
    ...(record.traceId ? { traceId: record.traceId } : {}),
    ...(record.spanId ? { spanId: record.spanId } : {}),
  };
  for (const [key, value] of Object.entries(record.attributes)) {
    if (key in payload) continue;
    payload[key] = value;
  }
  return `${JSON.stringify(payload)}\n`;
}

/**
 * Attach a non-local structured NDJSON log sink to `trace.ts`.
 * Returns a detach function that removes the sink.
 */
export function installJsonLogSink(
  options: JsonLogSinkOptions = {},
  env: Readonly<Record<string, string | undefined>> = process.env,
): () => void {
  const minRank = LEVEL_RANK[options.minLevel ?? parseMinLevel(env.MISTRI_LOG_LEVEL)];
  const write = options.write ?? ((line: string) => process.stdout.write(line));
  const meta = { service: options.service, version: options.version };
  return addSink({
    local: false,
    onEnd() {
      // Spans are handled by OTLP/observer; this sink emits structured logs only.
    },
    onLog(record) {
      if (record.local) return;
      if (LEVEL_RANK[record.level] < minRank) return;
      write(formatJsonLogLine(record, meta));
    },
  });
}
