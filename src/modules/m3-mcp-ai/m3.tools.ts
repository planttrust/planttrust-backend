// M3's MCP tools. Each tool calls other modules only through their *.service.ts files.
// Used by POST /rpc (tools/list, tools/call) and, from the chat route, through callTool().

import { z } from 'zod';
import { listingService } from '../m2-marketplace/m2.service';

/** What a tool returns (the MCP tools/call result). */
export interface ToolResult {
  content: { type: 'text'; text: string }[];
  structuredContent?: unknown;
  isError?: boolean;
}

/** How a tool is described in tools/list. */
export interface ToolDescription {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

interface McpTool extends ToolDescription {
  /** Checks the arguments before run() is called. */
  args: z.ZodType<Record<string, unknown>>;
  run(args: Record<string, unknown>): Promise<ToolResult>;
}

const lkr = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });

const listOpenProjects: McpTool = {
  name: 'list_open_projects',
  description: 'Lists plantation projects that are open for investment.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  args: z.object({}).strict(),
  async run() {
    const listings = await listingService.list();
    const projects = listings.filter((listing) => listing.status === 'open');

    if (projects.length === 0) {
      return {
        content: [{ type: 'text', text: 'No projects are open for investment right now.' }],
        structuredContent: { projects },
      };
    }

    const lines = projects.map(
      (p) =>
        `- ${p.title} (${p.location}): goal LKR ${lkr.format(p.fundingGoal)}, ` +
        `raised LKR ${lkr.format(p.fundedAmount)}`,
    );
    const heading =
      projects.length === 1
        ? '1 project is open for investment:'
        : `${projects.length} projects are open for investment:`;
    return {
      content: [{ type: 'text', text: [heading, ...lines].join('\n') }],
      structuredContent: { projects },
    };
  },
};

const tools: McpTool[] = [listOpenProjects];

/** The tools for tools/list. */
export function listTools(): ToolDescription[] {
  return tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
}

export class UnknownToolError extends Error {}

export class InvalidToolArgumentsError extends Error {
  constructor(public readonly details: unknown) {
    super('Invalid tool arguments');
  }
}

/**
 * Runs a tool by name. Throws UnknownToolError or InvalidToolArgumentsError for bad input.
 * If the tool itself fails, the result has isError: true instead of throwing.
 */
export async function callTool(name: string, rawArgs: unknown = {}): Promise<ToolResult> {
  const tool = tools.find((t) => t.name === name);
  if (!tool) throw new UnknownToolError(`Unknown tool: ${name}`);

  const parsed = tool.args.safeParse(rawArgs);
  if (!parsed.success) throw new InvalidToolArgumentsError(z.flattenError(parsed.error));

  try {
    return await tool.run(parsed.data);
  } catch (err) {
    console.error(`M3 tool ${name} failed`, err);
    return {
      content: [{ type: 'text', text: 'Sorry, I could not get that information right now.' }],
      isError: true,
    };
  }
}
