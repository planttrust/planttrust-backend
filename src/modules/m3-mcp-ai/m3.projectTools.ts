// M3's Sprint 2 tools: questions about one project. See contracts/m3-mcp-ai.md › MCP tools (Sprint 2).
// All three are read-only and call other modules only through their *.service.ts files.

import { z } from 'zod';
import type { AuthUser } from '../../shared/auth';
import { listingService } from '../m2-marketplace/m2.service';
import { projectService, type ProjectSummary } from '../m4-geofencing/m4.service';
import { trustIndexService } from '../m5-audit/m5.service';
import { lkr } from './m3.format';
import type { McpTool, ToolResult } from './m3.tools';

/** What get_escrow_status returns: the project's funding totals, never single investments. */
export interface ProjectEscrowStatus {
  projectId: string;
  title: string;
  status: 'open' | 'funded';
  fundingGoal: number;
  fundedAmount: number;
  remainingAmount: number;
  progressPct: number;
}

/** What get_trust_index returns. calculated is false while M5 only has its placeholder score. */
export interface ProjectTrustIndex {
  projectId: string;
  companyId: string;
  calculated: boolean;
  score: number | null;
  updatedAt: string | null;
}

export const PROJECT_NOT_FOUND = 'I could not find that project.';

const projectArgs = z.object({ projectId: z.uuid() }).strict();

const projectInputSchema = {
  type: 'object',
  properties: {
    projectId: { type: 'string', format: 'uuid', description: 'The project id.' },
  },
  required: ['projectId'],
  additionalProperties: false,
};

/**
 * Open and funded projects are public in the marketplace. Drafts and completed projects are only
 * for the company that owns them, admins and regulators.
 */
export function canSeeProject(project: ProjectSummary, user: AuthUser): boolean {
  if (project.status === 'open' || project.status === 'funded') return true;
  if (user.role === 'admin' || user.role === 'regulator') return true;
  return user.role === 'company' && project.companyId === user.id;
}

/** The project if this user may see it. A hidden project is treated exactly like a missing one. */
async function findVisibleProject(projectId: string, user: AuthUser) {
  const project = await projectService.getById(projectId);
  return project && canSeeProject(project, user) ? project : null;
}

function text(lines: string[]): ToolResult['content'] {
  return [{ type: 'text', text: lines.join('\n') }];
}

const getProject: McpTool = {
  name: 'get_project',
  description: 'Shows the details of one plantation project.',
  inputSchema: projectInputSchema,
  args: projectArgs,
  async run(args, user) {
    const { projectId } = projectArgs.parse(args);
    const project = await findVisibleProject(projectId, user);
    if (!project) {
      return { content: text([PROJECT_NOT_FOUND]), structuredContent: { project: null } };
    }

    return {
      content: text([
        `${project.title}:`,
        `- Location: ${project.location}, ${project.district} district`,
        `- Crop: ${project.cropType}`,
        `- Funding goal: LKR ${lkr.format(project.fundingGoal)}`,
        `- Expected return: ${project.expectedReturnPct}%`,
        `- Duration: ${project.durationMonths} months`,
        `- Status: ${project.status}`,
      ]),
      structuredContent: { project },
    };
  },
};

const getEscrowStatus: McpTool = {
  name: 'get_escrow_status',
  description: 'Shows how much of a project has been funded (project totals only).',
  inputSchema: projectInputSchema,
  args: projectArgs,
  async run(args, user) {
    const { projectId } = projectArgs.parse(args);
    const project = await findVisibleProject(projectId, user);
    if (!project) {
      return { content: text([PROJECT_NOT_FOUND]), structuredContent: { escrow: null } };
    }

    // Only marketplace projects (open, funded) have a listing with funding totals.
    const listing = await listingService.getById(projectId);
    if (!listing) {
      return {
        content: text([
          `${project.title} is not in the marketplace, so there is no funding information for it.`,
        ]),
        structuredContent: { escrow: null },
      };
    }

    const { fundingGoal, fundedAmount } = listing;
    const escrow: ProjectEscrowStatus = {
      projectId,
      title: listing.title,
      status: listing.status,
      fundingGoal,
      fundedAmount,
      remainingAmount: Math.max(0, fundingGoal - fundedAmount),
      progressPct:
        fundingGoal > 0 ? Math.min(100, Math.floor((fundedAmount / fundingGoal) * 100)) : 0,
    };

    return {
      content: text([
        `${escrow.title} funding:`,
        `- Raised: LKR ${lkr.format(fundedAmount)} of LKR ${lkr.format(fundingGoal)} (${escrow.progressPct}%)`,
        `- Remaining: LKR ${lkr.format(escrow.remainingAmount)}`,
        `- Status: ${escrow.status}`,
      ]),
      structuredContent: { escrow },
    };
  },
};

const getTrustIndex: McpTool = {
  name: 'get_trust_index',
  description: 'Shows the Trust Index of the company behind a project.',
  inputSchema: projectInputSchema,
  args: projectArgs,
  async run(args, user) {
    const { projectId } = projectArgs.parse(args);
    const project = await findVisibleProject(projectId, user);
    if (!project) {
      return { content: text([PROJECT_NOT_FOUND]), structuredContent: { trustIndex: null } };
    }

    const index = await trustIndexService.get(project.companyId);
    // Until Sprint 3, M5 returns a placeholder score of 50 with no components. That is not a real
    // score, so it is never shown to the user.
    const calculated = Object.keys(index.components).length > 0;
    const trustIndex: ProjectTrustIndex = {
      projectId,
      companyId: project.companyId,
      calculated,
      score: calculated ? index.score : null,
      updatedAt: calculated ? index.updatedAt : null,
    };

    const line = calculated
      ? `The Trust Index of the company behind ${project.title} is ${index.score} out of 100.`
      : `The Trust Index of the company behind ${project.title} has not been calculated yet.`;
    return { content: text([line]), structuredContent: { trustIndex } };
  },
};

export const projectTools: McpTool[] = [getProject, getEscrowStatus, getTrustIndex];
