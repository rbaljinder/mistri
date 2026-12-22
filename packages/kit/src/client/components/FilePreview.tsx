/**
 * One attached file, looked at without leaving the record: a picture as the
 * lightbox draws a photo, a PDF in the browser's own viewer, and text as
 * text, on the lightbox's deep ground with the file's name, a Download and
 * Close in its bar.
 *
 * The file route answers everything but a picture as a download, sandboxed
 * and never sniffed, and that stays so: a stored type is only the
 * uploader's claim. So a PDF or a text file is read here as bytes and shown
 * only when the bytes are what the viewer expects — a PDF must begin
 * `%PDF-`, text must hold no NUL — and handed to the viewer as a Blob of
 * that one type, made by this page. Nothing the file says can make it HTML.
 */
import { useEffect, useRef, useState, type RefObject } from 'react';
import './FilePreview.css';
import { Modal, type ModalHandle } from '@mistriwork/ui/Modal.js';
import { Empty, Problem } from './Notes.js';
import { toast } from '../core.js';
import { formatBytes } from '../locale.js';
import { served } from '../addressMount.js';
import { addHostListener } from '../shellHost.js';
import { fetchServer } from '../transport.js';
import type { PreviewFile } from './filePreviewModel.js';
import { say } from '../copy/record/components/FilePreview.js';

/** Past this, a recording or a PDF is a download: its bytes are read whole before they are shown. */
const MEDIA_PREVIEW_BYTES = 64 * 1024 * 1024;

/** Past this, a text file shows its beginning and says so: the rest is a download. */
const TEXT_PREVIEW_BYTES = 256 * 1024;

type Loaded =
  | { state: 'loading' }
  | { state: 'pdf'; url: string }
  | { state: 'text'; text: string; cut: boolean }
  | { state: 'media'; url: string }
  | { state: 'refused'; why: string }
  | { state: 'failed'; why: string };

const startsPdf = (bytes: Uint8Array) => bytes.length >= 5 && String.fromCharCode(...bytes.subarray(0, 5)) === '%PDF-';

const ascii = (bytes: Uint8Array, at: number, length: number) => String.fromCharCode(...bytes.subarray(at, at + length));

/**
 * The type a recording's bytes say it is, from their signature — never from its name or its stored type, which are
 * only the uploader's claim — or undefined where they are not a recording a browser plays.
 */
export function mediaType(bytes: Uint8Array, kind: 'video' | 'audio'): string | undefined {
  if (bytes.length < 12) return undefined;
  if (ascii(bytes, 4, 4) === 'ftyp') return kind === 'video' ? 'video/mp4' : 'audio/mp4';
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) return `${kind}/webm`;
  if (ascii(bytes, 0, 4) === 'OggS') return `${kind}/ogg`;
  if (kind === 'audio') {
    if (ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WAVE') return 'audio/wav';
    if (ascii(bytes, 0, 4) === 'fLaC') return 'audio/flac';
    if (ascii(bytes, 0, 3) === 'ID3' || (bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0)) return 'audio/mpeg';
  }
  return undefined;
}

/**
 * The body's bytes up to `limit`, counted as they arrive: a header can be absent or wrong, so the cap is on what is
 * actually consumed. Past the limit the reader is cancelled, which stops the transfer, and `over` says there was more.
 * With `keepPrefix` the first `limit` bytes are returned (a text's display prefix); without it, a body over the limit
 * is refused and nothing is kept.
 */
