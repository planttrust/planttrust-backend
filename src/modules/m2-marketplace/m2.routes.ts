import { Router } from 'express';
import { listingService } from './m2.service';

export const m2Router = Router();

m2Router.get('/health', (_req, res) => {
  res.json({ module: 'm2-marketplace', status: 'ok' });
});

m2Router.get('/listings', async (_req, res, next) => {
  try {
    const listings = await listingService.list();
    res.json(listings);
  } catch (error) {
    next(error);
  }
});
