// JSON-RPC 2.0 handler for POST /api/mcp-ai/rpc (MCP methods tools/list and tools/call).
// See contracts/m3-mcp-ai.md. Errors are returned inside the JSON-RPC response, never thrown.

import { z } from 'zod';
import type { AuthUser } from '../../shared/auth';
import { callTool, InvalidToolArgumentsError, listTools, UnknownToolError } from './m3.tools';

export const RPC_ERRORS = {
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
} as const;

type RpcId = string | number | null;

export type RpcResponse =
  | { jsonrpc: '2.0'; id: RpcId; result: unknown }
  | { jsonrpc: '2.0'; id: RpcId; error: { code: number; message: string; data?: unknown } };

const rpcRequest = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.union([z.string(), z.number()]),
  method: z.string(),
  params: z.record(z.string(), z.unknown()).optional(),
});

const toolsCallParams = z.object({
  name: z.string().min(1),
  arguments: z.record(z.string(), z.unknown()).optional(),
});

const ok = (id: RpcId, result: unknown): RpcResponse => ({ jsonrpc: '2.0', id, result });

const fail = (id: RpcId, code: number, message: string, data?: unknown): RpcResponse => ({
  jsonrpc: '2.0',
  id,
  error: data === undefined ? { code, message } : { code, message, data },
});

/** The request's id if it is usable, so even an error reply can be matched to its request. */
function readId(body: unknown): RpcId {
  if (typeof body !== 'object' || body === null) return null;
  const id = (body as { id?: unknown }).id;
  return typeof id === 'string' || typeof id === 'number' ? id : null;
}

/** user is the logged-in user; tools use it to answer only what that user may see. */
export async function handleRpc(body: unknown, user: AuthUser): Promise<RpcResponse> {
  if (Array.isArray(body)) {
    return fail(null, RPC_ERRORS.INVALID_REQUEST, 'Batch requests are not supported');
  }

  const parsed = rpcRequest.safeParse(body);
  if (!parsed.success) {
    return fail(
      readId(body),
      RPC_ERRORS.INVALID_REQUEST,
      'Invalid JSON-RPC 2.0 request',
      z.flattenError(parsed.error),
    );
  }
  const { id, method, params } = parsed.data;

  try {
    switch (method) {
      case 'tools/list':
        return ok(id, { tools: listTools() });

      case 'tools/call': {
        const call = toolsCallParams.safeParse(params ?? {});
        if (!call.success) {
          return fail(
            id,
            RPC_ERRORS.INVALID_PARAMS,
            'Invalid params for tools/call',
            z.flattenError(call.error),
          );
        }
        return ok(id, await callTool(call.data.name, call.data.arguments ?? {}, user));
      }

      default:
        return fail(id, RPC_ERRORS.METHOD_NOT_FOUND, `Method not found: ${method}`);
    }
  } catch (err) {
    if (err instanceof UnknownToolError) {
      return fail(id, RPC_ERRORS.INVALID_PARAMS, err.message);
    }
    if (err instanceof InvalidToolArgumentsError) {
      return fail(id, RPC_ERRORS.INVALID_PARAMS, err.message, err.details);
    }
    console.error('M3 rpc failed', err);
    return fail(id, RPC_ERRORS.INTERNAL_ERROR, 'Internal error');
  }
}
