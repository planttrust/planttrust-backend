import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../../app';
import { signToken } from '../../shared/auth';
import { listingService, type Listing } from '../m2-marketplace/m2.service';
import { scamService } from './m3.service';

const app = createApp();
const token = signToken({ id: 'test-m3-investor', role: 'investor' });

const rpc = (body: unknown) =>
  request(app)
    .post('/api/mcp-ai/rpc')
    .set('Authorization', `Bearer ${token}`)
    .send(body as object);

const listing = (overrides: Partial<Listing>): Listing =>
  ({
    projectId: 'p-1',
    title: 'Kandy Tea Plantation',
    location: 'Kandy',
    fundingGoal: 5_000_000,
    fundedAmount: 0,
    status: 'open',
    ...overrides,
  }) as Listing;

describe('m3-mcp-ai', () => {
  it('GET /api/mcp-ai/health returns ok', async () => {
    const res = await request(app).get('/api/mcp-ai/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ module: 'm3-mcp-ai', status: 'ok' });
  });

  it('scamService.riskCheck returns a risk level (stub)', async () => {
    const result = await scamService.riskCheck('project-1');
    expect(['low', 'medium', 'high']).toContain(result.level);
  });
});

describe('POST /api/mcp-ai/rpc', () => {
  it('needs a login', async () => {
    const res = await request(app)
      .post('/api/mcp-ai/rpc')
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect(res.status).toBe(401);
  });

  it('tools/list returns list_open_projects', async () => {
    const res = await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      jsonrpc: '2.0',
      id: 1,
      result: {
        tools: [
          {
            name: 'list_open_projects',
            description: expect.any(String),
            inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          },
        ],
      },
    });
  });

  it('tools/call list_open_projects returns only open projects from M2', async () => {
    vi.spyOn(listingService, 'list').mockResolvedValue([
      listing({ projectId: 'p-1', title: 'Kandy Tea Plantation', location: 'Kandy' }),
      listing({
        projectId: 'p-2',
        title: 'Galle Cinnamon',
        location: 'Galle',
        fundedAmount: 250_000,
        status: 'funded',
      }),
      listing({
        projectId: 'p-3',
        title: 'Funded Coconut',
        status: 'funded',
      }),
    ]);

    const res = await rpc({
      jsonrpc: '2.0',
      id: 'call-1',
      method: 'tools/call',
      params: { name: 'list_open_projects', arguments: {} },
    });

    expect(res.status).toBe(200);
    expect(res.body.id).toBe('call-1');

    const { content, structuredContent, isError } = res.body.result;

    expect(isError).toBeUndefined();
    expect(structuredContent.projects.map((p: Listing) => p.projectId)).toEqual(['p-1']);
    expect(content[0].type).toBe('text');
    expect(content[0].text).toContain('1 project is open for investment');
    expect(content[0].text).toContain('Kandy Tea Plantation (Kandy)');
    expect(content[0].text).not.toContain('Galle Cinnamon');
    expect(content[0].text).not.toContain('Funded Coconut');
  });

  it('arguments can be left out', async () => {
    vi.spyOn(listingService, 'list').mockResolvedValue([listing({})]);
    const res = await rpc({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'list_open_projects' },
    });
    expect(res.body.result.content[0].text).toContain('1 project is open for investment');
  });

  it('says so when no projects are open', async () => {
    vi.spyOn(listingService, 'list').mockResolvedValue([]);
    const res = await rpc({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'list_open_projects' },
    });
    expect(res.body.result).toEqual({
      content: [{ type: 'text', text: 'No projects are open for investment right now.' }],
      structuredContent: { projects: [] },
    });
  });

  it('returns isError when M2 fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(listingService, 'list').mockRejectedValue(new Error('M2 is down'));
    const res = await rpc({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'list_open_projects' },
    });
    expect(res.status).toBe(200);
    expect(res.body.result.isError).toBe(true);
  });

  it('-32601 for an unknown method', async () => {
    const res = await rpc({ jsonrpc: '2.0', id: 5, method: 'tools/delete' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: 5, error: { code: -32601 } });
  });

  it('-32602 for an unknown tool', async () => {
    const res = await rpc({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'delete_everything' },
    });
    expect(res.body).toMatchObject({ id: 6, error: { code: -32602 } });
  });

  it('-32602 for invalid tool arguments', async () => {
    const res = await rpc({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'list_open_projects', arguments: { district: 'Kandy' } },
    });
    expect(res.body).toMatchObject({ id: 7, error: { code: -32602 } });
  });

  it('-32602 when tools/call has no tool name', async () => {
    const res = await rpc({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: {} });
    expect(res.body).toMatchObject({ id: 8, error: { code: -32602 } });
  });

  it('-32600 for a request that is not JSON-RPC 2.0', async () => {
    const res = await rpc({ id: 9, method: 'tools/list' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ jsonrpc: '2.0', id: 9, error: { code: -32600 } });
  });

  it('-32600 with id null when the id is missing', async () => {
    const res = await rpc({ jsonrpc: '2.0', method: 'tools/list' });
    expect(res.body).toMatchObject({ id: null, error: { code: -32600 } });
  });

  it('-32600 for a batch request', async () => {
    const res = await rpc([{ jsonrpc: '2.0', id: 1, method: 'tools/list' }]);
    expect(res.body).toMatchObject({ id: null, error: { code: -32600 } });
  });

  it('400 INVALID_JSON for a body that is not JSON (shared error handler)', async () => {
    const res = await request(app)
      .post('/api/mcp-ai/rpc')
      .set('Authorization', `Bearer ${token}`)
      .set('Content-Type', 'application/json')
      .send('{"jsonrpc": "2.0",');
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_JSON');
  });
});
