import {
  Prisma,
  type Project,
  type ProjectDocument as ProjectDocumentRow,
  type ProjectPolygon,
} from '@prisma/client';
import { createHash } from 'node:crypto';
import { forbidden, notFoundError } from '../../shared/errors';
import { prisma } from '../../shared/prisma';
import { userService } from '../m1-users/m1.service';
import { auditService } from '../m5-audit/m5.service';
import { readPhotoMetadata } from './m4.exif';
import {
  areaHectares,
  boundingBox,
  centroid,
  isPointInPolygon,
  polygonHash,
  type LatLng,
} from './m4.geometry';

export type { LatLng } from './m4.geometry';

export type ProjectStatus = 'draft' | 'open' | 'funded' | 'completed';

export interface ProjectSummary {
  id: string;
  companyId: string;
  title: string;
  location: string;
  fundingGoal: number;
  status: ProjectStatus;
  district: string;
  cropType: string;
  photoUrl: string | null;
  expectedReturnPct: number;
  durationMonths: number;
  anchorId: string | null; // M5 receipt for PROJECT_REGISTERED
}

export interface Milestone {
  title: string;
  targetDate: string;
  description?: string;
}

export type ProjectDocumentType = 'LAND_DEED' | 'SURVEY_PLAN' | 'OTHER';

/** What the client sends for each document. */
export interface ProjectDocumentInput {
  documentType: ProjectDocumentType;
  name: string;
  url: string;
  fileHash: string; // SHA-256 of the file, lowercase hex
}

/** What the server returns. */
export interface ProjectDocument extends ProjectDocumentInput {
  id: string; // refId of M5 DOCUMENT_UPLOADED
  uploadedAt: string;
}

export interface ProjectDetail extends ProjectSummary {
  description: string;
  boundary: LatLng[];
  centroid: LatLng;
  areaHectares: number;
  documents: ProjectDocument[];
  milestones: Milestone[];
  risks: string;
  createdAt: string;
}

/** Already validated by the route (see m4.routes.ts). The boundary is a closed ring. */
export interface RegisterProjectInput {
  title: string;
  description: string;
  cropType: string;
  photoUrl?: string;
  location: string;
  district: string;
  boundary: LatLng[];
  documents: ProjectDocumentInput[];
  fundingGoal: number;
  expectedReturnPct: number;
  durationMonths: number;
  milestones: Milestone[];
  risks: string;
  status: 'draft' | 'open';
}

type ProjectWithLand = Project & {
  polygon: ProjectPolygon | null;
  documents: ProjectDocumentRow[];
};

const withLand = {
  polygon: true,
  documents: { orderBy: { uploadedAt: 'asc' } },
} satisfies Prisma.ProjectInclude;

function toSummary(p: Project): ProjectSummary {
  return {
    id: p.id,
    companyId: p.companyId,
    title: p.title,
    location: p.location,
    fundingGoal: Number(p.fundingGoal),
    status: p.status,
    district: p.district,
    cropType: p.cropType,
    photoUrl: p.photoUrl,
    expectedReturnPct: Number(p.expectedReturnPct),
    durationMonths: p.durationMonths,
    anchorId: p.anchorId,
  };
}

function toDocument(d: ProjectDocumentRow): ProjectDocument {
  return {
    id: d.id,
    documentType: d.documentType,
    name: d.name,
    url: d.url,
    fileHash: d.fileHash,
    uploadedAt: d.uploadedAt.toISOString(),
  };
}

function toDetail(p: ProjectWithLand): ProjectDetail {
  return {
    ...toSummary(p),
    description: p.description,
    boundary: (p.polygon?.points ?? []) as unknown as LatLng[],
    centroid: { lat: p.polygon?.centroidLat ?? 0, lng: p.polygon?.centroidLng ?? 0 },
    areaHectares: Number(p.polygon?.areaHectares ?? 0),
    documents: p.documents.map(toDocument),
    milestones: p.milestones as unknown as Milestone[],
    risks: p.risks,
    createdAt: p.createdAt.toISOString(),
  };
}

/** Exported for other modules (see contracts/m4-geofencing.md). */
export const projectService = {
  /** Marketplace projects (open and funded), newest first. Check `status` to tell them apart. */
  async listOpen(): Promise<ProjectSummary[]> {
    const projects = await prisma.project.findMany({
      where: { status: { in: ['open', 'funded'] } },
      orderBy: { createdAt: 'desc' },
    });
    return projects.map(toSummary);
  },

  /** One project, or null if it doesn't exist. */
  async getById(projectId: string): Promise<ProjectSummary | null> {
    const project = await prisma.project.findUnique({ where: { id: projectId } });
    return project ? toSummary(project) : null;
  },
};

// ----- Used only by M4's own routes -----

/**
 * Saves a project with its land boundary and documents (one atomic write), then records
 * PROJECT_REGISTERED and one DOCUMENT_UPLOADED per document with M5.
 */
