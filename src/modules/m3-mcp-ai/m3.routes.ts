import { Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../../shared/auth';
import { unauthorized } from '../../shared/errors';
import { chat } from './m3.chat';
import { handleRpc } from './m3.rpc';

export const m3Router = Router();

m3Router.get('/health', (_req, res) => {
  res.json({ module: 'm3-mcp-ai', status: 'ok' });
});

/** MCP server: JSON-RPC 2.0 with tools/list and tools/call. Always 200, errors are in the body. */
m3Router.post('/rpc', requireAuth, async (req, res) => {
  if (!req.user) throw unauthorized();
  res.json(await handleRpc(req.body, req.user));
});

const chatBody = z.object({
  message: z.string().trim().min(1).max(1000),
  conversationId: z.uuid().optional(),
});

/** The chatbot screen: answers a question and saves it in the user's conversation. */
m3Router.post('/chat', requireAuth, async (req, res) => {
  if (!req.user) throw unauthorized();
  const { message, conversationId } = chatBody.parse(req.body);
  res.json(await chat(req.user, message, conversationId));
});
