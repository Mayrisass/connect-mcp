import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createServer, request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createMcpExpressApp } from '@modelcontextprotocol/sdk/server/express.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { mountConnectMcpHttp } from './mount.js';

/**
 * End-to-end integration coverage for the connect_lookup tool call flow:
 *
 *   MCP client → Streamable HTTP transport → SDK Host gate → app MCP gate
 *   (anonymous quota / x-api-key) → tool input schema → tool handler →
 *   ConnectClient HTTP request → (fake) Connect API → tool result
 *
 * The Connect API is replaced by a local fake so the suite runs offline and
 * asserts exactly what the tool sends upstream and how each upstream response
 * is surfaced to the MCP client. Every other layer is the production code path.
 */

interface CapturedRequest {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
  body: unknown;
}

interface FakeResponse {
  status: number;
  body: unknown;
}

interface FakeConnectApi {
  baseUrl: string;
  requests: CapturedRequest[];
  respond: (handler: (request: CapturedRequest) => FakeResponse) => void;
  close: () => Promise<void>;
}

async function startFakeConnectApi(initial: FakeResponse): Promise<FakeConnectApi> {
  let handler: (request: CapturedRequest) => FakeResponse = () => initial;
  const requests: CapturedRequest[] = [];

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const captured: CapturedRequest = {
        method: req.method ?? '',
        path: req.url ?? '',
        headers: req.headers,
        body: raw ? (JSON.parse(raw) as unknown) : undefined,
      };
      requests.push(captured);

      const response = handler(captured);
      res.writeHead(response.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(response.body));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    respond: (fn) => {
      handler = fn;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

interface McpServerHandle {
  port: number;
  url: string;
  close: () => Promise<void>;
}

/** Anonymous access on with a high quota, so quota limits don't leak between tests. */
const DEFAULT_ENV: NodeJS.ProcessEnv = {
  CONNECT_MCP_ALLOW_ANONYMOUS: '1',
  CONNECT_MCP_ANON_RPM: '1000',
  CONNECT_MCP_ANON_AGENT_RPM: '1000',
};

/** Same wiring as src/http.ts, on an ephemeral port instead of the configured one. */
async function startMcpHttpServer(
  baseUrl: string,
  env: NodeJS.ProcessEnv = {},
): Promise<McpServerHandle> {
  const app = createMcpExpressApp({
    host: '0.0.0.0',
    allowedHosts: ['mcp.connect.quid.li', 'localhost'],
  });
  mountConnectMcpHttp(app, { baseUrl, env: { ...DEFAULT_ENV, ...env } });

  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const listening = app.listen(0, () => resolve(listening));
  });
  const { port } = server.address() as AddressInfo;

  return {
    port,
    url: `http://localhost:${port}/`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function connectClient(url: string, headers?: Record<string, string>): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(
    new URL(url),
    headers ? { requestInit: { headers } } : undefined,
  );
  const client = new Client({ name: 'connect-lookup-integration', version: '1.0.0' });
  await client.connect(transport);
  return client;
}

function toolText(result: unknown): string {
  const content = (result as { content?: Array<{ type?: string; text?: string }> }).content ?? [];
  const text = content.find((item) => item.type === 'text')?.text;
  if (typeof text !== 'string') {
    throw new Error(`tool result has no text content: ${JSON.stringify(result)}`);
  }
  return text;
}

async function expectRejection(promise: Promise<unknown>, contains: string): Promise<void> {
  try {
    await promise;
  } catch (error) {
    expect((error as Error).message).toContain(contains);
    return;
  }
  throw new Error(`expected the call to be rejected with "${contains}"`);
}

/** Sends a bare GET with an arbitrary Host header (fetch cannot override Host). */
function probe(port: number, path: string, host: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: '127.0.0.1', port, path, method: 'GET', headers: { Host: host } },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          body += chunk;
        });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

const LOOKUP_RECIPIENTS = [{ type: 'github', username: 'vbuterin' }];

