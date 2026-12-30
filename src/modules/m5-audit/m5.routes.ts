import { Router } from 'express';
import { z } from 'zod';
import { requireAuth, requireRole } from '../../shared/auth';
import { notFoundError } from '../../shared/errors';
import { getAuditDashboard, getAuditVerification, getRecentAuditEvents } from './m5.service';

const auditHash = z
  .string()
  .length(64)
  .regex(/^[0-9a-f]+$/, 'hash must be a SHA-256 hash: 64 lowercase hex characters');

export const m5Router = Router();

m5Router.get('/health', (_req, res) => {
  res.json({ module: 'm5-audit', status: 'ok' });
});

m5Router.get('/verify/:hash', async (req, res) => {
  const hash = auditHash.parse(req.params.hash);
  const record = await getAuditVerification(hash);
  if (!record) throw notFoundError('Audit record not found');

  res.json(record);
});

m5Router.get('/dashboard', requireAuth, requireRole('regulator'), async (_req, res) => {
  res.json(await getAuditDashboard());
});

m5Router.get('/dashboard/events', requireAuth, requireRole('regulator'), async (_req, res) => {
  res.json(await getRecentAuditEvents());
});
