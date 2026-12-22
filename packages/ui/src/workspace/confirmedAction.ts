/** Server-confirmed async action helper with synchronous duplicate-submit suppression and structured error classification. */
import { useCallback, useRef, useState } from 'react';

export type ConfirmedActionErrorKind = 'validation' | 'permission' | 'conflict' | 'network' | 'unknown';

export type ConfirmedActionStatus = 'idle' | 'pending' | 'confirmed' | 'error';

export interface ConfirmedActionError {
  readonly kind: ConfirmedActionErrorKind;
  readonly message: string;
  readonly status?: number;
  readonly code?: string;
  readonly retryable: boolean;
  readonly recoverable: boolean;
  readonly cause?: unknown;
}

export type ConfirmedActionOutcome<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly skipped: true }
  | { readonly ok: false; readonly skipped?: false; readonly error: ConfirmedActionError };

export interface ConfirmedActionMessages {
  readonly pending: string;
  readonly confirmed: string;
  readonly validation: string;
  readonly permission: string;
  readonly conflict: string;
  readonly network: string;
  readonly unknown: string;
}

export interface UseConfirmedActionOptions<TInput = void, TResult = void> {
  /** Async host command (e.g. conditional POST/PATCH carrying an expected revision). */
  readonly run: (input: TInput) => Promise<TResult>;
  /** Invoked after `run` resolves so the host can refresh confirmed server state before finishing. */
  readonly onConfirmed?: (result: TResult, input: TInput) => Promise<void> | void;
  /** Invoked specifically when an error classifies as a stale-revision / precondition `'conflict'`. */
  readonly onConflict?: (error: ConfirmedActionError, input: TInput) => void;
  /** Invoked on every classified error (validation, permission, conflict, network, or unknown). */
  readonly onError?: (error: ConfirmedActionError, input: TInput) => void;
  /** Optional host-specific classifier overriding `classifyActionError`. */
  readonly classifyError?: (error: unknown) => ConfirmedActionError | undefined;
  /** Optional localized live-region and fallback error messages. */
  readonly messages?: Partial<ConfirmedActionMessages>;
}

export interface ConfirmedActionHandle<TInput = void, TResult = void> {
  readonly run: (input: TInput) => Promise<ConfirmedActionOutcome<TResult>>;
  readonly pending: boolean;
  readonly status: ConfirmedActionStatus;
  readonly error: ConfirmedActionError | null;
  readonly announcement: string;
  readonly reset: () => void;
}

const DEFAULT_MESSAGES: ConfirmedActionMessages = {
  pending: 'Saving changes…',
  confirmed: 'Changes saved.',
  validation: 'Check the entered fields and try again.',
  permission: 'You do not have permission to perform this action.',
  conflict: 'This item changed since you loaded it. Review the latest state before trying again.',
  network: 'Could not reach the server. Check your connection and try again.',
  unknown: 'The action could not be completed.',
};

function readStatus(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const candidate = error as { status?: unknown; statusCode?: unknown; response?: { status?: unknown } };
  const raw = candidate.status ?? candidate.statusCode ?? candidate.response?.status;
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : undefined;
}

function readCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const candidate = error as { code?: unknown; errorCode?: unknown };
  const raw = candidate.code ?? candidate.errorCode;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
}

function readMessage(error: unknown): string | undefined {
  if (typeof error === 'string' && error.trim()) return error.trim();
  if (!error || typeof error !== 'object') return undefined;
  const candidate = error as { message?: unknown; error?: unknown; statusText?: unknown };
  if (typeof candidate.message === 'string' && candidate.message.trim()) return candidate.message.trim();
  if (typeof candidate.error === 'string' && candidate.error.trim()) return candidate.error.trim();
  if (typeof candidate.statusText === 'string' && candidate.statusText.trim()) return candidate.statusText.trim();
  return undefined;
}

