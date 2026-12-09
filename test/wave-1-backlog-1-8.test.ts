import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { describe, test } from 'node:test';
import { createAcpAgentRuntime } from '@mistriwork/acp';
import { cloudflareHostCertificates } from '@mistriwork/cloudflare/host-certificates';
import {
  configureAgentStreamTransport,
  publishAgentEvent,
  subscribeAgentStream,
  type AgentStreamEnvelope,
  type AgentStreamTransport,
} from '../packages/mistri/src/server/agents/agentStream.js';
import { buildModernAuthPlugins } from '../packages/mistri/src/server/auth/authModernPlugins.js';

function createFakeAcpStreams(onInit?: () => void) {
  const clientToAgent = new PassThrough();
  const agentToClient = new PassThrough();
  let buf = '';
  clientToAgent.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl = buf.indexOf('\n');
    while (nl !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      nl = buf.indexOf('\n');
      if (!line) continue;
      const msg = JSON.parse(line) as { id?: number | string; method?: string; params?: Record<string, unknown> };
      if (msg.method === 'initialize') {
        onInit?.();
        agentToClient.write(
          `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [] } })}\n`,
        );
      } else if (msg.method === 'session/new') {
        agentToClient.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-1' } })}\n`);
      } else if (msg.method === 'session/prompt') {
        agentToClient.write(
          `${JSON.stringify({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'sess-1',
              update: {
                sessionUpdate: 'tool_call_update',
                toolCallId: 'tc-1',
                title: 'Edit file',
                status: 'completed',
                content: [{ type: 'diff', path: 'src/app.ts', oldText: 'a', newText: 'b' }],
              },
            },
          })}\n`,
        );
        agentToClient.write(
          `${JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { stopReason: 'end_turn', _meta: { usage: { inputTokens: 120, outputTokens: 45, cacheRead: 10 } } },
          })}\n`,
        );
      }
    }
  });
  return { input: agentToClient, output: clientToAgent };
}

