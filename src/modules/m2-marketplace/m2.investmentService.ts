// Module 2 – Investments: creation, and reading for investors and admins.
// State changes (commit, cancel) live in m2.escrowService.ts. M1, M4 and M5 are used only through
// their exported services. Audit calls happen after the transaction has committed.

import {
  Prisma,
  type EscrowRecord,
  type EscrowState,
  type EscrowStateTransition,
  type Investment,
} from '@prisma/client';
import type { AuthUser } from '../../shared/auth';
import { conflict, forbidden, notFoundError } from '../../shared/errors';
import { prisma } from '../../shared/prisma';
import { userService } from '../m1-users/m1.service';
import { projectService } from '../m4-geofencing/m4.service';
import { auditService, trustIndexService } from '../m5-audit/m5.service';
import { moneyOf } from './m2.money';

/** Escrow states that count toward the funding goal (contract 2.1). */
export const FUNDED_STATES: EscrowState[] = ['COMMITTED', 'LOCKED', 'RELEASED'];

/** Escrow states that reserve funding capacity: the funded states plus PENDING. CANCELLED frees it. */
export const RESERVED_STATES: EscrowState[] = ['PENDING', ...FUNDED_STATES];

export interface InvestmentView {
  id: string;
  investorId: string;
  projectId: string;
  amount: number; // LKR
  trustIndexSnapshot: number | null;
  state: EscrowState;
  createdAt: string;
}

export interface TransitionView {
  id: string;
  from: EscrowState | null;
  to: EscrowState;
  actorId: string;
  reason: string;
  reportId: string | null;
  previousHash: string;
  transitionHash: string;
  createdAt: string;
}

export interface InvestmentDetailView extends InvestmentView {
  transitions: TransitionView[];
}

type InvestmentWithEscrow = Investment & { escrowRecord: EscrowRecord };
type InvestmentWithHistory = Investment & {
  escrowRecord: EscrowRecord & { transitions: EscrowStateTransition[] };
};

function toView(investment: InvestmentWithEscrow): InvestmentView {
  return {
    id: investment.id,
    investorId: investment.investorId,
    projectId: investment.projectId,
    amount: moneyOf(investment.amount).toNumber(), // JSON boundary: Decimal -> number
    trustIndexSnapshot: investment.trustIndexSnapshot,
    state: investment.escrowRecord.state,
    createdAt: investment.createdAt.toISOString(),
  };
}

function toDetail(investment: InvestmentWithHistory): InvestmentDetailView {
  return {
    ...toView(investment),
    transitions: investment.escrowRecord.transitions.map((t) => ({
      id: t.id,
      from: t.fromState,
      to: t.toState,
      actorId: t.actorId,
      reason: t.reason,
      reportId: t.reportId,
      previousHash: t.previousHash,
      transitionHash: t.transitionHash,
      createdAt: t.createdAt.toISOString(),
    })),
  };
}

/** Sum of the investments of a project whose escrow is in one of `states`, read through `client`. */
async function sumByState(
  client: Pick<Prisma.TransactionClient, 'investment'>,
  projectId: string,
  states: EscrowState[],
): Promise<Prisma.Decimal> {
  const result = await client.investment.aggregate({
    where: { projectId, escrowRecord: { is: { state: { in: states } } } },
    _sum: { amount: true },
  });
  return moneyOf(result._sum.amount ?? 0);
}

/** Funded amount (contract 2.1): COMMITTED, LOCKED and RELEASED. This is the public fundedAmount. */
export function fundedAmountOf(
  client: Pick<Prisma.TransactionClient, 'investment'>,
  projectId: string,
): Promise<Prisma.Decimal> {
  return sumByState(client, projectId, FUNDED_STATES);
}

/** Reserved amount (contract 2.1): PENDING, COMMITTED, LOCKED and RELEASED. Not the public fundedAmount. */
export function reservedAmountOf(
  client: Pick<Prisma.TransactionClient, 'investment'>,
  projectId: string,
): Promise<Prisma.Decimal> {
  return sumByState(client, projectId, RESERVED_STATES);
}

/**
 * Takes a PostgreSQL transaction-level advisory lock for one project. Requests for the same project
 * wait for each other; other projects are not blocked. The lock is released automatically when the
 * surrounding transaction commits or rolls back. The key is a stable 64-bit hash of the project id.
 */
