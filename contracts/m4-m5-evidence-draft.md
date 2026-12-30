# Draft contract: M4 evidence for the M5 Trust Index

Status: **DRAFT, planned for Sprint 3. Nothing here is implemented yet.**
M4 exports read-only evidence. M5 does all scoring.

## Types

```ts
export type ReportStatus = 'pending' | 'verified' | 'rejected' | 'flagged';

/** 'unresolved' = no usable GPS position, or the check has not completed. */
export type GeofenceResult = 'inside' | 'outside' | 'unresolved';

export interface PhotoEvidence {
  photoHash: string; // SHA-256, lowercase hex
  result: GeofenceResult;
  checkedAt: string | null; // ISO UTC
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
  revision: number; // increases when stored evidence changes
  milestones: MilestoneEvidence[];
}

export interface CompanyEvidence {
  companyId: string;
  asOf: string; // ISO UTC; isOverdue is calculated against this
  projects: ProjectEvidence[];
}
```

## Functions

```ts
projectService.listByCompany(companyId: string): Promise<ProjectSummary[]>
projectService.getCompanyEvidence(companyId: string): Promise<CompanyEvidence>
```

## Rules

- Count milestones by `milestoneId`, not by report attempt.
- Timeliness uses `verifiedSubmittedAt` against `deadlineAt`. No grace period.
- Count unique photos by `photoHash`.
- `revision` changes when a report is submitted or reviewed, or a photo result changes.
  A deadline passing does **not** change it, so M5 schedules its own rechecks.
- M4 notifies M5 after the change is saved. A failed notification never undoes the save.
  M5 compares `revision` to catch missed notifications.

```ts
// Proposed, provided by M5
onEvidenceChanged(change: { companyId: string; projectId: string; revision: number }): Promise<void>
```

## Open points

1. **Long-unresolved reports.** Proposal: M4 never changes their status automatically and exports
   `unresolvedSince`. M5 leaves them out of timeliness and accuracy, and shows them as unresolved.
   After 14 days past the later of `deadlineAt` and `unresolvedSince`, M5 marks them stale.
   Who reviews stale reports, and whether they affect the score, is still to be agreed.
2. **Grace period.** None for the MVP, pending final policy agreement.
3. **Drafts and projects without milestones.** Should `getCompanyEvidence` include them?