const COMPLETED_LOOKUP: FakeResponse = {
  status: 200,
  body: {
    status: 'completed',
    results: [
      {
        type: 'github',
        value: 'vbuterin',
        ethWalletAddress: '0x787BD90Acec9B69838F0af1eB64fF30bD21aE28b',
        solWalletAddress: '9BbnQ4SszWf7YvEJqdAyDDwACX4u4ANwNYmPPtNT1DGw',
      },
    ],
  },
};

describe('connect_lookup integration', () => {
  let api: FakeConnectApi;
  let mcp: McpServerHandle;
  const closers: Array<() => Promise<void>> = [];

  beforeEach(async () => {
    api = await startFakeConnectApi(COMPLETED_LOOKUP);
    mcp = await startMcpHttpServer(api.baseUrl);
  });

  afterEach(async () => {
    // Reverse order: clients (and any extra server) close before the shared ones.
    await Promise.allSettled(closers.splice(0).reverse().map((close) => close()));
    await mcp.close();
    await api.close();
  });

  async function openClient(headers?: Record<string, string>): Promise<Client> {
    const client = await connectClient(mcp.url, headers);
    closers.push(() => client.close());
    return client;
  }

  it('advertises connect_lookup as a read-only tool with the recipient schema', async () => {
    const client = await openClient();
    const { tools } = await client.listTools();

    const lookup = tools.find((tool) => tool.name === 'connect_lookup');
    expect(lookup).toBeDefined();
    expect(lookup?.annotations?.readOnlyHint).toBe(true);
    expect(lookup?.inputSchema.required).toContain('recipients');
    expect(
      (lookup?.inputSchema.properties as Record<string, { minItems?: number }>).recipients
        ?.minItems,
    ).toBe(1);
  });

  it('resolves recipients end to end and forwards the request body to the Connect API', async () => {
    const client = await openClient();

    const result = await client.callTool({
      name: 'connect_lookup',
      arguments: { recipients: LOOKUP_RECIPIENTS },
    });

    expect(result.isError).toBeFalsy();
    const payload = JSON.parse(toolText(result)) as {
      httpStatus: number;
      status: string;
      results: Array<{ ethWalletAddress?: string; solWalletAddress?: string }>;
    };
    expect(payload.httpStatus).toBe(200);
    expect(payload.status).toBe('completed');
    expect(payload.results[0]?.ethWalletAddress).toBe(
      '0x787BD90Acec9B69838F0af1eB64fF30bD21aE28b',
    );
    expect(payload.results[0]?.solWalletAddress).toBe(
      '9BbnQ4SszWf7YvEJqdAyDDwACX4u4ANwNYmPPtNT1DGw',
    );

    expect(api.requests).toHaveLength(1);
    const request = api.requests[0]!;
    expect(request.method).toBe('POST');
    expect(request.path).toBe('/lookup');
    expect(request.body).toEqual({ recipients: LOOKUP_RECIPIENTS });
    expect(request.headers['content-type']).toBe('application/json');
    expect(request.headers.accept).toBe('application/json');
    // Anonymous call: no caller key, no server key configured.
    expect(request.headers['x-api-key']).toBeUndefined();
  });

  it("forwards the caller's x-api-key header to the Connect API", async () => {
    const client = await openClient({ 'x-api-key': 'user-key-123' });

    const result = await client.callTool({
      name: 'connect_lookup',
      arguments: { recipients: LOOKUP_RECIPIENTS },
    });

    expect(result.isError).toBeFalsy();
    expect(api.requests).toHaveLength(1);
    expect(api.requests[0]!.headers['x-api-key']).toBe('user-key-123');
  });

  it('passes through a 202 processing response so the caller can retry the same payload', async () => {
    api.respond(() => ({ status: 202, body: { status: 'processing' } }));
    const client = await openClient();

    const result = await client.callTool({
      name: 'connect_lookup',
      arguments: { recipients: LOOKUP_RECIPIENTS },
    });

    expect(result.isError).toBeFalsy();
    const payload = JSON.parse(toolText(result)) as { httpStatus: number; status: string };
    expect(payload.httpStatus).toBe(202);
    expect(payload.status).toBe('processing');
  });

  it('surfaces Connect API 400 validation details as a tool error', async () => {
    api.respond(() => ({
      status: 400,
      body: { message: ['recipients.0.id must be a string'] },
    }));
    const client = await openClient();

    const result = await client.callTool({
      name: 'connect_lookup',
      arguments: { recipients: LOOKUP_RECIPIENTS },
    });

    expect(result.isError).toBe(true);
    expect(toolText(result)).toContain('recipients.0.id must be a string');
  });

  it('maps a 401 from the Connect API to API-key guidance', async () => {
    api.respond(() => ({ status: 401, body: { message: 'Invalid API key' } }));
    const client = await openClient();

    const result = await client.callTool({
      name: 'connect_lookup',
      arguments: { recipients: LOOKUP_RECIPIENTS },
    });

    expect(result.isError).toBe(true);
    const text = toolText(result);
    expect(text).toContain('Unauthorized: Invalid API key');
    expect(text).toContain('Verify CONNECT_API_KEY at https://connect.quid.li');
  });

  it('maps a 402 paywall response to payment guidance', async () => {
    api.respond(() => ({ status: 402, body: { message: 'Payment Required' } }));
    const client = await openClient();

    const result = await client.callTool({
      name: 'connect_lookup',
      arguments: { recipients: LOOKUP_RECIPIENTS },
    });

    expect(result.isError).toBe(true);
    const text = toolText(result);
    expect(text).toContain('Payment required');
    expect(text).toContain('Set CONNECT_API_KEY');
  });

  it('maps an upstream 5xx to a Connect API error', async () => {
    api.respond(() => ({ status: 500, body: { message: 'boom' } }));
    const client = await openClient();

    const result = await client.callTool({
      name: 'connect_lookup',
      arguments: { recipients: LOOKUP_RECIPIENTS },
    });

    expect(result.isError).toBe(true);
    expect(toolText(result)).toBe('Connect API error (500): boom');
  });

  it('rejects invalid arguments before calling the Connect API', async () => {
    const client = await openClient();

    // The SDK reports schema failures as a tool result with isError set.
    const missing = await client.callTool({ name: 'connect_lookup', arguments: {} });
    expect(missing.isError).toBe(true);
    const missingText = toolText(missing);
    expect(missingText).toContain('Input validation error');
    expect(missingText).toContain('recipients');

    const empty = await client.callTool({ name: 'connect_lookup', arguments: { recipients: [] } });
    expect(empty.isError).toBe(true);
    expect(toolText(empty)).toContain('Input validation error');

    expect(api.requests).toHaveLength(0);
  });

  it('rejects anonymous clients at the gate when anonymous access is disabled', async () => {
    const locked = await startMcpHttpServer(api.baseUrl, { CONNECT_MCP_ALLOW_ANONYMOUS: '' });

    // The gate covers the initialize handshake too, so connecting without a key fails.
    await expectRejection(
      connectClient(locked.url),
      'Missing x-api-key header',
    );
    await locked.close();
    expect(api.requests).toHaveLength(0);
  });

  it('enforces the anonymous quota across calls', async () => {
    const limited = await startMcpHttpServer(api.baseUrl, { CONNECT_MCP_ANON_RPM: '1' });
    closers.push(() => limited.close());
    const client = await connectClient(limited.url);
    closers.push(() => client.close());

    const first = await client.callTool({
      name: 'connect_lookup',
      arguments: { recipients: LOOKUP_RECIPIENTS },
    });
    expect(first.isError).toBeFalsy();

    await expectRejection(
      client.callTool({ name: 'connect_lookup', arguments: { recipients: LOOKUP_RECIPIENTS } }),
      'Anonymous MCP quota exceeded',
    );
    expect(api.requests).toHaveLength(1);
  });

  it('serves MCP requests through an allowlisted Host and rejects foreign hosts', async () => {
    const allowed = await probe(mcp.port, '/health', 'mcp.connect.quid.li');
    expect(allowed.status).toBe(200);
    expect(JSON.parse(allowed.body)).toEqual({ ok: true, service: 'quidli-connect-mcp' });

    const localhost = await probe(mcp.port, '/health', 'localhost');
    expect(localhost.status).toBe(200);

    const rejected = await probe(mcp.port, '/health', 'evil.example');
    expect(rejected.status).toBe(403);
    expect(rejected.body).toContain('Invalid Host: evil.example');
  });
});
