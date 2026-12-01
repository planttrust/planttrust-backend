import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../app';
import { signToken } from '../../shared/auth';
import { prisma } from '../../shared/prisma';
import { listingService, type Listing } from '../m2-marketplace/m2.service';
import { chooseTool, HELP_REPLY } from './m3.chat';
import { scamService } from './m3.service';

const app = createApp();
const token = signToken({ id: 'test-m3-investor', role: 'investor' });

// Unique ids per run, so chat tests never clash with seed data or each other.
const chatUserA = `test-m3-chat-a-${randomUUID()}`;
const chatUserB = `test-m3-chat-b-${randomUUID()}`;
const tokenA = signToken({ id: chatUserA, role: 'investor' });
const tokenB = signToken({ id: chatUserB, role: 'company' });

const sendChat = (body: unknown, authToken = tokenA) =>
  request(app)
    .post('/api/mcp-ai/chat')
    .set('Authorization', `Bearer ${authToken}`)
    .send(body as object);

afterAll(async () => {
  await prisma.chatbotConversation.deleteMany({
    where: { userId: { in: [chatUserA, chatUserB] } },
  });
  await prisma.$disconnect();
});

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
    expect(structuredContent.projects.map((p: Listing) => p.projectId)).toEqual(['p-1', 'p-2']);
    expect(content[0].type).toBe('text');
    expect(content[0].text).toContain('2 projects are open for investment');
    expect(content[0].text).toContain('Kandy Tea Plantation (Kandy)');
    expect(content[0].text).toContain('Galle Cinnamon');
    expect(content[0].text).toContain('raised LKR 250,000');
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

describe('chooseTool (Sprint 1 keyword rules)', () => {
  it.each(['Which projects are open?', 'what can I invest in', 'show available listings'])(
    'picks list_open_projects for "%s"',
    (message) => {
      expect(chooseTool(message)).toBe('list_open_projects');
    },
  );

  it.each(['hello', 'what is the weather today?', 'reopening'])(
    'picks no tool for "%s"',
    (message) => {
      expect(chooseTool(message)).toBeNull();
    },
  );
});

describe('POST /api/mcp-ai/chat', () => {
  it('needs a login', async () => {
    const res = await request(app).post('/api/mcp-ai/chat').send({ message: 'hi' });
    expect(res.status).toBe(401);
  });

  it('answers "which projects are open?" with list_open_projects and starts a conversation', async () => {
    vi.spyOn(listingService, 'list').mockResolvedValue([
      listing({ projectId: 'p-1', title: 'Kandy Tea Plantation', location: 'Kandy' }),
      listing({ projectId: 'p-2', title: 'Funded Coconut', status: 'funded' }),
    ]);

    const res = await sendChat({ message: '  Which projects are open?  ' });

    expect(res.status).toBe(200);
    expect(res.body.conversationId).toEqual(expect.any(String));
    expect(res.body.toolUsed).toBe('list_open_projects');
    expect(res.body.reply).toContain('1 project is open for investment');
    expect(res.body.reply).toContain('Kandy Tea Plantation (Kandy)');
    expect(res.body.data.projects.map((p: Listing) => p.projectId)).toEqual(['p-1']);

    const saved = await prisma.chatbotConversation.findUniqueOrThrow({
      where: { id: res.body.conversationId },
    });
    expect(saved.userId).toBe(chatUserA);
    expect(saved.messages).toEqual([
      { role: 'user', text: 'Which projects are open?', at: expect.any(String) },
      {
        role: 'assistant',
        text: res.body.reply,
        toolUsed: 'list_open_projects',
        at: expect.any(String),
      },
    ]);
  });

  it('gives a help reply with no tool for other questions', async () => {
    const res = await sendChat({ message: 'hello' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ reply: HELP_REPLY, toolUsed: null, data: null });
  });

  it('adds to an existing conversation', async () => {
    const first = await sendChat({ message: 'hello' });
    vi.spyOn(listingService, 'list').mockResolvedValue([]);
    const second = await sendChat({
      message: 'which projects are open?',
      conversationId: first.body.conversationId,
    });

    expect(second.status).toBe(200);
    expect(second.body.conversationId).toBe(first.body.conversationId);
    expect(second.body.reply).toBe('No projects are open for investment right now.');

    const saved = await prisma.chatbotConversation.findUniqueOrThrow({
      where: { id: first.body.conversationId },
    });
    expect((saved.messages as unknown[]).length).toBe(4);
  });

  it("404 for another user's conversation", async () => {
    const mine = await sendChat({ message: 'hello' });
    const res = await sendChat(
      { message: 'hello', conversationId: mine.body.conversationId },
      tokenB,
    );
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
  });

  it('404 for a conversation that does not exist', async () => {
    const res = await sendChat({ message: 'hello', conversationId: randomUUID() });
    expect(res.status).toBe(404);
  });

  it.each([
    ['an empty message', { message: '   ' }],
    ['a missing message', {}],
    ['a message over 1000 characters', { message: 'a'.repeat(1001) }],
    ['a conversationId that is not a uuid', { message: 'hello', conversationId: 'abc' }],
  ])('400 VALIDATION_ERROR for %s', async (_case, body) => {
    const res = await sendChat(body);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('still replies when M2 fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(listingService, 'list').mockRejectedValue(new Error('M2 is down'));
    const res = await sendChat({ message: 'which projects are open?' });
    expect(res.status).toBe(200);
    expect(res.body.reply).toBe('Sorry, I could not get that information right now.');
    expect(res.body.data).toBeNull();
  });
});
