/**
 * Self-serve Assistant Knowledge Base Settings UI: lets administrators upload
 * Markdown, plain-text, or text-based PDF reference documents (via drag-and-drop,
 * file picker, or direct paste), monitor document & storage quotas, and delete
 * documents with inline confirmation over `/api/tenant/knowledge` (tenant Apps)
 * or `/api/assistant/knowledge` (plain Apps).
 */
import { useCallback, useEffect, useRef, useState, type ChangeEvent, type DragEvent, type FormEvent } from 'react';
import { formatBytes, formatDateTime, formatNumber, formatPercent } from '@mistriwork/kit/client/locale.js';
import { captureSessionIdentity, captureTenantLease } from '@mistriwork/kit/client/sessionIdentity.js';
import { fetchServer } from '@mistriwork/kit/client/transport.js';
import { Button } from '@mistriwork/ui/Button.js';
import { Badge } from '@mistriwork/ui/HeroBlocks.js';
import { TextArea } from '@mistriwork/ui/TextArea.js';
import { TextField } from '@mistriwork/ui/TextField.js';
import { TENANT_HTTP_HEADERS } from '../../shared/tenantContext.js';
import './IntegrationsForm.css';
import './TenantKnowledge.css';
import { say } from '../copy/dashboards/components/TenantKnowledge.js';

type KnowledgeMime = 'text/markdown' | 'text/plain' | 'application/pdf';
type UploadMode = 'file' | 'paste';

interface KnowledgeDocItem {
  readonly id: string;
  readonly title: string;
  readonly filename: string;
  readonly mimeType: KnowledgeMime;
  readonly preview: string;
  readonly contentBytes: number;
  readonly sha256: string;
  readonly createdBy: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

interface KnowledgeQuotaSnapshot {
  readonly count: number;
  readonly maxCount: number;
  readonly totalBytes: number;
  readonly maxBytes: number;
  readonly maxDocBytes?: number;
  readonly maxUploadBytes?: number;
}

interface KnowledgeListReply {
  readonly appId: string;
  readonly tenantId: string;
  readonly documents: readonly KnowledgeDocItem[];
  readonly quota: KnowledgeQuotaSnapshot;
}

interface KnowledgeUploadReply {
  readonly document: KnowledgeDocItem;
  readonly created: boolean;
  readonly deduplicated: boolean;
  readonly quota: KnowledgeQuotaSnapshot;
}

interface KnowledgeDeleteReply {
  readonly removed: boolean;
  readonly id: string;
  readonly quota: KnowledgeQuotaSnapshot;
}

interface StagedFile {
  readonly name: string;
  readonly size: number;
  readonly mimeType: KnowledgeMime;
  readonly content?: string;
  readonly base64?: string;
}

const DEFAULT_MAX_UPLOAD_BYTES = 1024 * 1024;
const DEFAULT_MAX_DOC_BYTES = 256 * 1024;
const FILE_ACCEPT = '.md,.markdown,.txt,.pdf,text/markdown,text/plain,application/pdf';

function knowledgeHeaders(writing: boolean): Record<string, string> {
  const identity = captureSessionIdentity();
  const lease = identity.mode === 'authenticated' && identity.tenantRequired ? captureTenantLease(identity) : undefined;
  return {
    ...(identity.mode === 'authenticated' && identity.accountId ? { [TENANT_HTTP_HEADERS.account]: identity.accountId } : {}),
    ...(lease?.tenantId ? { [TENANT_HTTP_HEADERS.tenant]: lease.tenantId } : {}),
    ...(writing ? { 'content-type': 'application/json' } : {}),
  };
}

async function knowledgeRequest<T>(path: string, method: 'GET' | 'POST' | 'DELETE', body?: Record<string, unknown>): Promise<T> {
  const writing = method !== 'GET';
  const res = await fetchServer(path, {
    method,
    credentials: 'same-origin',
    cache: 'no-store',
    headers: knowledgeHeaders(writing),
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  let parsed: Record<string, unknown> = {};
  try {
    parsed = (await res.json()) as Record<string, unknown>;
  } catch {
    /* Status code carries the error when body is empty. */
  }
  if (!res.ok) {
    const message = typeof parsed.error === 'string' ? parsed.error : say('failed');
    throw Object.assign(new Error(message), { status: res.status, code: parsed.code });
  }
  return parsed as T;
}

function detectMimeType(file: File): KnowledgeMime | null {
  const mime = (file.type || '').split(';', 1)[0]!.trim().toLowerCase();
  if (mime === 'text/markdown' || mime === 'text/plain' || mime === 'application/pdf') {
    return mime;
  }
  const lower = file.name.toLowerCase();
  if (lower.endsWith('.md') || lower.endsWith('.markdown')) return 'text/markdown';
  if (lower.endsWith('.txt')) return 'text/plain';
  if (lower.endsWith('.pdf')) return 'application/pdf';
  return null;
}

function titleFromFilename(filename: string): string {
  const base = filename.replace(/^.*[\\/]/, '').replace(/\.[^.]+$/, '');
  return base.replace(/[_-]+/g, ' ').trim() || filename;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(bytes.length, i + chunkSize));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

async function readFileAsBuffer(file: File): Promise<ArrayBuffer> {
  if (typeof file.arrayBuffer === 'function') {
    return file.arrayBuffer();
  }
  return new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(new Error(say('fileReadFailed')));
    reader.readAsArrayBuffer(file);
  });
}

function utilizationPercent(used: number, limit: number): number {
  if (!Number.isFinite(used) || !Number.isFinite(limit) || limit <= 0) return 0;
  return Math.min(100, Math.max(0, Math.round((used / limit) * 100)));
}

function meterToneClass(percent: number): string {
  if (percent >= 90) return 'meter-bad';
  if (percent >= 75) return 'meter-warn';
  return 'meter-good';
}

function formatWhen(value: string): string {
  const at = Date.parse(value);
  return Number.isFinite(at) ? formatDateTime(at) : value;
}

function mimeBadgeLabel(mime: KnowledgeMime): string {
  if (mime === 'application/pdf') return say('typePdf');
  if (mime === 'text/plain') return say('typeText');
  return say('typeMarkdown');
}

function QuotaBar({ percent, label }: { percent: number; label: string }) {
  return (
    <div
      className={`meter-wrap meter-fluid ${meterToneClass(percent)}`}
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percent}
    >
      <span className="pct-bar">
        <span className="pct-fill" style={{ width: `${percent}%` }} />
      </span>
      <span>{formatPercent(percent, { maximumFractionDigits: 0 })}</span>
    </div>
  );
}

