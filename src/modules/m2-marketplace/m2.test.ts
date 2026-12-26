import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../app';
import { projectService, type ProjectSummary } from '../m4-geofencing/m4.service';
import { Prisma } from '@prisma/client';
import { investmentService } from './m2.investmentService';
import { escrowService, listingService, toListing } from './m2.service';

const sampleProject = {
  id: 'project-1',
  companyId: 'company-1',
  title: 'Tea Plantation',
  location: 'Nuwara Eliya',
  fundingGoal: 1000000,
  status: 'open',
  district: 'Nuwara Eliya',
  cropType: 'Tea',
  photoUrl: 'https://example.com/tea.jpg',
  expectedReturnPct: 12,
  durationMonths: 24,
  anchorId: 'anchor-123',
} satisfies ProjectSummary;

describe('m2-marketplace', () => {
  beforeEach(() => {
    // Listing tests use no database: nothing is funded unless a test says so.
    vi.spyOn(investmentService, 'fundedAmountsByProject').mockResolvedValue(new Map());
  });

  it('GET /api/marketplace/health returns ok', async () => {
    const res = await request(createApp()).get('/api/marketplace/health');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ module: 'm2-marketplace', status: 'ok' });
  });

  it('GET /api/marketplace/listings returns mapped marketplace projects', async () => {
    vi.spyOn(projectService, 'listOpen').mockResolvedValue([
      sampleProject,
      {
        ...sampleProject,
        id: 'project-2',
        title: 'Cinnamon Plantation',
        status: 'funded',
      },
    ]);

    const res = await request(createApp()).get('/api/marketplace/listings');

    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(2);
    expect(res.body[0]).toMatchObject({
      projectId: 'project-1',
      title: 'Tea Plantation',
      crop: 'Tea',
      status: 'open',
    });
    expect(res.body[1]).toMatchObject({
      projectId: 'project-2',
      title: 'Cinnamon Plantation',
      status: 'funded',
    });
    expect(res.body[0]).not.toHaveProperty('companyId');
  });

  it('GET /api/marketplace/listings/:projectId returns project details', async () => {
    vi.spyOn(projectService, 'getById').mockResolvedValue(sampleProject);

    const res = await request(createApp()).get('/api/marketplace/listings/project-1');

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      projectId: 'project-1',
      title: 'Tea Plantation',
      crop: 'Tea',
      status: 'open',
    });
    expect(res.body).not.toHaveProperty('companyId');
  });

  it('GET /api/marketplace/listings/:projectId returns 404 when project does not exist', async () => {
    vi.spyOn(projectService, 'getById').mockResolvedValue(null);

    const res = await request(createApp()).get('/api/marketplace/listings/unknown-project');

    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
  });

  it('converts an M4 project into a public M2 listing', () => {
    const result = toListing(sampleProject);

    expect(result).toEqual({
      projectId: 'project-1',
      title: 'Tea Plantation',
      location: 'Nuwara Eliya',
      district: 'Nuwara Eliya',
      crop: 'Tea',
      fundingGoal: 1000000,
      fundedAmount: 0,
      expectedReturn: 12,
      duration: 24,
      photo: 'https://example.com/tea.jpg',
      status: 'open',
      anchorId: 'anchor-123',
      trustIndex: null,
      riskRank: null,
      certificateStatus: 'none',
    });
  });

  it('converts a funded M4 project into a public M2 listing', () => {
    const result = toListing({
      ...sampleProject,
      id: 'project-2',
      title: 'Kandy Cinnamon Plantation',
      cropType: 'Cinnamon',
      status: 'funded',
      photoUrl: null,
      anchorId: null,
    });

    expect(result.status).toBe('funded');
    expect(result.fundedAmount).toBe(0);
    expect(result.crop).toBe('Cinnamon');
    expect(result.photo).toBeNull();
  });

  it('uses the funded amount as a number and raises the status when the goal is reached', () => {
    const goal = { ...sampleProject, fundingGoal: 0.3 };
    expect(toListing(goal, new Prisma.Decimal('0.20'))).toMatchObject({
      fundedAmount: 0.2,
      status: 'open',
    });
    // 0.1 + 0.2 reaches 0.3 exactly (as numbers it would be 0.30000000000000004 vs 0.3).
    expect(toListing(goal, new Prisma.Decimal('0.10').plus('0.20'))).toMatchObject({
      fundedAmount: 0.3,
      status: 'funded',
    });
  });

  it('never lowers a status that M4 reports as funded', () => {
    expect(toListing({ ...sampleProject, status: 'funded' }).status).toBe('funded');
  });

  it('listingService.list reads the funded amounts in one call', async () => {
    vi.spyOn(projectService, 'listOpen').mockResolvedValue([sampleProject]);
    const spy = vi
      .spyOn(investmentService, 'fundedAmountsByProject')
      .mockResolvedValue(new Map([['project-1', new Prisma.Decimal('250000.50')]]));
    const [listing] = await listingService.list();
    expect(spy).toHaveBeenCalledWith(['project-1']);
    expect(listing).toMatchObject({ fundedAmount: 250000.5, status: 'open' });
  });

  it('escrowService.release returns a result for the project and report (stub)', async () => {
    const result = await escrowService.release('project-1', 'report-1');

    expect(result).toMatchObject({
      projectId: 'project-1',
      reportId: 'report-1',
    });
  });
});
