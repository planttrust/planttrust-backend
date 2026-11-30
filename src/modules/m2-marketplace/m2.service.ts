// Module 2 – Investor Marketplace & Escrow
// Owner: M2

import type { ProjectSummary } from '../m4-geofencing/m4.service';
import { projectService } from '../m4-geofencing/m4.service';

type M4Project = Omit<
  Pick<
    ProjectSummary,
    | 'id'
    | 'title'
    | 'location'
    | 'district'
    | 'cropType'
    | 'fundingGoal'
    | 'expectedReturnPct'
    | 'durationMonths'
    | 'photoUrl'
    | 'anchorId'
  >,
  never
> & {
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

function toListing(project: M4Project): Listing {
  return {
    projectId: project.id,
    title: project.title,
    location: project.location,
    district: project.district,
    crop: project.cropType,
    fundingGoal: project.fundingGoal,
    fundedAmount: 0,
    expectedReturn: project.expectedReturnPct,
    duration: project.durationMonths,
    photo: project.photoUrl,
    status: project.status,
    anchorId: project.anchorId,
    trustIndex: null,
    riskRank: null,
    certificateStatus: 'none',
  };
}

function isMarketplaceProject(
  project: ProjectSummary,
): project is ProjectSummary & { status: 'open' | 'funded' } {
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

    return projects.filter(isMarketplaceProject).map(toListing);
  },

  /** One public marketplace listing, or null if unavailable. */
  async getById(projectId: string): Promise<Listing | null> {
    const project = await projectService.getById(projectId);

    if (!project || !isMarketplaceProject(project)) {
      return null;
    }

    return toListing(project);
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