/** Self-serve Settings UI for managing Assistant Knowledge Base reference documents. */
export function TenantKnowledge({ basePath = '/api/tenant/knowledge' }: { basePath?: string } = {}) {
  const root = basePath.replace(/\/+$/, '') || '/api/tenant/knowledge';
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [snapshot, setSnapshot] = useState<KnowledgeListReply | null>(null);
  const [forbidden, setForbidden] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [retrying, setRetrying] = useState(false);

  const [mode, setMode] = useState<UploadMode>('file');
  const [dragging, setDragging] = useState(false);
  const [stagedFile, setStagedFile] = useState<StagedFile | null>(null);
  const [title, setTitle] = useState('');
  const [filename, setFilename] = useState('');
  const [content, setContent] = useState('');

  const [busy, setBusy] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [uploadStatus, setUploadStatus] = useState<{ ok: boolean; text: string } | null>(null);
  const [listStatus, setListStatus] = useState<{ ok: boolean; text: string } | null>(null);

  const load = useCallback(
    async (isRetry = false) => {
      if (isRetry) setRetrying(true);
      try {
        const next = await knowledgeRequest<KnowledgeListReply>(root, 'GET');
        setSnapshot(next);
        setLoadError('');
        setForbidden(false);
      } catch (error) {
        const status = (error as { status?: number }).status;
        if (status === 403) {
          setForbidden(true);
          setLoadError('');
        } else {
          setLoadError(error instanceof Error ? error.message : say('couldNotLoad'));
        }
      } finally {
        if (isRetry) setRetrying(false);
      }
    },
    [root],
  );

  useEffect(() => {
    void load(false);
  }, [load]);

  const maxUploadBytes = snapshot?.quota.maxUploadBytes ?? DEFAULT_MAX_UPLOAD_BYTES;
  const maxDocBytes = snapshot?.quota.maxDocBytes ?? DEFAULT_MAX_DOC_BYTES;

  /* Another file may be chosen while one is read: the last chosen is the one staged. */
  const picks = useRef(0);
  const stageFile = async (file: File) => {
    const mine = ++picks.current;
    setUploadStatus(null);
    const mimeType = detectMimeType(file);
    if (!mimeType) {
      setStagedFile(null);
      setUploadStatus({ ok: false, text: say('invalidFileType') });
      return;
    }
    const maxBytes = mimeType === 'application/pdf' ? maxUploadBytes : maxDocBytes;
    if (file.size > maxBytes) {
      setStagedFile(null);
      setUploadStatus({ ok: false, text: say('fileTooLarge', { maxSize: formatBytes(maxBytes) }) });
      return;
    }
    try {
      const buffer = await readFileAsBuffer(file);
      if (mine !== picks.current) return;
      const bytes = new Uint8Array(buffer);
      if (mimeType === 'application/pdf') {
        setStagedFile({ name: file.name, size: file.size, mimeType, base64: bytesToBase64(bytes) });
      } else {
        const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        setStagedFile({ name: file.name, size: file.size, mimeType, content: decoded });
      }
      setTitle((now) => (now.trim() ? now : titleFromFilename(file.name)));
    } catch {
      if (mine !== picks.current) return;
      setStagedFile(null);
      setUploadStatus({ ok: false, text: say('fileReadFailed') });
    }
  };

  const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (file) void stageFile(file);
    event.target.value = '';
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragging(false);
    const file = event.dataTransfer.files?.[0];
    if (file) void stageFile(file);
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setUploadStatus(null);

    let payload: Record<string, unknown>;
    if (mode === 'file') {
      if (!stagedFile) {
        setUploadStatus({ ok: false, text: say('missingFile') });
        return;
      }
      const docTitle = title.trim() || titleFromFilename(stagedFile.name);
      payload = {
        title: docTitle,
        filename: stagedFile.name,
        mimeType: stagedFile.mimeType,
        ...(stagedFile.base64 !== undefined ? { base64: stagedFile.base64 } : { content: stagedFile.content ?? '' }),
      };
    } else {
      if (!title.trim() || !content.trim()) {
        setUploadStatus({ ok: false, text: say('missingTitleOrContent') });
        return;
      }
      const trimmedFile = filename.trim();
      const mimeType: KnowledgeMime = trimmedFile.toLowerCase().endsWith('.txt') ? 'text/plain' : 'text/markdown';
      payload = {
        title: title.trim(),
        ...(trimmedFile ? { filename: trimmedFile } : {}),
        mimeType,
        content: content.trim(),
      };
    }

    setBusy('upload');
    try {
      const reply = await knowledgeRequest<KnowledgeUploadReply>(root, 'POST', payload);
      setSnapshot((prev) => {
        if (!prev) return prev;
        const without = prev.documents.filter((item) => item.id !== reply.document.id);
        return {
          ...prev,
          documents: [reply.document, ...without],
          quota: reply.quota,
        };
      });
      setStagedFile(null);
      setTitle('');
      setFilename('');
      setContent('');
      setUploadStatus({ ok: true, text: reply.deduplicated ? say('deduplicated') : say('uploaded') });
    } catch (error) {
      setUploadStatus({ ok: false, text: error instanceof Error ? error.message : say('failed') });
    } finally {
      setBusy(null);
    }
  };

  const handleDelete = async (docId: string) => {
    if (busy) return;
    setBusy(`delete:${docId}`);
    setListStatus(null);
    try {
      const reply = await knowledgeRequest<KnowledgeDeleteReply>(`${root}/${encodeURIComponent(docId)}`, 'DELETE');
      setSnapshot((prev) =>
        prev
          ? {
              ...prev,
              documents: prev.documents.filter((item) => item.id !== docId),
              quota: reply.quota,
            }
          : prev,
      );
      setConfirmDeleteId(null);
      setListStatus({ ok: true, text: say('deleted') });
    } catch (error) {
      setListStatus({ ok: false, text: error instanceof Error ? error.message : say('failed') });
    } finally {
      setBusy(null);
    }
  };

  if (forbidden) return <p className="integrations-form-status">{say('adminOnly')}</p>;
  if (loadError && snapshot === null) {
    return (
      <div className="integrations-form">
        <div className="integrations-form-card integrations-form-card-full">
          <p className="integrations-form-status" data-ok="false" role="alert">
            {loadError}
          </p>
          <div className="form-actions">
            <Button type="button" loading={retrying} loadingLabel={say('retrying')} onClick={() => void load(true)}>
              {say('retry')}
            </Button>
          </div>
        </div>
      </div>
    );
  }
  if (snapshot === null) return <p className="integrations-form-status">{say('loading')}</p>;

  const countPercent = utilizationPercent(snapshot.quota.count, snapshot.quota.maxCount);
  const bytesPercent = utilizationPercent(snapshot.quota.totalBytes, snapshot.quota.maxBytes);

  return (
    <div className="integrations-form">
      <div className="integrations-form-card">
        <h3>{say('quotaHeading')}</h3>
        <p className="integrations-form-note">{say('quotaNote')}</p>
        <div className="knowledge-quota-grid">
          <div className="knowledge-quota-item">
            <div className="knowledge-quota-row">
              <strong>{say('docCountLabel')}</strong>
              <span>
                {say('docCountSummary', {
                  count: formatNumber(snapshot.quota.count),
                  max: formatNumber(snapshot.quota.maxCount),
                })}
              </span>
            </div>
            <QuotaBar percent={countPercent} label={say('docCountLabel')} />
          </div>
          <div className="knowledge-quota-item">
            <div className="knowledge-quota-row">
              <strong>{say('storageLabel')}</strong>
              <span>
                {say('storageSummary', {
                  used: formatBytes(snapshot.quota.totalBytes),
                  max: formatBytes(snapshot.quota.maxBytes),
                })}
              </span>
            </div>
            <QuotaBar percent={bytesPercent} label={say('storageLabel')} />
          </div>
        </div>
        <p className="integrations-form-quota-foot">
          {say('quotaLimitNote', {
            maxCount: formatNumber(snapshot.quota.maxCount),
            maxBytes: formatBytes(snapshot.quota.maxBytes),
            maxUpload: formatBytes(maxUploadBytes),
          })}
        </p>
      </div>

      <form className="integrations-form-card" onSubmit={(event) => void handleSubmit(event)}>
        <h3>{say('uploadHeading')}</h3>
        <p className="integrations-form-note">{say('uploadNote')}</p>

        <div className="tk-mode-tabs">
          <Button
            type="button"
            size="sm"
            variant={mode === 'file' ? 'primary' : 'ghost'}
            aria-pressed={mode === 'file'}
            disabled={busy !== null}
            onClick={() => {
              setMode('file');
              setUploadStatus(null);
            }}
          >
            {say('modeFile')}
          </Button>
          <Button
            type="button"
            size="sm"
            variant={mode === 'paste' ? 'primary' : 'ghost'}
            aria-pressed={mode === 'paste'}
            disabled={busy !== null}
            onClick={() => {
              setMode('paste');
              setUploadStatus(null);
            }}
          >
            {say('modePaste')}
          </Button>
        </div>

        <TextField
          label={say('titleLabel')}
          placeholder={say('titlePlaceholder')}
          value={title}
          required={mode === 'paste'}
          disabled={busy !== null}
          onValueChange={setTitle}
        />

        {mode === 'file' ? (
          <>
            <div
              className="knowledge-dropzone"
              data-dragging={dragging ? 'true' : 'false'}
              onDragOver={(event) => {
                event.preventDefault();
                setDragging(true);
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={handleDrop}
              onClick={() => fileInputRef.current?.click()}
            >
              <input
                ref={fileInputRef}
                className="knowledge-file-input"
                type="file"
                accept={FILE_ACCEPT}
                aria-label={say('chooseFile')}
                disabled={busy !== null}
                onChange={handleFileChange}
              />
              <strong>{say('dropzoneTitle')}</strong>
              <p className="integrations-form-note">{say('dropzoneHint', { maxSize: formatBytes(maxUploadBytes) })}</p>
              <Button
                type="button"
                size="sm"
                disabled={busy !== null}
                onClick={(event) => {
                  event.stopPropagation();
                  fileInputRef.current?.click();
                }}
              >
                {say('chooseFile')}
              </Button>
            </div>
            {stagedFile ? (
              <div className="integrations-form-bar-toolbar">
                <span className="integrations-form-cell-wrap">
                  {say('selectedFile', { name: stagedFile.name, size: formatBytes(stagedFile.size) })}
                </span>
                <Button type="button" size="sm" variant="ghost" disabled={busy !== null} onClick={() => setStagedFile(null)}>
                  {say('clearFile')}
                </Button>
              </div>
            ) : null}
          </>
        ) : (
          <>
            <TextField
              label={say('filenameLabel')}
              placeholder={say('filenamePlaceholder')}
              value={filename}
              disabled={busy !== null}
              onValueChange={setFilename}
            />
            <TextArea
              label={say('contentLabel')}
              hint={say('contentHint', { maxSize: formatBytes(maxDocBytes) })}
              placeholder={say('contentPlaceholder')}
              value={content}
              rows={6}
              required
              disabled={busy !== null}
              onValueChange={setContent}
            />
          </>
        )}

        {uploadStatus ? (
          <p className="integrations-form-status" data-ok={uploadStatus.ok ? 'true' : 'false'} role={uploadStatus.ok ? 'status' : 'alert'}>
            {uploadStatus.text}
          </p>
        ) : null}

        <div className="form-actions">
          <Button type="submit" variant="primary" disabled={busy !== null} loading={busy === 'upload'} loadingLabel={say('uploading')}>
            {say('uploadButton')}
          </Button>
        </div>
      </form>

      <div className="integrations-form-card integrations-form-card-full">
        <div className="integrations-form-head">
          <div className="integrations-form-head-title">
            <h3>{say('documentsHeading')}</h3>
            <Badge tone="neutral" pill>
              {formatNumber(snapshot.documents.length)}
            </Badge>
          </div>
        </div>
        {listStatus ? (
          <p className="integrations-form-status" data-ok={listStatus.ok ? 'true' : 'false'} role={listStatus.ok ? 'status' : 'alert'}>
            {listStatus.text}
          </p>
        ) : null}

        {snapshot.documents.length === 0 ? (
          <p className="integrations-form-note">{say('documentsEmpty')}</p>
        ) : (
          <div className="integrations-form-table-wrap">
            <table className="integrations-form-table" aria-label={say('documentsHeading')}>
              <thead>
                <tr>
                  <th scope="col">{say('colDocument')}</th>
                  <th scope="col">{say('colFormat')}</th>
                  <th scope="col" className="integrations-form-cell-num">
                    {say('colSize')}
                  </th>
                  <th scope="col">{say('colUpdated')}</th>
                  <th scope="col" className="integrations-form-cell-actions">
                    {say('colActions')}
                  </th>
                </tr>
              </thead>
              <tbody>
                {snapshot.documents.map((doc) => {
                  const confirming = confirmDeleteId === doc.id;
                  return (
                    <tr key={doc.id}>
                      <td className="integrations-form-cell-wrap">
                        <div className="knowledge-doc-cell">
                          <strong className="knowledge-doc-title">{doc.title}</strong>
                          <p className="knowledge-doc-meta">
                            {say('docMeta', {
                              filename: doc.filename,
                              size: formatBytes(doc.contentBytes),
                              time: formatWhen(doc.updatedAt),
                            })}
                          </p>
                          {doc.preview ? <p className="knowledge-doc-preview">{doc.preview}</p> : null}
                        </div>
                      </td>
                      <td className="integrations-form-cell-nowrap">
                        <Badge tone="neutral" pill>
                          {mimeBadgeLabel(doc.mimeType)}
                        </Badge>
                      </td>
                      <td className="integrations-form-cell-num">{formatBytes(doc.contentBytes)}</td>
                      <td className="integrations-form-cell-nowrap">
                        <time dateTime={doc.updatedAt}>{formatWhen(doc.updatedAt)}</time>
                      </td>
                      <td className="integrations-form-cell-actions">
                        {confirming ? (
                          <div className="knowledge-confirm">
                            <span>{say('confirmDeletePrompt', { title: doc.title })}</span>
                            <Button
                              type="button"
                              size="sm"
                              variant="danger"
                              disabled={busy !== null}
                              loading={busy === `delete:${doc.id}`}
                              loadingLabel={say('deleting')}
                              onClick={() => void handleDelete(doc.id)}
                            >
                              {say('confirmDelete')}
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              disabled={busy !== null}
                              onClick={() => setConfirmDeleteId(null)}
                            >
                              {say('cancel')}
                            </Button>
                          </div>
                        ) : (
                          <Button
                            type="button"
                            size="sm"
                            variant="danger-soft"
                            disabled={busy !== null}
                            onClick={() => setConfirmDeleteId(doc.id)}
                          >
                            {say('deleteButton')}
                          </Button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
