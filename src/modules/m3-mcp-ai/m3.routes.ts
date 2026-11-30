import { Router } from 'express';
import { requireAuth } from '../../shared/auth';
import { handleRpc } from './m3.rpc';

export const m3Router = Router();

m3Router.get('/health', (_req, res) => {
  res.json({ module: 'm3-mcp-ai', status: 'ok' });
});

/** MCP server: JSON-RPC 2.0 with tools/list and tools/call. Always 200, errors are in the body. */
m3Router.post('/rpc', requireAuth, async (req, res) => {
  res.json(await handleRpc(req.body));
});