async function readBounded(
  res: Response,
  limit: number,
  keepPrefix: boolean,
  signal: AbortSignal,
): Promise<{ bytes: Uint8Array<ArrayBuffer>; over: boolean }> {
  if (!res.body) {
    const whole = new Uint8Array(await res.arrayBuffer());
    return whole.length > limit
      ? { bytes: keepPrefix ? whole.subarray(0, limit) : new Uint8Array(0), over: true }
      : { bytes: whole, over: false };
  }
  const reader = res.body.getReader();
  /* A closed preview stops the transfer even while a read is waiting on the next chunk. */
  const stop = () => void reader.cancel().catch(() => undefined);
  signal.addEventListener('abort', stop, { once: true });
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let total = 0;
  let over = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const room = limit - total;
      if (value.length > room) {
        over = true;
        if (keepPrefix && room > 0) chunks.push(value.subarray(0, room));
        break;
      }
      chunks.push(value);
      total += value.length;
    }
  } finally {
    signal.removeEventListener('abort', stop);
    /* Leaving early (over the cap, a close, an error) releases the connection instead of draining it. */
    if (over) await reader.cancel().catch(() => undefined);
    else reader.releaseLock();
  }
  if (over && !keepPrefix) return { bytes: new Uint8Array(0), over };
  const bytes = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of chunks) {
    bytes.set(c, at);
    at += c.length;
  }
  return { bytes, over };
}

async function load(file: PreviewFile, signal: AbortSignal): Promise<Loaded> {
  const prefix = served('');
  const res = file.href.startsWith('blob:')
    ? await fetch(file.href, { signal })
    : await fetchServer(prefix && file.href.startsWith(`${prefix}/`) ? file.href.slice(prefix.length) : file.href, {
        credentials: 'same-origin',
        signal,
      });
  if (!res.ok) return { state: 'failed', why: res.status === 404 ? say('thisFileIsNoLonger') : say('thisFileCouldNotBeRead') };
  const sized = file.kind === 'video' || file.kind === 'audio' || file.kind === 'pdf';
  const refuse = () =>
    ({
      state: 'refused',
      why: say(file.kind === 'pdf' ? 'tooLargeToShow' : 'tooLargeToPlay', { size: formatBytes(MEDIA_PREVIEW_BYTES) }),
    }) as const;
  /* A declared size over the cap is refused before a byte is read; the count below is what holds when it is absent or wrong. */
  if (sized && Number(res.headers.get('content-length')) > MEDIA_PREVIEW_BYTES) {
    void res.body?.cancel().catch(() => undefined);
    return refuse();
  }
  const { bytes, over } = await readBounded(res, sized ? MEDIA_PREVIEW_BYTES : TEXT_PREVIEW_BYTES, !sized, signal);
  if (sized && over) return refuse();
  if (file.kind === 'video' || file.kind === 'audio') {
    const type = mediaType(bytes, file.kind);
    if (!type) return { state: 'refused', why: say('thisFileIsNotPlayable') };
    return { state: 'media', url: URL.createObjectURL(new Blob([bytes], { type })) };
  }
  if (file.kind === 'pdf') {
    if (!startsPdf(bytes)) return { state: 'refused', why: say('thisFileIsNamed') };
    return { state: 'pdf', url: URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' })) };
  }
  if (bytes.includes(0)) return { state: 'refused', why: say('thisFileIsNotText') };
  /* A cut can split a multi-byte character; the decoder shows it as one replacement mark, not a failure. */
  return { state: 'text', text: new TextDecoder('utf-8').decode(bytes), cut: over };
}

function formatStructuredText(name: string, text: string): { formatted: string; csvRows?: string[][] } {
  const lower = name.toLowerCase();
  if (lower.endsWith('.json')) {
    try {
      return { formatted: JSON.stringify(JSON.parse(text), null, 2) };
    } catch {
      return { formatted: text };
    }
  }
  if (lower.endsWith('.csv')) {
    const lines = text
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0)
      .slice(0, 200);
    if (lines.length >= 2) {
      return {
        formatted: text,
        csvRows: lines.map((line) => line.split(',').map((cell) => cell.trim().replace(/^"|"$/g, ''))),
      };
    }
  }
  return { formatted: text };
}

