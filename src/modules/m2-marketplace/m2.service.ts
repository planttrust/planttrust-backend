// Module 2 – Investor Marketplace & Escrow
// Owner: M2

/**
 * Public project information required from M4.
 * This interface must be aligned with the updated M4 contract.
 */
interface M4Project {
  id: string;
  title: string;
  location: string;
  district: string;
  cropType: string;
  fundingGoal: number;
  expectedReturnPct: number;
  durationMonths: number;
  photoUrl: string | null;
  status: 'open' | 'funded';
  anchorId: string | null;
}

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
 * Converts an M4 project into a public M2 marketplace listing.
 */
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

export interface EscrowReleaseResult {
  projectId: string;
  reportId: string;
  status: 'RELEASED' | 'BLOCKED';
  amount: number;
}

export const listingService = {
  /** Open and funded projects for the marketplace and M3 assistant. */
  async list(): Promise<Listing[]> {
    // TODO: Connect to M4 projectService.listOpen() after its contract update.
    return [];
  },
};

export const escrowService = {
  /** Releases escrowed money after M4 approves a progress report. */
  async release(projectId: string, reportId: string): Promise<EscrowReleaseResult> {
    // STUB: Real implementation is planned for Sprint 3.
    return { projectId, reportId, status: 'RELEASED', amount: 0 };
  },
};

// Exported for unit testing.
export { toListing };