export async function registerProject(
  companyId: string,
  input: RegisterProjectInput,
): Promise<ProjectDetail> {
  const company = await userService.getVerified(companyId);
  if (!company) throw forbidden('Your company must be verified before it can register projects');

  const box = boundingBox(input.boundary);
  const centre = centroid(input.boundary);
  // Exact decimal strings at the column scales. The same strings are saved and anchored, so the
  // audit payload can be rebuilt from the saved row with decimal.toFixed(scale).
  const hectares = new Prisma.Decimal(areaHectares(input.boundary)).toFixed(4); // Decimal(12, 4)
  const fundingGoal = new Prisma.Decimal(input.fundingGoal).toFixed(2); // Decimal(14, 2)

  const project = await prisma.project.create({
    data: {
      companyId,
      title: input.title,
      description: input.description,
      cropType: input.cropType,
      photoUrl: input.photoUrl ?? null,
      location: input.location,
      district: input.district,
      fundingGoal,
      expectedReturnPct: input.expectedReturnPct,
      durationMonths: input.durationMonths,
      milestones: input.milestones as unknown as Prisma.InputJsonValue,
      risks: input.risks,
      status: input.status,
      polygon: {
        create: {
          points: input.boundary as unknown as Prisma.InputJsonValue,
          centroidLat: centre.lat,
          centroidLng: centre.lng,
          ...box,
          areaHectares: hectares,
        },
      },
      documents: {
        create: input.documents.map((d) => ({
          documentType: d.documentType,
          name: d.name,
          url: d.url,
          fileHash: d.fileHash,
        })),
      },
    },
    include: withLand,
  });

  // Anchor after the save has committed. Payloads agreed in contracts/m5-audit.md:
  // hashes only, never the raw boundary or documents. A failed anchor never undoes the save.
  let saved: ProjectWithLand = project;
  try {
    const receipt = await auditService.anchor('PROJECT_REGISTERED', project.id, {
      projectId: project.id,
      companyId,
      polygonHash: polygonHash(input.boundary),
      areaHectares: hectares,
      fundingGoal,
      // Sorted: the saved documents have no reliable order to rebuild the sent order from.
      documentHashes: input.documents.map((d) => d.fileHash).sort(),
      registeredAt: project.createdAt.toISOString(),
    });
    saved = await prisma.project.update({
      where: { id: project.id },
      data: { anchorId: receipt.anchorId },
      include: withLand,
    });
  } catch (err) {
    // A missing anchorId shows the project still needs anchoring.
    console.error('M4: anchoring PROJECT_REGISTERED failed', err);
  }

  for (const doc of project.documents) {
    try {
      await auditService.anchor('DOCUMENT_UPLOADED', doc.id, {
        documentId: doc.id,
        projectId: project.id,
        companyId,
        documentType: doc.documentType,
        fileHash: doc.fileHash,
        uploadedAt: doc.uploadedAt.toISOString(),
      });
    } catch (err) {
      console.error(`M4: anchoring DOCUMENT_UPLOADED for ${doc.id} failed`, err);
    }
  }

  return toDetail(saved);
}

/** The logged-in company's own projects, newest first. */
export async function listCompanyProjects(companyId: string): Promise<ProjectDetail[]> {
  const projects = await prisma.project.findMany({
    where: { companyId },
    orderBy: { createdAt: 'desc' },
    include: withLand,
  });
  return projects.map(toDetail);
}

export interface PhotoCheckResult {
  projectId: string;
  photoHash: string; // SHA-256 of the uploaded file, lowercase hex
  hasGps: boolean;
  lat: number | null;
  lng: number | null;
  inside: boolean | null; // null when the photo has no GPS position
  takenAt: string | null; // ISO date-time (UTC) from the photo's EXIF data, if present
  device: string | null; // camera make and model, if present
}

/**
 * Reads the GPS position, time taken and device from a photo's EXIF data and tests the position
 * against the project's boundary.
 * Only the project's own company may check photos for it. Nothing is saved: Sprint 3 progress
 * reports will store the result.
 */
export async function checkPhoto(
  companyId: string,
  projectId: string,
  photo: Buffer,
): Promise<PhotoCheckResult> {
  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: { companyId: true, polygon: true },
  });
  // Another company's project is reported as missing, so its existence is not revealed.
  if (!project?.polygon || project.companyId !== companyId) {
    throw notFoundError('Project not found');
  }

  const photoHash = createHash('sha256').update(photo).digest('hex');
  const { gps, takenAt, device } = readPhotoMetadata(photo);
  if (!gps) {
    return {
      projectId,
      photoHash,
      hasGps: false,
      lat: null,
      lng: null,
      inside: null,
      takenAt,
      device,
    };
  }
  const ring = project.polygon.points as unknown as LatLng[];
  return {
    projectId,
    photoHash,
    hasGps: true,
    lat: gps.lat,
    lng: gps.lng,
    inside: isPointInPolygon(gps, ring, project.polygon),
    takenAt,
    device,
  };
}

/** Is the point inside the project's land boundary? */
export async function checkLocation(
  projectId: string,
  point: LatLng,
): Promise<{ projectId: string; inside: boolean }> {
  const polygon = await prisma.projectPolygon.findUnique({ where: { projectId } });
  if (!polygon) throw notFoundError('Project not found');
  const ring = polygon.points as unknown as LatLng[];
  return { projectId, inside: isPointInPolygon(point, ring, polygon) };
}
