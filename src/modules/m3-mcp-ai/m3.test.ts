import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../app';
import { signToken } from '../../shared/auth';
import { prisma } from '../../shared/prisma';
import { listingService, type Listing } from '../m2-marketplace/m2.service';
import { projectService, type ProjectSummary } from '../m4-geofencing/m4.service';
import { trustIndexService } from '../m5-audit/m5.service';
import {
  askWhichProjectReply,
  findNamedProject,
  HELP_REPLY,
  MAX_NAMES,
  planReply,
} from './m3.chat';
import { canSeeProject, PROJECT_NOT_FOUND } from './m3.projectTools';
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

  it('tools/list returns the four tools', async () => {
    const res = await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ jsonrpc: '2.0', id: 1 });

    const { tools } = res.body.result;
    expect(tools.map((t: { name: string }) => t.name)).toEqual([
      'list_open_projects',
      'get_project',
      'get_escrow_status',
      'get_trust_index',
    ]);
    expect(tools[0]).toEqual({
      name: 'list_open_projects',
      description: expect.any(String),
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    });
    expect(tools[1].inputSchema).toMatchObject({
      required: ['projectId'],
      additionalProperties: false,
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

// Listings used by the chat rules tests.
const pedroId = '4a0e0001-0000-4000-8000-000000000001';
const galleId = '4a0e0001-0000-4000-8000-000000000002';
const kandyId = '4a0e0001-0000-4000-8000-000000000003';
const namedListings = [
  listing({
    projectId: pedroId,
    title: 'Pedro hill-country tea replanting',
    location: 'Pedro, Nuwara Eliya',
  }),
  listing({ projectId: galleId, title: 'Baddegama Ceylon cinnamon garden', location: 'Baddegama' }),
  listing({ projectId: kandyId, title: 'Kandy tea estate', location: 'Kandy' }),
];

describe('findNamedProject', () => {
  it('finds a project by a word of its title or location', () => {
    expect(findNamedProject('tell me about Pedro', namedListings)).toEqual({
      kind: 'one',
      projectId: pedroId,
    });
    expect(findNamedProject('the CINNAMON one?', namedListings)).toEqual({
      kind: 'one',
      projectId: galleId,
    });
    expect(findNamedProject('anything in Nuwara Eliya', namedListings)).toEqual({
      kind: 'one',
      projectId: pedroId,
    });
  });

  it('picks the project with the most matching words', () => {
    expect(findNamedProject('kandy tea', namedListings)).toEqual({
      kind: 'one',
      projectId: kandyId,
    });
  });

  it('reports a tie between projects', () => {
    expect(findNamedProject('the tea project', namedListings)).toEqual({
      kind: 'several',
      titles: ['Pedro hill-country tea replanting', 'Kandy tea estate'],
    });
  });

  it('ignores common words such as project, estate and garden', () => {
    expect(findNamedProject('which estate or garden project?', namedListings)).toEqual({
      kind: 'none',
    });
  });

  it("does not count the rules' words or question words as name words", () => {
    // Every word here is a rule word (open, invest, trust, raised…) or a question word.
    const titled = [
      listing({ projectId: pedroId, title: 'Open Field Tea', location: 'Trust Hill' }),
      listing({ projectId: galleId, title: 'Available Funding Details', location: 'Raised Bay' }),
    ];
    expect(findNamedProject('Which projects are open? How much has it raised?', titled)).toEqual({
      kind: 'none',
    });
    expect(findNamedProject('can I trust them, what are the details?', titled)).toEqual({
      kind: 'none',
    });
    // The other words of the title still name it.
    expect(findNamedProject('tell me about the open field tea', titled)).toEqual({
      kind: 'one',
      projectId: pedroId,
    });
  });
});

describe('planReply (Sprint 2 rules)', () => {
  it.each([
    'Which projects are open?',
    'what can I invest in',
    'show available listings',
    'which projects are open for funding?',
  ])('uses list_open_projects for "%s"', (message) => {
    expect(planReply(message, namedListings)).toEqual({ kind: 'tool', tool: 'list_open_projects' });
  });

  it('lists the open projects for "Which projects are open?" when a title has "open" in it', () => {
    const withOpenTitle = [
      ...namedListings,
      listing({
        projectId: '4a0e0001-0000-4000-8000-000000000004',
        title: 'Open Field Tea',
        location: 'Hatton',
      }),
    ];
    expect(planReply('Which projects are open?', withOpenTitle)).toEqual({
      kind: 'tool',
      tool: 'list_open_projects',
    });
    expect(planReply('Tell me about Open Field Tea', withOpenTitle)).toEqual({
      kind: 'tool',
      tool: 'get_project',
      projectId: '4a0e0001-0000-4000-8000-000000000004',
    });
  });

  it.each([
    ['tell me about the Pedro project', 'get_project'],
    ['how much has Baddegama raised?', 'get_escrow_status'],
    ['what is in escrow for pedro', 'get_escrow_status'],
    ['can I trust the cinnamon company?', 'get_trust_index'],
    ['Pedro trust score and funding', 'get_trust_index'],
  ])('"%s" → %s with the named project', (message, tool) => {
    const plan = planReply(message, namedListings);
    expect(plan).toMatchObject({ kind: 'tool', tool });
    expect(plan).toHaveProperty('projectId');
  });

  it('uses the last project of the conversation for a follow-up', () => {
    expect(planReply('how much has it raised?', namedListings, kandyId)).toEqual({
      kind: 'tool',
      tool: 'get_escrow_status',
      projectId: kandyId,
    });
    expect(planReply('tell me more about it', namedListings, kandyId)).toEqual({
      kind: 'tool',
      tool: 'get_project',
      projectId: kandyId,
    });
  });

  it.each([
    ['I want to invest in something that grows fast', 'list_open_projects'],
    ['is it a good time to invest?', 'list_open_projects'],
  ])('"%s" with no earlier project → %s (it/this/that do not point back)', (message, tool) => {
    expect(planReply(message, namedListings)).toEqual({ kind: 'tool', tool });
  });

  it.each(['what is this?', 'tell me about it'])(
    'gives the help reply for "%s" when nothing was talked about yet',
    (message) => {
      expect(planReply(message, namedListings)).toEqual({ kind: 'help' });
    },
  );

  it('a named project wins over the last one', () => {
    expect(planReply('and the trust index of Pedro?', namedListings, kandyId)).toMatchObject({
      projectId: pedroId,
    });
  });

  it('asks which project when none is named and there is no earlier one', () => {
    expect(planReply('what is the trust index?', namedListings)).toEqual({
      kind: 'askWhichProject',
      titles: namedListings.map((l) => l.title),
    });
  });

  it('asks which project when two match equally', () => {
    expect(planReply('funding of the tea project', namedListings, pedroId)).toEqual({
      kind: 'askWhichProject',
      titles: ['Pedro hill-country tea replanting', 'Kandy tea estate'],
    });
  });

  it.each(['hello', 'what is the weather today?', 'reopening'])(
    'gives the help reply for "%s"',
    (message) => {
      expect(planReply(message, namedListings)).toEqual({ kind: 'help' });
    },
  );

  it('words the "which project" question', () => {
    expect(askWhichProjectReply(['A', 'B'])).toBe(
      'Which project do you mean? You can ask about: A, B.',
    );
    expect(askWhichProjectReply([])).toBe(
      'Which project do you mean? No projects are open for investment right now.',
    );
    const many = Array.from({ length: MAX_NAMES + 2 }, (_, i) => `P${i + 1}`);
    expect(askWhichProjectReply(many)).toBe(
      'Which project do you mean? You can ask about: P1, P2, P3, P4, P5 and 2 more.',
    );
  });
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

// ----- Sprint 2: tools about one project -----

const projectId = randomUUID();
const ownerCompanyId = 'test-m3-company-owner';

const project = (overrides: Partial<ProjectSummary> = {}): ProjectSummary => ({
  id: projectId,
  companyId: ownerCompanyId,
  title: 'Kandy Tea Plantation',
  location: 'Kandy',
  fundingGoal: 5_000_000,
  status: 'open',
  district: 'Kandy',
  cropType: 'Tea',
  photoUrl: null,
  expectedReturnPct: 11,
  durationMonths: 36,
  anchorId: null,
  ...overrides,
});

const callProjectTool = (name: string, args: unknown, authToken = token) =>
  request(app)
    .post('/api/mcp-ai/rpc')
    .set('Authorization', `Bearer ${authToken}`)
    .send({ jsonrpc: '2.0', id: 'p', method: 'tools/call', params: { name, arguments: args } });

const companyOwnerToken = signToken({ id: ownerCompanyId, role: 'company' });
const otherCompanyToken = signToken({ id: 'test-m3-company-other', role: 'company' });
const adminToken = signToken({ id: 'test-m3-admin', role: 'admin' });
const regulatorToken = signToken({ id: 'test-m3-regulator', role: 'regulator' });

describe('canSeeProject (who may see a project)', () => {
  const investor = { id: 'i-1', role: 'investor' } as const;
  const owner = { id: ownerCompanyId, role: 'company' } as const;
  const otherCompany = { id: 'c-2', role: 'company' } as const;
  const admin = { id: 'a-1', role: 'admin' } as const;
  const regulator = { id: 'r-1', role: 'regulator' } as const;

  it.each(['open', 'funded'] as const)('everyone sees a %s project', (status) => {
    for (const user of [investor, owner, otherCompany, admin, regulator]) {
      expect(canSeeProject(project({ status }), user)).toBe(true);
    }
  });

  it.each(['draft', 'completed'] as const)(
    'only the owner company, admins and regulators see a %s project',
    (status) => {
      expect(canSeeProject(project({ status }), owner)).toBe(true);
      expect(canSeeProject(project({ status }), admin)).toBe(true);
      expect(canSeeProject(project({ status }), regulator)).toBe(true);
      expect(canSeeProject(project({ status }), investor)).toBe(false);
      expect(canSeeProject(project({ status }), otherCompany)).toBe(false);
    },
  );

  it('an investor whose id equals the company id still cannot see a draft', () => {
    expect(
      canSeeProject(project({ status: 'draft' }), { id: ownerCompanyId, role: 'investor' }),
    ).toBe(false);
  });
});

describe.each(['get_project', 'get_escrow_status', 'get_trust_index'])(
  '%s: arguments and access',
  (name) => {
    it.each([
      ['no arguments', undefined],
      ['a missing projectId', {}],
      ['a projectId that is not a uuid', { projectId: 'abc' }],
      ['an extra field', { projectId, district: 'Kandy' }],
    ])('-32602 for %s', async (_case, args) => {
      const res = await callProjectTool(name, args);
      expect(res.body).toMatchObject({ id: 'p', error: { code: -32602 } });
    });

    it('says "not found" for a project that does not exist', async () => {
      vi.spyOn(projectService, 'getById').mockResolvedValue(null);
      const res = await callProjectTool(name, { projectId });
      expect(res.body.result.content[0].text).toBe(PROJECT_NOT_FOUND);
      expect(res.body.result.isError).toBeUndefined();
      expect(Object.values(res.body.result.structuredContent)).toEqual([null]);
    });

    it("gives the same answer for another company's draft, and asks no other module", async () => {
      vi.spyOn(projectService, 'getById').mockResolvedValue(project({ status: 'draft' }));
      const listing = vi.spyOn(listingService, 'getById');
      const trust = vi.spyOn(trustIndexService, 'get');

      const res = await callProjectTool(name, { projectId }, otherCompanyToken);

      expect(res.body.result.content[0].text).toBe(PROJECT_NOT_FOUND);
      expect(Object.values(res.body.result.structuredContent)).toEqual([null]);
      expect(listing).not.toHaveBeenCalled();
      expect(trust).not.toHaveBeenCalled();
    });

    it('returns isError when M4 fails', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.spyOn(projectService, 'getById').mockRejectedValue(new Error('M4 is down'));
      const res = await callProjectTool(name, { projectId });
      expect(res.status).toBe(200);
      expect(res.body.result.isError).toBe(true);
    });
  },
);

describe('get_project', () => {
  it('returns the project from M4 with a readable summary', async () => {
    const getById = vi.spyOn(projectService, 'getById').mockResolvedValue(project());

    const res = await callProjectTool('get_project', { projectId });

    expect(getById).toHaveBeenCalledWith(projectId);
    expect(res.body.result.structuredContent).toEqual({ project: project() });
    expect(res.body.result.content[0].text).toBe(
      [
        'Kandy Tea Plantation:',
        '- Location: Kandy, Kandy district',
        '- Crop: Tea',
        '- Funding goal: LKR 5,000,000',
        '- Expected return: 11%',
        '- Duration: 36 months',
        '- Status: open',
      ].join('\n'),
    );
  });

  it.each([
    ['the owner company', companyOwnerToken],
    ['an admin', adminToken],
    ['a regulator', regulatorToken],
  ])('shows a draft to %s', async (_who, authToken) => {
    vi.spyOn(projectService, 'getById').mockResolvedValue(project({ status: 'draft' }));
    const res = await callProjectTool('get_project', { projectId }, authToken);
    expect(res.body.result.structuredContent.project.status).toBe('draft');
  });
});

describe('get_escrow_status', () => {
  it('returns the funding totals from M2', async () => {
    vi.spyOn(projectService, 'getById').mockResolvedValue(project());
    vi.spyOn(listingService, 'getById').mockResolvedValue(
      listing({ projectId, fundingGoal: 5_000_000, fundedAmount: 1_250_000 }),
    );

    const res = await callProjectTool('get_escrow_status', { projectId });

    expect(res.body.result.structuredContent).toEqual({
      escrow: {
        projectId,
        title: 'Kandy Tea Plantation',
        status: 'open',
        fundingGoal: 5_000_000,
        fundedAmount: 1_250_000,
        remainingAmount: 3_750_000,
        progressPct: 25,
      },
    });
    expect(res.body.result.content[0].text).toBe(
      [
        'Kandy Tea Plantation funding:',
        '- Raised: LKR 1,250,000 of LKR 5,000,000 (25%)',
        '- Remaining: LKR 3,750,000',
        '- Status: open',
      ].join('\n'),
    );
  });

  it('rounds the progress down and never goes below 0 remaining or over 100%', async () => {
    vi.spyOn(projectService, 'getById').mockResolvedValue(project({ status: 'funded' }));
    vi.spyOn(listingService, 'getById').mockResolvedValue(
      listing({ projectId, status: 'funded', fundingGoal: 3, fundedAmount: 4 }),
    );
    const res = await callProjectTool('get_escrow_status', { projectId });
    expect(res.body.result.structuredContent.escrow).toMatchObject({
      remainingAmount: 0,
      progressPct: 100,
    });

    vi.spyOn(listingService, 'getById').mockResolvedValue(
      listing({ projectId, fundingGoal: 3, fundedAmount: 2 }),
    );
    const second = await callProjectTool('get_escrow_status', { projectId });
    expect(second.body.result.structuredContent.escrow.progressPct).toBe(66);
  });

  it('says there is no funding information for a project outside the marketplace', async () => {
    vi.spyOn(projectService, 'getById').mockResolvedValue(project({ status: 'completed' }));
    vi.spyOn(listingService, 'getById').mockResolvedValue(null);

    const res = await callProjectTool('get_escrow_status', { projectId }, adminToken);

    expect(res.body.result.structuredContent).toEqual({ escrow: null });
    expect(res.body.result.content[0].text).toBe(
      'Kandy Tea Plantation is not in the marketplace, so there is no funding information for it.',
    );
  });
});

describe('get_trust_index', () => {
  it("never shows M5's placeholder score (no components) as a real score", async () => {
    vi.spyOn(projectService, 'getById').mockResolvedValue(project());
    const get = vi.spyOn(trustIndexService, 'get');

    const res = await callProjectTool('get_trust_index', { projectId });

    // The real M5 stub runs here: score 50 with no components.
    expect(get).toHaveBeenCalledWith(ownerCompanyId);
    expect(res.body.result.structuredContent).toEqual({
      trustIndex: {
        projectId,
        companyId: ownerCompanyId,
        calculated: false,
        score: null,
        updatedAt: null,
      },
    });
    expect(res.body.result.content[0].text).toBe(
      'The Trust Index of the company behind Kandy Tea Plantation has not been calculated yet.',
    );
  });

  it('shows a calculated score', async () => {
    vi.spyOn(projectService, 'getById').mockResolvedValue(project());
    vi.spyOn(trustIndexService, 'get').mockResolvedValue({
      companyId: ownerCompanyId,
      score: 82,
      components: { progressReports: 90 },
      updatedAt: '2026-12-20T10:00:00.000Z',
    });

    const res = await callProjectTool('get_trust_index', { projectId });

    expect(res.body.result.structuredContent.trustIndex).toEqual({
      projectId,
      companyId: ownerCompanyId,
      calculated: true,
      score: 82,
      updatedAt: '2026-12-20T10:00:00.000Z',
    });
    expect(res.body.result.content[0].text).toBe(
      'The Trust Index of the company behind Kandy Tea Plantation is 82 out of 100.',
    );
  });
});

describe('POST /api/mcp-ai/chat (Sprint 2: one project)', () => {
  const pedro = (overrides: Partial<ProjectSummary> = {}) =>
    project({
      id: pedroId,
      title: 'Pedro hill-country tea replanting',
      location: 'Pedro, Nuwara Eliya',
      ...overrides,
    });

  it('answers about a named project, remembers it, and uses it for a follow-up', async () => {
    vi.spyOn(listingService, 'list').mockResolvedValue(namedListings);
    vi.spyOn(projectService, 'getById').mockResolvedValue(pedro());
    vi.spyOn(listingService, 'getById').mockResolvedValue(
      listing({
        projectId: pedroId,
        title: 'Pedro hill-country tea replanting',
        fundingGoal: 12_000_000,
        fundedAmount: 3_000_000,
      }),
    );

    const first = await sendChat({ message: 'Tell me about Pedro' });
    expect(first.status).toBe(200);
    expect(first.body.toolUsed).toBe('get_project');
    expect(first.body.reply).toContain('Pedro hill-country tea replanting:');
    expect(first.body.data.project.id).toBe(pedroId);

    const second = await sendChat({
      message: 'How much has it raised?',
      conversationId: first.body.conversationId,
    });
    expect(second.body.toolUsed).toBe('get_escrow_status');
    expect(second.body.reply).toContain('Raised: LKR 3,000,000 of LKR 12,000,000 (25%)');

    const saved = await prisma.chatbotConversation.findUniqueOrThrow({
      where: { id: first.body.conversationId },
    });
    const messages = saved.messages as { role: string; toolUsed?: string; projectId?: string }[];
    expect(messages.filter((m) => m.role === 'assistant')).toEqual([
      expect.objectContaining({ toolUsed: 'get_project', projectId: pedroId }),
      expect.objectContaining({ toolUsed: 'get_escrow_status', projectId: pedroId }),
    ]);
  });

  it('answers the trust index question without showing the placeholder score', async () => {
    vi.spyOn(listingService, 'list').mockResolvedValue(namedListings);
    vi.spyOn(projectService, 'getById').mockResolvedValue(pedro());

    const res = await sendChat({ message: 'Can I trust the Pedro company?' });

    expect(res.body.toolUsed).toBe('get_trust_index');
    expect(res.body.reply).toBe(
      'The Trust Index of the company behind Pedro hill-country tea replanting has not been calculated yet.',
    );
    expect(res.body.data.trustIndex.score).toBeNull();
  });

  it('lists the open projects for "I want to invest in something that grows fast"', async () => {
    vi.spyOn(listingService, 'list').mockResolvedValue(namedListings);
    const res = await sendChat({ message: 'I want to invest in something that grows fast' });
    expect(res.body.toolUsed).toBe('list_open_projects');
    expect(res.body.reply).toContain('3 projects are open for investment');
  });

  it('asks which project when it is not clear, with no tool', async () => {
    vi.spyOn(listingService, 'list').mockResolvedValue(namedListings);
    const getById = vi.spyOn(projectService, 'getById');

    const res = await sendChat({ message: 'What is the trust index?' });

    expect(res.body).toMatchObject({ toolUsed: null, data: null });
    expect(res.body.reply).toBe(askWhichProjectReply(namedListings.map((l) => l.title)));
    expect(getById).not.toHaveBeenCalled();
  });

  it('does not remember a project the user may not see', async () => {
    vi.spyOn(listingService, 'list').mockResolvedValue(namedListings);
    // M2 still lists it, but M4 now says it is a draft of another company.
    vi.spyOn(projectService, 'getById').mockResolvedValue(pedro({ status: 'draft' }));

    const first = await sendChat({ message: 'Tell me about Pedro' });
    expect(first.body.reply).toBe(PROJECT_NOT_FOUND);

    const saved = await prisma.chatbotConversation.findUniqueOrThrow({
      where: { id: first.body.conversationId },
    });
    const messages = saved.messages as { role: string; projectId?: string }[];
    expect(messages.at(-1)).not.toHaveProperty('projectId');
  });

  it('falls back to the help reply instead of failing when reading the listings fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(listingService, 'list').mockRejectedValue(new Error('M2 is down'));
    const res = await sendChat({ message: 'Tell me about Pedro' });
    expect(res.status).toBe(200);
    // Without the listings "Pedro" can't be recognised, so there is no project to ask about.
    expect(res.body).toMatchObject({ reply: HELP_REPLY, toolUsed: null, data: null });
  });
});