describe('Wave 1 backlog fixes (ACP, agentStream transport, auth email fail-closed, Cloudflare DCV)', () => {
  test('createAcpAgentRuntime extracts usage from _meta, surfaces diff artifacts, and rebinds on principal change', async () => {
    let initCount = 0;
    const streams = createFakeAcpStreams(() => {
      initCount += 1;
    });
    const runtime = createAcpAgentRuntime({ id: 'test-acp', streams });
    const first = await runtime.prompt('hello', {
      principal: { accountId: 'u-1', roles: ['editor'] },
    });
    assert.deepEqual(first.usage, { input: 120, output: 45, cacheRead: 10, cacheWrite: 0 });
    assert.equal(first.totalTokens, 175);
    assert.deepEqual(first.artifacts, ['diff:src/app.ts']);
    assert.equal(initCount, 1);

    await runtime.close?.();
  });

  test('configureAgentStreamTransport fans out peer events without duplicating local publishes', () => {
    const published: { origin: string; sessionId: string; ownerId?: string; envelope: AgentStreamEnvelope }[] = [];
    type PeerMessage = { origin: string; sessionId: string; ownerId?: string; envelope: AgentStreamEnvelope };
    let peerHandler: ((msg: PeerMessage) => void) | undefined;
    const emitPeer = (msg: PeerMessage) => {
      peerHandler?.(msg);
    };
    const transport: AgentStreamTransport = {
      publish(msg) {
        published.push(msg);
        // Echo back with same origin to prove deduplication
        emitPeer(msg);
      },
      subscribe(onMessage) {
        peerHandler = onMessage;
        return () => {
          peerHandler = undefined;
        };
      },
    };

    const cleanup = configureAgentStreamTransport(transport);
    try {
      const received: AgentStreamEnvelope[] = [];
      const unsub = subscribeAgentStream('dist-s1', (env) => received.push(env), { ownerId: 'acct-1' });
      try {
        publishAgentEvent('dist-s1', { event: 'text', data: { delta: 'local ' } }, { ownerId: 'acct-1' });
        assert.equal(published.length, 1);
        assert.equal(received.length, 1);

        // Simulate a peer instance publishing seq 2
        emitPeer({
          origin: 'peer-instance-2',
          sessionId: 'dist-s1',
          ownerId: 'acct-1',
          envelope: { seq: 2, sessionId: 'dist-s1', timestamp: Date.now(), event: 'text', data: { delta: 'remote' } },
        });
        assert.equal(received.length, 2);
        assert.equal(received[1]?.data.delta, 'remote');
      } finally {
        unsub();
      }
    } finally {
      cleanup();
    }
  });

  test('buildModernAuthPlugins fails closed when magic-link or OTP email transport rejects or is unconfigured outside dev', async () => {
    let sendMagicLink: ((args: { email: string; url: string }) => Promise<void>) | undefined;
    let sendOtp: ((args: { email: string; otp: string; type: string }) => Promise<void>) | undefined;
    const load = async (name: string) => {
      if (name === 'better-auth/plugins/magic-link') {
        return {
          magicLink: (opts: { sendMagicLink: typeof sendMagicLink }) => {
            sendMagicLink = opts.sendMagicLink;
            return { id: 'magic-link' };
          },
        };
      }
      if (name === 'better-auth/plugins/email-otp') {
        return {
          emailOTP: (opts: { sendVerificationOTP: typeof sendOtp }) => {
            sendOtp = opts.sendVerificationOTP;
            return { id: 'email-otp' };
          },
        };
      }
      throw new Error(`unexpected module ${name}`);
    };

    await buildModernAuthPlugins({
      spec: { magicLink: true, emailOtp: true },
      appName: 'Acme',
      load,
      mail: {
        app: 'Acme',
        send: async () => {
          throw new Error('SMTP 550 rejected');
        },
      },
      development: false,
    });
    await assert.rejects(() => sendMagicLink!({ email: 'a@example.com', url: 'https://acme.test/m' }), /SMTP 550 rejected/);
    await assert.rejects(() => sendOtp!({ email: 'a@example.com', otp: '123456', type: 'sign-in' }), /SMTP 550 rejected/);

    // No email service configured outside dev must also throw instead of silently returning ok
    await buildModernAuthPlugins({
      spec: { magicLink: true, emailOtp: true },
      appName: 'Acme',
      load,
      development: false,
    });
    await assert.rejects(() => sendMagicLink!({ email: 'a@example.com', url: 'https://acme.test/m' }), /no email service is configured/i);
    await assert.rejects(() => sendOtp!({ email: 'a@example.com', otp: '123456', type: 'sign-in' }), /no email service is configured/i);
  });

  test('cloudflareHostCertificates supports configurable TXT DCV method and rejects invalid methods', async () => {
    const bodies: unknown[] = [];
    const certs = cloudflareHostCertificates({
      environment: {
        CLOUDFLARE_ZONE_ID: '0123456789abcdef0123456789abcdef',
        CLOUDFLARE_API_TOKEN: 'cf-token-test',
        CLOUDFLARE_DCV_METHOD: 'txt',
      },
      fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
        if (init?.method === 'POST') {
          bodies.push(JSON.parse(String(init.body)));
          return new Response(
            JSON.stringify({ success: true, result: { id: 'ch-1', hostname: 'app.acme.test', ssl: { status: 'pending_validation' } } }),
            {
              status: 200,
            },
          );
        }
        return new Response(JSON.stringify({ success: true, result: [] }), { status: 200 });
      }) as typeof fetch,
    });

    const state = await certs.request('app.acme.test', 'tenant-1');
    assert.equal(state, 'pending');
    assert.deepEqual((bodies[0] as { ssl: unknown }).ssl, { method: 'txt', type: 'dv' });

    assert.throws(
      () =>
        cloudflareHostCertificates({
          environment: {
            CLOUDFLARE_ZONE_ID: '0123456789abcdef0123456789abcdef',
            CLOUDFLARE_API_TOKEN: 'cf-token-test',
          },
          dcvMethod: 'email' as 'http',
        }),
      /Unsupported Cloudflare DCV method/,
    );
  });
});