export async function lockProjectFunding(
  tx: Pick<Prisma.TransactionClient, '$executeRaw'>,
  projectId: string,
): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'m2:project-funding:' + projectId}, 0))`;
}

export const investmentService = {
  /**
   * Creates an Investment and its PENDING escrow in one transaction, then anchors INVESTMENT_CREATED.
   * `investorId` must come from the verified token (req.user.id), never from the request body.
   * The amount is already validated as a positive number with at most two decimals by the route.
   * All capacity arithmetic uses Prisma.Decimal; numbers are only the JSON boundary.
   */
  async create(investorId: string, projectId: string, amount: number): Promise<InvestmentView> {
    const investor = await userService.getVerified(investorId);
    if (!investor || investor.role !== 'investor' || investor.verified !== true) {
      throw forbidden('Only a verified investor can invest');
    }

    const project = await projectService.getById(projectId);
    if (!project) throw notFoundError('Project not found');
    if (project.status !== 'open') throw conflict('This project is not open for investment');

    const trustIndex = await trustIndexService.get(project.companyId);
    const trustIndexSnapshot = trustIndex.score;

    const requested = moneyOf(amount);
    const created = await prisma.$transaction(async (tx) => {
      // Serialize per project, then check capacity and insert while holding the lock.
      await lockProjectFunding(tx, project.id);
      const reservedAmount = await reservedAmountOf(tx, project.id);
      const available = moneyOf(project.fundingGoal).minus(reservedAmount);
      if (available.lte(0)) throw conflict('This project is already fully funded');
      if (requested.gt(available)) {
        throw conflict(`The amount is more than the remaining funding (${available.toFixed(2)})`);
      }

      const investment = await tx.investment.create({
        data: {
          investorId: investor.id,
          projectId: project.id,
          amount: requested.toFixed(2),
          trustIndexSnapshot,
        },
      });
      const escrowRecord = await tx.escrowRecord.create({
        data: { investmentId: investment.id, state: 'PENDING' },
      });
      return { ...investment, escrowRecord };
    });

    // After the commit (contract 6.4). A failed audit call never undoes the investment.
    try {
      await auditService.anchor('INVESTMENT_CREATED', created.id, {
        investorId: created.investorId,
        projectId: created.projectId,
        amount: moneyOf(created.amount).toNumber(), // contract 6.1: amount is a number
        trustIndexSnapshot: created.trustIndexSnapshot,
      });
    } catch (err) {
      console.error('INVESTMENT_CREATED audit event failed', created.id, err);
    }

    return toView(created);
  },

  /** fundedAmount per project in one query (contract 2.1). Projects without funded escrows get 0. */
  async fundedAmountsByProject(projectIds: string[]): Promise<Map<string, Prisma.Decimal>> {
    const result = new Map<string, Prisma.Decimal>(projectIds.map((id) => [id, moneyOf(0)]));
    if (projectIds.length === 0) return result;
    const rows = await prisma.investment.groupBy({
      by: ['projectId'],
      where: {
        projectId: { in: projectIds },
        escrowRecord: { is: { state: { in: FUNDED_STATES } } },
      },
      _sum: { amount: true },
    });
    for (const row of rows) result.set(row.projectId, moneyOf(row._sum.amount ?? 0));
    return result;
  },

  /** The investor's own investments, newest first. */
  async listMine(investorId: string): Promise<InvestmentView[]> {
    const rows = await prisma.investment.findMany({
      where: { investorId },
      include: { escrowRecord: true },
      orderBy: { createdAt: 'desc' },
    });
    return rows.filter((r) => r.escrowRecord).map((r) => toView(r as InvestmentWithEscrow));
  },

  /** One investment with its transition history: the owner investor, or any admin. */
  async getById(investmentId: string, actor: AuthUser): Promise<InvestmentDetailView> {
    const investment = await prisma.investment.findUnique({
      where: { id: investmentId },
      include: { escrowRecord: { include: { transitions: { orderBy: { createdAt: 'asc' } } } } },
    });
    if (!investment?.escrowRecord) throw notFoundError('Investment not found');

    const isOwner = actor.role === 'investor' && investment.investorId === actor.id;
    if (actor.role !== 'admin' && !isOwner) {
      throw forbidden('You can only view your own investments');
    }
    return toDetail(investment as InvestmentWithHistory);
  },
};
