import { Router } from 'express';
import { notFoundError } from '../../shared/errors';
import { listingService } from './m2.service';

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