function classifyKind(error: unknown, status?: number, code?: string, message?: string): ConfirmedActionErrorKind {
  if (status === 400 || status === 422) return 'validation';
  if (status === 401 || status === 403) return 'permission';
  if (status === 409 || status === 412) return 'conflict';
  if (status !== undefined && (status === 408 || status === 429 || status >= 500)) return 'network';

  if (code) {
    if (/conflict|stale|revision|precondition|version_mismatch|etag/i.test(code)) return 'conflict';
    if (/forbidden|unauthorized|permission|denied|revoked/i.test(code)) return 'permission';
    if (/validat|invalid|required|bad_request/i.test(code)) return 'validation';
    if (/network|offline|timeout|unavailable|abort/i.test(code)) return 'network';
  }

  if (error instanceof TypeError && message && /fetch|network|load failed/i.test(message)) {
    return 'network';
  }
  if (error instanceof DOMException && error.name === 'AbortError') {
    return 'network';
  }
  return 'unknown';
}

/** Classify an unknown failure into validation, permission, conflict, network, or unknown. */
export function classifyActionError(error: unknown, messages: Partial<ConfirmedActionMessages> = {}): ConfirmedActionError {
  const merged = { ...DEFAULT_MESSAGES, ...messages };
  const status = readStatus(error);
  const code = readCode(error);
  const rawMessage = readMessage(error);
  const kind = classifyKind(error, status, code, rawMessage);
  const message = rawMessage ?? merged[kind];
  const retryable = kind === 'conflict' || kind === 'network';
  const recoverable = kind === 'validation' || kind === 'conflict' || kind === 'network';

  return {
    kind,
    message,
    ...(status !== undefined ? { status } : {}),
    ...(code !== undefined ? { code } : {}),
    retryable,
    recoverable,
    cause: error,
  };
}

/**
 * Standardize server-confirmed mutations with synchronous duplicate-submit suppression,
 * structured error classification, and accessible live-region announcements.
 * Never clears caller form state on recoverable failures.
 */
export function useConfirmedAction<TInput = void, TResult = void>(
  options: UseConfirmedActionOptions<TInput, TResult>,
): ConfirmedActionHandle<TInput, TResult> {
  const optionsRef = useRef(options);
  optionsRef.current = options;

  /* The run that is out, by an identity of its own. */
  const outRef = useRef<object | null>(null);
  const [status, setStatus] = useState<ConfirmedActionStatus>('idle');
  const [error, setError] = useState<ConfirmedActionError | null>(null);
  const [announcement, setAnnouncement] = useState('');

  const reset = useCallback(() => {
    // The run that is out is let go of: its answer is no longer this page's to draw, and holds no later run back.
    outRef.current = null;
    setStatus('idle');
    setError(null);
    setAnnouncement('');
  }, []);

  const run = useCallback(async (input: TInput): Promise<ConfirmedActionOutcome<TResult>> => {
    if (outRef.current) return { ok: false, skipped: true };
    const mine = {};
    outRef.current = mine;
    /* Whether the page is still about this run, never whether it is there: one kept hidden (`<Activity>`) is asked
       again once it is shown, and a run whose end was dropped meanwhile stood as pending for good. */
    const ended = () => {
      if (outRef.current !== mine) return false;
      outRef.current = null;
      return true;
    };

    const current = optionsRef.current;
    const messages = { ...DEFAULT_MESSAGES, ...current.messages };
    setStatus('pending');
    setError(null);
    setAnnouncement(messages.pending);

    try {
      const value = await current.run(input);
      await current.onConfirmed?.(value, input);
      if (ended()) {
        setStatus('confirmed');
        setError(null);
        setAnnouncement(messages.confirmed);
      }
      return { ok: true, value };
    } catch (caught) {
      const classified = current.classifyError?.(caught) ?? classifyActionError(caught, messages);
      if (ended()) {
        setStatus('error');
        setError(classified);
        setAnnouncement(classified.message);
      }
      if (classified.kind === 'conflict') current.onConflict?.(classified, input);
      current.onError?.(classified, input);
      return { ok: false, error: classified };
    }
  }, []);

  return {
    run,
    pending: status === 'pending',
    status,
    error,
    announcement,
    reset,
  };
}
