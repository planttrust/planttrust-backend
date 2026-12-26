# Contract: m1-users

**Owner:** Nimsara · **Last updated:** 2026-12-22

## User ids in other modules

Every module stores a user as `users.id` (a plain `String` + `@@index`, no relation): M4's `companyId`,
M2's `investorId`, M3's `userId` and so on are all user ids, **not** `companies.id` or `investors.id`.
Check them with `userService.getById()` / `getVerified()`.

## Exported functions (for other modules)

Other modules import these only from `src/modules/m1-users/m1.service.ts`.
The shared `requireAuth` / `requireRole` middleware, `signToken`, `setSessionCookie` and
`clearSessionCookie` live in `src/shared/auth.ts`.

```ts
interface UserSummary {
  id: string;
  role: 'investor' | 'company' | 'admin' | 'regulator';
  name: string;
  verified: boolean;
}
```

### `userService.getById(userId: string): Promise<UserSummary | null>`

- **What it does:** returns what other modules may know about a user, or `null` if the id doesn't exist.
- **Called by:** M2, M3, M4, M5
- **Status:** real (since Sprint 1), reads the `users` table.
- **Returns:** `UserSummary | null`. `verified` is `true` for everyone until Sprint 3 (same as `getVerified`).

### `userService.getVerified(userId: string): Promise<UserSummary | null>`

- **What it does:** returns the user only if their verification is approved, otherwise `null`.
  "Verified" means KYC approved (investor) or company approval (company).
- **Called by:** M2 (before investing), M4 (before registering a project)
- **Status:** stub (everyone counts as verified) until the admin review queue in Sprint 3.
  M4 already calls it in `POST /api/geofencing/projects`.
- **Returns:** same as `getById`.

### Planned

- `certificateService.getStatus(companyId): Promise<'active' | 'revoked' | 'none'>` (Sprint 4, with certificates).

## Login session (httpOnly cookie)

The browser never sees the login token. M1's routes manage it as a cookie:

- `POST /login` and `POST /register`: `setSessionCookie(res, signToken({ id, role }))`.
  The cookie `planttrust_session` is `HttpOnly`, `SameSite=Lax`, 8 hours, `Secure` when `COOKIE_SECURE=true`.
- `POST /logout`: `clearSessionCookie(res)`, then `204`.

