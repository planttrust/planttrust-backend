import { Router, type Request } from 'express';
import { z } from 'zod';
import { requireAuth, requireRole, type AuthUser } from '../../shared/auth';
import { notFoundError, unauthorized } from '../../shared/errors';
import { investmentEscrowService } from './m2.escrowService';
import { investmentService } from './m2.investmentService';
import { MAX_MONEY, moneyOf } from './m2.money';
import { listingService } from './m2.service';

// investorId is never read from the body: unknown keys are dropped and the id comes from the token.
const createInvestmentBody = z.object({
  projectId: z.string().min(1),
  amount: z
    .number()
    .positive()
    .max(MAX_MONEY)
    .refine((n) => moneyOf(n).decimalPlaces() <= 2, 'At most two decimal places'),
});

const idParam = z.string().min(1);

function actorOf(req: Request): AuthUser {
  if (!req.user) throw unauthorized();
  return req.user;
}

export const m2Router = Router();

m2Router.get('/health', (_req, res) => {
  res.json({ module: 'm2-marketplace', status: 'ok' });
});

// GET /api/marketplace/listings
// Returns all open and funded marketplace projects.
m2Router.get('/listings', async (_req, res) => {
  const listings = await listingService.list();
  res.json(listings);
});

// GET /api/marketplace/listings/:projectId
// Returns one marketplace project or 404.
m2Router.get('/listings/:projectId', async (req, res) => {
  const listing = await listingService.getById(req.params.projectId);

  if (!listing) {
    throw notFoundError('Marketplace listing not found');
  }

  res.json(listing);
});

// ----- Investor routes (Sprint 2). The login is checked first, then the role. -----

// POST /api/marketplace/investments
m2Router.post('/investments', requireAuth, requireRole('investor'), async (req, res) => {
  const { projectId, amount } = createInvestmentBody.parse(req.body);
  const investment = await investmentService.create(actorOf(req).id, projectId, amount);
  res.status(201).json(investment);
});

// GET /api/marketplace/investments/mine (declared before /:id)
m2Router.get('/investments/mine', requireAuth, requireRole('investor'), async (req, res) => {
  res.json(await investmentService.listMine(actorOf(req).id));
});

// POST /api/marketplace/investments/:id/commit
m2Router.post('/investments/:id/commit', requireAuth, requireRole('investor'), async (req, res) => {
  const id = idParam.parse(req.params.id);
  res.json(await investmentEscrowService.commit(id, actorOf(req)));
});

// POST /api/marketplace/investments/:id/cancel
m2Router.post(
  '/investments/:id/cancel',
  requireAuth,
  requireRole('investor', 'admin'),
  async (req, res) => {
    const id = idParam.parse(req.params.id);
    res.json(await investmentEscrowService.cancel(id, actorOf(req)));
  },
);

// GET /api/marketplace/investments/:id
m2Router.get(
  '/investments/:id',
  requireAuth,
  requireRole('investor', 'admin'),
  async (req, res) => {
    const id = idParam.parse(req.params.id);
    res.json(await investmentService.getById(id, actorOf(req)));
  },
);
