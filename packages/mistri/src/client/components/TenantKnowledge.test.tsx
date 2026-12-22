/**
 * Self-serve Assistant Knowledge Base Settings UI (`TenantKnowledge`):
 * listing uploaded docs, quota meters, file picker upload (.md), drag-and-drop
 * PDF base64 upload, direct paste markdown upload, inline delete confirmation,
 * client-side & server-side 422 validation refusals, 403 admin-only state,
 * load error retry, and custom basePath (`/api/assistant/knowledge`).
 */
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';

const { fetchServer } = vi.hoisted(() => ({ fetchServer: vi.fn() }));
vi.mock('@mistriwork/kit/client/transport.js', () => ({
  fetchServer,
}));
vi.mock('@mistriwork/kit/client/sessionIdentity.js', () => ({
  captureSessionIdentity: () => ({ mode: 'authenticated', accountId: 'acct-admin', tenantRequired: true }),
  captureTenantLease: () => ({ tenantId: 'north' }),
}));

const { TenantKnowledge } = await import('./TenantKnowledge.js');

interface MockDoc {
  id: string;
  title: string;
  filename: string;
  mimeType: 'text/markdown' | 'text/plain' | 'application/pdf';
  preview: string;
  contentBytes: number;
  sha256: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function makeQuota(docs: readonly MockDoc[]) {
  const totalBytes = docs.reduce((sum, doc) => sum + doc.contentBytes, 0);
  return {
    count: docs.length,
    maxCount: 100,
    totalBytes,
    maxBytes: 10 * 1024 * 1024,
    maxDocBytes: 256 * 1024,
    maxUploadBytes: 1024 * 1024,
  };
}

beforeEach(() => {
  fetchServer.mockReset();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

test('lists documents, renders quota meters, uploads pasted markdown, and deletes with inline confirmation', async () => {
  const user = userEvent.setup();
  let docs: MockDoc[] = [
    {
      id: 'kdoc_existing',
      title: 'Escalation Playbook',
      filename: 'escalation.md',
      mimeType: 'text/markdown',
      preview: 'Page on-call engineer within 15 minutes for Sev-1 incidents.',
      contentBytes: 1024,
      sha256: 'abc123',
      createdBy: 'acct-admin',
      createdAt: '2026-12-10T10:00:00.000Z',
      updatedAt: '2026-12-11T15:30:00.000Z',
    },
  ];

  fetchServer.mockImplementation(async (path: string, init?: RequestInit) => {
    const method = (init?.method ?? 'GET').toUpperCase();
    if (path === '/api/tenant/knowledge' && method === 'GET') {
      return jsonResponse({ appId: 'helpdesk', tenantId: 'north', documents: docs, quota: makeQuota(docs) });
    }
    if (path === '/api/tenant/knowledge' && method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        title: string;
        filename?: string;
        mimeType?: 'text/markdown' | 'text/plain' | 'application/pdf';
        content?: string;
      };
      const created: MockDoc = {
        id: 'kdoc_refund',
        title: body.title,
        filename: body.filename ?? 'refund-policy.md',
        mimeType: body.mimeType ?? 'text/markdown',
        preview: (body.content ?? '').slice(0, 100),
        contentBytes: (body.content ?? '').length,
        sha256: 'def456',
        createdBy: 'acct-admin',
        createdAt: '2026-12-12T03:45:00.000Z',
        updatedAt: '2026-12-12T03:45:00.000Z',
      };
      docs = [created, ...docs];
      return jsonResponse({ document: created, created: true, deduplicated: false, quota: makeQuota(docs) }, 201);
    }
    if (path === '/api/tenant/knowledge/kdoc_existing' && method === 'DELETE') {
      docs = docs.filter((item) => item.id !== 'kdoc_existing');
      return jsonResponse({ removed: true, id: 'kdoc_existing', quota: makeQuota(docs) });
    }
    return jsonResponse({ error: 'Not found' }, 404);
  });

  render(<TenantKnowledge />);

  // Existing document & quota rendered
  expect(await screen.findByText('Escalation Playbook')).toBeInTheDocument();
  expect(screen.getByText(/1 of 100 documents/)).toBeInTheDocument();
  expect(screen.getAllByRole('progressbar')).toHaveLength(2);

  // Switch to Paste text mode and add a document
  await user.click(screen.getByRole('button', { name: 'Paste text' }));
  await user.type(screen.getByPlaceholderText('Refund Policy & Escalation SOP'), 'Refund Policy');
  await user.type(screen.getByPlaceholderText('refund-policy.md'), 'refund-policy.md');
  await user.type(screen.getByLabelText('Markdown or plain text content'), 'Customers receive a full refund within 30 days of purchase.');
  await user.click(screen.getByRole('button', { name: 'Add document' }));

  expect(await screen.findByText('Document added to the knowledge base.')).toBeInTheDocument();
  expect(screen.getByText('Refund Policy')).toBeInTheDocument();
  expect(screen.getByText(/2 of 100 documents/)).toBeInTheDocument();

  // Delete with inline confirmation: Cancel first, then Confirm delete
  const deleteButtons = screen.getAllByRole('button', { name: 'Delete' });
  await user.click(deleteButtons[1]!);
  expect(screen.getByText('Delete “Escalation Playbook”?')).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(screen.queryByText('Delete “Escalation Playbook”?')).not.toBeInTheDocument();

  await user.click(screen.getAllByRole('button', { name: 'Delete' })[1]!);
  await user.click(screen.getByRole('button', { name: 'Confirm delete' }));

  expect(await screen.findByText('Document deleted from the knowledge base.')).toBeInTheDocument();
  expect(screen.queryByText('Escalation Playbook')).not.toBeInTheDocument();
  expect(screen.getByText(/1 of 100 documents/)).toBeInTheDocument();
});

test('uploads .md via file picker and .pdf via drag-and-drop, and rejects unsupported files', async () => {
  const user = userEvent.setup();
  let docs: MockDoc[] = [];
  const postedPayloads: Array<Record<string, unknown>> = [];

  fetchServer.mockImplementation(async (path: string, init?: RequestInit) => {
    const method = (init?.method ?? 'GET').toUpperCase();
    if (path === '/api/tenant/knowledge' && method === 'GET') {
      return jsonResponse({ appId: 'helpdesk', tenantId: 'north', documents: docs, quota: makeQuota(docs) });
    }
    if (path === '/api/tenant/knowledge' && method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      postedPayloads.push(body);
      const created: MockDoc = {
        id: `kdoc_${postedPayloads.length}`,
        title: String(body.title),
        filename: String(body.filename ?? 'doc.md'),
        mimeType: (body.mimeType as MockDoc['mimeType']) ?? 'text/markdown',
        preview: 'Extracted preview',
        contentBytes: 512,
        sha256: `sha_${postedPayloads.length}`,
        createdBy: 'acct-admin',
        createdAt: '2026-12-12T03:45:00.000Z',
        updatedAt: '2026-12-12T03:45:00.000Z',
      };
      docs = [created, ...docs];
      return jsonResponse({ document: created, created: true, deduplicated: false, quota: makeQuota(docs) }, 201);
    }
    return jsonResponse({ error: 'Not found' }, 404);
  });

  render(<TenantKnowledge />);
  expect(await screen.findByText(/No knowledge documents uploaded yet/)).toBeInTheDocument();

  // Reject unsupported file type via drop
  const dropzone = screen.getByText('Drop a .md, .txt, or .pdf file here, or choose a file').closest('div')!;
  const badFile = new File(['MZbinary'], 'malware.exe', { type: 'application/octet-stream' });
  fireEvent.drop(dropzone, { dataTransfer: { files: [badFile] } });
  expect(await screen.findByRole('alert')).toHaveTextContent('Unsupported file type');

  // Upload a Markdown file via file input
  const fileInput = screen.getByLabelText('Choose file') as HTMLInputElement;
  const mdFile = new File(['# SLA Guide\n\nTarget uptime is 99.9%.'], 'sla-guide.md', { type: 'text/markdown' });
  fireEvent.change(fileInput, { target: { files: [mdFile] } });

  expect(await screen.findByText(/Selected file: sla-guide\.md/)).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Add document' }));
  expect(await screen.findByText('Document added to the knowledge base.')).toBeInTheDocument();
  expect(postedPayloads[0]).toMatchObject({
    title: 'sla guide',
    filename: 'sla-guide.md',
    mimeType: 'text/markdown',
    content: '# SLA Guide\n\nTarget uptime is 99.9%.',
  });

  // Drag-and-drop a PDF file -> sent as base64
  const pdfFile = new File(['%PDF-1.4\nBT (Billing policy) Tj ET\n%%EOF'], 'billing-policy.pdf', {
    type: 'application/pdf',
  });
  fireEvent.drop(dropzone, { dataTransfer: { files: [pdfFile] } });
  expect(await screen.findByText(/Selected file: billing-policy\.pdf/)).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Add document' }));
  expect(await screen.findByText('billing policy')).toBeInTheDocument();
  expect(postedPayloads[1]?.mimeType).toBe('application/pdf');
  expect(typeof postedPayloads[1]?.base64).toBe('string');
});

test('shows admin-only refusal on 403, server 422 errors, retry on load failure, and supports plain App basePath', async () => {
  const user = userEvent.setup();

  // 1. 403 admin-only
  fetchServer.mockResolvedValueOnce(jsonResponse({ error: 'Admin required' }, 403));
  const { unmount } = render(<TenantKnowledge />);
  expect(await screen.findByText("Only this organization's admins can manage assistant knowledge documents.")).toBeInTheDocument();
  unmount();

  // 2. Initial 500 error -> Retry succeeds on custom plain App basePath
  fetchServer
    .mockResolvedValueOnce(jsonResponse({ error: 'Database unavailable' }, 500))
    .mockResolvedValueOnce(jsonResponse({ appId: 'plain', tenantId: '', documents: [], quota: makeQuota([]) }))
    .mockResolvedValueOnce(jsonResponse({ error: 'No readable text could be extracted from this PDF.', code: 'unreadable_pdf' }, 422));

  render(<TenantKnowledge basePath="/api/assistant/knowledge" />);
  expect(await screen.findByRole('alert')).toHaveTextContent('Database unavailable');

  await user.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByText(/No knowledge documents uploaded yet/)).toBeInTheDocument();
  expect(fetchServer).toHaveBeenCalledWith('/api/assistant/knowledge', expect.objectContaining({ method: 'GET' }));

  // Server 422 refusal surfaced clearly
  await user.click(screen.getByRole('button', { name: 'Paste text' }));
  await user.type(screen.getByPlaceholderText('Refund Policy & Escalation SOP'), 'Bad Doc');
  await user.type(screen.getByLabelText('Markdown or plain text content'), 'placeholder');
  await user.click(screen.getByRole('button', { name: 'Add document' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('No readable text could be extracted from this PDF.');
});

test('the file chosen last is the one staged, however long an earlier one takes to read', async () => {
  fetchServer.mockResolvedValue(jsonResponse({ appId: 'helpdesk', tenantId: 'north', documents: [], quota: makeQuota([]) }));
  const { container } = render(<TenantKnowledge />);
  await screen.findByText(/0 of 100 documents/);
  const input = container.querySelector('input[type="file"]')!;
  const slow = new File(['# Slow'], 'slow.md', { type: 'text/markdown' });
  let read!: (bytes: ArrayBuffer) => void;
  slow.arrayBuffer = () => new Promise((done) => (read = done));
  fireEvent.change(input, { target: { files: [slow] } });
  fireEvent.change(input, { target: { files: [new File(['# Quick'], 'quick.md', { type: 'text/markdown' })] } });
  expect(await screen.findByText(/quick\.md/)).toBeInTheDocument();
  await act(async () => read(new TextEncoder().encode('# Slow').buffer as ArrayBuffer));
  expect(screen.getByText(/quick\.md/)).toBeInTheDocument();
  expect(screen.queryByText(/slow\.md/)).toBeNull();
});
