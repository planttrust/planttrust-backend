import { prisma } from '../../shared/prisma';
import { hashEvent } from './m5.hashing';

export type AnchorType =
  | 'PROJECT_REGISTERED'
  | 'DOCUMENT_UPLOADED'
  | 'KYC_DECISION'
  | 'INVESTMENT_CREATED'
  | 'ESCROW_STATE_CHANGED'
  | 'PROGRESS_REPORT'
  | 'CERTIFICATE'
  | 'SCAM_FLAG'
  | 'OWNERSHIP_TRANSFER';
export interface AnchorReceipt {
  anchorId: string;
  hash: string;
  status: 'pending' | 'anchored';
  txHash: string | null;
}

export interface MintReceipt {
  nftId: string;
  txHash: string;
  investorId: string;
  projectId: string;
  stake: number;
  escrowRef: string;
}

export interface TrustIndex {
  companyId: string;
  score: number;
  components: Record<string, number>;
  updatedAt: string;
}

interface DashboardSummary {
  anchoredEvents: number;
  pendingAnchors: number;
  companies: TrustIndex[];
}

const verificationFields = {
  hash: true,
  status: true,
  txHash: true,
  ledgerIndex: true,
  anchoredAt: true,
} as const;

function serializeAuditVerification(record: {
  hash: string;
  status: 'pending' | 'anchored';
  txHash: string | null;
  ledgerIndex: bigint | null;
  anchoredAt: Date | null;
}) {
  return {
    ...record,
    ledgerIndex: record.ledgerIndex?.toString() ?? null,
    anchoredAt: record.anchoredAt?.toISOString() ?? null,
  };
}

export async function getAuditVerification(hash: string) {
  const record = await prisma.auditTrail.findUnique({
    where: { hash },
    select: verificationFields,
  });
  return record ? serializeAuditVerification(record) : null;
}

export async function getAuditDashboard(): Promise<DashboardSummary> {
  const counts = await prisma.auditTrail.groupBy({
    by: ['status'],
    _count: { _all: true },
  });

  return {
    anchoredEvents: counts.find(({ status }) => status === 'anchored')?._count._all ?? 0,
    pendingAnchors: counts.find(({ status }) => status === 'pending')?._count._all ?? 0,
    companies: [],
  };
}

export async function getRecentAuditEvents() {
  const rows = await prisma.auditTrail.findMany({
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: 20,
    select: { ...verificationFields, type: true, createdAt: true },
  });

  return rows.map(({ createdAt, type, ...record }) => ({
    ...serializeAuditVerification(record),
    type,
    createdAt: createdAt.toISOString(),
  }));
}

export const auditService = {
  /** Records an event's SHA-256 hash for on-chain anchoring. Every module calls this. */
  async anchor(type: AnchorType, refId: string, data: unknown): Promise<AnchorReceipt> {
    const hash = hashEvent(type, refId, data);

    // The unique hash lets concurrent callers insert at most one row.
    await prisma.auditTrail.createMany({
      data: { type, refId, hash },
      skipDuplicates: true,
    });
    const row = await prisma.auditTrail.findUniqueOrThrow({
      where: { hash },
      select: { id: true, hash: true, status: true, txHash: true },
    });

    return { anchorId: row.id, hash: row.hash, status: row.status, txHash: row.txHash };
  },

  /** Mints the investor's NFT for a funded investment (Sprint 4). */
  async mint(
    investorId: string,
    projectId: string,
    stake: number,
    escrowRef: string,
  ): Promise<MintReceipt> {
    // STUB (until Sprint 4): nothing is minted.
    return {
      nftId: `stub-nft-${projectId}-${investorId}`,
      txHash: 'stub',
      investorId,
      projectId,
      stake,
      escrowRef,
    };
  },
};

export const trustIndexService = {
  /** A company's current Trust Index (0–100). */
  async get(companyId: string): Promise<TrustIndex> {
    // STUB (until Sprint 3): every company scores 50.
    return { companyId, score: 50, components: {}, updatedAt: new Date().toISOString() };
  },

  /** Recalculates the Trust Index after a company event (Sprint 3). */
  async recalculate(companyId: string): Promise<TrustIndex> {
    // STUB (until Sprint 3).
    return trustIndexService.get(companyId);
  },
};
