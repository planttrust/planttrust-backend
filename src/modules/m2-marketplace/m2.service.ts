// Module 2 – Investor Marketplace & Escrow
// Owner: M2

import type { Prisma } from '@prisma/client';
import type { ProjectSummary } from '../m4-geofencing/m4.service';
import { projectService } from '../m4-geofencing/m4.service';
import { investmentService } from './m2.investmentService';
import { moneyOf } from './m2.money';

type M4Project = ProjectSummary & {
  status: 'open' | 'funded';
};

export interface Listing {
  projectId: string;
  title: string;
  location: string;
  district: string;
  crop: string;
  fundingGoal: number;
  fundedAmount: number;
  expectedReturn: number;
  duration: number;
  photo: string | null;
  status: 'open' | 'funded';
  anchorId: string | null;
  trustIndex: number | null;
  riskRank: number | null;
  certificateStatus: 'active' | 'revoked' | 'none';
}

/**
 * `fundedAmount` is a Decimal (contract 2.1) and becomes a number only here, at the API boundary.
 * The status is raised to 'funded' when fundedAmount >= fundingGoal, compared exactly.
 */
function toListing(project: M4Project, fundedAmount: Prisma.Decimal = moneyOf(0)): Listing {
  const goal = moneyOf(project.fundingGoal);
  return {
    projectId: project.id,
    title: project.title,
    location: project.location,
    district: project.district,
    crop: project.cropType,
    fundingGoal: project.fundingGoal,
    fundedAmount: fundedAmount.toNumber(),
    expectedReturn: project.expectedReturnPct,
    duration: project.durationMonths,
    photo: project.photoUrl,
    status: project.status === 'funded' || fundedAmount.gte(goal) ? 'funded' : 'open',
    anchorId: project.anchorId,
    trustIndex: null,
    riskRank: null,
    certificateStatus: 'none',
  };
}

function isMarketplaceProject(project: ProjectSummary): project is M4Project {
  return project.status === 'open' || project.status === 'funded';
}

export interface EscrowReleaseResult {
  projectId: string;
  reportId: string;
  status: 'RELEASED' | 'BLOCKED';
  amount: number;
}

export const listingService = {
  /** Open and funded projects for the marketplace and M3 assistant. */
  async list(): Promise<Listing[]> {
    const projects = await projectService.listOpen();

    const marketplace = projects.filter(isMarketplaceProject);
    const funded = await investmentService.fundedAmountsByProject(marketplace.map((p) => p.id));

    return marketplace.map((p) => toListing(p, funded.get(p.id)));
  },

  /** One public marketplace listing, or null if unavailable. */
  async getById(projectId: string): Promise<Listing | null> {
    const project = await projectService.getById(projectId);

    if (!project || !isMarketplaceProject(project)) {
      return null;
    }

    const funded = await investmentService.fundedAmountsByProject([project.id]);
    return toListing(project, funded.get(project.id));
  },
};

export const escrowService = {
  /** Releases escrowed money after M4 approves a progress report. */
  async release(projectId: string, reportId: string): Promise<EscrowReleaseResult> {
    // STUB: Real implementation is planned for Sprint 3.
    return { projectId, reportId, status: 'RELEASED', amount: 0 };
  },
};

export { toListing };
