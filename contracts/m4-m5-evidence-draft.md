# Draft contract: M4 evidence for the M5 Trust Index

Status: **DRAFT, planned for Sprint 3. Nothing here is implemented yet.**
M4 exports read-only evidence. M5 does all scoring.

## Types

```ts
export type ProjectStatus = 'draft' | 'open' | 'funded' | 'completed';
export type ReportStatus = 'pending' | 'verified' | 'rejected' | 'flagged';

/** 'unresolved' = no usable GPS position, or the check has not completed. */
export type GeofenceResult = 'inside' | 'outside' | 'unresolved';

/**
 * available: complete, with at least one record.
 * none: complete, and confirmed that there is no activity.
 * incomplete: some records are missing or not yet processed.
 * unavailable: M4 does not collect or cannot supply this evidence.
 */
export type EvidenceState = 'available' | 'none' | 'incomplete' | 'unavailable';

export interface PhotoEvidence {
  photoId: string; // stable, unique per submitted photo
  photoHash: string; // SHA-256, lowercase hex
  result: GeofenceResult; // this submission's own result
  method: 'gps' | 'manual' | null; // how the location was confirmed; null while unresolved
  checkedAt: string | null; // ISO UTC
  duplicateOfPhotoId: string | null; // photoId of the earliest matching submission
  duplicateMatch: 'sha256' | 'dhash' | null;
  disputed: boolean; // authenticity or location is disputed and not yet reviewed
}

export interface ReportEvidence {
  reportId: string;
  status: ReportStatus;
  submittedAt: string; // ISO UTC
  reviewedAt: string | null;
  photos: PhotoEvidence[];
}

export interface MilestoneEvidence {
  milestoneId: string; // stable
  title: string;
  targetDate: string; // YYYY-MM-DD
  deadlineAt: string; // end of targetDate in Asia/Colombo, as ISO UTC
  reports: ReportEvidence[]; // every attempt, oldest first
  /** submittedAt of the earliest verified report, or null. */
  verifiedSubmittedAt: string | null;
  /** submittedAt of the oldest pending or flagged report, or null once one is verified. */
  unresolvedSince: string | null;
  /** asOf is after deadlineAt and there is no pending, flagged or verified report. */
  isOverdue: boolean;
}

export interface ProjectEvidence {
  projectId: string;
  companyId: string;
  status: ProjectStatus;
  revision: number;
  milestoneState: EvidenceState; // 'none' = no milestones defined
  photoState: EvidenceState; // 'none' = no photos submitted
  milestones: MilestoneEvidence[];
}

export interface CompanyEvidence {
  companyId: string;
  revision: number;
  asOf: string; // ISO UTC; isOverdue is calculated against this
  projects: ProjectEvidence[];
}
```

## Functions

```ts
// Provided by M4
projectService.listByCompany(companyId: string): Promise<ProjectSummary[]>
projectService.getCompanyEvidence(companyId: string): Promise<CompanyEvidence>

// Provided by M5 (agreed in principle by M3 and M5, subject to approval)
trustIndexService.requestRecalculation(companyId: string): Promise<void>
```

If M4 cannot read the data, `getCompanyEvidence` throws. It never returns empty results for a
failed read.

## Rules

- Count milestones by `milestoneId`, not by report attempt.
- Timeliness uses `verifiedSubmittedAt` against `deadlineAt`. No grace period.
- A report approval never changes a photo's `result` or `method`.

### Revisions and consistency

- A project `revision` increases when a report is submitted or reviewed, a photo result changes,
  a milestone is added or removed, a deadline is corrected, or the project's status or boundary
  changes.
- The company `revision` increases with any project revision, and when a project is added to or
  removed from the company's scope.
- A company is one M1 user account, and a project's `companyId` is set at registration. There is no
  membership or transfer between companies to detect. Adding one would need a revision rule.
- A deadline passing does **not** change a revision, so M5 schedules its own rechecks.
- A scoring-relevant change and its project and company revision increments are committed in one
  transaction.
- `getCompanyEvidence` reads everything, including revisions, in one repeatable-read transaction.
- M4 calls `requestRecalculation` after the change is saved. A failed call never undoes the save.
  M5 compares `revision` to catch missed calls.

### Project scope

- M4 returns all of a company's projects with their `status`.
- M5 excludes `draft` projects from active scoring and keeps eligible history, including
  `completed` projects.

### Photos

- Duplicates are detected across all of one company's projects, including drafts. M4 returns every
  photo and points later copies to the earliest one with `duplicateOfPhotoId`. An original and its
  copies form a group.
- M5 counts each group once, if at least one of its photos belongs to an eligible project. Only the
  eligible photos decide the group's result, so a draft original never removes active evidence.
- If eligible photos in a group have different results, M5 treats the group as unresolved. M4 keeps
  each photo's own result, and M5 keeps unresolved groups visible in evidence coverage.
- When a project boundary changes, affected photos are rechecked, or marked `unresolved` until
  they are.
- Location checks are independent of report approval. If a report is rejected or flagged because a
  photo's authenticity or location is disputed, M4 sets `disputed` and M5 treats that photo's group
  as unresolved until it is reviewed. Rejection for unrelated reasons does not affect the check.
  This needs a stored rejection reason, which does not exist yet.
- The MVP uses SHA-256 only. `'dhash'` and `'manual'` are reserved until their implementation and
  policies are agreed.

## Open points

1. **Stale reports.** `unresolvedSince` describes an unresolved milestone. A pending or flagged
   report attempt is unresolved on its own, even if its milestone already has a verified report.
   The 14-day stale mark is diagnostic only: no automatic rejection or numerical penalty until
   review ownership and minimum evidence coverage are agreed.
2. **Grace period.** None for the MVP, pending final policy agreement.
3. **Manual location verification.** Who can perform it is not decided, and it is not built.
4. **Disputed photos.** Who reviews them is not decided.
5. **Recalculation trigger.** `requestRecalculation` needs approval.