export function FilePreview({
  file,
  files,
  onSelectFile,
  onClose,
  finalFocus,
}: {
  file: PreviewFile;
  /** Optional sibling files enabling prev/next gallery stepping (`ArrowLeft` / `ArrowRight`). */
  files?: readonly PreviewFile[];
  /** Called when stepping to another file in `files`. */
  onSelectFile?: (next: PreviewFile) => void;
  onClose: () => void;
  finalFocus?: RefObject<HTMLElement | null>;
}) {
  const modal = useRef<ModalHandle>(null);
  const closer = useRef<HTMLButtonElement>(null);
  const [loaded, setLoaded] = useState<Loaded>({ state: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const [zoom, setZoom] = useState(1);
  const [rotation, setRotation] = useState(0);
  const [copied, setCopied] = useState(false);

  const gallery = files && files.length > 1 ? files : null;
  const currentIndex = gallery ? gallery.findIndex((f) => f.href === file.href && f.name === file.name) : -1;
  const canStep = Boolean(gallery && currentIndex >= 0 && onSelectFile);

  const stepFile = (delta: -1 | 1) => {
    if (!gallery || currentIndex < 0 || !onSelectFile) return;
    const nextIdx = (currentIndex + delta + gallery.length) % gallery.length;
    onSelectFile(gallery[nextIdx]!);
  };

  useEffect(() => {
    setZoom(1);
    setRotation(0);
    setCopied(false);
  }, [file.href, file.name]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      if (canStep && event.key === 'ArrowLeft') {
        event.preventDefault();
        stepFile(-1);
      } else if (canStep && event.key === 'ArrowRight') {
        event.preventDefault();
        stepFile(1);
      } else if (file.kind === 'image' && (event.key === '+' || event.key === '=')) {
        event.preventDefault();
        setZoom((z) => Math.min(4, Math.round((z + 0.25) * 100) / 100));
      } else if (file.kind === 'image' && event.key === '-') {
        event.preventDefault();
        setZoom((z) => Math.max(0.5, Math.round((z - 0.25) * 100) / 100));
      } else if (file.kind === 'image' && event.key === '0') {
        event.preventDefault();
        setZoom(1);
        setRotation(0);
      } else if (file.kind === 'image' && event.key.toLowerCase() === 'r') {
        event.preventDefault();
        setRotation((deg) => (deg + 90) % 360);
      }
    };
    return addHostListener(window, 'keydown', onKey as unknown as EventListener);
  }, [canStep, currentIndex, gallery, onSelectFile, file.kind]);

  useEffect(() => {
    if (file.kind === 'image') return;
    const abort = new AbortController();
    let made: string | undefined;
    setLoaded({ state: 'loading' });
    load(file, abort.signal).then(
      (result) => {
        if (result.state === 'pdf' || result.state === 'media') made = result.url;
        if (abort.signal.aborted) {
          if (made) URL.revokeObjectURL(made);
          return;
        }
        setLoaded(result);
      },
      (error) => {
        if (!abort.signal.aborted) setLoaded({ state: 'failed', why: (error as Error).message || say('thisFileCouldNotBeRead') });
      },
    );
    /* The object URL holds the bytes until it is revoked: a closed preview lets them go. */
    return () => {
      abort.abort();
      if (made) URL.revokeObjectURL(made);
    };
  }, [file.href, file.kind, attempt]);

  const structuredText = loaded.state === 'text' ? formatStructuredText(file.name, loaded.text) : null;

  const stage =
    file.kind === 'image' ? (
      <figure className="lightbox-figure">
        <img
          className="lightbox-image"
          src={file.inline ?? file.href}
          alt={file.name}
          draggable={false}
          style={zoom !== 1 || rotation !== 0 ? { transform: `scale(${zoom}) rotate(${rotation}deg)` } : undefined}
        />
      </figure>
    ) : loaded.state === 'loading' ? (
      <p className="file-preview-note" role="status">
        {say('opening', { name: file.name })}
      </p>
    ) : loaded.state === 'pdf' ? (
      <iframe className="file-preview-frame" src={loaded.url} title={file.name} />
    ) : loaded.state === 'media' ? (
      file.kind === 'video' ? (
        <video className="file-preview-media" src={loaded.url} controls aria-label={file.name} />
      ) : (
        <audio className="file-preview-media is-audio" src={loaded.url} controls aria-label={file.name} />
      )
    ) : loaded.state === 'text' ? (
      <div className="file-preview-text">
        {structuredText?.csvRows ? (
          <div className="file-preview-csv-wrap" tabIndex={0} aria-label={file.name}>
            <table className="file-preview-csv">
              <thead>
                <tr>
                  {structuredText.csvRows[0]!.map((cell, ci) => (
                    <th key={ci}>{cell}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {structuredText.csvRows.slice(1).map((row, ri) => (
                  <tr key={ri}>
                    {row.map((cell, ci) => (
                      <td key={ci}>{cell}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <pre tabIndex={0} aria-label={file.name}>
            {structuredText?.formatted ?? loaded.text}
          </pre>
        )}
        {loaded.cut && <p className="file-preview-note">{say('showingTheFirstDownload', { size: formatBytes(TEXT_PREVIEW_BYTES) })}</p>}
      </div>
    ) : (
      <div className="file-preview-message">
        {loaded.state === 'refused' ? <Empty text={loaded.why} /> : <Problem text={loaded.why} retry={() => setAttempt((n) => n + 1)} />}
      </div>
    );
  return (
    <Modal
      className="lightbox file-preview"
      plain
      ref={modal}
      ariaLabel={say('previewOf', { name: file.name })}
      initialFocus={closer}
      onClose={onClose}
      {...(finalFocus ? { finalFocus } : {})}
    >
      <div className="lightbox-body">
        <div className="lightbox-bar">
          <span className="file-preview-name">
            {file.name}
            {canStep && gallery && (
              <span className="file-preview-counter">
                {' '}
                ({currentIndex + 1}/{gallery.length})
              </span>
            )}
          </span>
          <span className="file-preview-actions">
            {canStep && (
              <>
                <button type="button" className="lightbox-close" aria-label={say('prevFile')} onClick={() => stepFile(-1)}>
                  ←
                </button>
                <button type="button" className="lightbox-close" aria-label={say('nextFile')} onClick={() => stepFile(1)}>
                  →
                </button>
              </>
            )}
            {file.kind === 'image' && (
              <>
                <button
                  type="button"
                  className="lightbox-close"
                  aria-label={say('zoomOut')}
                  onClick={() => setZoom((z) => Math.max(0.5, Math.round((z - 0.25) * 100) / 100))}
                >
                  −
                </button>
                <button
                  type="button"
                  className="lightbox-close"
                  aria-label={say('zoomIn')}
                  onClick={() => setZoom((z) => Math.min(4, Math.round((z + 0.25) * 100) / 100))}
                >
                  +
                </button>
                <button
                  type="button"
                  className="lightbox-close"
                  aria-label={say('rotateImage')}
                  onClick={() => setRotation((deg) => (deg + 90) % 360)}
                >
                  ↻
                </button>
              </>
            )}
            {loaded.state === 'text' && (
              <button
                type="button"
                className="lightbox-close"
                onClick={() => {
                  const text = structuredText?.formatted ?? loaded.text;
                  Promise.resolve()
                    .then(() => navigator.clipboard.writeText(text))
                    .then(
                      () => setCopied(true),
                      () => toast(say('common.theBrowserRefusedClipboard'), 'error'),
                    );
                }}
              >
                {copied ? say('copied') : say('copy')}
              </button>
            )}
            <a className="lightbox-close file-preview-download" href={file.href} download={file.name}>
              {say('download')}
            </a>
            <button type="button" ref={closer} className="lightbox-close" onClick={() => modal.current?.close()}>
              {say('common.close')}
            </button>
          </span>
        </div>
        <div className={`lightbox-stage file-preview-stage is-${file.kind}`}>{stage}</div>
      </div>
    </Modal>
  );
}
