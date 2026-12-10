# Contract: m4-geofencing

**Owner:** Yasuri · **Last updated:** 2026-11-30

## Exported functions (for other modules)

Other modules import these only from `src/modules/m4-geofencing/m4.service.ts`.

```ts
interface ProjectSummary {
  id: string;
  companyId: string; // M1 user id of the company that registered it
  title: string;
  location: string; // human-readable place, e.g. "Nuwara Eliya"
  fundingGoal: number; // LKR
  status: 'draft' | 'open' | 'funded' | 'completed';
  district: string;
  cropType: string;
  photoUrl: string | null; // optional at registration
  expectedReturnPct: number;
  durationMonths: number;
  anchorId: string | null; // M5 receipt for PROJECT_REGISTERED; null until anchored
}
```

`ProjectSummary` never includes documents or document URLs. `companyId` is for internal use;
M2 leaves it out of public marketplace responses.

### `projectService.listOpen(): Promise<ProjectSummary[]>`

- **What it does:** marketplace projects, `open` and `funded`, newest first. Drafts and
  completed projects are left out. Check `status` to tell open and funded apart.
- **Called by:** M2 (marketplace), M3 (assistant)
- **Status:** real (since Sprint 1), reads the `projects` table.
- **Returns:** `ProjectSummary[]`

### `projectService.getById(projectId: string): Promise<ProjectSummary | null>`

- **What it does:** one project, or `null` if it doesn't exist.
- **Called by:** M2, M3
- **Status:** real (since Sprint 1). Returns any status, so check `status === 'open'` before accepting investment.
- **Returns:** `ProjectSummary | null`

## HTTP routes (for the frontend)

Base path: `/api/geofencing`

| Method | Path             | Auth / role                             | Request body              | Response                         |
| ------ | ---------------- | --------------------------------------- | ------------------------- | -------------------------------- |
| GET    | `/health`        | none                                    | –                         | `{ module, status }`             |
| POST   | `/projects`      | `requireAuth`, `requireRole('company')` | `RegisterProjectInput`    | `201` `ProjectDetail`            |
| GET    | `/projects/mine` | `requireAuth`, `requireRole('company')` | –                         | `ProjectDetail[]` (newest first) |
| POST   | `/check`         | `requireAuth` (any role)                | `{ projectId, lat, lng }` | `{ projectId, inside }`          |

Planned: `POST /photos/check` (Sprint 2), progress reports (Sprint 3).

### Shared types

```ts
interface LatLng {
  lat: number; // -90 … 90
  lng: number; // -180 … 180
}

interface Milestone {
  title: string;
  targetDate: string; // ISO date, e.g. "2027-03-31"
  description?: string;
}

type ProjectDocumentType = 'LAND_DEED' | 'SURVEY_PLAN' | 'OTHER';

// What the client sends for each document
interface ProjectDocumentInput {
  documentType: ProjectDocumentType;
  name: string; // e.g. "Land deed"
  url: string; // from the shared upload helper
  fileHash: string; // SHA-256 of the file, 64 lowercase hex chars
}

// What the server returns
interface ProjectDocument extends ProjectDocumentInput {
  id: string; // documentId: the refId of M5 DOCUMENT_UPLOADED
  uploadedAt: string; // ISO date-time
}
```

### `POST /projects`: register a project

`RegisterProjectInput` follows the six steps of the Register project screen:

```ts
interface RegisterProjectInput {
  // 1. Project & photo
  title: string; // 3–120 chars
  description: string; // up to 5000 chars
  cropType: string; // e.g. "Tea", "Cinnamon", "Coconut"
  photoUrl?: string;
  // 2. Land & location
  location: string; // town or estate name
  district: string; // one of Sri Lanka's 25 districts
  boundary: LatLng[]; // the land polygon drawn on the map (rules below)
  // 3. Documents
  documents: ProjectDocumentInput[]; // may be empty in Sprint 1
  // 4. Funding & terms
  fundingGoal: number; // LKR, > 0, at most 2 decimal places
  expectedReturnPct: number; // 0–100
  durationMonths: number; // whole months, 1–360
  // 5. Milestones & risks
  milestones: Milestone[];
  risks: string;
  // 6. Review
  status?: 'draft' | 'open'; // default 'open' (no admin approval step in Sprint 1)
}
```

**Boundary rules** (otherwise `400 VALIDATION_ERROR`):

- every point has a valid `lat` (-90 … 90) and `lng` (-180 … 180);
- the ring is **closed**: the last point equals the first;
- at least **3 distinct points** (so at least 4 entries including the closing point).

What happens:

1. The company is checked with `userService.getVerified(companyId)`; if `null` → `403 FORBIDDEN`.
2. The project, its polygon and its documents are saved together in one transaction. The server
   works out `areaHectares` and the centroid from the boundary.