`requireAuth` reads the cookie first and falls back to an `Authorization: Bearer <token>` header
(for Postman, tests and M3's MCP tools).

## HTTP routes (for the frontend)

Base path: `/api/users`

| Method | Path                 | Auth / role   | Request body                      | Response                          |
| ------ | -------------------- | ------------- | --------------------------------- | --------------------------------- |
| GET    | `/health`            | none          | –                                 | `{ module, status }`              |
| POST   | `/register`          | none          | `RegisterInput`                   | `201 { id, role, name }` + cookie |
| POST   | `/login`             | none          | `LoginInput`                      | `200 { id, role, name }` + cookie |
| POST   | `/logout`            | none          | –                                 | `204`                             |
| POST   | `/password/forgot`   | none          | `{ email }`                       | `204`                             |
| POST   | `/password/reset`    | none          | `{ token, newPassword }`          | `204`                             |
| POST   | `/verify-email/send` | `requireAuth` | –                                 | `204`                             |
| POST   | `/verify-email`      | `requireAuth` | `{ code }`                        | `204`                             |
| GET    | `/me`                | `requireAuth` | –                                 | `MeResult`                        |
| POST   | `/documents`         | company       | multipart: `file`, `documentType` | `202 DocumentView`                |
| GET    | `/documents`         | company       | –                                 | `DocumentView[]`                  |
| GET    | `/documents/:id`     | company       | –                                 | `DocumentDetail`                  |

```ts
interface RegisterInput {
  role: 'investor' | 'company'; // admins and regulators are never created here
  name: string; // 2–100 chars
  email: string; // saved lowercase, at most 254 chars
  password: string; // 8–72 chars and at most 72 bytes (bcrypt's limit; Sinhala and Tamil letters are 3 bytes each); not a common password
  company?: {
    // required when role is 'company', not allowed otherwise
    companyName: string; // 2–200 chars
    registrationNumber: string; // 2–50 chars, e.g. "PV 12345"
    contactEmail: string;
  };
}

interface LoginInput {
  email: string;
  password: string;
  role: 'investor' | 'company' | 'admin' | 'regulator'; // the workspace chosen on the login screen
}
```

### `POST /register`

- Creates the user and its profile (investor or company) in one transaction, with `kycStatus: 'pending'`.
- Logs the new user in straight away (sets the cookie), so onboarding continues without a second login.
- `400 VALIDATION_ERROR`: invalid input, or `company` missing for a company / sent for an investor.
- `403 FORBIDDEN`: `role` is `admin` or `regulator`.
- `409 CONFLICT`: `"An account with this email already exists"` or
  `"A company with this registration number is already registered"`.
- `429 TOO_MANY_REQUESTS`: more than 5 sign-ups from one IP in an hour.

### `POST /login`

0. More than 10 login attempts from one IP in 15 minutes → `429 "Too many login attempts, please try again later"`.
1. Wrong email **or** wrong password → `401 "Invalid credentials"` (same message for both, so nobody can
   find out which emails exist).
2. Right password but the account's role is not the chosen `role` → `403`, e.g.
   `"This account is not a company account"`.
3. Account `suspended` → `403 "This account is suspended"`.
4. Otherwise: sets the cookie and returns `{ id, role, name }`; the frontend opens that role's dashboard.

### `GET /me`

Returns the logged-in user, or `401`. The frontend's `AuthProvider` calls it to find out who is logged in.

```ts
interface MeResult {
  id: string;
  role: 'investor' | 'company' | 'admin' | 'regulator';
  name: string;
  emailVerified: boolean; // false until the 6-digit email code is entered
  company?: {
    // only for company accounts
    companyName: string;
    registrationNumber: string;
    applicationStatus: 'pending' | 'changes_required' | 'approved' | 'rejected';
  };
}
```

Application status (stored as `companies.kycStatus`):

- `pending`: every new company; waiting for an admin to check its documents
- `changes_required`: the admin asked the company to fix or add something
- `approved`: the company is verified and can register projects for funding
- `rejected`: the company can't be accepted

Until the admin review queue (Sprint 3), every company stays `pending`.

### Company documents (Sprint 2)

A company uploads its business registration, land deed or another supporting document. The backend
checks it, saves it, anchors its SHA-256 hash with M5 (`DOCUMENT_UPLOADED`, refId = document id) and
reads its text in the background.

```ts
type DocumentType = 'BUSINESS_REGISTRATION' | 'LAND_DEED' | 'OTHER';
type DocumentStatus = 'processing' | 'read' | 'needs_review' | 'failed';

interface DocumentView {
  id: string;
  documentType: DocumentType;
  originalName: string; // the uploaded file name (shown only, never used as a path)
  mimeType: 'image/jpeg' | 'image/png' | 'application/pdf';
  sizeBytes: number;
  fileHash: string; // SHA-256, 64 lowercase hex characters
  status: DocumentStatus;
  anchorId: string | null; // M5 audit trail id; null = anchoring failed and is still needed
  uploadedAt: string; // ISO 8601
  processedAt: string | null; // when reading finished
}

interface DocumentDetail extends DocumentView {
  ocrText: string | null; // the text that was read
  ocrConfidence: number | null; // 0–100 for images; null for text taken from a PDF
}
```

**`POST /documents`** (multipart form: `file` + `documentType`)

- JPEG, PNG or PDF, at most 10 MB. The first bytes of the file must match its type.
- Answers `202` with `status: "processing"` straight away. Ask `GET /documents/:id` to see the result:
  - `read`: at least 20 characters of text were found
  - `needs_review`: little or no text (for example a scanned PDF); a person must check it (admin queue, Sprint 3)
  - `failed`: the reader crashed
- Images are read with Tesseract (English). PDFs give the text already inside them; scanned PDFs are read in Sprint 3.
- `400 BAD_REQUEST`: no file, a type that isn't allowed, or content that doesn't match the type.
- `400 UPLOAD_ERROR`: over 10 MB. `400 VALIDATION_ERROR`: unknown `documentType`.
- `401` not logged in, `403` not a company, `409 CONFLICT` `"You have already uploaded this file."`

**`GET /documents`**: the company's own documents, newest first, without `ocrText`.

**`GET /documents/:id`**: one of the company's own documents with `ocrText` and `ocrConfidence`.
Another company's document, or an unknown id, gives `404`.

Files are stored under `UPLOAD_DIR` (default `uploads/`) with random names; the path is never returned.

### Forgot / reset password (Sprint 2)

**`POST /password/forgot`** `{ email }`

- Always `204`, whether or not the email has an account, so it never shows who has one.
- If an active account has this email, it gets an email with a link to
  `<FRONTEND_URL>/reset-password?token=<token>`. The link works once and expires after 30 minutes.
  Asking again cancels the earlier link. Suspended accounts get no email.
- `400 VALIDATION_ERROR`: not an email. `429`: more than 5 requests to `/password/*` from one IP in 15 minutes.

**`POST /password/reset`** `{ token, newPassword }`

- `token` comes from the link. `newPassword` has the same rules as sign-up.
- `204`: the password is changed and all the account's links stop working. The user then logs in;
  no cookie is set here.
- `400 BAD_REQUEST` `"This reset link is invalid or has expired. Ask for a new one."`: wrong, used or expired link.
- `400 VALIDATION_ERROR`: the new password breaks a rule (the link still works).
- Known gap: a device that was already logged in stays logged in until its cookie expires (up to 8h).
  Fixed in Sprint 3 together with ending suspended users' sessions.

Emails are sent with `src/shared/email.ts`. Without `SMTP_URL` (local development) they are only printed
in the backend terminal, so the reset link can be copied from there.

### Email verification (Sprint 2)

The frontend shows a "Verify your email" screen after sign-up while `/me` says `emailVerified: false`.
The demo accounts are already verified.

**`POST /verify-email/send`** (logged in): emails a new 6-digit code, valid for 10 minutes. Also used for
"Resend code". A new code cancels the earlier one.

- `409 CONFLICT` `"Your email is already verified."`
- `429` `"Please wait a minute before asking for another code."` (one code per minute per account)

**`POST /verify-email`** (logged in) `{ code }`: sets `users.emailVerifiedAt`.

- `400 VALIDATION_ERROR`: not 6 digits.
- `400 BAD_REQUEST` `"That code is not right. N tries left."`, or `"This code has expired. Ask for a new one."`
  (also when no code was sent).
- `429` `"Too many wrong codes. Ask for a new one."`: after 5 wrong tries the code stops working.
- `409 CONFLICT`: already verified.

Both routes: `401` when not logged in; `429` after 10 requests to `/verify-email*` from one IP in 15 minutes.
For now an unverified email blocks nothing in the backend; from Sprint 3 `getVerified` can require it.

### Errors

All errors use the shared shape `{ error: { code, message, details? } }`.
The per-IP limits live in `src/shared/rateLimit.ts` and are off in tests.

### Planned

- Sprint 3: `POST /admin/review/:docId`; staff invitations (`POST /admin/invitations`, `POST /staff/activate`).
- Sprint 4: `GET /certificates/:id/verify` (public).

Until staff invitations exist, admin and regulator accounts come from the seed.

## Database tables (owned by this module)

Defined in `prisma/schema/m1-users.prisma`. Other modules never read them directly.

| Model               | Table                 | Notes                                                                                              |
| ------------------- | --------------------- | -------------------------------------------------------------------------------------------------- |
| `User`              | `users`               | every account: email (unique), bcrypt hash, name, role, status                                     |
| `Investor`          | `investors`           | one per investor user: `kycStatus`                                                                 |
| `Company`           | `companies`           | one per company user: name, registration number (unique), contact email                            |
| `Admin`             | `admins`              | one per admin user (review queue from Sprint 3)                                                    |
| `CompanyDocument`   | `company_documents`   | uploaded documents: type, file hash, storage path, status, read text; one row per file per company |
| `EmailVerification` | `email_verifications` | 6-digit codes: HMAC of the code (never the code), expiry, wrong tries, when used                   |
| `PasswordReset`     | `password_resets`     | reset links: SHA-256 of the token (never the token), expiry, when used                             |

Enums: `UserRole` (`investor`, `company`, `admin`, `regulator`), `UserStatus` (`active`, `suspended`),
`KycStatus` (`pending`, `changes_required`, `approved`, `rejected`), `CompanyDocumentType` (`BUSINESS_REGISTRATION`, `LAND_DEED`,
`OTHER`), `DocumentStatus` (`processing`, `read`, `needs_review`, `failed`).

`users.emailVerifiedAt` is set by email verification. Regulators have no profile table.
Planned tables: `staff_invitations` (Sprint 3),
`certificates` (Sprint 4).

## Roles

- `admin`: reviews documents and does admin actions.
- `regulator`: read-only dashboards (M5).

## Change log

- 2026-11-19: created from the Week 0 scaffold stubs.
- 2026-11-19: login session moved to an httpOnly cookie; added `POST /logout` and the `/me` response shape.
- 2026-11-24: Sprint 1 routes and request/response shapes, login role check, the M1 tables, the user-id
  rule for other modules, and the planned email verification and staff invitations.
- 2026-12-09: `getById` is real; noted the sign-up limits in bytes and lengths, the exact 409 messages,
  the per-IP rate limits (429), and that M4 already calls `getVerified`.
- 2026-12-10: sign-up refuses common passwords such as `password123` (any capitals) with `400 VALIDATION_ERROR`.
- 2026-12-22: company documents: `POST /documents`, `GET /documents`, `GET /documents/:id`, the
  `company_documents` table, background reading (OCR) and `DOCUMENT_UPLOADED` anchoring.
- 2026-12-22: `GET /me` returns `company` with `applicationStatus` for company accounts; new status
  `changes_required`.
- 2026-12-22: `POST /password/forgot` and `POST /password/reset`, the `password_resets` table, the shared
  email sender and its 5-per-15-minutes limit.
- 2026-12-22: email verification (`POST /verify-email/send`, `POST /verify-email`), the
  `email_verifications` table, and `emailVerified` on `GET /me`.
