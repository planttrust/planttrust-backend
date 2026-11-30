import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../../app';
import { escrowService, toListing } from './m2.service';

describe('m2-marketplace', () => {
  it('GET /api/marketplace/health returns ok', async () => {
    const res = await request(createApp()).get('/api/marketplace/health');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ module: 'm2-marketplace', status: 'ok' });
  });

  it('GET /api/marketplace/listings returns an array', async () => {
    const res = await request(createApp()).get('/api/marketplace/listings');

    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
  });

  it('converts an M4 project into a public M2 listing', () => {
    const project = {
      id: 'project-1',
      title: 'Tea Plantation',
      location: 'Nuwara Eliya',
      district: 'Nuwara Eliya',
      cropType: 'Tea',
      fundingGoal: 1000000,
      expectedReturnPct: 12,
      durationMonths: 24,
      photoUrl: 'https://example.com/tea.jpg',
      status: 'open' as const,
      anchorId: 'anchor-123',
    };

    const result = toListing(project);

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
    const project = {
      id: 'project-2',
      title: 'Kandy Cinnamon Plantation',
      location: 'Kandy',
      district: 'Kandy',
      cropType: 'Cinnamon',
      fundingGoal: 2000000,
      expectedReturnPct: 15,
      durationMonths: 36,
      photoUrl: null,
      status: 'funded' as const,
      anchorId: null,
    };

    const result = toListing(project);

    expect(result.status).toBe('funded');
    expect(result.fundedAmount).toBe(0);
    expect(result.crop).toBe('Cinnamon');
    expect(result.photo).toBeNull();
  });

  it('escrowService.release returns a result for the project and report (stub)', async () => {
    const result = await escrowService.release('project-1', 'report-1');

    expect(result).toMatchObject({
      projectId: 'project-1',
      reportId: 'report-1',
    });
  });
});