3. After the transaction commits, the project is anchored with M5 (payload as agreed in
   `contracts/m5-audit.md`; M4 sends hashes, never the raw boundary or documents):

   ```ts
   auditService.anchor('PROJECT_REGISTERED', projectId, {
     projectId,
     companyId,
     polygonHash, // SHA-256 of the saved boundary ring (JSON of LatLng[]), lowercase hex
     areaHectares, // string, exactly 4 decimal places, e.g. "121.6789" (Decimal(12, 4))
     fundingGoal, // string, exactly 2 decimal places, e.g. "12000000.00" (LKR, Decimal(14, 2))
     documentHashes, // fileHash of each document, sorted ascending
     registeredAt, // ISO date-time (the project's createdAt)
   });
   ```

   M4 formats both decimals with `toFixed(4)` and `toFixed(2)`, the same strings it saves. To
   rebuild the payload from a saved row, use `polygon.areaHectares.toFixed(4)` and
   `project.fundingGoal.toFixed(2)`: a bare `toFixed()` or a raw `Decimal` drops trailing zeros
   (`"12000000"` instead of `"12000000.00"`), which changes the hash.

   The returned `anchorId` is stored on the project.

4. Each document is anchored too:

   ```ts
   auditService.anchor('DOCUMENT_UPLOADED', documentId, {
     documentId,
     projectId,
     companyId,
     documentType, // 'LAND_DEED' | 'SURVEY_PLAN' | 'OTHER'
     fileHash,
     uploadedAt, // ISO date-time
   });
   ```

5. If anchoring fails, the project is still saved and returned (with `anchorId: null` if the
   `PROJECT_REGISTERED` anchor failed). The error is logged so it can be retried.

**Document rules** (otherwise `400 VALIDATION_ERROR`): `documentType` is one of the three values,
`name` and `url` are non-empty, `fileHash` is 64 lowercase hex characters.

```ts
interface ProjectDetail extends ProjectSummary {
  description: string;
  boundary: LatLng[]; // closed ring, as saved
  centroid: LatLng; // for centring the map
  areaHectares: number;
  documents: ProjectDocument[]; // oldest first
  milestones: Milestone[];
  risks: string;
  createdAt: string; // ISO date-time
}
```

### `POST /check`: is a point inside a project's land?

- Body: `{ projectId: string, lat: number, lng: number }`
- Uses a ray-casting point-in-polygon test against the saved boundary. A point exactly on the edge
  counts as inside.
- `200 { projectId, inside: boolean }`, `400` for invalid coordinates, `404` if the project doesn't exist.

### Errors

All errors use the shared shape `{ error: { code, message, details? } }`:
`400 VALIDATION_ERROR` / `BAD_REQUEST`, `401 UNAUTHORIZED`, `403 FORBIDDEN`, `404 NOT_FOUND`.

## Database tables (owned by this module)

Defined in `prisma/schema/m4-geofencing.prisma`. Other modules never read them directly.

| Model             | Table               | Notes                                                          |
| ----------------- | ------------------- | -------------------------------------------------------------- |
| `Project`         | `projects`          | `companyId` is a plain M1 id (indexed, no relation)            |
| `ProjectPolygon`  | `project_polygons`  | one per project: boundary points, centroid, bounding box, area |
| `ProjectDocument` | `project_documents` | land documents: `documentType`, `name`, `url`, `fileHash`      |
| `ProgressReport`  | `progress_reports`  | used from Sprint 3; geotagged photo + `insideBoundary` result  |

Enums: `ProjectStatus` (`draft`, `open`, `funded`, `completed`), `ProjectDocumentType` (`LAND_DEED`,
`SURVEY_PLAN`, `OTHER`), `ReportStatus` (`pending`, `verified`, `rejected`, `flagged`).

`fundingGoal`, `expectedReturnPct` and `areaHectares` are `Decimal` in the database;
`projectService` converts them to `number` in every response.

**Known gap (Sprint 3):** M5's `PROGRESS_REPORT` needs `milestoneId` and `photoHashes`. Milestones
are JSON without ids and reports have one `photoUrl`, so a Sprint 3 migration will add a
`project_milestones` table and report photos with hashes.

## Change log

- 2026-11-19: created from the Week 0 scaffold stubs.
- 2026-11-23: Sprint 1 routes (`POST /projects`, `GET /projects/mine`, `POST /check`), request and
  response shapes, and the M4 tables. Aligned with the M5 contract: `PROJECT_REGISTERED` sends
  hashes (`polygonHash`, `documentHashes`), documents moved to the `project_documents` table with
  an id, `documentType` and `fileHash`, and `DOCUMENT_UPLOADED` is sent per document.
- 2026-11-24: routes and `projectService` are real. Boundaries are also rejected when edges cross
  or all points are in a line. Demo projects are seeded for company id `demo-company` (to match
  M1's demo company).
- 2026-11-30: for the M2 marketplace, `ProjectSummary` now includes `district`, `cropType`,
  `photoUrl`, `expectedReturnPct`, `durationMonths` and `anchorId` (moved up from `ProjectDetail`,
  so `ProjectDetail` is unchanged). `listOpen()` now returns `open` and `funded` projects.
- 2026-12-04: agreed with M5 so audit payloads can be rebuilt from the database.
  `PROJECT_REGISTERED` now sends `areaHectares` and `fundingGoal` as exact decimal strings at the
  column scale (4 and 2 decimal places), and `documentHashes` sorted ascending. `POST /projects`
  rejects a `fundingGoal` with more than 2 decimal places (`400 VALIDATION_ERROR`).
