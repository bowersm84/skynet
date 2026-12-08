# SkyNet Architectural Decisions

> Append-only knowledge bank. Each decision documents *what* was chosen and *why*, so future sessions don't relitigate settled questions.

---

## Authentication & User Provisioning (Sprint 4 Final — April 28, 2026)

### Login UX: username, not email
- **Decision:** Login screen shows a "Username" field; the `@skybolt.com` domain is auto-appended client-side before `signInWithPassword`.
- **Why:** Operators don't think of themselves by email address. "mbowers" matches what they'd type into anything else. The full email format is still accepted (a user can paste `mbowers@skybolt.com` and it works) — the convenience is for the typical case.
- **Implementation:** `Login.jsx` has a small static `@skybolt.com` suffix label; submit handler appends if not already present.

### Auth flow type: implicit, not PKCE
- **Decision:** `flowType: 'implicit'` in `supabase.js`.
- **Why:** Supabase's admin invite API (`auth.admin.inviteUserByEmail`) does not honor PKCE regardless of the client's flow type setting. PKCE was attempted; it fails because the admin-issued magic link uses a non-PKCE format. Forcing PKCE on the client just produces unusable links from invite emails. Implicit + the `/confirm-invite` mitigation (below) is what works.

### Email link scanner mitigation
- **Decision:** All Supabase magic links route through SkyNet's own `/confirm-invite` intermediate page. The page calls `supabase.auth.verifyOtp({ token_hash, type })` via POST on a button click — never via a GET URL.
- **Why:** Gmail's link scanner pre-fetches GET URLs in incoming emails. Direct Supabase verify URLs are single-use OTPs — Gmail consumes them before the user can click. The intermediate page absorbs the scanner pre-fetch (static HTML, no harm). Scanners do not execute speculative POSTs, so the actual token verification only fires when the user clicks Continue.
- **Email template requirement:** Use `{{ .TokenHash }}` (the long SHA-256 hex hash, ~64 chars), NOT `{{ .Token }}` (a short numeric OTP code). The `verifyOtp` SDK call expects the hash format under the `token_hash` parameter.
- **Five attempts before this worked.** See "Gmail scanner saga" notes below for the full debugging history.

### Email infrastructure
- **Decision:** AWS SES (us-east-1) via SMTP. Custom MAIL FROM = `bounce.skybolt.com`. DKIM 2048-bit (RSA). DNS via SolidCP.
- **Why:** Supabase's default email sender lands in spam. SES with proper domain verification + custom MAIL FROM provides DMARC alignment via DKIM-strict, which is what Skybolt's existing apex DMARC policy (`p=reject; adkim=s; aspf=s`) demands. The bounce subdomain isolates SES's SPF requirement from the Google Workspace SPF on the apex.
- **Apex SPF/DMARC unchanged.** Touching either could break Google Workspace mail flow. The bounce subdomain has its own SPF (`v=spf1 include:amazonses.com ~all`); the apex DMARC catches alignment failures via DKIM only.
- **Production access granted instantly.** Quota 50K/24h, 14/sec — vastly more than needed (<50 emails/month actual usage).

### Email asset hosting
- **Decision:** Public S3 bucket `skynet-email-assets-skybolt` (us-east-1, public-read) for email images/GIFs. Separate from the private `skynet-files-skybolt` bucket.
- **Why:** Email clients aggressively strip inline SVG (Gmail), block CID-attached images by default, and rate-limit external image fetches. Hosting on a public S3 bucket with stable URLs is the standard solution. The branded GIFs and PNGs render reliably across Gmail, Outlook, Apple Mail.
- **Lock icon:** rendered from inline SVG to PNG via `cairosvg` (Python library, much cleaner than hand-drawing). 4.7 KB transparent PNG.

### Self-service password reset
- **Decision:** "Forgot password?" link on the Login screen routes to `/forgot-password`. User enters their username; system calls `resetPasswordForEmail()` with `@skybolt.com` appended. Response is uniform regardless of whether the email exists.
- **Why anti-enumeration:** A different message for "user not found" lets attackers harvest valid usernames. Uniform success message ("If an account exists for X, you'll receive an email") is the standard mitigation. Real success or silent failure both look identical to the user.

### PIN storage: plain text
- **Decision:** `profiles.pin_code` stores 4 digits as plain text. Partial unique index enforces uniqueness (`WHERE pin_code IS NOT NULL`).
- **Why:** Threat model is shoulder-surfing on the shop floor, not remote attack. PINs are 4-digit (10,000 possibilities) — bcrypt would add operational complexity for marginal security gain. Plain text also enables the kiosk's `WHERE pin_code = '1234'` lookup pattern (the PIN both identifies and authenticates the operator).
- **Listed as S5 hardening item.** Hash migration (bcrypt or argon2) is on the post-go-live backlog. Not blocking.

### PIN creation timing
- **Decision:** PIN is captured during `/set-password` (the invite/reset flow), alongside the password. Only for `PIN_REQUIRED_ROLES = ['machinist', 'admin', 'finishing']`.
- **Why:** Setting the PIN at the kiosk before authentication breaks the security model — anyone could claim "I'm Roger and I haven't set a PIN yet." Requiring authentication via the invite token (which is cryptographically bound to a specific user identity) before allowing PIN creation closes the impersonation gap.
- **Other roles (compliance, scheduler, customer_service, assembly) skip the PIN step entirely.** They don't use the kiosks.

### PIN reset behavior
- **Decision:** Admin reset (Armory > Users > Reset PIN) sets `pin_code = NULL`. User sees a soft-prompt modal on next Mainframe load asking them to create a new PIN. Modal is dismissible per session.
- **Why:** Hard requirement (blocking access) is too aggressive for an internal tool. Soft prompt with a "Later" button is courteous but reappears every login until completed. Typically a user will resolve it within one or two sessions.

### Edge Function pattern: `manage-users`
- **Decision:** All admin user CRUD goes through the `manage-users` Supabase Edge Function. Service role key lives only on the server side. Caller is validated as admin via JWT before any action.
- **Why:** The Supabase JS client running in the browser only has the anon key. Admin operations (creating users, resetting passwords) require the service role key, which must never reach the browser. The Edge Function pattern is Supabase's recommended approach for this.
- **Whitelisted update fields:** `role`, `full_name`, `home_location_id`, `can_float`, `can_approve_compliance`, `is_active`. Tampering with `id`, `email`, `created_at` is blocked at the function level (regardless of what the client sends).
- **All actions write to `audit_logs`.**

### Role-based UI gating
- **Decision:** "If you can view a tab, you can edit everything inside it." Single-rule access model. Users tab is the lone exception (admin-only).
- **Implementation:**
  - `TAB_ACCESS_BY_ROLE` map in `Armory.jsx` filters which sub-tabs render
  - `canEditSchedule` / `canCreateWorkOrders` flags in `App.jsx` gate Schedule drag-drop and Mainframe work-order buttons
  - RLS at the database layer mirrors the same constraints (defense in depth)
- **Why:** Multiple permission levels per page (view/edit/admin) creates a combinatorial explosion of states to test. Single rule means QA only verifies "can this role see X?" not "can this role do Y to X?"

---

## Earlier Decisions (Sprint 1–4 Functional, recap)

### Soft delete throughout
- All deletions use `is_active = false` or `status = 'cancelled'`. Exception: `job_documents` allow hard `DELETE` (RLS policy permits it).
- **Why:** Audit trail. Can recover a "deleted" record by flipping the flag back. Avoids cascade-delete surprises.

### Lot # changes blocked on active jobs
- Once a job is `in_progress`, the material lot # cannot change. Mismatch attempts log to `audit_logs`.
- **Why:** Lot traceability is regulatory. Mid-job changes would fragment the chain of custody.

### PLN trigger at Start Production, not material entry
- Production Lot Number generated at the `in_progress` transition.
- **Why:** Material can be entered, then operator may abandon setup. PLN should only exist for jobs that actually started running.

### Per-batch outsourcing
- Each `finishing_sends` row with a pending external step is independent. Routing step + job status only flip to complete when ALL sends returned AND machining done (`actual_end IS NOT NULL`).
- **Why:** Real-world: Batch A may go to plating before Batch B is even washed. Forcing batch synchronization would block the workflow.

### Effective qty precedence
- Centralized in helpers (`getEffectiveQty`, `getBatchQty`, `lib/traveler.js`). Direct reads of `jobs.quantity` forbidden in qty displays.
- Chain: `qty_override` → `outbound_sends.quantity_returned` (if all returned) → `SUM(finishing_sends.compliance_good_qty)` → `SUM(verified_count − bad_qty)` → `SUM(verified_count)` → `jobs.good_pieces` → `jobs.quantity`.
- **Why:** Six different paths could produce a number; without a canonical chain, different parts of the UI showed different values.

### Forced compliance qty entry
- `Accept` and `Rework` outcomes block submission without `good_qty`. `Reject` does not require qty.
- **Why:** Pre-fix, hundreds of approved batches had `null` good_qty, breaking downstream rollups.

### Job Traveler — live, never stored
- Generated on demand via `lib/traveler.js`. Available from 5 surfaces (Kiosk, Compliance, Finishing, WO Lookup, Print Hub).
- **Why:** Static traveler PDFs went stale instantly. Live HTML always reflects current state.

### Standalone J-FIN jobs
- Auto-numbered `J-FIN-XXXXXX`. `work_order_id` and `assigned_machine_id` nullable.
- **Why:** Purchased springs/clips/cups need finishing without a machining work order. Also covers non-Mazak-5 machines during phased rollout (manual work, no kiosk).

### Date/timezone — local-noon UTC
- User-picked dates (e.g., expected return) stored at local-noon UTC. Display formatted in user's local TZ. Never use `new Date('YYYY-MM-DD')` directly — that parses at midnight UTC, displaying as previous-day in US Eastern.
- **Why:** Users entered "Jan 15" and saw "Jan 14" — classic timezone bug.

### Document types — nullable
- `document_type_id` can be NULL. Ad-hoc uploads (additional docs, certs not in master list) use null + status=approved.
- **Why:** Forcing every upload into a predefined bucket killed flexibility for compliance review.

### RLS baseline
- Every table needs SELECT/INSERT/UPDATE/DELETE policies. Kiosk-read tables also need anon SELECT (kiosks aren't logged in via Supabase Auth).
- **Re-audit before go-live:** `SELECT relname, polcmd, count(*) FROM pg_policies JOIN pg_class ON ...` to find tables missing cmd-specific policies. Sprint 4 patched 14 tables for missing UPDATE and 7 for missing DELETE.

### Supabase query nesting limit
- Never nest more than 2 levels deep in a `.select()`. Fetch separately and merge client-side.
- **Why:** Supabase's PostgREST builder produces increasingly complex SQL with nested joins; deep nesting silently breaks RLS evaluation in some edge cases.

---

## Operational Notes & Hard-Won Lessons

### The Gmail scanner saga (April 28)
Five distinct auth-flow attempts before settling on the working architecture:
1. **Implicit flow direct.** Email link → Supabase `/verify` → `#access_token=...`. Gmail scanner consumed the verify URL before the user clicked. Result: `otp_expired`.
2. **PKCE flow on client.** `flowType: 'pkce'` in supabase.js. Admin invite API ignored the client config; emails still came as implicit-flow links.
3. **Intermediate page with GET redirect.** `/confirm-invite` redirected to Supabase verify URL on Continue button click. Gmail's scanner followed the redirect chain too.
4. **Intermediate page with POST verifyOtp + `{{ .Token }}`.** Right architecture (POST), wrong token format. Server returned 403 because `{{ .Token }}` is a short OTP, not a hash.
5. **Intermediate page with POST verifyOtp + `{{ .TokenHash }}`.** Working. Long hex hash matches `verifyOtp({ token_hash })` expectation.

**Lesson:** When debugging email-flow issues, always inspect the actual link structure in the email (via Gmail's "View original" or the DevTools Elements panel on the email). Don't assume what the template is producing — read the bytes.

### Phantom git diff state on Google Drive folders
- VS Code git extension showing "modified" files that have no actual content drift is a Google Drive sync race condition. Confirmed by `git diff --stat` returning no output despite 5+ files marked modified.
- **Fix:** Wait for Drive to finish syncing, then refresh VS Code source control panel. State clears on its own.
- **Long-term:** Migrate the working repo off Google Drive to a local SSD path (e.g., `C:\dev\skynet`). Use git itself for cross-machine sync, not Drive.

### Supabase dual-environment migrations
- Test and production are separate Supabase projects. Schema migrations must be run on BOTH or test will lag behind. Discovered when test environment hit `column profiles.username does not exist` after running a migration on production only.
- **Pattern:** SQL Editor in Supabase Dashboard, paste migration, run. Repeat on the second project.

### Email template paste regression
- When updating Supabase email templates with new HTML, if you start from an older base template, the link format may revert from `/confirm-invite?token={{ .TokenHash }}` to the default `{{ .ConfirmationURL }}`. Always re-verify the link format after pasting.
- **Pattern:** After saving a template, send a test email to yourself, view source, confirm the link is the SkyNet `/confirm-invite` URL — not the raw Supabase verify URL.

### CC prompt format
- Always include "BEFORE STARTING: Read Docs/Decisions.md and Docs/S4_GoLive_Implementation_Plan.md in full" preamble.
- Surgical changes only — exact file, exact lines, exact conditions. Never broad rewrites.
- SQL migrations go in separate code blocks for direct paste into Supabase SQL Editor.
- For new files: deliver as ENTIRE FILES, not Find/Replace blocks. Search/replace patches in CC for full files have failed reliably enough to avoid them.

### Diagnose-before-fix
- Targeted SQL or DOM inspection before any code change. Multiple "React bugs" turned out to be missing RLS policies or wrong email template variables. Two examples this sprint:
  - Rack assignment dropdown not saving → assumed React state bug → was missing RLS UPDATE policy on `material_receiving`
  - Invite link otp_expired → assumed PKCE config issue → was Gmail scanner consuming the GET URL

---

## Sprint 8 — Job-Level Shortfall & Allocation Resolution (May 15, 2026)

Sprint 8 supersedes the Sprint 6 WO-level shortfall feature. Shortfalls become a per-job concern: every job that completes with produced < target gets its own resolution row, and the scheduler resolves each short job through a unified Allocation modal. Spec bump v3.0 → v3.1.

### D-S8-01 — Shortfall granularity: job-level
- **Decision:** Each job with produced < target generates its own `job_shortfall_resolutions` row.
- **Why:** The WO-level model required all jobs on a multi-job WO to reach near-terminal status before a shortfall surfaced. Scheduler couldn't intervene while sibling jobs were still running. Per-job rows surface immediately.

### D-S8-02 — Trigger states
- **Decision:** Shortfall evaluation fires from (a) kiosk Complete Job after `good_pieces` is written, and (b) Compliance post-mfg Accept after `post_mfg_good_qty` is written. Cancelled jobs never trigger.
- **Why:** These are the two moments where the produced count becomes authoritative. Pre-mfg or in-progress states don't have a meaningful "produced" value yet.

### D-S8-03 — Produced calculation
- **Decision:** `COALESCE(post_mfg_good_qty, good_pieces, 0)`. Compliance-verified count takes precedence over operator count.
- **Why:** If Roger downgrades the count at post-mfg, that becomes the source of truth, even if it's below `good_pieces`.

### D-S8-04 — WO target calculation
- **Decision:** WO target = `stock_quantity + order_quantity`. Single-product WO assumed.
- **Why:** No `total_quantity` column exists. Multi-product WO support is deferred (Section 13 backlog).

### D-S8-05 — Allocation flow: manual entry
- **Decision:** No pre-fill, no FIFO suggestions, no auto-distribute in the Allocation modal Step 1. Manual per-CO entry.
- **Why:** Intentional friction. The scarcity decision (who gets cut when there isn't enough to go around) needs to be a conscious human choice, not an algorithm.

### D-S8-06 — Excess handling
- **Decision:** Allocated < produced → remainder auto-flows to stock implicitly. No explicit stock writes.
- **Why:** Stock is residual on the WO (`stock_quantity` field). Whatever the scheduler doesn't allocate to a CO line is by definition stock.

### D-S8-07 — Partial allocation effect (REVISED mid-sprint)
- **Decision:** Allocated < existing `quantity_allocated` → deactivate the allocation row (`is_active = false`) **EXCEPT** for Re-queue, which leaves the allocation active.
- **Original ruling:** Always deactivate on partial — return remainder to demand pool.
- **Why revised:** For Accept Short, deactivation is correct (this WO is not making the rest). For Re-queue, the user has just committed to making the rest from a new job *on this same WO*. Deactivating broke the demand-tracking story — the Miami test case made it visible. Allocations are WO→CO, so the new RQ job naturally inherits an active allocation; the bug was deactivating it.
- **Fix shipped in v3.1.**

### D-S8-08 — Resolution outcomes (REVISED mid-sprint)
- **Decision:** Two outcomes: **Re-queue** (close + new job for the gap at `pending_compliance`) and **Accept Short** (close, required reason).
- **Original ruling:** Three — Accept Short, Re-queue, Cancel Shortfall.
- **Why revised:** Accept Short and Cancel Shortfall did the same thing to the data (commit allocations, deactivate partials, leave unfulfilled CO portions in demand). Only difference was reason-required ceremony. Merging removes a false subdivision and the more rigorous "reason required" behavior wins.
- **DB compatibility:** The resolution CHECK constraint still accepts the legacy `cancel_shortfall` value so the 5 cleaned-up test artifacts (J-000003/05/07/16/17) don't violate; the modal just stops writing it.

### D-S8-09 — Re-queue WO target
- **Decision:** New job goes on the **same** WO. No "new WO" option.
- **Why:** Sibling demand and stock targets live on the WO; a new WO would orphan them. The handful of cases where a new WO is genuinely warranted are rare enough to handle manually.

### D-S8-10 — Re-queue structural anchor
- **Decision:** `work_order_assemblies` remains the structural anchor (provides `work_order_assembly_id` for the new job). However, the new job's `component_id` must come from the shorting job, NOT from `work_order_assemblies.assembly_id`. Same correction applies to the `part_documents` and `part_routing_steps` lookups feeding the new job.
- **Why:** For assembly WOs, `WOA.assembly_id` points to the parent assembly, but jobs make components. Verified manually in the May 15 J-000018 manual split. The code originally used `woa.assembly_id` for both purposes, which is a latent assembly bug. Single-part WOs (test case SK212-12S) didn't expose it because component_id == assembly_id; assembly WOs would have.
- **Fix shipped in v3.1 alongside D-S8-07.**

### D-S8-11 — Re-queue documents pull-forward
- **Decision:** Auto-pull current `part_documents` (`is_current = true`) into `job_documents` at `source = 'part_pulled_forward'`. Filtered by the shorting job's component_id (per D-S8-10).

### D-S8-12 — WO row badge derivation
- **Decision:** Derived via EXISTS check against `job_shortfall_resolutions` where `status = 'open'`. `work_orders.has_open_shortfall` column deprecated, physical drop deferred.
- **Why:** WO badge follows the underlying truth (any job on this WO has an open shortfall) instead of a denormalized flag that can drift.

### D-S8-13 — Card action UX: single Allocate button
- **Decision:** Each card has one Allocate button. Outcome chosen inside the modal at Step 2.
- **Why:** Three buttons (Accept Short / Re-queue / Cancel) implied the outcome was decided before the user even saw the allocation table. The actual decision sequence is: see produced vs target, allocate the produced amount, then pick what to do with the gap.

### D-S8-14 — Card visibility (job-centric)
- **Decision:** Card primary line: `Job # · Part # · Machine`. Parent WO as secondary line. Chevron expands per-CO detail.
- **Why:** The scheduler thinks in jobs, not WOs, when resolving a specific shortage.

### D-S8-15 — Open Shortfalls KPI tile: removed
- **Decision:** No KPI tile on Mainframe. Discovery via WO Lookup → Shortfalls tab only.
- **Why:** Tiles compete for limited Mainframe real estate. Shortfalls are not a daily-frequency event; making them a tab destination is enough.

### D-S8-16 — Finishing-batch advance: effective target = good_pieces (NEW)
- **Decision:** `ComplianceReview.handleApproveBatch` advance check compares total sent to `jobs.good_pieces` (operator-confirmed count), falling back to `jobs.quantity` when `good_pieces` is null (in-flight multi-batch jobs).
- **Why:** When the operator overrides at kiosk Complete (short job), `good_pieces < quantity`. The old `totalSentQty >= jobQty` check could never satisfy, leaving the job stranded at `manufacturing_complete` even after finishing + compliance accept. Exposed by Sprint 8 because Re-queue makes the override case routine; latent before then.

### D-S8-17 — Auto-fulfill on TCO entry (SHIPPED — SKY65, June 3 2026)
- **Decision:** When a re-queue job (identified by `job_shortfall_resolutions.requeue_job_id`) advances past compliance review, auto-fulfill the WO's active CO allocations from its `good_pieces`. Distribution: FIFO by `due_date` asc, then priority (`critical > high > normal > low`). Per-allocation cap = min(remaining good_pieces, CO remaining, WO commitment remaining). Excess flows to stock.
- **Idempotency:** Guarded by `job_shortfall_resolutions.fulfillment_applied_at` timestamp. Re-firing is a no-op.
- **Status:** SHIPPED via SKY65 (June 3 2026). Generalized from the original RQ-only/at-compliance design: fulfillment now fires for **all** jobs on entry into `pending_tco` (after final compliance + any outsourcing). Implemented as a DB trigger (`trg_fulfill_co_on_tco` → `fulfill_co_on_tco_entry` → `fulfill_co_for_job`), not app code, because `pending_tco` is written from 7+ paths. Quantity source is `job_effective_qty()` — a SQL mirror of `effectiveQty.js` (outsourcing returns → compliance-approved finishing → good_pieces → missed entries) — not raw `good_pieces`, so outsourced/finished counts are correct. Idempotency moved to `jobs.co_fulfillment_applied_at`. The three RQ early-fire calls and the `coFulfillment.js` import were removed from `ComplianceReview.jsx`; the helper and `job_shortfall_resolutions.fulfillment_applied_at` are now dead (left in place, drop later). One-time backfill cleared existing `pending_tco` jobs on test + prod.
- **Parity note:** the shipped FIFO ranks priority high/normal/low only — a `critical` CO line currently sorts as `normal`, diverging from the "critical > high > normal > low" above. Align in `fulfill_co_for_job` (and any UI) if critical should ever jump the queue.

### Multi-source CO caveat (noted, not yet a decision)
- The auto-fulfill helper's per-WO commitment math assumes single-source COs (one allocation row per CO line). When the Shipping module brings multi-source COs into play, the formula `quantity_allocated − quantity_fulfilled` over-fulfills because it can't distinguish per-WO contribution.
- Tracking as a known edge case until Shipping sprint addresses it.

---

## Operational Notes (Sprint 8 additions)

### The May 15 deploy incident
Mid-session push of in-flight allocation work to main and Amplify deployed it to prod. Prod broke (WOs invisible — frontend queried `job_shortfall_resolutions`, which didn't exist on prod). Recovery:
1. Amplify rolled back to prior build artifact (no rebuild)
2. `git reset` main to `bed451d`, force-push
3. Clean `hotfix/compliance-qty-override` branch carrying ONLY the role-change content
4. Merged hotfix → main as `5684a04`
5. Test reset to match main

**Lesson:** Direct prod-touching merges require the migration + code pair shipped together. The schema must be on prod *before* the code references it. Going forward: every cutover follows the apply-SQL-to-prod-first procedure even when the code change feels small.

### Mid-sprint design pivots
Sprint 8 had two mid-sprint reversals (D-S8-07 and D-S8-08), both caught during real test scenarios on `test-skynet.skybolt.com`. Both were discovered by Matt running through realistic flows, not by static review. Reinforces: testing on the deployed environment with real data shapes catches things that local-dev-against-test does not.

### Prod-touch discipline
For Sprint 8 cutover, prod schema received the four S8 migrations (backfill, workflow, pivot, idempotency) ahead of the test→main git merge. RLS audit on the new `job_shortfall_resolutions` table confirmed all four DML policies (SELECT, INSERT, UPDATE, DELETE) present. The pivot brought 0 rows forward (no prior `wo_shortfall_resolutions` open rows on prod) — clean cutover, no data motion.

### Git hygiene after May 15
- `feature/allocation-saved` was the branch name used for the Sprint 8 work — name predates the handoff's `feature/job-shortfall` rename suggestion. Cosmetic discrepancy; content is correct.
- After this push, recommend collapsing `feature/allocation-saved`, `feature/allocation-standby`, and any other parked branches that have been fully merged. Single feature branch per sprint going forward.
- The Google Drive repo location remains a latent risk. Migrating off it stays on the backlog.

## Sprint 7 — RLS Security Hardening (May 16, 2026)

### Sprint scope and outcome
- **8 migrations** shipped to test and prod in one day, zero rollbacks, zero user-facing breakage.
- **11 tables** moved from RLS-disabled to RLS-enabled. New baseline: zero public tables without RLS.
- **5 anon SELECT exposures** removed (customer_orders, customer_order_lines, customer_order_allocations, customers, job_documents). 2 intentional anon surfaces preserved (locations, machines — kiosk pre-auth).
- **`wo_shortfall_resolutions`** dropped (deprecated by S8 pivot; zero refs in src/, zero rows on prod).
- **Spec bumped** v3.1 → v3.2.

### D-S7-01 — Access matrix v1 (6 profiles)
- **Decision:** Every public table maps to one of six policy profiles:
  - **A** AUTH-FLAT — authenticated `USING(true)` for all 4 ops (default)
  - **B** AUTH-FLAT + ANON-SELECT — adds intentional anon SELECT (kiosk pre-auth)
  - **C** ROLE-RESTRICTED-CO — admin/scheduler/customer_service writes (customer family)
  - **D** ROLE-RESTRICTED-ADMIN — admin-only writes (materials, tools, etc.)
  - **E** SERVICE-ROLE-ONLY — no auth policies (`lot_number_sequences`, `import_*_staging`)
  - **F** AUDIT-INTEGRITY — SELECT + INSERT only, no UPDATE/DELETE (`audit_logs`)
- **Why:** Existing production already had role-based restrictions on 13 tables that the original plan would have flattened. Preserving them (per the "RLS mirrors UI gating" principle from S4) required broader profile taxonomy than the plan's single "AUTH-FLAT" default.
- **Snapshot:** `Docs/RLS_Access_Matrix_v2.md` (committed). 43 tables mapped.

### D-S7-02 — Drop `wo_shortfall_resolutions`
- **Decision:** Drop the table entirely; the S8 pivot to job-level shortfalls superseded it.
- **Why:** Zero src/ references (verified by grep), zero rows on prod at cutover, zero objects depending on it (FKs, views, functions). Maintaining policies on a dead table is technical debt.
- **Verification before drop:** Cross-checked dependencies via `information_schema.table_constraints`, `pg_depend`, and `information_schema.routines`. All clean.

### D-S7-03 — `audit_logs` → Profile F (append-only integrity)
- **Decision:** Auth users can SELECT and INSERT, but UPDATE and DELETE have no policies (denied for all non-service-role).
- **Why:** AS9100 / FAA audit posture wants tamper resistance. With Profile F, no client (anon or auth) can alter or wipe audit records. Service role bypasses for legitimate admin cleanup. Profile E (full lockdown) was rejected because 11 frontend insert sites use the `from('audit_logs').insert(...)` pattern with the anon/auth key — refactoring them behind an Edge Function is out of scope. Profile F gets the integrity win without the refactor cost.
- **Tradeoff acknowledged:** Forged INSERTs still possible (auth user can write a record claiming someone else did the action). Backlog item: move INSERTs behind an Edge Function, then graduate F → E.

### D-S7-04 — `lot_number_sequences` → Profile E (service-role-only writes)
- **Decision:** Auth users can SELECT (read current sequence state). INSERT/UPDATE/DELETE service-role only. All writes happen via SECURITY DEFINER RPCs (`next_finishing_lot_number`, `next_lot_number`, `next_standalone_finishing_job_number`).
- **Why:** Lot number generation must be atomic. Direct UPDATE access from the client defeats the atomicity guarantee. RPCs running as SECURITY DEFINER bypass RLS by design, so the lockdown doesn't break the kiosk's PLN generation or finishing's FLN generation.
- **Prerequisite migration:** `next_lot_number` and `next_standalone_finishing_job_number` were not SECURITY DEFINER before S7. M7 includes `ALTER FUNCTION ... SECURITY DEFINER` for both, applied in the same transaction as the `lot_number_sequences` RLS lockdown.

### D-S7-05 — `profiles` SELECT scope: keep broad
- **Decision:** `profiles` SELECT remains broad (`USING(true)` for authenticated). The redundant narrow policy ("Users can view own profile" / `auth.uid() = id`) was dropped.
- **Why:** Narrow SELECT would break 4 paths: (1) finishing kiosk PIN auth, (2) main kiosk session restore, (3) admin Users tab, (4) salespeople dropdown on customer order forms. Eliminating those dependencies requires PIN hashing (S5 backlog) AND migrating Finishing.jsx to a JWT-per-PIN pattern (new S7 backlog). Until both land, narrow is not viable.
- **Win that did happen:** RLS enabled means anon (the JS-bundle key) can no longer read profiles. Plain-text PIN exposure to authenticated users persists, but anon exposure (the larger attack surface) is closed.

### D-S7-06 — Preserve role-based restrictions on 13 tables
- **Decision:** Profile C, D, and A* (auth-flat with role overlay) preserved on customer_orders/lines/allocations/customers, materials, material_receiving, material_usage, tools, tool_instances, part_machine_durations, machine_downtime_logs, job_tools, work_order_assembly_routing_steps.
- **Why:** Decisions.md §"Role-based UI gating" (S4) explicitly calls RLS the defense-in-depth mirror of UI role gating. Flattening to AUTH-FLAT would loosen these tables vs current production behavior. Preserving them required broader profile taxonomy in the access matrix (D-S7-01).
- **Operational impact:** Adding a new role (e.g. future `shipping` role) requires updating the EXISTS-check policies on the 13 affected tables. Same speed-bump as adding the role to UI gating maps and to `kiosk-authenticate` `ALLOWED_ROLES` — not a new friction, just an explicit one.

### D-S7-07 — Anon access whitelist
- **Decision:** Exactly 2 anon-readable tables: `machines` (`WHERE is_active = true`) and `locations`. Everything else loses anon access in S7.
- **Why:** Both serve the kiosk PIN screen (which is pre-auth). After Sprint 6's `kiosk-authenticate` Edge Function rollout, all post-PIN kiosk traffic runs as authenticated, so no other table needs anon access.
- **Future additions** to the anon whitelist require explicit Decisions.md justification.

### D-S7-08 — CI guardrail SQL
- **Decision:** A SQL check that returns rows only for public tables violating the security baseline (RLS disabled, or zero policies + not on service-role-only allowlist). Wired into CI to fail builds.
- **File:** `Docs/migrations/rls_guardrail.sql` (committed).
- **Why:** Without an automated gate, new tables added in future sprints would silently drift back into the pre-S7 state. The guardrail is policy-as-code for the security baseline.
- **Allowlist maintenance:** The two import_*_staging tables are intentional Profile E and listed in the guardrail's CTE. Adding new service-role-only tables requires updating the CTE AND adding a Decisions.md entry.

---

## Operational Notes (Sprint 7 additions)

### One-day execution discipline
Sprint 7 shipped 8 migrations across test and prod in a single Saturday session. Pattern that worked:
- Single playbook doc (`Sprint7_Batch_C_Migrations.md`) with one section per migration, each self-contained (BEGIN/COMMIT, verification SELECT, regression checklist)
- Strict order: test → regression → prod, one migration at a time
- Verification numbers predicted in advance so deviation was immediately visible
- Two near-misses (M9 prod-promotion gate initially run against test by mistake; M1 verification run without the migration block) — both caught by independent verification rather than blind trust

### Schema dump aren't snapshot-perfect
`Supabase_SQL_Database.txt` schema dumps from the SQL Editor format CHECK constraints differently than the underlying database, producing cosmetic diffs that look like drift but aren't. Real drift (two cases discovered during S7) needs CHECK constraint inspection, not text diff.

### Edge Function audit log writes silently failing
Discovered during S7 prep — Edge Function `audit_logs.insert(...)` calls use column names that don't exist in the schema (`actor_id`, `action`, `target_type`, `target_id` vs schema's `event_type`, `job_id`, `machine_id`, `operator_id`). The Supabase client's `insert()` returns `{ data, error }` but the Edge Functions don't check the error and don't await it as a throwing call, so every Edge Function audit log write since deployment has silently failed. Frontend `audit_logs` inserts use the correct schema columns and work. Bug logged in backlog; not S7 scope.

### Finishing kiosk auth model
Discovered during S7 prep — `Finishing.jsx` is mounted on `/finishing` outside the `MainApp` authenticated route group, but operates as authenticated because the finishing computer has a persisted Supabase auth session from a prior login. PIN entry identifies the operator in React state, not Supabase auth. This means `audit_logs.actor_id` on finishing entries reflects the persisted session's user, not the PIN-identified operator. Backlog: migrate Finishing.jsx to a `kiosk-authenticate`-style Edge Function flow.

### S3 bucket CORS test origin
Added `https://test-skynet.skybolt.com` to `skynet-files-skybolt` bucket CORS during S7 regression. Document upload from test was previously CORS-blocked. Now works on both environments.

### Test environment CHECK constraint drift
Discovered + fixed during M9 regression: `job_shortfall_resolutions.resolution` CHECK on test was missing `'acknowledge_plan'` (prod had it). Plan-only shortfall "Acknowledge" button errored on test. Constraint updated on test to match prod. Same drift pattern flagged for `outbound_sends.source_type` (test missing NULL allowance) — pending fix, not user-visible today.

---

## 2026-05-16 — v3.3 Cleanup Release (S7 closeout)

Bugfix-only release closing six items from the S7 backlog. No user-facing
behavior change other than the compliance Additional Documents fix.

**Shipped:**
- **Issue 1** — Edge Function `audit_logs` column rename. `manage-users` and
  `kiosk-authenticate` now write `event_type/operator_id/details` (correct
  schema) instead of `action/actor_id/target_type/target_id` (nonexistent).
  Errors are now captured and logged via `console.error` instead of silently
  swallowed. Restored audit trail for every user-management and PIN-auth event.

- **Issue 2** — ComplianceReview Pre-Mfg Additional Documents not displaying
  modal-uploaded docs. **Root cause was different from what the backlog
  recorded.** The backlog described it as a state-refresh miss in
  `handleAdditionalUpload`. The actual bug was a filter contract mismatch:
  the Pre-Mfg "Additional Documents" surface (line 2150 in
  ComplianceReview.jsx) uses `AddJobDocumentModal` for uploads, which
  forces a typed `document_type_id` on insert. The display filter at line
  2167 only showed docs with NULL `document_type_id`, so every
  modal-uploaded doc went into the DB successfully but never displayed.
  Fix: broadened the filter to show any doc whose `document_type_id` is not
  in the Required Documents list for this stage. As a side note, the
  `handleAdditionalUpload` handler (lines 942-974) also got the
  `fetchPendingBatches()`/`fetchRecentlyApprovedBatches()` calls added to
  match the `handleDeleteDocument` pattern — harmless and consistent with
  the other state-mutation handlers, kept in. The two other Additional
  Documents surfaces (post-mfg batch context line 2807, post-mfg job context
  line 3301) still use `handleAdditionalUpload` with inline file pickers
  that insert NULL `document_type_id`, so their existing
  `!d.document_type_id` filters remain correct.

- **Issue 3** — Dropped duplicate SELECT policy `Allow authenticated read`
  on `public.job_documents`. The M8 naming-convention policy
  `job_documents_select_authenticated` remains.

- **Issue 8** — `tools` / `tool_instances` tagged as dormant master data
  (see entry below). No code or schema change.

- **Issue 9** — Aligned test environment's `outbound_sends.source_type`
  CHECK constraint to prod (NULL now permitted). Closed a test/prod drift
  introduced at unknown date.

- **Issue 11** — Wired `rls_guardrail.sql` into a GitHub Actions workflow
  (`.github/workflows/rls-guardrail.yml`) that runs against the TEST
  Supabase on every PR to `main` or `test` and on push to `main`. Build
  fails if any public table has RLS disabled or zero policies (with the
  service-role-only allowlist as the documented exception).

**Deferred to a future auth-hardening sprint** (closely-coupled, will
share a feature branch when scheduled):
- Migrate `Finishing.jsx` to JWT-per-PIN auth pattern (matches Kiosk.jsx)
- Move `audit_logs` INSERTs behind an Edge Function (Profile F → Profile E)
- Narrow `profiles` SELECT to `auth.uid() = id` (blocked by the above + PIN hashing)

**Process learning:** Backlog descriptions are working hypotheses, not
diagnoses. The Issue 2 backlog entry described a state-refresh miss
because that's what symptom-walking suggested at the time. The actual root
cause (filter/upload-path contract mismatch on the Pre-Mfg surface) only
surfaced when we ran the fix and the symptom persisted. Worth a habit:
before declaring a backlog item "small," verify the upload path being
clicked actually maps to the handler the entry names.

---

## 2026-05-16 — `tools` and `tool_instances` are dormant master data

**Status:** Active in schema, dormant in workflow. Not vestigial; reserved
for future resurrection.

**Tables:**
- `public.tools` — catalog of tool types (name, tool_type, description)
- `public.tool_instances` — physical inventory per tool (serial_number,
  status [good/bad/discarded], notes, logged_by, logged_at)

**Original 3-tier model:**
`tools` → `tool_instances` → `job_tools` (which physical tool on which job)

**Current state:** `job_tools` is active and heavily used by `Kiosk.jsx`
(20+ call sites including the tooling-override flow). It carries
`tool_instance_id` as a nullable FK alongside its own free-text
`tool_name`, `tool_type`, and `serial_number` columns. When tooling was
removed from the active workflow, `job_tools` was relaxed to free-text
entry, and the parent tables (`tools`, `tool_instances`) went dormant.

**Why we don't drop them:**
1. `job_tools.tool_instance_id` FK to `tool_instances` would force either
   a constraint drop (leaving an orphan column) or a column drop
   (destroying schema evidence of the original normalized design).
2. Tooling is planned to be resurrected; dropping the master tables
   means rebuilding the model from scratch later.

**RLS posture:** Authenticated SELECT/INSERT/UPDATE/DELETE policies remain
in place per the v1 access matrix default profile. No service-role-only
move. Attack surface is small: no PII, no operational data, two
near-empty tables.

**When tooling is resurrected:** these tables already have the right
shape. The work will be in `job_tools` (require `tool_instance_id` not
null, deprecate the free-text columns or use them as fallback only) and
the Kiosk UI (a real picker instead of free-text). No schema work needed
on the master tables themselves.

---

## 2026-05-17 — Part number is primary across machinist & scheduler surfaces

**Decision:** On Mainframe (machine view + Active/Unassigned/Compliance detail lists), Schedule list view, Kiosk job lineup, and ComplianceReview row displays, `part_number` occupies the primary white-font-mono slot. `job_number` is demoted to a smaller `text-skynet-accent font-mono` secondary slot. Maintenance jobs (no part_number) continue to show `job_number` in the primary slot.

**Why:** Operators identify work by part number; job numbers are auto-generated and carry no meaning to the shop floor or CS team. Closes SKY27 and SKY37 from the go-live issue list.

**Side decision — Finished: X/Y badge (SKY38):** On the Mainframe MachineCard's active-job tile, a small badge in the top-right shows `Finished: X/Y` where X = sum of `compliance_good_qty` for finishing_sends with `compliance_outcome = 'accepted'` for that job, Y = `job.quantity`. Job-level (not WO-level) per Matt's confirmation. Maintenance jobs and jobs with quantity 0 do not render the badge.

**Data path:** Mainframe `fetchData` now issues an extra query against `finishing_sends` filtered by accepted outcome and the active job IDs, then attaches `finished_qty` to each job before `setJobs`. One additional round-trip per dashboard refresh; payload is small (one int per active job).

**Addendum — same date:** Extended scope to the Kiosk active job header, Kiosk Previous Jobs section, and all four Finishing station surfaces (batch row, batch detail, kanban card, pickup table). Customer name on the Kiosk active job header now derives from `customer_order_allocations` via `summarizeWOAllocations`/`CustomerDisplay` (the existing CO-derived display helpers in `lib/workOrderDisplay.js`), with the legacy `work_order.customer` text field retained as fallback. This closes the customer-visibility ask in SKY03 (the legacy field is empty for newly-created WOs from COs, so the previous "already shows customer" assessment was incorrect for current data).

---

## 2026-05-17 — Production Dashboard (SKY47) Batch A — scaffold and 3 sections

**Decision:** New `/dashboards/production` route, listed first in the `DASHBOARDS` menu in `App.jsx`. Refresh interval is 60s via `setInterval` polling (no Supabase realtime channels — meeting-cadence display, not transactional). Layout is a fixed 12-column grid: top row 3/6/3 (Yesterday / Today / Machine Status), bottom strip 12 (Quality). No scrolling — designed for a 1920×1080 TV at Leesburg.

**"Parts made" measurement:** Per Matt, the "post-dry verified" count (`finishing_sends.verified_count` where `verified_at IS NOT NULL`) is the authoritative number, not `jobs.good_pieces` (machinist-entered at job complete) or `finishing_sends.quantity` (machinist-entered when sending). Finishing staff verify the count after the dry step, before compliance handoff — this is the trusted signal. Used for both Yesterday's "Passed finishing" counter and (in Batch B) the active-job target indicator. Distinct from the MachineCard "Finished: X/Y" badge introduced earlier today, which uses `compliance_good_qty` (compliance-verified, end-of-line truth). Both are correct for their context.

**Machine scope:** `machine_type != 'finishing' AND is_active = true` produces the 4 status tiles. Inactive production machines (currently BM-6, on order from OEM) render in a separate "Offline" strip below the tiles so they're visible but don't pollute the live status counts. State priority: down → setup → running → idle.

**Quality window:** Calendar 5 days back via `compliance_approved_at >= NOW() - INTERVAL '5 days'`. Capped at 5 rows per outcome column (rejected/rework). No pagination — short window keeps the meeting focused on recent events.

**Today's Production section is a placeholder in Batch A** with three dashed boxes for the active-jobs panel, changeovers panel, and a working "Demand" counter (open customer orders). Batch B fills in the active-jobs target indicator, changeovers logic, and finalizes the section.

---

## 2026-05-17 — Scheduling rebuild: order-positioned, not datetime-positioned (Batch A foundation)

**Decision:** The scheduler will no longer enter datetimes. The new paradigm is: scheduler picks a machine, picks a position in that machine's queue, and enters an estimated duration (days + hours). The system derives `scheduled_start`/`scheduled_end` by propagating from the previous job's `scheduled_end`. This rebuild ships in three batches — A (quick wins, this entry), B (new Schedule modal), C (drag-drop integration + in-modal reorder).

**Why now:** April (scheduler) has consistently struggled with the existing datetime-entry modal because she doesn't know clock times for upcoming jobs, only their relative order. The existing model also produces zero-duration data in PROD (`scheduled_start = scheduled_end`), which breaks multi-week grid visibility (the Image 1/Image 2 bug Matt flagged on May 17).

**Batch A — what shipped today:**

- **SKY21 — Mainframe Unassigned includes pending-compliance jobs.** Filter expanded from `status='ready'` to also include `status='pending_compliance' AND assigned_machine_id IS NULL`. Detail view gains a small amber "Pending Compliance" badge so the scheduler can distinguish unapproved-but-plannable jobs from ready-to-go jobs at a glance. Schedule.jsx already did this — Mainframe was the asymmetry.
- **Issue 1 — multi-week grid filter.** Schedule grid query switched from "scheduled_start within the week" to interval overlap: a job appears in week W if `[scheduled_start, scheduled_end]` overlaps `[week_start, week_end]`. Legacy carryover for ongoing-status jobs with NULL `scheduled_end` is preserved as a third OR branch.

**Known limitation (Batch A):** Existing PROD data has zero-duration jobs (`scheduled_start = scheduled_end`). Interval overlap does not help these — they continue to display only in the week their `scheduled_start` falls in. The visibility fix takes effect for jobs scheduled under the new Batch B flow once it ships and real durations are entered.

**Batches B and C will receive their own Decisions entries when they ship.**

---

## 2026-05-17 — Scheduling rebuild Batch B — new 3-step Schedule modal

**Decision:** `ScheduleJobModal.jsx` fully rewritten as a 3-step flow: (1) pick machine, (2) pick position in the machine's queue, (3) enter estimated duration in days + hours. The system computes `scheduled_start`/`scheduled_end` via forward propagation from the running job (or now if no running job). The scheduler never enters a datetime. Old datetime-entry modal (~1000 lines) is replaced entirely.

**Helper module:** `src/lib/scheduling.js` (new) is the single source of truth for the queue model — `getMachineQueue`, `isJobRunning`, `jobDuration`, `buildPropagatedQueue`, `formatDurationDH`, `applySchedule`. Pure functions plus one async DB-write helper. Reused by Batch C's drag-drop integration and any future shift handling.

**Propagation model:** Sequential client-side updates. Cascade jobs first (push downstream out of the way), then write the target job's slot. Non-atomic. Acceptable risk at Skybolt's scale (single active scheduler). Promote to a Postgres RPC if races appear.

**Modal entry points (Batch B):**
- Schedule button on an Unassigned-bucket job → opens at Step 1 (full machine picker)
- "Reschedule" on an existing scheduled job (edit mode) → opens at Step 2 with current machine pre-selected and current queue position pre-highlighted; duration pre-filled from `estimated_minutes` (or the diff between `scheduled_end` and `scheduled_start` if `estimated_minutes` is null)
- Drag-drop from list view onto a machine cell (Batch C will wire this) → opens at Step 2 with the drop-target machine pre-selected (works today via the existing `defaults.machineId` prop, but the drop UX itself is Batch C)

**Legacy data handling:** When the propagation walker encounters a job whose duration cannot be derived (`estimated_minutes` null AND `scheduled_end === scheduled_start`), the walker keeps that job's existing times unchanged and advances the cursor to its existing `scheduled_end`. Downstream cascading past such a job may produce overlap until the legacy job is itself rescheduled under the new flow. Documented limitation.

**Status transitions preserved:**
- `pending_compliance` → stays `pending_compliance` after scheduling (just gains machine + times)
- All other statuses → become `assigned`

**Schedule.jsx wire-up:** No changes required. The existing `<ScheduleJobModal>` invocation already passes all props the new modal consumes (`isOpen`, `onClose`, `onSuccess`, `job`, `machines`, `partMachineDurations`, `scheduledJobs`, `profile`, `editMode`, `defaults`, `onReturnToQueue`). The `defaults.date` / `defaults.startTime` fields are now ignored (the modal only reads `defaults.machineId`); the existing drag-drop code paths in Schedule.jsx that set them still work, just with the date/time fields unused.

**Out of scope, deferred to Batch C:**
- Drag-drop UX rebuild (drop-on-machine-row → modal Step 2)
- In-modal drag-reorder for already-queued jobs
- Editing a queued job's duration triggers downstream propagation (currently only "Reschedule" via the modal does this — direct duration edits TBD)

---

## 2026-05-17 — Batch B hotfix: propagation correctness + Step 1 brand grouping

**Two fixes from user testing of the Batch B Schedule modal:**

**Fix 1 — Propagation: pre-insertion jobs no longer shift.**
The walker in `buildPropagatedQueue` previously started its cursor at the running job's `scheduled_end` (or "now" if no running job) and re-timed all jobs in the proposed array — including jobs that were positioned BEFORE the insertion point. Symptom: inserting SK244-42 between SK4C5S and SK4C2P caused SK4C5S to also report as shifting in the Downstream Impact preview. SK4C5S (and all pre-insertion jobs) should remain untouched.

New behavior: pre-insertion jobs keep their current `scheduled_start`/`scheduled_end` exactly. The cursor for the target job's start time is `currentQueue[insertionIndex - 1].scheduled_end`, or "now" only when inserting at index 0 of an empty (or no-running) queue. Post-insertion jobs propagate forward from the target's end.

**Fix 2 — machines.machine_type repurposed Lathe/Mill/Roller → brand values.**
SQL migration `Docs/migrations/2026-05-17_machine_type_to_brand.sql` updates the column in-place: rows are now `'Mazak'`, `'Nexturn'`, `'Ganesh'`, `'Bolt Master'`, or `'finishing'` (unchanged). The only code paths that referenced `machine_type` filtered on `=== 'finishing'` vs `!= 'finishing'`, so this change is non-breaking. Brand grouping is the only meaningful axis for the scheduler — Lathe/Mill/Roller categories carried no operational information.

**Fix 3 — Step 1 layout: location → brand sections, natural-sorted by name.**
Step 1 machine picker now groups machines by location (Leesburg Main Facility first, then Taveres Facility, then any others alphabetically), with brand sub-headers within each location (alphabetical by machine_type), and machines within each brand natural-sorted by name (Mazak 1, 2, 3, ..., 10). The previous "preferred first, queue-depth ascending" sort is removed entirely — operators identify machines by name, not by current availability. The Preferred badge still renders on individual cards; it just no longer affects sort order.

**Side observation (not fixed in this hotfix):** the Tavares facility is stored as "Taveres Facility" (missing the second 'a') in the locations table. Display strings throughout the app reflect this. Worth a one-line SQL UPDATE if desired but not blocking.

---

## 2026-05-17 — Batch B follow-up: close-the-gap option on unschedule

**Decision:** When a job is unscheduled, the user can opt to pull downstream jobs forward to close the gap left behind. This is the symmetric operation to the insert-and-propagate fix shipped earlier today — same propagation engine, inverse direction.

**Helpers added to `src/lib/scheduling.js`:**
- `computeRemovalCascade(currentQueue, removedJobId)` — returns the list of jobs after the removed one whose times need to be shifted forward, walking from the previous job's `scheduled_end` (or the removed job's `scheduled_start` if it was first in queue).
- `applyUnschedule({ supabase, job, cascadeChanges })` — persists the cascade (if any) and then clears the target job's machine + scheduled times in a single helper. Same status transition logic as the old direct-update code: `pending_compliance` stays `pending_compliance`; everything else becomes `ready`.

**UX:**
- The Unschedule Confirmation modal gains a checkbox: "Close the gap — N downstream jobs will move forward to fill the empty slot." Default CHECKED.
- The checkbox is hidden when there are no downstream jobs (unscheduling the last job in a queue, or a job not yet on a machine).
- The "Return to queue" button inside ScheduleJobModal (edit mode) no longer writes to the DB directly. It now routes through the same Unschedule Confirmation modal, so the gap-closing option appears for that flow too. One UI, one code path.

**Legacy data handling:** Same as the insert cascade — when the removal walker encounters a job with no derivable duration, the walker keeps that job's existing times and advances the cursor to its `scheduled_end`. Subsequent jobs propagate from there.

---

## 2026-05-17 — List-view drag-drop UX simplified (Batch B follow-up)

**Removed the inline "Insert here" and "Insert first" drop zones from the list view.** Pre-rebuild, dragging a job onto a machine row in list view expanded the queue to show per-job insertion slots — the user picked the position inline, before the modal opened. Now that the modal's Step 2 is the canonical position-picker, those inline slots produce a double position-pick (once in the list, once in the modal). They added visual noise and confused the flow.

**New behavior in list view:** dragging a job onto a machine row opens the Schedule modal at Step 2 with the machine pre-selected. The user picks the queue position in the modal. Symmetric for dragging an already-scheduled job between machines (edit mode, machine swap).

**Removed code:** the FIRST_ insertion slot block, the per-job insertion slot block, and the now-orphaned `handleListDropAfterJob` handler. The machine-level drop zone (`handleListDropOnMachine`) is preserved as the single drop target per machine.

**Note:** the timeline (grid) view drag-drop has its own separate handlers (`handleDragOver` / `handleDrop` per cell). Those are untouched by this change and will be revisited in the broader timeline-drag-drop pass (Batch C of the scheduling rebuild).

---

## 2026-05-17 — Group 4: Initial product upload / compliance setup (SKY16 + SKY23)

**Two compliance-setup changes shipped together.**

**SKY23 — All newly-created parts default to is_active=false (BOMUpload only).**
Applies to assemblies, finished goods, manufactured components, and purchased parts created via the BOM upload flow. The existing Sprint 7 "Awaiting Activation" workflow (Armory > Products inactive filter, DemandView "Awaiting Activation" badge, blocked Create WO on inactive parts) handles them from there. Roger/Tom activate parts once setup is verified.

NOTE: Manual part creation via Armory > Parts is unchanged — those still default to is_active=true (the user explicitly picked the toggle). SKY23 specifically targets the bulk-import path because that's where the "imported but unverified" problem originates.

**SKY16 — Manufactured parts auto-receive 3 doc requirements on creation (any path), implemented in JS.**

Two code paths, both write the same 3 rows to `part_document_requirements`:
1. **BOMUpload.jsx** — `handleSave` looks up the 3 `document_types` IDs once at the top of the try block, then after creating each new manufactured component, inserts 3 rows: `drawing`, `production_log_blank`, `material_cert`, all `required_at='compliance_review'`, `is_required=true`.
2. **Armory.jsx** — `openPartModal` for a new manufactured part pre-populates `docRequirements` state with the same 3 entries. They render in the Document Requirements section as soon as the modal opens. User can edit/remove/add before saving. `savePart` already persists whatever's in state, so no save-side changes were needed.

**Why JS not a trigger:** the original approach was a Postgres trigger AFTER INSERT on `parts` WHEN part_type='manufactured'. That fired correctly but couldn't pre-populate the Armory modal before save — the user opened the form and saw an empty Document Requirements section, since DB rows didn't exist yet. Moving the logic to JS makes "what you see in the modal is what gets saved" the single mental model, at the cost of two code paths instead of one. The trigger was dropped via `Docs/migrations/2026-05-17_sky16_drop_trigger.sql`.

**Modal limitation:** pre-population happens on modal open based on the part_type at that moment. Changing part_type inside the modal (e.g., from Manufactured to Purchased) does NOT auto-adjust the requirements — user removes/adds manually. Acceptable trade-off; mid-modal part_type changes are rare.

**Optional backfill SQL** for the ~933 existing parts is in `Docs/migrations/2026-05-17_sky16_doc_requirements_backfill.sql`. Idempotent — apply on TEST then PROD if Roger wants the catalog uniform with new parts going forward.

---

## 2026-05-17 — SKY16 follow-up: code name correction + Part Type onChange reset

Two small fixes after testing the prior SKY16 work:

- **Code name:** the 'cert' document_type code is `material_cert`, not `material_certification` (that string doesn't exist in the document_types table — only 2 of 3 requirements were appearing on new manufactured parts). Fixed in `Armory.jsx`, `BOMUpload.jsx`, and the backfill SQL.
- **Part Type onChange reset:** in the Part modal create flow, changing Part Type (e.g., Manufactured → Purchased) now resets docRequirements to match the new type. Manufactured pre-populates the 3 defaults; everything else clears. Edit mode is left alone so existing user configurations aren't blown away. The default-computation logic was factored into a `computeDefaultDocRequirements(partType)` helper at the top of the Armory component so both the modal open and the onChange share one source of truth.

Corrected backfill SQL is in `Docs/migrations/2026-05-17_sky16_doc_requirements_backfill.sql` (idempotent — adds the missing material_cert row to any manufactured part that was given drawing + production_log_blank by the previous buggy version).

---

## 2026-05-18 — Production Dashboard: smart default + date picker

**Problem.** "Yesterday's Output" pulled literal `now - 1 day`, so Sunday/Monday viewing landed on a closed Saturday and showed zeros. Also no way to look back at a specific date — useful for holidays, ad-hoc historical review, or just checking last Tuesday.

**Fix.** Two changes layered together:

1. **Smart default.** A new module-level `lastBusinessDay()` helper walks backward from today until it hits Mon-Fri. Sunday/Monday viewing → Friday, Tuesday → Monday, Wed-Fri → previous day, Saturday → Friday. Becomes the initial value for the new `selectedDate` state.

2. **Date picker.** Native `<input type="date">` in the section header (right side, dark-themed via `colorScheme: 'dark'`). `max` is pinned to today — no future dates. Picking a date updates `selectedDate`, which is in `loadYesterday`'s `useCallback` deps, so the data refetches automatically via the existing polling chain.

Section heading is now dynamic — "Friday's Output" / "Monday's Output" / etc. — based on the selected date's weekday. Subtitle shows the full date for disambiguation.

**Holidays.** This solves manual lookback (pick the day before the holiday to see real numbers). Automatic holiday-aware default is not implemented — Memorial Day Monday will still default to that Monday, so viewer picks Friday May 22 manually. Add a federal holidays list later if it becomes a pattern.

**Timezone note.** All date arithmetic and `<input type="date">` ↔ `Date` conversions use local date parts (year/month/day getters and constructors), not `toISOString`, to avoid UTC midnight drift that would shift the selected day in non-UTC timezones.

---

## 2026-05-18 — Mainframe machine status taxonomy

**Problem.** Machine cards in Mainframe showed "Available" for any machine that wasn't actively producing — uninformative. An idle machine and a machine with 4 jobs queued behind a closed kiosk both said the same thing. Status badge needs to reflect the actual operational state.

**New taxonomy.** Six derived states, computed in `MachineCard.jsx` from machine + job state, priority top-down:

| Status   | Color | Meaning |
|----------|-------|---------|
| Down     | red   | machine.status='down' OR ongoing downtime OR active unplanned maintenance |
| Setup    | blue  | a job is in 'in_setup' on this machine |
| Running  | blue  | a job is in 'in_progress' on this machine |
| Ready    | green | machine is kiosk_enabled AND has queued jobs (just waiting for a machinist to log in) |
| Staged   | amber | machine is NOT kiosk_enabled AND has queued jobs (work is positioned but no kiosk to start from — Wave 2+ rollout pending) |
| Idle     | gray  | no jobs at all |

**Implementation.** Single derived const `derivedStatus` computed once at the top of `MachineCard`. The three display helpers (`getStatusColor`, `getStatusBg`, `getStatusDisplay`) were refactored to key off the new strings. The raw `machine.status` DB column is no longer used in rendering — Down already had its own `isDown` predicate that incorporates downtime and maintenance signals, so the DB column's old 'available' / 'in_use' / 'maintenance' values are now ignored for display purposes.

**Today's mapping (Wave 1 kiosk rollout):** MZ-5 is the only kiosk-enabled machine. So:
- MZ-5 with queue, no active job → **Ready**
- Any other machine with queue, no active job → **Staged**
- When more kiosks come online, those machines will flip from Staged to Ready automatically — no code change needed, just the `machines.kiosk_enabled` toggle.

---

## 2026-05-18 — President's Bridge launched + read-only roles (`president`, `viewer`)

**President's Bridge.** Apollo-themed dashboard at `/bridge`, built for Ned Bowers (Skybolt founder, Apollo program alumnus). Six KPI panels tagged with Apollo flight-controller stations (FLIGHT / GUIDANCE / RETRO / CAPCOM / SURGEON / EECOM). Mission Elapsed Time counts from Skybolt founding day, 23 March 1982. Five parallel Supabase queries on 60s poll: open work orders, machines status, compliance queue, finishing queue, and one master jobs query that derives both the trajectory pipeline and the priority queue. Coming-soon treatment for On-Time Delivery; Assembly panel wakes up when `FEATURES.ASSEMBLY_MODULE` flips true.

**Two new roles in `profiles_role_check`:**
- `president` — Ned. Auto-redirects to `/bridge` on landing at `/`. Once he clicks "BROWSE SKYNET" the redirect doesn't fire again (it's keyed to `window.location.pathname === '/'`). He has read-only access to the main shell.
- `viewer` — generic leadership read-only role. No Bridge access. Lands on the main shell like any other user, sees the read-relevant tab set, all action buttons hidden.

**Read-only enforcement is UI-only.** `src/lib/roles.js` exports `READ_ONLY_ROLES = ['president', 'viewer']` and an `isReadOnlyRole(role)` helper. Main shell renders an amber "READ-ONLY ACCESS" banner across the top for these roles. Primary action buttons (Create WO, Schedule Job, Send Batch, Approve Compliance, etc.) are conditionally rendered via `!isReadOnlyRole(profile?.role)`. RLS policies are not modified — protection is cosmetic. If a read-only user found a way to fire a write directly (browser devtools, API call), RLS would still allow it because their role isn't in the deny path. Acceptable for the threat model: trusted internal viewers, not adversaries.

**Tab visibility for read-only roles:** Mainframe, Schedule, Armory, Compliance, Finishing (status), Customer Orders, Quality, Reports. Hidden: Receiving form, Kiosk routes, Users admin.

**Manual step post-deploy.** Update Ned's profile in PROD: `role = 'president'`, `full_name = 'Ned Bowers'`. Subsequent leadership viewers get `role = 'viewer'`.

**Replaces backlog items:** SKY35 (generic viewer role) — shipped as part of this work.

---

## 2026-05-18 — Read-only banner removed

Per Matt's preference, the amber "READ-ONLY ACCESS" banner that rendered above the main shell for `president` / `viewer` roles is removed. It stacked awkwardly against the existing "TEST ENVIRONMENT — NOT LIVE DATA" banner on TEST, and the action-button gating already provides clear signal that writes aren't available. The `isReadOnlyRole` helper and all button-level gating remain in place.

---

## 2026-05-18 — SKY47 Batch B: Active Jobs + Upcoming Changeovers panels

Closes out the middle "Today's Production" column on the Production Dashboard. Both placeholder boxes from Batch A are now real panels reading live data.

**Active Jobs panel.** Per-job traffic light (red / amber / green / grey) computed in JS after fetch:
- `in_progress` job: `progress_pct = good_pieces / quantity`, `elapsed_pct = (now − production_start) / estimated_minutes`. Green ≥ elapsed − 5%; amber ≥ elapsed − 25%; else red. Grey when no estimate exists.
- `in_setup` job: amber by default; flips red after 2h elapsed setup. No per-part setup estimate exists today, so this is a global hard cutoff — revisit if/when setup duration becomes a tracked attribute.

Sort: red → amber → green → grey, secondary by elapsed-time descending (problem jobs surface first). Visible cap 8; overflow footer "+N more active." Row design: part_number (white, primary), job_number (skynet-accent blue), machine code · name, status badge (SETUP / RUNNING), progress as good/qty plus thin bar, elapsed time, left-border color = traffic light.

**Upcoming Changeovers panel (Interpretation A).** For each machine currently running, show the imminent swap to its next queued job. Two-step query:
1. All `in_setup`/`in_progress` jobs with `assigned_machine_id` + `scheduled_end`.
2. For those machines, all `'ready'` or `'assigned'` jobs with `scheduled_start`, ordered ascending; group by machine in JS, take earliest each.

Pair them; sort by `scheduled_end − now`; cap at 6. Countdown formatting: `Xm` / `Xh Ym` / `Xd Yh`; "OVERDUE" when negative; amber when <1h to changeover.

**Empty states.** Active Jobs: "No active jobs — all machines idle." Changeovers: "No imminent changeovers."

**Polling unchanged at 60s.** The two new loaders join the existing `Promise.all` in `loadAll`.

**Deferred:** per-part setup duration tracking (would make the in_setup traffic light data-driven instead of a 2h global threshold); holiday-aware countdown (currently wall-clock, not business hours). Both fine for v1.

---

## 2026-05-18 — President's Bridge polish pass (post-launch)

Six small changes following Matt's first walkthrough of the live Bridge.

**Machine derived-status helper.** `src/lib/machineStatus.js` exports `deriveMachineStatus(machine, jobsOnMachine, downtimeSignal)` returning one of `down / setup / running / ready / staged / idle`. Logic extracted from `MachineCard.jsx` (now imports the helper) so the Bridge and Mainframe stay in sync on the taxonomy. Single source of truth — future taxonomy changes update both surfaces automatically.

**Drafting divergence noted.** The original prompt drafted the helper's "queued" predicate as `status IN ('ready', 'assigned')`. MachineCard's truth is broader — any job in its input array that isn't `in_setup`/`in_progress` counts as queued, including `pending_compliance`. Mainframe passes `['pending_compliance', 'assigned', 'in_setup', 'in_progress']` jobs to MachineCard, so a `pending_compliance` job on a kiosk-enabled machine surfaces as Ready (correct existing behavior). Helper preserves this — callers control breadth via what they put in `jobsOnMachine`. Bridge passes `['in_setup', 'in_progress', 'ready', 'assigned']` (`pending_compliance` is counted separately in the Compliance Queue KPI).

**Bridge MACHINES ACTIVE panel** now counts machines in Setup + Running + Ready + Staged as "producing" (was: `status = 'in_use'` from the raw DB column, which the May-18 taxonomy decision already retired for Mainframe). Subtitle calls out idle + down counts. Down count tints amber when non-zero.

**Coming Soon standardization.** Assembly Active Jobs panel subtitle changed from "MODULE OFFLINE · AWAITING ACTIVATION" to "COMING SOON · ASSEMBLY MODULE", matching the On-Time Delivery panel's existing "COMING SOON" copy.

**Priority queue.** Expanded from top 3 to top 5 active jobs by quantity. Added the assigned machine code per row (phosphor-dim styling); shows "— UNASSIGNED" in amber for jobs not yet on a machine.

**Dim text legibility.** Bumped the `--muted` CSS var from `#64748b` to `#94a3b8` to lift all the subtitle/footer dim text. Same character of dimness, just less hard to read on the cinema-dark background.

---

## 2026-05-18 — Conditional chemical lot fields (routing-based)

Citric Acid and Alkaline Mix lot fields in the Finishing Station Start Batch modal and the Compliance review screen now hide for batches whose job routing does not include a passivation step. Previously every batch required both fields, forcing operators to fake-fill them for non-stainless work — a real data-integrity issue.

**Predicate.** `src/lib/routing.js` exports `batchRequiresChemicals(routingSteps)` — returns true iff the job's routing has an active step whose `step_name` contains 'passivation' (case-insensitive). "Active" means `status NOT IN ('skipped', 'removed')`. Pending, in_progress, and complete all count — what matters is whether the routing PLANS to include passivation.

**Why routing-based, not material-based.** Earlier same-day draft keyed off `parts.material_type.category`. Broke for Pre-Formed (blank studs are sometimes steel, sometimes stainless underneath) and didn't handle parts whose specific job routing diverges from typical material flow. The routing is the operational truth — if Wash → Passivation → Dry is on the traveler, chemicals are needed; if Wash → Dry only, they aren't.

**Defensive default.** If routing data is missing or empty (shouldn't happen in PROD but possible during edge fetches), return `true` so chemicals appear and the operator is prompted to verify rather than silently skipping required data.

**Schema unchanged.** Both `finishing_sends.chemical_lot_number` and `chemical_lot_number_2` were already nullable. Form persists NULL (not empty string) when hidden.

**Query enrichment.** Every place that loads a finishing batch (or the parent job) for surfaces that show or require chemical lots now joins `routing_steps:job_routing_steps(step_name, status, step_order)`. Applied in `Finishing.jsx` pending + active batch loaders and `ComplianceReview.jsx` pending-batches loader. The per-job manufacturing-complete view in ComplianceReview re-uses the already-fetched `details.routingSteps` array, so no additional fetch.

**Compliance gets the same rule.** Roger's review surface hides the chemical fields for non-passivation batches; identical predicate. Applied in both display sites: per-batch traceability grid and per-job latest-send grid.

**Optional helper text** rendered in place of the hidden fields: "Chemical lot tracking not required — this job's routing does not include passivation." Subtle, italic, matches existing kiosk helper-text style.

**Validation.** The Start Batch button now blocks when `needsChemicals && (!citricAcidLot || !alkalineMixLot)`. Pre-fix the button was already only gated on incoming count — chemical lots were merely warned-on. Tightening this so passivation batches actually require the values they're prompted for.

**Future-proofing.** If passivation step naming ever drifts (e.g., "Citric Passivation", "Nitric Passivation"), the substring match continues to catch it. If naming changes entirely, single point of update in `routing.js`.

**Replaces:** the material-based predicate from the earlier same-day entry. Decision rationale documented above.

**Resolves blocked workflow:** J-000025 (SK4-6P, -6 Stud Steel) which was stuck in James's queue. SK4-6P's routing is Wash → Dry, no Passivation, so chemicals correctly hide.

---

## 2026-05-18 — Production Dashboard accuracy + content overhaul (SKY47 Batch C)

Production Dashboard rewritten across four panels after Matt observed the live dashboard was reporting inaccurate numbers (150K "sent to finishing" was summing batch quantities indiscriminately, including the J-000023 legacy 96,625-piece batch and J-FIN standalone batches).

**Output panel (left column).** "Sent to finishing" / "Passed finishing" replaced with "Passed Finishing" / "Accepted." Passed Finishing = `SUM(verified_count)` from `finishing_sends` where `finishing_completed_at` falls within the selected day and `status = 'finishing_complete'`. Accepted = `SUM(compliance_good_qty)` where `compliance_approved_at` falls within the selected day and `compliance_outcome = 'accepted'`. Both metrics reflect actual flow through Skybolt's quality gates rather than batch creation volume. Parts list below shows top 6 parts accepted that day, grouped by part_number, sorted by qty.

**Machine Status panel (right column).** Now uses `deriveMachineStatus()` from `src/lib/machineStatus.js` (the shared helper created during the Bridge polish work), giving Production / Bridge / Mainframe a single source of truth on machine classification. Buckets adjusted per Matt's call: Running = derived `running + ready + staged` (staged work counts as actively producing); Setup, Down, Idle stay as separate buckets. Idle now means truly idle — no queued or active work. Loader feeds the helper a wide active+queued window (`pending_compliance`, `assigned`, `ready`, `in_setup`, `in_progress`) so a kiosk-enabled machine with only a `pending_compliance` job surfaces as Ready (matching MachineCard truth). Open downtime logs are passed through as the `downtimeSignal` arg.

**Demand panel (middle column, bottom tile).** Replaced "53 open customer orders" count with a top-10 list of parts by remaining demand. Sources `customer_order_lines` rows on open COs, filters to lines with positive remaining qty (`quantity_ordered - quantity_fulfilled > 0`), aggregates by part, sorts descending. Each row shows part number, description (truncated), remaining qty, and earliest due date across the contributing COs. More operationally useful than a raw count — answers "what do we need to make next?" at a glance.

**Active Jobs panel (middle column, top tile).** Two enhancements: (1) delivery date shown per row (from `work_orders.due_date`, appended to the machine-code subtitle as "· DUE Jun 29"); (2) progress metric changed from machinist's `good_pieces / quantity` to `pieces_passed_finishing / target_qty`. `pieces_passed_finishing` is a parallel `SUM(verified_count)` query over `finishing_sends` keyed by `job_id`. `target_qty` resolves as `qty_override ?? quantity` — `qty_override` is a REPLACEMENT for the job's total when set, not a subtraction (corrected from the prompt's draft formula `quantity - qty_override`, verified against Mainframe.jsx line 824). The new displayed metric reflects end-to-end yield rather than just machine output. Note: traffic-light pacing still uses the machinist's `good_pieces / target_qty` as input because finishing yield lags by hours; the displayed number changed, but the urgency signal kept its more-immediate source so a slipping job doesn't go green just because its first batch hasn't finished drying yet.

**Shared helper reuse.** Both Production and Bridge now consume `deriveMachineStatus` from `src/lib/machineStatus.js` — any future taxonomy change updates all three surfaces (Mainframe, Bridge, Production) automatically.

**Known density consequence.** The middle column got denser — Active Jobs now has more columns, Demand is now a list rather than a single tile. Matt acknowledged this trade-off; spatial polish deferred to a follow-up if needed.

---

## 2026-05-18 — Machine commissioning state (BM-6 on order)

New `machines.is_commissioned` boolean column (default TRUE, NOT NULL) distinguishes physical-machine-in-service from `is_active` (soft-delete) and `status` (operational state). A machine can be commissioned + currently down (broken), or not yet commissioned (on order, awaiting physical arrival).

**BM-6** marked `is_commissioned = false` — on order, not yet on the floor.

**Filter rules.** All operational machine queries (Bridge MACHINES ACTIVE, Production Machine Status, Schedule drag-drop targets, kiosk launch lookups, BOM-upload machine picker, Finishing-station machine list) filter `is_commissioned = true`. Master-data surfaces (Armory > Machines, Mainframe grid) show all machines including non-commissioned, with appropriate UI distinction.

**Mainframe treatment.** Non-commissioned machines render with a "Coming Soon" tile — dashed border, 60% opacity, amber "Coming Soon" label, "On Order · Not yet available" body. Implemented as an early-return branch at the top of `MachineCard.jsx` so all interaction (Launch Kiosk button, queue display, status badge, downtime treatment) is naturally precluded — operators can't try to assign work to a machine that doesn't exist.

**Lifecycle.** When BM-6 arrives, flip the flag: `UPDATE machines SET is_commissioned = true WHERE code = 'BM-6';` — no status change needed because the operational `status` is already managed independently. Machine immediately joins counters, becomes draggable on Schedule, and renders as a normal Mainframe card.

**Rationale for new column vs reusing existing.** `is_active` is already overloaded for soft-delete and would lose that semantic if mixed with commissioning. Extending `status` to a new `'on_order'` value would mix "is this machine in service" with "what is its current operational state" — they're independent concerns. A dedicated boolean is clearest and survives transitions cleanly.

**Migration:** `Docs/migrations/2026-05-18_machine_is_commissioned.sql`. Idempotent (`ADD COLUMN IF NOT EXISTS`); verify SELECT returns exactly one row (BM-6) post-apply.

---

## 2026-05-18 — Active Jobs row: due date promoted, elapsed labeled

Following Matt's review of the Production Dashboard before tomorrow's meeting: due date moved out of the buried machine-code subtitle and into a dedicated labeled column at the far right of each ActiveJobRow. Elapsed time also relabeled with an "ELAPSED" header so the two right-edge metrics read clearly. Due date renders in white (vs gray for elapsed) and font-semibold to read as the headline metric — "are we still on track to make that date?" is the production meeting's core question. Jobs missing a `work_order.due_date` show `—` for Due.

Optional follow-up (deferred unless asked): tint due dates amber within 3 days, red when overdue.

---

## 2026-05-18 — Production Dashboard polish: staged jobs included, Demand removed

Operational adjustments after Matt's pre-meeting review.

**Staged machines treated as actively running.** Until the kiosk rollout completes (currently only Mazak 5 is on kiosks), non-kiosk machines with queued work won't show as `in_progress` in the DB even when the operator is physically working on the staged job. Active Jobs list now includes the earliest queued job per `staged` machine (derived state from `deriveMachineStatus`), synthesizing the job as `in_progress` with `production_start = scheduled_start`. Traffic-light logic falls through unchanged — a staged job whose scheduled_start is in the past will register elapsed time and a pace check; a future-scheduled job shows grey. Loader now does a separate machines query alongside the jobs query, groups jobs by machine, and feeds them to `deriveMachineStatus` to identify staged machines.

**J-FIN standalone finishing jobs excluded** from Active Jobs (filter `job_number NOT ILIKE 'J-FIN-%'`). These are finishing-only batches and don't belong in a manufacturing-progress view.

**Due-date fallback chain.** Active Jobs rows previously showed `—` for jobs whose `work_orders.due_date` was null. The loader now resolves an `effective_due_date` per job in JS:
1. `work_orders.due_date` if set
2. Otherwise the earliest active `customer_order_allocations → customer_order_lines.due_date`
3. Otherwise `—`

Implemented by nesting `allocations:customer_order_allocations(is_active, customer_order_line:customer_order_lines(due_date))` inside the existing work_order join, then resolving in a small `effectiveDueDate()` helper. The ActiveJobRow now reads `job.effective_due_date` instead of `job.work_order.due_date`.

**Demand panel removed.** Not pulling its weight for the production meeting — too much surface area for too little signal once the headline is "are active jobs on track to meet their due dates." Middle column now contains just Active Jobs + Upcoming Changeovers. `loadDemand` loader, `demand` state, `loadAll` reference, and the entire Demand tile JSX deleted. Demand-related grep returns clean.

---

## 2026-05-18 — Production Dashboard Active Jobs: scheduled-end as DUE; days+hours formatter

DUE column on Active Jobs now sources from `jobs.scheduled_end` (April's scheduled machining finish date) rather than the work order or customer order line due date. The customer-due fallback chain shipped this morning was removed — for a production meeting, "are we on pace to finish by the scheduled date?" is the actionable signal; customer due date is a separate downstream concern. `work_order` nested join with `allocations` / `customer_order_lines` removed from the loader; `effectiveDueDate` helper deleted.

Elapsed-time formatter extended to days + hours for long-running jobs. 170h 45m now reads as 7d 3h, rounded to the nearest hour for legibility. Jobs under 24h still show Xh Ym; jobs under 1h still show Xm. Matches the at-a-glance scan pattern of the dashboard rather than expecting the viewer to mentally divide by 24.

---

## 2026-05-18 — Active Jobs polish: due-date sort, UP NEXT inline, Quality + Changeovers removed, Down ETA panel

Multi-part Production Dashboard cleanup pre-meeting.

**Active Jobs sort by scheduled_end ascending** — earliest deadlines surface to the top. Traffic-light coloring stays as the left-border accent (pace signal) but no longer drives row order.

**UP NEXT column inline** — each row shows the next queued part on the same machine (status `ready` or `assigned` with `scheduled_start`), with relative time ("in 2h", "in 1d"). Machines with no follow-on job show `—`. Same-row self-duplication is avoided by filtering `q.id !== row.id` (catches the staged-synthesized case where the row's underlying job is also in the queue).

**This-week highlight.** When the next queued job's `scheduled_start` falls within Mon-Fri of the current week, the UP NEXT cell amber-tints (header reads "UP NEXT · THIS WK", part number and relative-time switch to amber). Makes it easy to scan the dashboard for "which changeovers are happening this week" without leaving the Active Jobs list. Week range is computed once per render — Monday 00:00 → Friday 23:59:59 local time.

**Upcoming Changeovers panel deleted** — its data is now inline per row, eliminating duplication. Middle column now contains just one panel: Active Jobs.

**Quality & Inspection panel deleted** — not pulling its weight for the production meeting. The 5-day rejected/rework view is better consumed in the dedicated Quality tab when needed. `loadQuality`, `rejected`/`rework` state, `fiveDaysAgoISO`/`formatDate` helpers, `QualityRow`, and the bottom-strip JSX all removed.

**All active jobs render** — previous 8-row cap with "+N more active" footer removed. If 16 machines are running, all 16 rows render. Density is a tradeoff Matt accepted vs hiding rows behind a footer.

**Down Machines ETA subpanel** added below the Machine Status tiles. For each currently-down machine, finds the active DTU (downtime unit) job — a `jobs` row with `job_number LIKE 'DTU-%'`, status non-terminal, whose `scheduled_start ... scheduled_end` window contains NOW. Displays the DTU number (e.g., DTU-000018), the MO description from `work_orders.notes`, an "UNPLANNED" purple badge when `work_orders.maintenance_type = 'unplanned'`, and `scheduled_end` as the estimated return. MO number itself omitted — DTU + description + ETA carry the signal. Sorted by earliest ETA first; machines down with no active DTU in window still render with TBD placeholder so "machine is down" signal survives. Panel hides when zero machines are down. (Initial draft used `machine_downtime_logs.end_time` — replaced because the DTU job's `scheduled_end` is the authoritative scheduling-side ETA April sets when planning the maintenance window.)

**Helper consolidation.** `formatRelativeStart` (used by UP NEXT column) replaces the deleted `formatChangeoverCountdown`. Same shape, simpler logic — collapses hours-and-minutes down to a single rounded unit ("in 3h", "in 2d").

**Machine codes as a grid.** Each Machine Status tile's code list switched from inline `·`-separated to a CSS `grid-cols-3` layout. Codes line up in clean rows/columns rather than wrapping mid-paragraph; far more legible at the dashboard's typical glance-distance use. Empty tiles still show `—` as before.

**Active Jobs row treatment rebuilt (post-review).** The colored left-border traffic-light strip (green/amber/red/gray) and the ON TRACK / SLIPPING / BEHIND legend at top right are gone. The four-state traffic light wasn't drawing the eye to what mattered — the production meeting's actual questions are "what's behind?" and "what's changing over this week?" Row styling now answers both directly via the whole-row tint:
- **Behind** (`trafficLight === 'red'`): red-tinted background (`bg-red-950/30`), 2px red border (`border-red-500/60`), `BEHIND` badge in red next to the RUNNING/SETUP status pill.
- **This-week changeover** (`next_up.is_this_week`): amber-tinted background (`bg-amber-950/20`), 2px amber border (`border-amber-500/50`). No badge — UP NEXT cell already labels it.
- **Both qualify**: behind wins the background/border (more urgent); UP NEXT cell still gets its amber treatment internally.
- **Neither**: standard gray background, gray border.

Pace signal for non-red states (green / amber / grey) no longer surfaces visually — Matt's call that those three don't justify a discriminator when only "behind" is actionable. Underlying `trafficLight` enrichment kept in the loader so the row can branch on `=== 'red'` without recomputation.

**BEHIND logic simplified to past-due only.** The progress-vs-pace heuristic (good_pieces vs elapsed-time%) is gone entirely — it was flagging every RUNNING job with 0 good_pieces as BEHIND regardless of due date, which masked the actual past-due jobs in a sea of false positives. New logic: `trafficLight = 'red'` iff `scheduled_end < today's midnight`. Jobs with no `scheduled_end` default to not-behind. `SETUP_RED_AFTER_MS`, `estimated_minutes`, `good_pieces`-based progress checks all removed from the trafficLight branch. Elapsed time is still computed and displayed in the ELAPSED column — it just doesn't drive the BEHIND signal anymore.

**10-day forward filter on Active Jobs.** The loader now only emits jobs whose `scheduled_end` is in the past (past-due, BEHIND) or within the next 10 days. Anything scheduled further out is hidden — the TV-projected list stays digestible (8-12 rows typical vs. potentially 40+ if every future-scheduled job rendered). Jobs with NULL `scheduled_end` are kept defensively. Header count (`activeJobs.length`) reflects the visible filtered total, not a hidden global active count — intentional: the dashboard reflects what's visible.

**Machine code elevated to part-number prominence.** Was small gray text under the part number; now bold, white, same font size, on the same line as the part number. The machine name (e.g., "Mazak 5") drops to a small gray subtitle below.

## 2026-05-19 — S9 Batch A: Pre-mfg compliance gated on machine assignment

**Workflow flip.** `ComplianceReview.jsx` pre-mfg filter now requires `assigned_machine_id IS NOT NULL` on `pending_compliance` jobs. Unscheduled jobs are invisible to Roger — they sit in April's Unassigned bucket until scheduled, then surface in his queue with machine context so the review is against the target machine's doc set.

**Why.** Several documents (machine-specific setup sheets, CAM programs, tooling lists) only make sense once the target machine is known. Roger previously approved against the part's master doc set, then April scheduled later, sometimes onto a machine that warranted different docs. The flip puts April first in the chain.

**Machine code surfaced.** Compliance card header sub-line now shows assigned machine code in skynet-accent font-mono, alongside job number / qty / customer. Data was already in the loader; just unused.

**Reschedule onto a different machine reverts to pending_compliance.** `applySchedule()` in `src/lib/scheduling.js` takes a new `revertCompliance` flag. When true:
- `jobs.status` → `pending_compliance`
- Clear `compliance_outcome`, `compliance_notes`, `documents_deferred*` (4 cols)
- All `job_documents.status` → `pending`, clear `approved_by` / `approved_at`

`ScheduleJobModal.jsx` detects the revert case (`editMode && status='assigned' && new_machine !== old_machine`), shows an amber banner in Step 3, switches the Save label to "Reschedule & re-review", and gates on `window.confirm()`. `pending_compliance` reschedules and same-machine reschedules don't trigger.

**Mainframe KPI sync.** "Pending Compliance" tile filters pre-mfg branch by `assigned_machine_id`; post-mfg branch unchanged. KPI now matches the visible section count below.

**Scope edges (intentional v1).**
- `in_setup`/`in_progress` machine swaps don't trigger revert. Operationally the right tool there is Split (Batch B); the modal doesn't block, just doesn't revert.
- `ready` status code path in `ComplianceReview.handleApproveJob` kept as legacy fallback. Won't execute under new rules; not ripped out.
- Document reset is wholesale (every doc to pending). No per-doc machine-specific flag exists.

---

## 2026-05-19 — S9 Batch B: Job Split feature (productized from May 2026 manual splits)

Operational pattern from the May 2026 manual SQL splits productized into a UI feature. Scheduler clicks Split on a job row in WO Lookup, picks a quantity, confirms. Original's quantity reduces; a new job is born in `pending_compliance` — invisible to Roger until April puts it on a machine (per Batch A flip).

**Atomic via Postgres RPC.** `public.split_job(p_job_id, p_new_job_quantity, p_reason)` in one locked transaction:
- Auth: `auth.uid()` + profile role lookup. Rejects all roles except `scheduler` and `admin`.
- Status gate: `pending_compliance`, `ready`, `assigned`, `in_setup`, `in_progress`, `manufacturing_complete`. Blocked downstream and on terminals.
- Quantity validation: `0 < new_qty < pieces_left_to_make` where `pieces_left = quantity − COALESCE(qty_override, 0) − COALESCE(good_pieces, 0)`.
- `FOR UPDATE` lock on original. `quantity` decremented; `qty_override` untouched (preserves prior-work provenance).
- New job INSERT: `pending_compliance`, no machine, no schedule. Notes reference original.
- Clones routing steps (skipping `removed`) with `status='pending'`, operational columns null. `is_added_step=false` — the new job's routing is a fresh snapshot.
- Clones `job_documents` (preserves `file_url`, `uploaded_by`, `source`, `notes`) with `status='pending'`, `approved_*` cleared.
- Does NOT clone `job_materials` or `job_tools` — both are kiosk-time artifacts. New job starts fresh on whatever machine the scheduler picks.
- Audit row in `public.job_splits`.

`SECURITY DEFINER`; `GRANT EXECUTE TO authenticated`. Permission check lives in-function, not via RLS.

**Audit table.** `public.job_splits(id, original_job_id, new_job_id, split_at, split_by, original_qty_before, original_qty_after, new_job_qty, reason)`. Check constraint `before = after + new_qty`. Indexed on `original_job_id` and `split_at DESC`. RLS enabled; authenticated SELECT; INSERTs flow through the function only (no policy by design).

**UI gate.** `src/lib/jobs.js` exports `SPLITTABLE_STATUSES`, `isSplittable(job)`, `canSplitJobs(role)`. Single source of truth shared with the RPC's `k_allowed_statuses`. Split button on WO Lookup job rows (both assembly and non-assembly paths in `Mainframe.jsx`).

**Entry point.** WO Lookup only for v1. Mainframe machine card and Schedule surfaces deferred — start narrow.

**Known v1 limitations.**
- `pieces_left_to_make` slightly overcounts when batches are mid-finishing (`good_pieces` only updates at job complete). Scheduler can mentally adjust.
- Cloned `job_documents` reference the original job's S3 folder path. Files load fine; folder structure mildly untidy.
- Customer order allocations stay at WO level. Both halves fulfill the same WO.
- Operator at the original machine isn't notified their target shrank — they'll see it on next kiosk refresh. UX nudge deferred.
---

## 2026-05-21 — S9 Batch C: Dashboard access, Demand entry date, Bridge product rollup (SHIPPED)

Three issues shipped to prod together (SKY51, SKY54, SKY56). No schema changes. SKY52 (J-FIN
multi-batch) was built in this batch but **reverted before push** — deferred for design (see
`Finishing_Batches_Implementation_Plan.md`).

**SKY56 — Dashboards for all roles; Bridge stays president+admin.** `canAccessDashboards`
changed from `role === 'admin'` to `!!profile?.role` (any authenticated role). The President's
Bridge entry is filtered per-role in the `DASHBOARDS.map` via `canSeeBridge(profile?.role)`
(president + admin only, from `lib/roles.js`). Production + Assembly visible to everyone.

**SKY54 — Entry date on the Demand screen.** `getAllOpenCOLines` now pulls
`customer_order_lines.created_at`, exposed as `entry_date`. CustomerOrders.jsx Demand detail
rows show an "Entered" column. `created_at` = the date the CO line was entered into SkyNet.

**SKY51 part 1 — J-FIN off the dashboards.** Standalone finishing jobs were leaking into the
Bridge priority queue (e.g. SK203C-CAGE / J-FIN-000005 ranking as P3). Fix standardizes on
`is_standalone_finishing = false` for job lists across dashboards. Assembly's in-finishing list
also filtered. **Finishing-throughput tallies KEEP J-FIN** (per Matt — a J-FIN job is
legitimately finishing work); only job lists/queues exclude it. The product rollup (part 2)
also drops J-FIN automatically since standalone jobs have no `work_order_assembly_id`.

**SKY51 part 2 — Bridge PRODUCT rollup.** Priority Manufacturing Queue changed from ranking
component *parts* to ranking *products* (WO assemblies). Per product:
- **Planned** = `work_order_assemblies.order_quantity` (order qty only, NOT order+stock).
- **Actual** = `order_quantity × MIN over components of (through-finishing ÷ component
  job.quantity)`. The ratio form handles assemblies needing >1 of a component per unit (4 screws
  per product reads correctly) and collapses to a simple min for 1:1 parts.
- **Through-finishing** = `SUM(finishing_sends.verified_count)` where `status='finishing_complete'`
  — i.e. pieces that passed finishing, NOT machine count. (Confirmed: every job-bearing component
  goes through finishing — purchased BOM parts get no job — so there is no no-finishing fallback;
  a component with nothing sent reads 0, which is correct.)
- Rows are **click-to-expand** to show component breakdown (part #, machine, through-finishing /
  required). Info note on the panel header explains the interim metric and that it switches to
  assembled quantity once Assembly goes live.
- **Layout fix (follow-up):** the first cut wrapped the four `.priority-row` grid cells in a flex
  div, collapsing them into column 1 (text shifted left). Fix: keep the `priority-row` grid class
  on the element that directly holds the four cells; attach onClick there; render the expand panel
  as a sibling outside the grid row.

---

## 2026-05-21 — TEST-from-PROD data refresh tooling + hard-won Supabase lessons

Built a repeatable PROD→TEST data refresh (`Docs/refresh-test-from-prod.ps1`) so TEST can be
reloaded with live data on demand while preserving hand-built TEST users. Runbook:
`SkyNet_Refresh_TEST_from_PROD_Runbook.docx`. Several non-obvious constraints were discovered the
hard way and MUST be remembered:

**Supabase blocks FK-trigger control.** You are NOT the table owner, so `ALTER TABLE ... DISABLE/
ENABLE TRIGGER ALL` and `SET session_replication_role = replica` to suppress FK enforcement during
a data load **do not work** (`permission denied: ... is a system trigger`). The original
"load with checks off, then re-stamp" design is impossible on managed Supabase. **Correct approach:
remap user IDs in the dump file itself before loading**, so every user-reference column already
points at a valid TEST profile and no FK is ever violated.

**The refresh recipe (Supabase-safe, in the script):**
1. `pg_dump` PROD `--data-only --schema=public --exclude-table=public.profiles`.
2. Fetch PROD user IDs live (`SELECT id FROM profiles`) and string-replace each in the dump with
   the TEST admin ID (`004b6b6e-...`, Matt). Imported "who did this" columns then all read as the
   TEST admin — cosmetic; roles are tested by logging in, not by historical attribution.
3. Back up TEST profiles (`pg_dump --table=public.profiles`).
4. Wipe TEST data tables. **`TRUNCATE ... CASCADE` reaches `public.profiles` through FKs even when
   profiles is excluded from the loop** — it cascades across the public schema and wiped the TEST
   users. Mitigation: back up profiles first, then restore if the post-wipe count is 0. (`auth.users`
   is in a different schema and is NOT reached by the cascade — the 10 login accounts survived, which
   is how profiles were rebuildable.)
5. Load the remapped dump in one transaction (empty tables → no duplicate-key collisions; remapped
   IDs → no FK violations).

**Connection requirement:** use the **Session pooler (port 5432)**. Transaction pooler (6543) and
the IPv6 direct host do NOT work with pg_dump.

**VS Code stale-environment gotcha:** the integrated terminal captures its environment at app
launch; "new" terminals inherit that stale snapshot, so permanent PATH/credential env vars set
afterward aren't visible. The script self-loads PATH + creds from the Windows user store on each run
to sidestep this. For ad-hoc `psql`, load manually or fully restart VS Code.

**Tools:** EnterpriseDB binaries at `C:\pgsql\bin` (winget community source was unregistered →
"No package found"). Credentials stored as permanent Windows user env vars (PROD_DB_URL / TEST_DB_URL),
never in the committed script.

---

## 2026-05-21 — PROD data cleanups (one-time, manual SQL)

**Old-process jobs → TCO.** J-000023 and J-000011 completed entirely via the pre-SkyNet (old)
process and were sitting in the finishing Incoming Queue. Moved to `pending_tco` with an appended
`jobs.notes` annotation ("Moved to TCO - completed via the pre-SkyNet (old) process; finishing not
tracked in SkyNet."), and their `finishing_sends` set to `finishing_complete` (NOT deleted — keeps
the record, drops them out of the queue). Job status otherwise unchanged.

**Phantom finishing batch removed.** J-000017 had a bogus 1-pc Batch B: the machinist sent 641 to
finishing, then completing the job with the already-delivered qty spawned a 1-pc send that James
pushed through finishing though no real part existed. Deleted the qty-1 `finishing_send`
(`bf61d4a5-...`) and decremented `good_pieces` 642 → 641. Verified no `outbound_sends` child existed
(`finishing_send_id` is the only FK referencing finishing_sends). Batch A (641, FLN-100034) untouched.

**Gotcha logged — relative UPDATE double-apply.** The cleanup command used
`good_pieces = good_pieces - 1` (relative). It was run twice; the DELETE was idempotent (`DELETE 0`
the second time) but the relative UPDATE decremented again (641 → 640), corrected with `+ 1`.
**Lesson: for one-shot data corrections, set values absolutely (`SET good_pieces = 641`), not
relatively**, so an accidental re-run is harmless.

---

## 2026-05-26 — SKY57 Schedule Change Requests + Dashboard Quality Metrics

Shipped as one coordinated release (single branch, TEST→PROD). Three threads landed together:
the Production Dashboard bug fixes + compliance note (Release A), then the SKY57 change-request
feature. Spec bumped to v3.5.

### D-S57-01 — Write path: SECURITY DEFINER RPC, not an Edge Function

- **Decision:** Anon/no-auth writes from the Production Dashboard go through a `SECURITY DEFINER`
  Postgres function, `submit_change_request(p_job_id, p_requested_end, p_note, p_source)`, granted
  to `anon` + `authenticated`. NOT a Supabase Edge Function (the original SKY57 plan's Option B).
- **Why:** The Production Dashboard is an unauthenticated TV route (`/dashboards/production`,
  mounted outside `MainApp` — "TV dashboard, no login required"), and the anon client can't cleanly
  write the table. An Edge Function would solve that but drags in an entire net-new surface the repo
  has never had — Deno, CORS config, a service-role secret, `supabase/functions/`, and a
  `supabase functions deploy` step — which is exactly what got SKY57 deferred in the first place.
  A `SECURITY DEFINER` RPC gives the identical controlled, validated, anon-callable write (inserts
  under the function owner, bypassing RLS) using infrastructure we already live in. The kiosk path
  later calls the same RPC, authenticated, so `requested_by` carries the machinist.
- **Validation in the function:** job exists and is not complete/cancelled; `requested_end` present
  and not before today; `requested_by = auth.uid()` only when `source='kiosk'` (NULL for the
  dashboard/meeting path); de-dupe an identical OPEN request for the same job + date (returns the
  existing id, no new row).
- **Lesson:** When the only argument for an Edge Function is "anon can't write this table," reach for
  a `SECURITY DEFINER` RPC first. Same security posture, zero new infra, squarely in the existing
  Postgres/RLS toolset. (The v3.4 spec listed "Edge Functions" in the stack as if assumed — SKY57 is
  the case where the RPC was the right call instead.)

### D-S57-02 — Apply reuses the SKY55 cascade engine; applying auto-dismisses siblings

- **Decision:** The review-queue "Apply" runs the exact SKY55 path —
  `getMachineQueue(scheduledJobs, …)` → `computeEndChangeCascade` → `applyEndDateChange` — identical
  to `handleSaveEndDate` (Adjust End Date). A change request only records "this job should end on
  date X"; nothing moves until the scheduler applies. On Apply, the request is marked `applied` and
  **any other open requests on the same job are auto-dismissed**, so a stale sibling can't be
  double-applied after the schedule already moved (plan open-question 2, resolved).
- **Why:** End-date moves already have a single, tested engine. A request is advisory data, not a
  second scheduling mechanism. Auto-dismissing siblings keeps the queue honest after one is actioned.
- **End-date only.** Start, machine, and queue position stay pinned (consistent with SKY55). No
  compliance revert (that's machine-swap only).
- **Known limitation (accepted):** Apply pulls the downstream queue from `scheduledJobs` (the visible
  week), matching SKY55. A request on a job scheduled outside the current week view moves that job's
  end but cascades neighbors only when the scheduler is on that week. Meeting requests target
  currently-running (in-week) jobs, so acceptable.

### D-S57-03 — RLS mirrors the `customer_orders` convention

- **Decision:** `schedule_change_requests` RLS follows the established `customer_orders` pattern:
  authenticated SELECT (`true`); a second anon SELECT limited to `status='open'` (all the dashboard's
  "already requested" marker needs); UPDATE (Apply/Dismiss) restricted to admin / scheduler /
  customer_service via the `EXISTS (SELECT 1 FROM profiles WHERE id = auth.uid() AND role = ANY(...))`
  check. No INSERT policy (all inserts via the RPC). No DELETE policy (dismissal is a status update,
  never a hard delete).
- **Why:** Match the house style so future audits read consistently. April is scheduler/CS, so she's
  covered by the same role array used across the customer-order tables.
- **Marker + dedup (plan open-question 3, resolved):** the dashboard shows a small marker on a job's
  DUE date when an open request exists, and the RPC no-ops an identical open request — together these
  stop one meeting from filing the same change three times.

### Release A — Production Dashboard quality metrics + the data-entry fix behind them

- **Parts Accepted uncapped.** Removed the `.slice(0, 6)` in `ProductionDisplay.jsx`; the left column
  now lists every distinct accepted part for the day, sorted by qty. (Heavy-day TV overflow flagged to
  Matt; left uncapped per request.)
- **Rejected / Reworked Quality block.** Added under Accepted, off the SAME post-mfg compliance gate
  (`finishing_sends`, same date bounds) so the three numbers always reconcile. Each list aggregates by
  part number + producing machine (`finishing_sends.machine_id`; "—" for standalone J-FIN). **Reworked
  qty = SUM(`compliance_bad_qty`)**. **Rejected qty = `compliance_bad_qty ?? verified_count`** (option
  B).
- **Why option B for Rejected (and the gotcha that forced it):** diagnosis of the post-mfg submit flow
  showed the Reject path requires only a Rejection Reason — it never captures a Bad Quantity, so on a
  plain reject `compliance_bad_qty` saves as NULL. Summing `compliance_bad_qty` alone would have made
  the Rejected count read ~0 even on days batches were rejected. Option B falls back to the whole
  `verified_count` when bad qty is absent, and automatically reads the partial bad qty once partial
  reject ships — no dashboard rework needed then.
- **Require Bad Quantity on Rework + guidance note.** Post-mfg review now blocks a Rework submit
  without a Bad Quantity (≥1), so `compliance_bad_qty` is always populated for the metric. A note on
  the Quantity Check block tells the reviewer Bad Quantity = the parts actually rejected/reworked (not
  the whole batch unless all are affected) and that it feeds the dashboard. The note targets the
  post-mfg review card only — that's where Roger inspects and enters qty, not James in Finishing.
- **Deferred, with plans written:** **partial reject** (today Reject rejects the whole send; making it
  quantity-aware is a flow change touching job advancement + shortfall accounting —
  `Partial_Reject_Implementation_Plan.md`) and **kiosk change requests + requester notification**
  (`Kiosk_Change_Requests_Implementation_Plan.md`). The require-Bad-Qty-on-Reject rule lands with
  partial reject, where it's finally meaningful.

## 2026-05-28 — Retire `qty_override` → Manual Batch entries (missed / pre-system production)

  **Origin.** Surfaced diagnosing a Production Dashboard count bug. The per-job `qty_override` scalar was being used to record carried-over / pre-system production. As built it (a) **froze** the produced count — `getEffectiveQty`'s first branch returned the override and stopped looking at outsourcing returns, approved batches, or the machinist count; and (b) on the dashboard was read as the **denominator** (`target = qty_override ?? quantity`), pinning the goal to the override instead of the real order.

  **Diagnosis gated the migration (per-job classification).** Audited all seven PROD overrides against what SkyNet actually logged (approved finishing batches + lots, outbound returns, `good_pieces`). Finding: only **2 of 7** were genuinely pre-system; the other **5** sit on jobs already tracked in SkyNet finishing, so re-adding them as entries would have **double-counted ~10,400 parts**. The "lot in the override reason matches a finishing lot" signal is *not* sufficient to mark a job already-tracked — production often continued under the same production lot across the go-live cutover (J-000027), so the genuinely-pre-system quantity is a human call, not a data rule.
  - Convert → Manual Batch: **J-000023** (96,625, zero SkyNet production); **J-000022** (79,725, pending Roger confirming its finishing is fresh balance).
  - Retire, no entry (already tracked in finishing): **J-000021, J-000024, J-000025, J-000027, J-000029**.

  **Decision — entry, not a scalar.** New table `missed_production_entries` (`id, job_id, quantity, reason*, production_lot, passivation_lot, created_by, created_at`). RLS: authenticated SELECT; INSERT/UPDATE/DELETE restricted to admin + compliance via the `EXISTS (SELECT 1 FROM profiles WHERE id = auth.uid() AND role = ANY(...))` house pattern. Produced count = normal `getEffectiveQty` chain **+ SUM(missed entries)**; the override-wins-frozen branch is removed. Additive by construction (a true pre-system part never appears in SkyNet's logs) so it can't double-count — *provided* an entry is only ever used for parts SkyNet will never otherwise track.

  **Single source of truth.** Extracted the duplicated `getEffectiveQty` (Mainframe + Assembly) into `src/lib/effectiveQty.js` so the surfaces can't drift; both import it. `SplitJobModal.computeProduced` keeps its own logic (intentionally counts in-flight non-rejected batches for split safety) but drops the `qty_override` line and adds the missed-entry sum.

  **Dashboard.** Numerator `pieces_passed_finishing + SUM(missed entries)` — kept this over routing the whole numerator through the helper, to preserve the end-to-end finishing-yield semantics; denominator reverts `qty_override ?? quantity` → `jobs.quantity` (the real order).

  **UI — "Manual Batch".** The Order Lookup override modal/button is replaced by an admin/compliance **+ Manual Batch** action in the job's batch area (above routing). Entry renders as a "Manual Batch · N pcs · lot …" line alongside the finishing batches; the qty cell shows a small "+" flag when the total includes one. Internal names stay `missed_production_entries` / `handleMissedEntry*` — only user-facing labels say "Manual Batch."

  **Migration (per-job, manual — NOT auto-convert).** Cleared all seven overrides (`UPDATE jobs SET qty_override = null …`; jobs untouched) and deleted the J-000023 placeholder `finishing_send` (96,625, no lot / no compliance / never verified — a future double-count risk if ever approved). Compliance re-enters the genuinely pre-system batches by hand per the classification above.

  **Ordering bite (caught live).** Code embedding the new table shipped to TEST/localhost before the table existed on that Supabase project → the WO Lookup query 400'd (`PGRST200`, "Could not find a relationship between 'jobs' and 'missed_production_entries'") and Order Lookup showed zero work orders, which read as "data wiped" until the table was created. **Rule:** the table migration lands on a project *before* the code that queries it (TEST table → test-branch deploy → validate → PROD table → merge main).

  **Deferred.** (1) Drop the `qty_override` column — keep one release past migration. (2) Remove the now-inert `COALESCE(qty_override)` term in the `split_job` RPC (functionally 0 once overrides cleared, but a dead reference). (3) Genuine *replacement-correction* overrides ("recount confirmed 615 not 620" — a subtractive correction the additive entry model doesn't express) — none in the data today; separate decision if ever needed.

---

## 2026-06-03 — Mandate material entry + material lot in PLN (kiosk Start Production)

**Decision.** Material entry is mandatory at kiosk Start Production — the "Skip Material Setup" override is removed; a non-empty material lot is required to start. PLN format is now `PLN-<lot>-YYMMDD-NNNN`, minted at Start Production. One raw material lot per job (already enforced by the `handleAddMaterial` B1 guard — untouched here). Kiosk-only; non-kiosk machines retain the legacy manual PLN entry at Finishing pickup until they receive a kiosk. Forward-only — existing PLNs and in-progress jobs are untouched.

**Implementation (`src/pages/Kiosk.jsx`, frontend-only — no SQL/migration).** `handleConfirmStartProduction` now blocks with an alert when no material is loaded or the first material's lot is blank, instead of opening the override modal. `generateProductionLotNumber(materialLot)` folds the trimmed lot into the minted number; `handleConfirmMaterials` passes `jobMaterials[0].lot_number`. `handleConfirmMaterialOverride` and the `showMaterialOverrideModal` JSX are left in place but are now unreachable (nothing sets the flag true), so the `material_override` audit event simply stops being produced for new jobs — to be deleted in a later cleanup.

## 2026-06-06 — Raw Material Checkout Kiosk (rack staging, per-load log, kiosk PIN unification)

**What shipped.** A machine-agnostic Raw Material Checkout Kiosk at `/material-kiosk` for staging bar stock ahead of setup; an append-only per-load history (`material_loads`); a shared PIN pad unifying all three kiosks; and a staged-material Start flow on the Machinist Kiosk so staged jobs no longer read as "still needs material."

**Rebased on what already existed.** The implementation plan assumed greenfield, but `job_materials` and the kiosk Start-Production material+lot gate were already in place from the 2026-06-03 work. The build rebased onto them rather than recreating them. The rack kiosk mirrors `Finishing.jsx`'s anon `profiles.pin_code` auth and writes the same `job_materials` row the Machinist Kiosk uses.

**Schema (TEST + PROD, ahead of code).** One atomic migration: deduped the 17 multi-row jobs by SUMMING `bars_loaded` + remnants onto the earliest row (all same type/size/lot reloads); added `material_master_id` (FK `materials`, resolved via `bar_sizes.size_decimal` → `materials.bar_size_inches`); added `reconciled_by`/`reconciled_at`; added `UNIQUE(job_id)`; and reversed the NOT NULL on `material_type`/`bar_size` (app still validates on the kiosks; the relax fixes the silent Finishing lot-only insert and allows lot-only rows). Later: `material_loads` table + cleanup trigger.

**`UNIQUE(job_id)` → accumulate, not insert.** One row per job. "Add More" and repeat rack staging both fetch-fresh-then-accumulate onto the existing row's `bars_loaded`; lot locks after the first entry, a differing lot is blocked + logged to `audit_logs` as `lot_mismatch`.

**`material_loads` — display log, not source of truth.** Append-only (`job_id, material_type, bar_size, lot_number, bars, source, staged_by, staged_at`), written fire-and-forget on every stage/add in both kiosks. `job_materials` stays the per-job total that drives consumption and finalize; the log is display-only and client-immutable (SELECT + INSERT policies only). Shown as a per-load history on the rack lineup card and beneath the Machinist Kiosk material line, stamped with operator + time.

**Orphan-on-delete bug → SECURITY DEFINER trigger.** Trashing material in the Machinist Kiosk deletes the `job_materials` row but the log entries lingered, so trash-then-reload left a stale load. Fix: `trg_cleanup_material_loads` (AFTER DELETE on `job_materials`, SECURITY DEFINER) deletes `material_loads WHERE job_id = OLD.job_id`. Catches every delete path (trash, cancel setup, future) and keeps the log client-immutable (no client delete policy needed).

**Shared `PinPad` (`src/components/PinPad.jsx`).** All three kiosks render one component — a four-dot pad (PINs are 4 digits), Delete-key backspace, Enter/Lock action; an incorrect PIN clears the entry. Machinist Kiosk authenticates server-side via the `kiosk-authenticate` edge function (service role); Finishing and the rack read `profiles.pin_code` directly as `anon`, so one PIN works everywhere. The rack admits any active profile with a kiosk PIN (role gate removed). Bolt Master machines are excluded from the rack lineup (they run blanks).

**Anon profiles read (the PIN-not-working fix).** The rack's `anon` `profiles.pin_code` lookup returned nothing on TEST because the `profiles` SELECT policy didn't grant `anon` — the Machinist Kiosk works only because the edge function uses the service role. Added a permissive `anon` SELECT policy on `profiles` (TEST; PROD already broad, which is why Finishing logs in there). Same dependency the deferred "narrow `profiles` SELECT" item concerns.

**Machinist Kiosk — staged-material Start (Option 2, in-modal).** When material is staged, the materials modal opens to a prominent green "Material staged from the Raw Material Kiosk" banner + staged summary; the Add Material form collapses behind an "Add or change material" toggle; the always-visible footer "Confirm & Start Production" starts from the staged material (`handleConfirmStartProduction` already passed on a staged row + lot — PLN + `material_confirmed` set as normal). Primary setup button reads "Load Materials + Start Job." A warning banner in the Add Material form notes direct entry accumulates on top of rack-staged bars. (Rejected a `window.confirm()` version — poor on a tablet.)

**Deferred.** Blanks / Bolt Master material tracking; a mandatory remnant backstop on the Finishing manual-pickup completion path (rack is the preferred path); locking type/size (not just lot) on Machinist Kiosk reload; the inventory phase reconciling balances off `material_loads` + `material_master_id`; routing the rack + Finishing onto `kiosk-authenticate` (JWT-per-PIN hardening) so they stop depending on the anon `profiles` read.

---

## 2026-06-07 — SKY58 Kiosk downtime as a timeline block

### D-S58-01 — Kiosk-logged downtime renders as a Command week timeline block
SKY58 — kiosk-logged downtime (`machine_downtime_logs`, `end_time` NULL) now renders as a red block on the Command week timeline, positioned via `getJobBlockStyle` as an ongoing no-end span. Gated to machines with no active DTU/maintenance job (which already draw their own block) so there's never a duplicate. The machine-column truncated label is retained as a quick indicator. Zoomed-day view not covered (week view only).

### D-S58-02 — Production Dashboard down-machine descriptions persist (DTU + kiosk fallbacks)
SKY58 (Production Dashboard, `loadDownMachineETAs`) — (a) when no active DTU's window contains now, fall back to the most-recent active DTU so a down machine's description + ETA persist after the `scheduled_end` passes (scheduler should extend; until then the info stays, showing the stale end date as the ETA). (b) For machines down with no DTU job (kiosk-entered downtime), fall back to the open `machine_downtime_logs` reason/notes as the description. Render unchanged — `{d.description || '—'}` already shows regardless of `dtu_number`; null `estimated_return` shows TBD. Note: the earlier D-S58-01 Command-view block is a separate surface.

---

## 2026-06-07 — SKY75 Reschedule position picker reads full schedule

### D-S75-01 — ScheduleJobModal receives the full cross-week schedule
SKY75 — `ScheduleJobModal` now receives `allScheduledJobs` (full cross-week schedule) instead of the visible-week `scheduledJobs`. The modal uses the prop only as `getMachineQueue` input (machine-picker stats, Step 2 position picker, insertion cascade). The week slice made the queue incomplete, so placing a job in a week where the machine had no jobs reported 'No jobs queued' and the cascade ignored downstream jobs in other weeks. Full schedule fixes both. Modal prop name left unchanged.

---

## 2026-06-07 — SKY74 Kiosk Complete derives good count from finishing sends

### D-S74-01 — Remove machinist final-qty entry; good_pieces = finishing-sends total
SKY74 — kiosk PRODUCTION Complete (`handleCompleteJob` + `completeForm` + the non-maintenance Complete modal branch) no longer takes an operator good/bad count. The auto-finishing-send (`good_pieces − already_sent`) is removed — it produced phantom batches (e.g. J-000042 / J-000029). The operator must explicitly choose 'Send a final batch' (entering the batch quantity — never prefilled; the existing prefilled box is the pencil-whip problem) or 'Complete without sending'. `jobs.good_pieces` is set to the SUM of the job's `finishing_sends` (every job finishes internally); `bad_pieces` fixed at 0 (scrap not tracked at the kiosk); `time_per_unit` uses the finishing total. The final batch insert is blocking (a failed send must not under-count the job). Shortfall is unaffected by design: `evaluateJobShortfall` already prefers compliance's `post_mfg_good_qty` and falls back to `good_pieces` (now the finishing total), so no trigger re-pointing was needed. Maintenance/DTU completion is a separate inline handler and is untouched.

---

## 2026-06-07 — SKY63 Packet 3 Atomic reschedule cascade

### D-S63-03 — applySchedule routes through the reschedule_with_cascade RPC
`applySchedule` now routes through the `reschedule_with_cascade` RPC (target + cascade in one transaction; deferred constraint validated at commit). Fixes the false overlap rejection on a multi-job shuffle (front-insert). RPC reproduces the prior behavior incl. the S9 machine-swap compliance/document reset; SECURITY DEFINER, granted to authenticated.

### D-S63-04 — Truncate scheduled_start/end to whole seconds (BEFORE trigger + backfill)
`scheduled_start`/`scheduled_end` are truncated to whole seconds via a BEFORE trigger plus a one-time backfill, to prevent sub-millisecond overlaps from the JS(ms)↔PG(µs) precision gap tripping `jobs_no_machine_overlap`. JS `Date.toISOString()` emits millisecond precision while Postgres `timestamptz` stores microseconds; a contiguous hand-off computed in JS (prev end == next start) could round to adjacent-but-overlapping microsecond boundaries, falsely tripping the exclusion constraint. Normalizing both columns to whole seconds at write time (trigger) and across existing rows (backfill) closes the gap. Second-level granularity is more than enough for shop-floor scheduling.

### D-S63-06 — Maintenance creation atomized; planned routed through the resolve flow; "move next" is a repack
`CreateMaintenanceModal` routes maintenance creation through the `create_maintenance_atomic` RPC: the maintenance WO + the DTP/DTU block insert + the production shove now commit in ONE transaction, so the deferred `jobs_no_machine_overlap` constraint only ever sees the final, conflict-free schedule (same atomic-RPC pattern as `reschedule_with_cascade` / `unschedule_with_cascade` / `change_end_with_cascade`). The overlap pre-check now runs for BOTH planned and unplanned (it was unplanned-only), so planned maintenance landing on assigned production opens the same resolve modal. The resolve modal's two manual loops are gone: `return_to_queue` passes the overlapping job ids as `p_requeue_ids` (the RPC pulls them off the machine); `move_next` passes an empty list and the RPC repacks all movable production around the block and cascades downstream — no more client-side per-job time math. Job-number generation (last DTP-/DTU- + 1) and the unplanned machine `status='down'` update stay client-side. On any failure nothing is left behind (single transaction), removing the prior orphaned-WO/job risk when a later write tripped the constraint.

---

## 2026-06-15 — Outsourcing consolidation: receive a combined lot as ONE card (CR)

Follow-up to the shipped "Combine Like Products" feature (Option B: consolidated sends share
`outbound_sends.consolidation_group_id`; each batch keeps its own finishing_send_id / job / step /
quantity row).

Field report (Ashley/Matt): parts ship to the vendor as ONE box and return in ONE bag, but the
At Vendor list rendered one card per batch and the group-return form asked for a per-batch quantity.
Receiving a 10-batch lot meant 10 cards / 10 qty fields.

### D-OCON-CR1 — At Vendor + Returned collapse to one card per consolidation group
`OutsourcedJobs.jsx` collapses every `consolidation_group_id` into a single synthetic group card
(constituent batches listed inside with per-batch FLN/qty and a summed total). Non-consolidated sends
are unchanged (one card each). Purely a display change — the underlying per-batch `outbound_sends`
rows are untouched, so the Job Traveler and the effective-qty rollup keep per-batch granularity.
No schema change.

### D-OCON-CR2 — Receive the whole lot with a single total quantity
The per-batch quantity inputs are replaced by one "Total Qty Returned" field, defaulting to the total
sent. On confirm the lot's shared vendor lot/cert + return date are written to every row in the group,
and the single total is distributed back across the rows so each job/step rollup stays exact: full
return (total == sum sent) gives each row its own sent qty; a short return apportions proportionally by
sent qty with the rounding remainder on the last row, so the per-row sum equals the entered total. Cert
upload on a group card writes the cert path to all rows in the group.

### Why distribute rather than store one lot-level number
`getEffectiveQty` (effectiveQty.js) sums `quantity_returned` across a job's sends for the latest routing
step; the rollup only cares about the SUM, so distributing the lot total across rows keeps every rollup
correct while preserving the material-lot traceability that is the whole point of consolidation. The
president's traceability rule — one material lot per send-out — is unaffected; combining still happens
only at the compliance → outsourcing handoff.
---

## 2026-06-12 → 06-17 — Raw Material Inventory Arc (Reconciliation, Pricing, Documents, Replenishment, Cycle-Count Adjustments, Two-Group Nav)

> A connected arc: load real inventory → make discrepancies visible (reconciliation) → capture cost → support late receipts → roll up + replenish → cycle-count with approval → restructure the now-dense Armory nav. Availability becomes a single DB-side definition. Multi-role + a purchaser role are designed at the end (implementation pending).

### D-INVLOAD-01 — Initial load re-links checkout usage rather than decrementing counts
The 73-line inventory load inserts the **raw** physical counts into `material_receiving` (stamped `received_at` just before the checkout window) and then re-links the existing checkout `material_usage` rows to the new receipts. Counts net out automatically (received − used), so a lot that was over-pulled lands at its true negative (lot 2563 → −1) and the reconciliation trigger flags it. **Why:** preserves the full audit trail and the usage history; no manual count math, no fudging the received quantity (which is the AS9100 truth).

### D-INVLOAD-02 — Vendor/PO is mandatory going forward, not retroactively
Five load lines had no findable vendor/PO and were loaded with those columns null (the column is nullable). The "vendor + PO required" rule is enforced at the **Armory receiving UI** for new receipts, not applied retroactively to the historical load. Normalizations baked into the load: `41L41`→`41L40` (typo), `C12L14`→`12L14`, `7075`→`7075-T651 Aluminum` (standard bar temper), `316L` as a new material type distinct from `316`. Density left null for the whole load.

### D-RECON-01 — Reconciliation flags are trigger-raised with one-open-flag-per-lot dedup
`material_reconciliation_flags` is populated by an `AFTER INSERT` trigger on `material_usage`: `unknown_lot` when the staged lot has no receiving link, `negative_inventory` when received − used goes negative. A partial-unique pattern keeps **one open/ignored flag per (type, lot)** — repeat occurrences bump `occurrence_count` instead of inserting duplicates; an `ignored` flag stays silent forever. **Why:** the trigger covers both kiosks and any future staging surface without duplicating logic; dedup prevents flag spam (e.g. blank-studs lot 50509 flags once).

### D-RECON-02 — Availability is signed (unclamped); the floor is never blocked
Every availability computation is signed — empty/negative lots stay **selectable** at both kiosks so staging from them is allowed. The trigger flags the discrepancy; we never block the pull. **Why:** physical material gets pulled regardless of what the system thinks; flag-and-chase beats blocking a machinist mid-job. Anon-role queries silently return empty (S7), so the kiosk read path must run authenticated — which it does (the reconciliation flags came from real prod kiosk checkouts).

### D-RMPRICE-01 — Pricing lives on the receipt, not the material master
`po_number`, `weight_lbs`, `price_per_lb`, `price_per_bar` are columns on `material_receiving`, not on the `materials` master. **Why:** cost varies per lot/PO; the receipt is the correct home. These snapshots feed inventory Est. Value and the frozen financial impact of cycle-count adjustments (D-ADJ-02).

### D-RMPRICE-02 — Receiving must write bar_size in the catalog format
`material_receiving.bar_size` must be the `bar_sizes.size` string (e.g. `"0.875 dia"`), not `"0.875\""`. The Armory receiving writer was emitting the quoted format, so Armory-logged receipts never matched kiosk usage. **Why:** the kiosks link `material_usage` → `material_receiving` by `bar_size` string equality; a format mismatch silently breaks the link (and would raise false unknown-lot flags).

### D-MATDOC-01 — Material certs in their own table, reusing existing S3 plumbing
`material_documents` (one row per cert/doc per receiving row; `document_type` cert/packing_slip/other) stores files in S3 under `material-certs/{receiving_id}/` via the existing `s3.js` helpers. Upload at receipt time and after-the-fact from the Inventory tab; counts loaded via one batched `.in()` query, never per-row. **Why:** multiple docs per lot; the cert traceability chain is `job → material_usage → material_receiving → material_documents`.

### D-LINK-01 — Late receipts resolve by linking staged usage, not decrementing
`link_unknown_lot_usage` (SECURITY DEFINER) links **all** orphaned `material_usage` rows for a lot to the chosen receipt, resolves the `unknown_lot` flag with an auto-note, and — because the trigger only fires on INSERT — raises/refreshes a `negative_inventory` flag itself if the linked consumption exceeds the receipt. **Why:** material is routinely pulled before its receiving paperwork clears compliance; the correct resolution is attaching the staging history to the eventual receipt (availability then nets out), preserving traceability rather than mutating the received quantity.

### D-LINK-02 — One link path, two entry points
The Reconciliation "smart Resolve" and the receiving-save nudge share a single client helper around the RPC. When a receipt is logged for a lot with an open `unknown_lot` flag, the receiving modal immediately offers "Link N staged bars & resolve" — the path the compliance-lag scenario actually flows through most of the time.

### D-RMNAV-01 — Dense Armory nav collapses into group dropdowns
Armory tabs are grouped under top-level dropdowns: **Finished Goods** (Products, Parts, Routing Templates) and **Raw Materials** (Material Types, Bar Sizes, Material Catalog, Inventory, Adjustments, Reconciliation, Receiving, Replenishment Rules); Customers and Users stay standalone. The render is generic over a group list (one open at a time), and each dropdown closes via a full-screen fixed backdrop — no document listeners, no new deps. Group membership is render-only; `canSeeTab` still gates by role, so a role sees only its accessible members.

### D-RMNAV-02 — The two material-definition tabs are renamed to disambiguate layers
They are different layers: **"Materials"** (writes `material_types`, the alloy/grade dictionary) → **"Material Types"**; **"RM Master Data"** (writes the `materials` table — specific type+size+vendor stock items with density; body was titled "Material Definitions") → **"Material Catalog"** with the body retitled to match. **Why:** both names read as "material definitions" and collided; the new names name what each *is*, and they sit adjacent in the group.

### D-ROLLUP-01 — Inventory By-Size roll-up + staging surfaced in Reconciliation
The Inventory tab gets a By Lot / By Size toggle; By Size groups `material_type + bar_size`, summing `available_bars` across lots with lot count, vendors, and Est. Value. Separately, receipts still sitting at rack = Staging surface in the **Reconciliation** tab with an inline rack-assign control (reusing `handleAssignRack`). **Why:** answers "how many bars of each size do I have" without mental math; staging shouldn't linger unassigned.

### D-REPLEN-01 — Min-stock rules keyed by type+size, evaluated against full inventory
`material_replenishment_rules` (`material_type_id` + `bar_size_id` + `min_bars`, unique per type+size). Below-min is computed against the **full** inventory total for a type+size (thresholds are vendor-agnostic), surfaced in the By-Size roll-up (Min column + "Below min" badge) and the tab badge. **In-app only** this round; email (SES Edge Function + schedule + crossing-state dedup + recipient list) is deferred. **Why:** keying to full totals means filtering the view never produces a false "below min".

### D-ADJ-01 — Cycle-count adjustments freeze the delta, not the count
`inventory_adjustment_requests` holds one row per lot counted, grouped by `count_session_id`. The stored `adjustment_delta` is **frozen at submission** as `counted − (received − used)_at_count` — not the counted number. **Why:** a frozen delta composes correctly with bars pulled between count and approval (`current(received−used) + delta` still equals the physical reality), and it composes even on top of prior approved adjustments.

### D-ADJ-02 — Submission is server-side and tamper-proof; one pending per lot
`submit_inventory_adjustments` (SECURITY DEFINER) snapshots system qty from the availability view, freezes the delta and the financial impact (`delta × price_per_bar_at_count`) server-side, skips zero-delta lines, and is protected by a partial unique index (**one pending adjustment per lot**). A second count on the same lot is reported skipped, never double-applied. **Why:** the client can't fabricate deltas or impacts; the unique index mirrors the one-open-flag reconciliation pattern.

### D-ADJ-03 — Approval flips status; self-approval blocked except for admin
`review_inventory_adjustment` / `review_inventory_adjustment_session` (role-checked) just set status; the availability view picks up approved deltas automatically, so an approved count goes live across inventory **and** both kiosks at once. Self-approval is blocked at line and session level — **except admin** (often the sole approver in a small shop); **compliance remains blocked**, so separation of duties holds where it matters. The exemption is checked via role membership, not a single primary role.

### D-AVAIL-01 — One availability definition: the material_availability view
`material_availability` (a `security_invoker` view) is the single source of truth: `available = received − used + Σ(approved adjustment deltas)`. All three surfaces — Armory `loadInventory` and both kiosk `loadInventoryStock` — read the view instead of each re-summing `material_usage`. **Why:** approved adjustments must move availability *everywhere* or a kiosk lets a machinist pull a bar the adjusted count says isn't there; centralizing also kills the triplicated client-side availability math that caused the D-RMPRICE-02 drift. `security_invoker` so the kiosks' existing authenticated-role RLS still governs the read; `GRANT SELECT ... TO authenticated`. The inventory tables stay `authenticated`-all for writes (gating is UI + RPC), so RLS guardrail CI is unaffected.

### D-AVAIL-02 — View exposes both whole-bar and inches availability
The view returns `available_bars` (whole-bar: received − used_bars + delta — what the kiosks use) **and** `available_inches` (inches-based + delta — what Armory shows so partial-bar remnants stay precise). Cycle counts use the whole-bar system number (rack counts are whole bars). The pre-existing Armory-vs-kiosk presentation difference (fractional vs. whole) is preserved deliberately — unifying it would be a behavior change outside this arc's scope.

### D-ADJ-04 — Count sheet prints as a standalone tally, not via the Print Package
The "Print Count Sheet" button opens a self-contained `window.open` HTML sheet (in-scope lots sorted by rack, with System qty + blank Counted/Notes columns and a Counted-by/Date line), not the heavier Print Package/Print Hub machinery. **Why:** a cycle-count tally is a write-and-return form, a different artifact from a formal traveler/document; lightweight isolated print avoids fighting the dark-theme app CSS.

### D-MROLE-01 — Multi-role via a roles[] supplement to the primary role *(decided; implementation pending)*
A user may hold multiple roles: `profiles.role` stays the **primary**; `profiles.roles text[]` holds additional roles; effective set = `role ∪ roles`. A `user_has_role(uid, VARIADIC roles)` SQL helper (`role = ANY OR roles &&`) backs the RPCs/RLS; a frontend `hasRole(profile, …)` + a tab-access **union** back the UI. **Foundational-but-scoped:** applied in Armory (tab union + write gates), the inventory RPCs, and the sales-dashboard/route guards; peripheral role checks keep reading the primary `role` and migrate opportunistically. **Why:** Sawyer needs Customer Service + Purchaser; a `user_roles` join table is overkill at this shop size; `roles` defaults `'{}'` so every existing single-role user is unaffected. Implementation per `MultiRole_Purchaser_Implementation_Plan.md` — not yet shipped.

### D-PURCH-01 — Purchaser role matrix *(decided; implementation pending)*
Purchaser **views** Finished Goods + Raw Materials and **writes** inventory adjustments (submit only — not an approver), replenishment rules, and reconciliation (resolve + link); read-only on master data, Receiving, and Finished Goods; no Customers/Users. Receiving gets its **own** `canReceive` gate (admin/compliance/finishing) split out from `canWriteMasterData` (admin/compliance) — otherwise repurposing the shared `canWrite` would silently strip **finishing's** ability to log receipts. The reconciliation link RPC and the adjustment-submit RPC are extended to `purchaser`; the approve RPCs are not. Implementation pending.

---

## 2026-06-16 — End-date & unschedule cascade completeness

### D-S55-CASC01 — End-date & unschedule cascades must walk the full cross-week machine queue (2026-06-16)
**Problem:** Adjust End Date on J-000052 (push end out ~19 days) failed with
`jobs_no_machine_overlap` despite the preview showing the one visible downstream
job shifting cleanly. 
**Root cause:** `handleEndDateSave`, the change-request apply path, the end-date
modal preview, and both unschedule cascade sites computed from the visible-week
slice `scheduledJobs`. A downstream job on the same machine in a later week was
never shifted, so the deferred exclusion constraint failed at commit. Same defect
class as D-S75 (modal queue was week-sliced).
**Fix:** All five cascade sites now use `allScheduledJobs` (full future list,
already loaded on every fetch via `loadAllScheduledJobs`). No RPC/schema change —
`change_end_with_cascade` defers correctly; the input was incomplete. Corrected the
stale "used only in list view" comment.
**Files:** `src/pages/Schedule.jsx`.

---

## 2026-06-16 — Schedule grid zoom

### D-SCHED-ZOOM01 — Variable grid window (Week / 2-Week / 4-Week zoom) (2026-06-16)
**What:** Added a timeline zoom control to the Schedule grid. Replaced the hardcoded
7-day window with a `windowDays` state (7/14/28). `getWeekDates`, the utilization
denominator, view-bound/range-label `weekDates[6]` references, and the jump-to-job
offset all generalize to `windowDays`. Data fetch already bounded by weekStart/weekEnd
(derived from weekDates) so it widens automatically; refetch dep extended to include
`windowDays`. Body wrapper uses `min-w-max` at >7 days so the existing min-w-[150px]
columns scroll horizontally with header/body scroll-sync intact.
**Behavior:** Changing zoom resets weekOffset to 0 (re-anchors to today); prev/next
pages by one full window. Zoom is session-only (resets to Week on reload).
**Not affected:** cascade/overlap logic (time-based), RPCs, schema, zoomed-day view.
**Files:** `src/pages/Schedule.jsx`.

---

## 2026-06-16 — Command View header de-clutter

### D-SCHED-DECLUT01 — Command View header de-cluttered (2026-06-16)
**What:** Removed three items from the Schedule grid header toolbar to recover
horizontal space: (1) the "Command View"/"Day View" title block and the
"(N scheduled this week)" count; (2) the Location/Brand grouping toggle — grouping
is now fixed to the `groupingMode` default ('location'), state and downstream render
logic unchanged; (3) the "Schedule Maintenance" text label — the button is now
icon-only (Settings icon, tooltip retained) since it is the sole entry point to
CreateMaintenanceModal.
**Files:** `src/pages/Schedule.jsx`. No schema/RPC change.

---

## 2026-06-16 — Production Dashboard customer-order dropdown

### D-PRODDASH-CO01 — Customer-order dropdown on Today's Production rows (2026-06-16)
**What:** Each active-job row in the Production Dashboard's Today's Production list is
now expandable (chevron toggle) to show the customer-order allocations for that job's
work order: Customer, CO#, Line, Qty Allocated, Due. Data via the existing
fetchCOAllocationsForTraveler helper, lazy-loaded on first expand (no preload across
the ~16 running rows). make_to_stock jobs show "Stock order — no customer allocation";
jobs with no active allocations (incl. maintenance/DTU) show "No customer order linked."
Added work_order:(id, wo_number, order_type) to the active-jobs select to support this.
**Files:** `src/pages/dashboards/ProductionDisplay.jsx`. No schema/RPC change.

---

## 2026-06-16 — Nested Assembly (Batch A: schema + BOM explosion)

### D-NEST-01 — Assembly hierarchy inside a work order via self-FK (2026-06-16)
**What:** Added `work_order_assemblies.parent_work_order_assembly_id` (nullable self-FK → work_order_assemblies.id). NULL = top assembly (every existing/single-level WO); non-null = sub-assembly whose output feeds the referenced parent woa. Partial index on the column (WHERE parent IS NOT NULL) for child lookups.
**Why:** A WO must hold a tree of assemblies to build an assembly-within-an-assembly (SK2600-2SW → SK26C2W2 → SK26C2W1). Fully backward-compatible — all current rows have parent = NULL and behave exactly as before. Gated downstream behind FEATURES.NESTED_ASSEMBLY.
**Files:** `Docs/migrations/2026-06-16_nested_assembly_batch_a.sql`.

### D-NEST-02 — Sub-assembly check-in: extend the existing primitive (Option A) (2026-06-16)
**What:** `assembly_component_checkins` now accepts EITHER a component job OR a sub-assembly as its source: added `source_work_order_assembly_id` (nullable FK → work_order_assemblies), made `job_id` nullable, and added an XOR CHECK (`(job_id IS NOT NULL) <> (source_work_order_assembly_id IS NOT NULL)`) so exactly one source is set. A component job clears compliance and checks in via job_id (unchanged); a completed sub-assembly woa checks into its parent via source_work_order_assembly_id (Batch C wires the trigger in handleCompleteAssembly).
**Why (rejected Option B):** A synthetic phantom job per sub-assembly would pollute the jobs table with non-manufactured rows and complicate scheduling, traveler, and KPI queries. Extending the check-in primitive keeps sub-assemblies out of the jobs table. All existing rows (job_id set, source NULL) satisfy the new CHECK — no data migration.
**Files:** `Docs/migrations/2026-06-16_nested_assembly_batch_a.sql`.

### D-NEST-03 — explode_bom() recursive RPC for full-depth BOM (2026-06-16)
**What:** Added `public.explode_bom(p_part_id uuid, p_top_qty int)` — SECURITY DEFINER, STABLE, recursive CTE returning one row per node: path (uuid[]), depth, parent_part_id, component_id, part_number, description, part_type, sort_order, bom_quantity, cumulative_quantity (= product of bom quantities down the path × top qty), is_cycle. Cycle guard: a node whose component_id already appears in its own path is flagged is_cycle=true and not descended into; hard depth cap of 20. Granted EXECUTE to authenticated.
**Why RPC not PostgREST:** Per the standing 2-level nesting limit, an embedded `.select()` cannot fetch an arbitrary-depth BOM. The recursive CTE is the only reliable server-side explosion. A part recurring across different branches (e.g. the 17-4 pin in both the top BOM and the sub-assembly BOM) is NOT a cycle — it returns as distinct path rows; consumers must key on `path`, not part_id.
**Files:** `Docs/migrations/2026-06-16_nested_assembly_batch_a.sql`.

### D-NEST-04 — Convention: finished goods are never nested; nested tops are 'assembly' (2026-06-16)
**What:** Confirmed the part_type convention for nesting. Finished goods (e.g. SK212-12) come off the machines complete and route straight to the customer or via outsourcing — they are never assembled and never the top of a nested tree. The top of any nested assembly tree is always an `assembly`-typed part. The finished_good skip in Assembly.jsx (`if (woa.assembly?.part_type === 'finished_good') continue`) and the finished_good → pending_tco routing in ComplianceReview.jsx are therefore CORRECT and left untouched.
**Quantity propagation:** explode_bom multiplies bom_quantity through every level so qty>1 components cascade correctly. There are zero qty>1 BOM rows in the system today, so making explosion quantity-correct now has zero blast radius on current data and forecloses a latent error when qty>1 BOMs are added. This also closes the latent 1:1 bug in addJobFromBOM, to be wired in Batch B.

### D-NEST-05 — Create WO nested BOM tree + selection, no submit yet (Batch B1) (2026-06-16)
**What:** Behind FEATURES.NESTED_ASSEMBLY, Create WO loads an assembly's full BOM via explode_bom(part, 1) and renders it as an expandable tree (NestedBomTree): assembly/finished_good nodes are collapsible sub-assembly groups, manufactured leaves are job toggles, purchased leaves are display-only, cycle nodes are flagged and not expanded. Per-node quantity = node.cumulative_quantity (top=1) × (orderQty + stock), computed client-side so changing qty never re-hits the RPC. Selection lives in new index-keyed state (nestedTreeByIndex / nestedSelectedByIndex), separate from the flat selectedAssemblies[i].jobs.
**Submit:** Intentionally NOT wired in B1 — handleProductionSubmit throws a clear "lands in B2" error for any assembly row when the flag is on, so no half-formed nested structure can be written. Finished-good / manufactured rows submit normally; flag-off is byte-for-byte unchanged.
**Why client-side qty:** explode_bom is called once per selected assembly with top qty 1; multiplying by order+stock in the component avoids an RPC per keystroke.
**Known pre-existing (not nesting):** coLinesByAssembly and the new nested state are keyed by selectedAssemblies index; addAssembly (prepend) and removeAssembly (filter) shift indices and can misalign these maps for multi-row WOs. Out of scope here; the single-row demand-driven default is unaffected. Flagged for a future fix.
**Files:** src/config.js, src/lib/nestedAssembly.js (new), src/components/NestedBomTree.jsx (new), src/components/CreateWorkOrderModal.jsx.

### D-NEST-06 — Create WO recursive submit for nested assemblies (Batch B2) (2026-06-16)
**What:** Removed the B1 submit block. On submit, Create WO now walks the explode_bom tree (submitNestedTree in lib/nestedAssembly.js): the existing code still creates the TOP woa (with its Assembly Route edits + CO allocations); below it the helper creates one woa per sub-assembly node with parent_work_order_assembly_id pointing at its enclosing woa (depth-1 → top woa), and one job per SELECTED manufactured leaf with work_order_assembly_id = the nearest enclosing woa. Quantities multiply through every level: node qty = explode_bom unit qty (top=1) × (top order + stock). Sub-woa and nested-job routing copy straight from part_routing_steps; nested jobs also pull current part_documents forward. CO allocations remain at the top WO.
**Job numbering:** threaded through the helper (startJobNum in / nextJobNum out) so the J-###### sequence stays contiguous across flat and nested rows in one submit.
**Empty-WO check + button gate:** both the submit-time check and the component-level totalJobs (which gates the Create button and the "N jobs will be created" text) now count nested selections, so a pure-nested WO is no longer treated as empty.
**Quantity fix (#4):** the latent addJobFromBOM 1:1 bug is moot on the nested path — nested job qty comes from explode_bom's multiplied cumulative qty, not the flat adder.
**Files:** src/lib/nestedAssembly.js, src/components/CreateWorkOrderModal.jsx.

### D-NEST-07 — Sub-assembly check-in on completion + scoped job flip (Batch C1) (2026-06-16)
**What:** In Assembly.jsx handleCompleteAssembly, a completed sub-assembly (a woa with parent_work_order_assembly_id set) with no outstanding routing steps now goes to status 'complete' (consumed by parent) instead of 'pending_tco', and inserts an assembly_component_checkins row into its parent (source_work_order_assembly_id = the sub-assembly woa, job_id NULL, quantity_received = good qty) — the Option A primitive from Batch A. Top-level assemblies (no parent) still go to pending_tco for TCO.
**Scoped job flip:** the post-completion job flip to pending_tco is now scoped to the completing woa's own jobs (.eq('work_order_assembly_id', completeItem.id)) instead of the whole work order, so completing a sub-assembly no longer prematurely flips the parent woa's component jobs. No change for single-assembly WOs (one woa owns all jobs).
**Load:** added parent_work_order_assembly_id to the work_order_assemblies select.
**Deferred to C2:** parent-blocked-until-subs-complete readiness, computeSupplyQty over woa-backed components, and the blocked-card UI. **Deferred to Batch D:** the check-in for a sub-assembly that itself has external routing steps (fires on outbound return in OutsourcedJobs, not at completion).
**Files:** src/components/Assembly.jsx.

### D-NEST-08 — Parent readiness over sub-assemblies + scoped start (Batch C2) (2026-06-16)
**What:** Assembly.jsx now treats a parent woa's child sub-assemblies as inputs, not just its component jobs. A parent is assemblable only when all its component jobs are ready AND every child sub-assembly (work_order_assemblies where parent_work_order_assembly_id = the parent) is 'complete'. When jobs are ready but a child sub-assembly isn't, the parent surfaces in the queue flagged blocked — amber border, "Waiting on sub-assembly: X" line, and a Blocked badge in place of Start. computeSupplyQty now also folds in woa-backed components: a child's good_quantity is its supply (an incomplete child caps the parent at 0). Sub-only parents (no direct jobs) are no longer skipped.
**Scoped start:** handleStartAssembly's job flip to in_assembly is scoped to the starting woa's own jobs (work_order_assembly_id), matching the C1 completion fix — starting a sub-assembly no longer drags the parent woa's jobs into in_assembly. No change for single-assembly WOs.
**Files:** src/components/Assembly.jsx.

### D-NEST-09 — Assembly KPI count aligned with nested readiness (2026-06-16)
**What:** The Assembly tile count in Mainframe.jsx computed readiness independently of Assembly.jsx and required each counted woa to have ≥1 direct component job (woaJobs.length > 0), so a sub-only parent (whose only manufactured input is a sub-assembly) was skipped while the Assembly panel correctly showed it — the tile undercounted. Fixed: the KPI loop now mirrors Assembly.jsx (C2) — child sub-assemblies count as inputs, sub-only parents are counted, and parent_work_order_assembly_id was added to the KPI's work_order_assemblies fetch. The tile now matches the panel's queue + in-progress set (blocked parents included, completed sub-assemblies excluded).
**Files:** src/pages/Mainframe.jsx.

### D-NEST-10 — Order Lookup shows sub-assemblies nested under their parent (Batch D1) (2026-06-16)
**What:** The WO detail in Mainframe's Order Lookup previously flat-mapped work_order_assemblies, so a nested WO rendered the parent and its sub-assembly as unrelated sibling cards. Now the woa list is ordered parents-first, each followed by its children (depth-first); sub-assembly cards are indented with a purple left rule and the header carries a "Sub-assembly of <parent part #>" badge. Added parent_work_order_assembly_id to the WO-detail work_order_assemblies fetch.
**Scope:** display only — card content, routing, and job rendering unchanged. Single-level WOs (no parent links) render exactly as before.
**Files:** src/pages/Mainframe.jsx.

### D-NEST-11 — Traveler shows assembly genealogy (Batch D2) (2026-06-16)
**What:** The Job Traveler now renders an "Assembly Genealogy" section for component jobs that feed an assembly: the chain from the part's immediate (sub-)assembly up to the finished assembly, each with its role (Sub-assembly / Finished assembly) and ALN. Added fetchAssemblyChainForTraveler(supabase, jobId) to lib/traveler.js (walks the job's woa up its parent chain) and an assemblyChain field on travelerData; the section renders only when a chain is present. Wired into the four shared traveler surfaces (Kiosk, Finishing, ComplianceReview, Mainframe Order Lookup) via the existing fullJob pattern. Non-assembly component travelers are unchanged (empty chain → no section).
**Deferred:** PrintPackageModal uses its own trimmed traveler builder (no CO-section table either); adding genealogy there is a separate follow-up.
**Files:** src/lib/traveler.js, src/pages/Mainframe.jsx, src/pages/Finishing.jsx, src/pages/Kiosk.jsx, src/components/ComplianceReview.jsx.

### D-NEST-12 — Sub-assembly with external routing checks into parent on return (Batch D3) (2026-06-16)
**What:** A sub-assembly that itself has external routing (plating/HT after assembly) is left ready_for_outsource by handleCompleteAssembly — C1's check-in deliberately does not fire while external work is outstanding. When its last external send returns and ALL its routing steps are complete, OutsourcedJobs now mirrors C1: if the WOA has a parent, it sets the WOA to 'complete' (consumed) instead of pending_tco and inserts the parent check-in (work_order_assembly_id=parent, source_work_order_assembly_id=sub, job_id=null, quantity_received=woa.good_quantity, fallback quantityReturned). Top-level assemblies still go to pending_tco. Only the assembly-path return block (keyed on allStepsComplete) is affected; the two finishing/job-path blocks (allExternalComplete) are unchanged.
**Files:** src/components/OutsourcedJobs.jsx.

### D-NEST-CLOSE — Nested Assembly feature complete (2026-06-16)
**Status:** Batches A–D shipped and verified on TEST behind FEATURES.NESTED_ASSEMBLY (exercised with ASSEMBLY_MODULE=true). Decisions D-NEST-01 through D-NEST-12. Implementation plan renamed to Nested_Assembly_Implementation_Plan_CLOSED.md. Batch structure: A (schema + explode_bom), B1/B2 (Create-WO recursive explosion + submit), C1/C2 (assembly-side consumption + parent readiness) + D-NEST-09 KPI alignment, D1/D2/D3 (Order Lookup nesting, traveler genealogy, sub-assembly external-return check-in). Convention reaffirmed: finished goods are never nested and never the top of a nested tree — the finished_good skip in Assembly.jsx and finished_good→pending_tco routing are correct and untouched. Deferred (tracked, non-blocking): PrintPackageModal genealogy (it has its own trimmed traveler builder with no CO-section table either).

### D-MROLE-02 — Multi-role shipped (2026-06-17)
`profiles.roles text[]` (default `'{}'`) added; `user_has_role(uid, VARIADIC roles)` SECURITY DEFINER helper live. The `profiles.role` CHECK constraint was extended to include `'purchaser'` so the role is valid as a *primary* too (needed for purchaser-only users and the verification test user); `roles[]` itself is intentionally left unconstrained (small shop; avoids a second enum to maintain). Frontend: `userRoles()`/`hasRole()`/`canWriteMasterData()`/`canReceive()` in `lib/roles.js`; Armory tab visibility is now a **union** across the effective role set; `canViewSalesDashboard` and Armory's capability gates (`canLink`, `canEditRules`, `isApprover`, the self-approve exemption, admin lot-doc delete) route through `hasRole`. `App.jsx` `canAccessArmory` is multi-role aware (+purchaser). The `manage-users` edge function persists `roles` on invite / invite_no_email / update_profile. Peripheral guards (Finishing, Compliance, Bridge, Customer Orders, Mainframe) still read the primary `role` — scoped; migrate opportunistically. Supersedes the "pending" status of D-MROLE-01.

### D-PURCH-02 — Purchaser shipped + scope notes (2026-06-17)
Purchaser matrix per D-PURCH-01 implemented. UsersTab gained an "Additional Roles" multi-select (excludes the primary; the primary-role picker prunes the chosen role from the additional set) backed by the edge-function `roles` change. Implementation clarifications: (1) the Receiving tab's only write control is the **Log Receipt** button — the receiving table is read-only display and cert upload lives inside that modal — so `canReceive` wraps just that button. (2) The Inventory-tab rack-reassign control was left **ungated** (pre-existing behavior; President/Viewer can already use it today). Out of scope for this rollout; purchaser inherits it under "Inventory = view." Flagged for opportunistic cleanup. The adjustment-submit and reconciliation-link RPCs now admit `purchaser` via `user_has_role`; the approve RPCs do not. Supersedes the "pending" status of D-PURCH-01.

### D-RLS-MAT01 — Material master writable by compliance, not just admin (2026-06-16)
**Problem:** Compliance (Roger/Tom) hit "new row violates row-level security policy for
table materials" when adding a material. The app grants compliance the material_master
tab with write access (Armory TAB_ACCESS_BY_ROLE), but the S7 materials RLS policies
("Admin insert/update materials") restricted writes to role = 'admin' only — a UI/RLS
mismatch.
**Fix:** Replaced the admin-only INSERT and UPDATE policies on public.materials with
"Material master insert/update (admin, compliance)" allowing role IN ('admin','compliance')
via the standard profiles/auth.uid() EXISTS pattern. SELECT unchanged (all authenticated);
hard DELETE stays admin-only (compliance deactivates via is_active, an UPDATE now covered).
**Applied:** TEST → verified compliance insert → PROD. No app/schema change.
**Note:** parts and material_types remain open to any authenticated user — looser than
ideal, flagged for a future RLS-consistency pass, out of scope here.

### D-RACK-LOGOUT01 — Rack kiosk inactivity auto-logout (2026-06-17)
**Problem:** MaterialKiosk had only a manual Log out button (no idle timeout, unlike the
machine kiosk), so the first operator of the day stayed authenticated and every
subsequent material check-out (loaded_by/staged_by) was stamped to them.
**Fix:** Added inactivity auto-logout (3-min window) mirroring Kiosk.jsx — activity
listeners reset a lastActivity clock; an interval signs out and returns to the PIN
screen after the window elapses. lastActivity reset on login.
**Files:** src/pages/MaterialKiosk.jsx.

### D-WOLOOKUP-DOCDEL01 — Delete documents from WO Lookup (admin/compliance) (2026-06-17)
**What:** Added a per-document delete (trash) button to the WO Lookup modal document
list, gated to canManageJobDocs (admin, compliance). Deletes the job_documents row then
removes the storage object (deleteDocument, best-effort) and updates the cache. Extracted
a shared renderJobDocRow helper used by both the assembly-jobs and fallback-jobs views.
Paired RLS: "Job docs delete (admin, compliance)" DELETE policy on job_documents.
**Files:** src/pages/Mainframe.jsx (+ RLS migration).

### D-CLOSEDWO-SEARCH01 — Closed work order search in Order Lookup (2026-06-22)
Added a server-side "Closed" mode to the Work Orders tab of the Order Lookup so
admin/compliance can retrieve TCO'd / cancelled / closed WOs on demand (FAA/AS9100
records retrieval), replacing ad-hoc SQL. New RPC search_closed_work_orders(p_term,
p_limit=50), SECURITY DEFINER, matches wo_number, customer, job_number, component
part_number, and assembly part_number (ILIKE) for status IN
('complete','cancelled','closed'), ordered by COALESCE(closed_at, created_at) desc;
backed by pg_trgm GIN indexes + FK indexes (migration
2026-06-22_closed_wo_search_batchA.sql). Mainframe.jsx hydrates matched WO ids through
the existing embedded select (extracted to WO_LOOKUP_SELECT) and hydration helper
(hydrateWOExtras), so the existing drill-down, document viewer, and Job Traveler render
unchanged. Closed mode is search-driven (no results until a term is entered), bounded to
top 50, gated to admin/compliance in the UI (RPC itself is authenticated, ids-only).
Decisions baked in: included 'closed' status so cancelled-maintenance WOs are retrievable;
included assembly part numbers for parity with active search. Active lookup path
unchanged. Batch C (optional date filter, test script, spec bump) remains.

### D-CLOSEDWO-SEARCH02 — Closed WO search date window + Batch C closeout (2026-06-22)
Layered an optional date window onto search_closed_work_orders (new 3rd arg p_since
timestamptz default null; filters COALESCE(closed_at, created_at) >= p_since). Closed mode
UI gains a "Last 12 months" (default) / "All time" selector; default bounds history without
extra typing, "All time" passes p_since=null. Backward compatible — the 2-arg-style call was
replaced everywhere it is used. Migration: 2026-06-22_closed_wo_search_datewindow.sql.
Batch C test script intentionally skipped per owner (manual TEST verification sufficient:
J-000058 retrievable under both windows; future-dated window returns 0). Closed WO Search
arc complete (Batch A primitive, Batch B UI, Batch C date window); spec bumped to v4.1;
plan renamed Closed_WO_Search_Implementation_Plan_1_CLOSED.md.

### D-DEMAND-ENTERED01 — Demand tab "Entered" shows Invalid Date (2026-06-22)
**Problem (SKY82):** The Customer Orders → Demand tab "Entered" column rendered "Invalid Date" on every line. lib/customerOrders.js maps entry_date = customer_order_lines.created_at (a timestamptz), but the Demand render passed it through formatDate(), which splits on "-" expecting a YYYY-MM-DD DATE and produced NaN on the time-bearing day token.
**Fix:** Render entry_date with `new Date(line.entry_date).toLocaleDateString()`, mirroring the Orders tab's created_at rendering. formatDate() left unchanged (still correct/local-noon for the DATE columns due_date and earliest_due). No lib or schema change.
**Files:** src/pages/CustomerOrders.jsx.

### D-RLS-DOWNTIME01 — Kiosk can't end downtimes; open UPDATE on machine_downtime_logs (2026-06-22)
**Problem (SKY79):** Machinists could fill in a downtime's end time in the kiosk but submit did nothing. machine_downtime_logs had INSERT/SELECT/DELETE open to authenticated (true) but UPDATE gated by "logged_by = auth.uid()". The machine kiosk runs under a single shared auth session yet stamps logged_by with the PIN operator's profile id (Kiosk.jsx: logged_by: operator.id), so the row's logged_by never equals the session auth.uid() — the UPDATE matched zero rows with no error (silent RLS no-op).
**Fix:** Dropped "Users can update their own downtime logs"; added "machine_downtime_logs_update_authenticated" (UPDATE, authenticated, USING true, WITH CHECK true), matching this table's INSERT/SELECT/DELETE posture and jobs.UPDATE. No new exposure (table is already operator-shared). Admin ALL policy left as-is.
**Applied:** TEST → verified end-downtime in kiosk → PROD. No app/schema change.

### D-PARTS-HARDDEL01 — Hard-delete for unreferenced parts (SKY88) (2026-06-22)
**Problem (SKY88):** The Armory parts trash was a soft delete (is_active=false). On an already-inactive part (e.g. "Pending Master Data" placeholders) it set false->false — UPDATE succeeded with no error, fetchData ran, and the Inactive filter still matched the row, so "nothing happened." No way to actually remove a part once deactivated. Not RLS/permission (parts UPDATE/DELETE open to authenticated; confirm dialog fired; a privileged UPDATE proved table mechanics).
**Fix:** Brought parts to parity with the materials master. The single trash is split into (1) a Deactivate/Activate toggle (handleTogglePartActive, soft) and (2) a hard Delete gated by a blocking-reference count, opening a confirmation modal. Blocking refs (deactivate-only, AS9100 traceability): jobs.part_id/component_id, customer_order_lines.part_id, work_order_assemblies.assembly_id, assembly_bom.component_id. partRefCounts (computed in fetchData) counts only those. Hard delete calls RPC delete_part(p_part_id) (SECURITY DEFINER, search_path=public): re-checks authz (admin/compliance via role+roles) and the blocking set server-side, then deletes owned config (part_routing_steps, part_machine_durations, part_document_requirements, part_documents, the part's own assembly_bom rows) and the part atomically. Old handleDeletePart removed.
**Files:** src/pages/Armory.jsx; migration 2026-06-22_delete_part_rpc.sql.
**Caveat:** part_documents S3 objects are not cleaned (DB rows only) — acceptable for placeholder parts; flagged if bulk part purging becomes common.

### D-WOLOOKUP-ROLLUP01 — Build Summary rollup in WO lookup (SKY87) (2026-06-22)
**What:** Added a "Build Summary" panel at the top of each expanded WO in the Order Lookup (Work Orders tab), above CO Fulfillment. Groups top-level products (work_order_assemblies, parents-first) and, beneath each, the component parts (jobs grouped by component_id) with Ordered (sum job.quantity) and Built (sum getEffectiveQty(job).qty — the app's single source of truth for produced-through-finishing). Assembly-level built uses computeAvailableQty(woa) (0 until Jody completes; foundation for when ASSEMBLY_MODULE flips). WOs without assemblies render a single component table; jobs not linked to a WOA fall under "Other components". A '*' on Built marks a machinist count still pending compliance; a footnote notes assembly counts populate once the Assembly module is enabled.
**Files:** src/pages/Mainframe.jsx. No schema/RLS change (uses existing WO_LOOKUP_SELECT data).

### D-WOLOOKUP-ROLLUP02 — Collapsible product sections in WO lookup (SKY87) (2026-06-22)
**What:** Each product (work_order_assembly) section in the Order Lookup WO detail is now collapsible — a chevron on the assembly header toggles collapsedProducts (Set of woa.id), hiding that product's assembly routing + jobs. Default expanded (no behavior change); collapse on demand to tidy large multi-product WOs. Assembly-path only (the no-WOA fallback list is unaffected).
**Files:** src/pages/Mainframe.jsx.

### D-WOLOOKUP-ROLLUP03 — Collapsible per-part job groups in WO lookup (SKY87) (2026-06-22)
**What:** Within each product (and the no-product fallback list), the WO-detail jobs are now grouped by component part — each part a collapsible row (chevron + part number + description + job count) holding all of that part's jobs together, instead of jobs interleaved by part. Added collapsedParts (Set of `${scopeKey}:${componentId}`; scopeKey = woa.id in the assembly path, wo.id in the fallback) and a groupJobsByComponent(jobList, scopeKey) helper (first-seen order). The job card render is unchanged — the group just wraps the existing job map in both paths. Default expanded.
**Files:** src/pages/Mainframe.jsx.

### D-JOBLINK-01 — Co-production job linking, Phase 1 primitive (SKY89) (2026-06-22)
**Context:** Scheduler needs duplicate same-component jobs across different assembly WOs to run as one batch under one lot (J-000038 cup on WO-2605-0025/SK40S5-10S + AIR TRACTOR alloc; J-000067 cup on WO-2606-0018/SK4002-10S + GIZA alloc + a manufacturing_complete sibling SK4C10S). Collapse/merge was rejected — collapsing either WO would strand the other product's sibling job + customer allocation. Chosen model: LINK (co-production), each job keeps its WO/WOA/qty/allocation.
**What:** Added jobs.combined_batch_id (uuid, partial index). RPC link_jobs(uuid[]) (SECURITY DEFINER, scheduler/admin) validates >=2 jobs, same component_id, same assigned_machine_id, pre-start only (status in pending_compliance/ready/assigned, no production_lot_number, no job_materials, not maintenance, not already linked) and stamps a shared combined_batch_id; unlink_jobs(uuid) clears it while still pre-start.
**Next:** Phase A — link/unlink UI + visual grouping (Schedule job panel, WO Lookup). Phase B — kiosk co-run (one production + material lot, combined run, good-piece distribution) which is what actually enforces the single lot.
**Files:** migration 2026-06-22_job_link.sql.

### D-JOBLINK-02 — Co-production link UI, Phase A (SKY89) (2026-06-22)
**What:** Added a "Combine" section to the Schedule selected-job panel. For a pre-start job (pending_compliance/ready/assigned, no production lot) it lists eligible partners — same component_id, same assigned_machine_id, pre-start, unlinked — as checkboxes and links them + the job via link_jobs. For an already-linked job it shows the batch members + combined quantity and an Unlink (unlink_jobs) control. combined_batch_id flows through the existing select('*'); reload via fetchData; Layers used as the batch icon. Partner/member pool is the loaded scheduledJobs (current window) — a member scheduled outside the window won't appear; acceptable for the panel (Phase B computes from the DB).
**Files:** src/pages/Schedule.jsx. Requires D-JOBLINK-01 migration + RPCs deployed first.
**Next:** A.2 — link badge on schedule job blocks. Phase B — kiosk co-run (one production + material lot, combined run, good-piece distribution).

### D-JOBLINK-03 — Link badge on schedule blocks (SKY89 A.2) (2026-06-22)
**What:** JobBlockContent (shared schedule block renderer) shows a Layers icon on Line 1 when job.combined_batch_id is set, so linked co-production jobs are visible at a glance across all schedule views.
**Files:** src/pages/Schedule.jsx.

### D-JOBLINK-04 — Kiosk co-production run (SKY89 B2) (2026-06-22)
**What:** New src/lib/coProduction.js (batchPrimaries / hiddenBatchMemberIds / batchCombinedQty / propagateBatchStart). Kiosk: the machine queue collapses a combined batch to its primary (earliest WO due date, then job_number) and hides non-primary members so they can't be started separately (queue render + handleJobSelect out-of-order check); the active primary shows a "Combined batch · run N total" banner; and on production start (handleConfirmMaterials + the material-override path) the primary's production lot + material lot are propagated onto the other members, which are set in_progress.
**Deploy:** TEST ONLY until B3. Members go in_progress on start but nothing completes them until B3 (completion distribution) lands — running a batch in PROD before B3 would strand members in_progress.
**Files:** src/lib/coProduction.js (new), src/pages/Kiosk.jsx.
**Next:** B3 — single good/bad entry uses the combined target, calls distribute_batch_completion (earliest-due split, validated), then advances all members through routing together.

### D-JOBLINK-05 — Kiosk co-production completion + lockstep advance (SKY89 B3) (2026-06-22)
**What:** Made all three job-finalization points batch-aware. (1) Kiosk Complete (Kiosk.jsx handleCompleteJob) and (2) finishing pickup-queue Complete (Finishing.jsx handlePickupComplete) now call distribute_batch_completion(combined good count) to split good pieces across members by earliest WO due date (surplus + scrap to the earliest-due primary), then advance every member to the primary's resolved status and run per-member shortfall. (3) Compliance approval (ComplianceReview.jsx handleApproveBatch) advances batch members in lockstep when the primary leaves manufacturing_complete, since a batch's finishing sends all live on the primary and members never hit that path themselves. Kiosk completion modal target (Required Pieces, projected/shortfall) shows the combined batch quantity.
**Why:** B2 leaves members in_progress sharing the primary's lot; B3 is what completes and advances them. Without B3 a batch's members strand. The primary carries the whole physical finishing batch under one lot; member good_pieces are credited per-allocation by the distribution RPC.
**Assumptions/limits:** Linked members are the same component (enforced by link_jobs), so they share routing/part_type and the primary's resolved nextStatus applies to all. distribute_batch_completion is deterministic, so running it from either completion path yields the same split.
**Deploy:** TEST with B2 → full cycle (link → kiosk start → kiosk Complete → compliance approve, confirm member good_pieces split + lockstep advance) → PROD.
**Files:** src/pages/Kiosk.jsx, src/pages/Finishing.jsx, components/ComplianceReview.jsx.

### D-JOBLINK-06 — Schedule merge band for co-production batches (SKY89 B2.5) (2026-06-22)
**What:** Contiguous combined-batch members on a machine now render as ONE band on the schedule instead of separate blocks. New machineBatchMergePlan(machineJobs) in src/lib/coProduction.js decides per machine which batches are contiguous (each next start <= running span end, 60s tolerance); the band is carried by the earliest-scheduled member (anchors left, end extended to the latest member end via a render-only _mergeSpanEnd), the other members are hidden. Applied in Schedule.jsx getJobsForMachineDay (drives both the week and zoomed maps); getJobBlockStyle / getJobBlockStyleZoomed honor _mergeSpanEnd; JobBlockContent shows "Qty: <combined> · <n> jobs" on the band (the A.2 Layers badge still marks it).
**Why:** B2/B3 already run linked members as one batch under one lot; two side-by-side blocks (option-a request) misrepresented one run as two and over-reserved the machine. Chosen option (a): merge only when contiguous; non-contiguous linked batches fall back to separate badged blocks.
**Limits:** Render-only — the carrier's real scheduled_start/scheduled_end are unchanged, so click/drag/resize/detail-panel act on the carrier alone. Dragging/resizing a member of a linked batch is not batch-aware yet (members don't move together); unlink first to reschedule. Span reserves the existing contiguous slots (conservative) until cycle-time data compresses it later.
**Files:** src/lib/coProduction.js, src/pages/Schedule.jsx.

### D-JOBLINK-07 — Co-production visibility on both jobs (SKY89 Option A) (2026-06-22)
**What:** Linked batch members are now visible everywhere, not just the carrier. Kiosk: members are no longer hidden from the machine queue (shown with a "Linked" badge, marked non-"Next"); tapping a member routes selection to the carrier (handleJobSelect via batchPrimaries) so the batch still starts as one run under one lot; the Active Job panel lists every linked job. WO Lookup (Mainframe): added combined_batch_id to the job select and a batchFinishing map (loaded in fetchData) that aggregates the carrier's finishing sends per combined_batch_id; each member's WO row shows a "Combined batch · N jobs · total (carrier J-xxxx)" panel with the batch's finishing send lines and the member's allocated qty.
**Why:** Sends physically live on the carrier (one lot), so a member's WO looked idle mid-run and only the carrier appeared in the kiosk. Option A keeps one physical lot but surfaces the shared batch on both jobs (display-only aggregation); good pieces are still split per member at completion (B3).
**Files:** src/pages/Kiosk.jsx, src/pages/Mainframe.jsx.

### D-JOBLINK-09 — SKY89 (linked jobs) reverted (2026-06-22)
**What:** Reverted all SKY89 co-production/linked-jobs work (D-JOBLINK-01..08) from the frontend (restored Schedule/Kiosk/Mainframe/Finishing/ComplianceReview to the last pre-SKY89 commit, deleted src/lib/coProduction.js) and dropped the DB objects (jobs.combined_batch_id, idx_jobs_combined_batch, link_jobs, unlink_jobs, distribute_batch_completion). SKY87 (D-WOLOOKUP-ROLLUP*) retained.
**Why:** Co-scheduling linked members on one machine collides with the jobs_no_machine_overlap exclusion constraint, and non-atomic kiosk completion duplicated finishing sends on retry. Needs a proper batch-entity design — see Docs/Linked_Jobs_Implementation_Plan.md. To be revisited in a dedicated sprint with the scheduler.
**Files:** src/pages/Schedule.jsx, src/pages/Kiosk.jsx, src/pages/Mainframe.jsx, src/pages/Finishing.jsx, components/ComplianceReview.jsx, src/lib/coProduction.js (deleted).

### D-INV-BARLENGTH01 — Available bars by length in inventory + cycle count (SKY85) (2026-06-23)
**What:** Surfaced bar length (standardized to 4 ft = 48" and 12 ft = 144") as a visible dimension. The Inventory "By Size" roll-up now splits each material+size row's available bars into 4 ft and 12 ft columns (plus an "Other" column shown only when non-48/144 stock exists), with matching footer totals. The on-screen Cycle Count table and the printed Cycle Count Sheet gained a Length column. Shared fmtBarLength helper (Number-coerced; renders 4 ft / 12 ft, else raw inches).
**Why:** James needed to see how many bars of each length are on hand (SKY85). Length already flowed through material_availability.bar_length_inches per receipt; this only surfaces/aggregates it — no schema or query change.
**Scope notes:** Replenishment min-on-hand stays keyed to material+size (length is informational); the Lot view already shows per-receipt rows. Frontend-only, no migration.
**Files:** src/pages/Armory.jsx.

### D-INV-BARLENGTH02 — Cycle count by length: 4 ft / 12 ft columns (SKY85) (2026-06-23)
**What:** Reworked the Cycle Count table and printed Count Sheet from one row per receipt (Length + single Counted) to one row per rack|material|bar_size|lot with separate 4 ft and 12 ft count inputs; an "Other" column appears only when non-48/144 stock exists. Each input stays bound to its own material_receiving_id, so countItems and handleSubmitCount are unchanged. Supersedes the Length/single-Counted layout from D-INV-BARLENGTH01 (the By-Size roll-up from that change is unaffected).
**Why:** Counters needed to enter 4 ft and 12 ft physically on one line per lot rather than as separate rows.
**Edge handling:** Multiple receipts of the same lot+length stack as multiple inputs in the cell (rare). Non-48/144 receipts route to the Other column (length-labeled), keeping them countable.
**Files:** src/pages/Armory.jsx.

### D-INV-BARLENGTH03 — Cycle count: enter new lengths + drop "Other" (SKY85) (2026-06-23)
**What:** The Cycle Count grid now shows a 4 ft and a 12 ft input on every lot row regardless of which length has a receipt. Entering a count on a length with no receipt creates a 0-qty receipt for that lot+length (RPC create_count_discovery_receipt, SECURITY DEFINER, clones material/size/rack/vendor from a reference receipt in the lot) and files the normal adjustment (+N) against it through the existing submit/review flow — nothing goes live until approved. Removed the "Other" length column from grid and printed sheet; 48" => 4 ft, everything else => 12 ft (only 48/144 are valid). New handleSubmitCountWithDiscovery creates discovery receipts then calls submit_inventory_adjustments; button uses totalCountChanges.
**Why:** Shop cuts 12 ft and returns 4 ft, so a lot needs counts at a length it has no receipt for. inventory_adjustment_requests.material_receiving_id is NOT NULL, so the count needs a receipt to target — hence the 0-qty discovery receipt.
**Edge/limits:** Rejected discoveries leave a harmless 0-qty receipt (shows no stock; cleanup later if needed). A 142" receipt (lot 2623) now buckets as 12 ft and should be corrected to 144 in receiving.
**Files:** src/pages/Armory.jsx; migration create_count_discovery_receipt.
**Pinned:** bolt-master "blank" lots (5-digit placeholders) — separate solution still owed.

### D-BLANKS-01 — Blanks inventory Phase 1: category flag + Receive Blanks (2026-06-23)
**What:** Introduced blanks (uncut cold-headed studs, 1 blank = 1 part, Bolt Master only) as a material category reusing the existing material tables. Migration adds `material_receiving.category text not null default 'bar'` (check `('bar','blank')`) + index `idx_material_receiving_category`; all 74 existing rows default to `'bar'`. Frontend: an isolated "Receive Blanks" button + modal on the Armory Receiving tab, separate from the bar "Log Receipt" path (untouched). A blank receipt inserts a `material_receiving` row with `category='blank'`, `material_id=null`, `bar_length_inches=null`, `material_type`=blank type (4000/2000), `bar_size`=dash (1–20), `quantity`=blank count, `price_per_bar`=total ÷ qty (cost per blank), `rack` defaulting to "Blank Rack". Lot # is required + manually entered; PO is optional but present.
**Why:** Bolt-master jobs stamp `material_usage` lots (5-digit placeholders like 50509) with no receiving record, firing `unknown_lot` flags. Real received blank lots are the prerequisite for Phase 2 (deduct consumption from a real lot). Reusing the material tables inherits availability (D-AVAIL-01: `available_bars = received − used + Σadj`, well-defined for null `bar_length_inches`), reconciliation, and the cycle-count screen.
**Decisions:** (1) Lot # required + manual — Phase 2 lot-select must match the physical lot. (2) PO optional but present (`po_number` nullable). (3) Isolated blank modal, not an in-modal toggle — zero regression to the bar path. (4) Blanks excluded from bar Lot/By-Size/replenishment/Est-Value aggregates (Phase 1b).
**Limits/next:** Until Phase 1b, a blank row also shows in the existing By Lot / By Size inventory views (Avail "—"); 1b adds the Bars/Blanks switch, the `loadInventory` category side-lookup, and the `category='bar'` filter plus a dedicated Blanks table. Consumption (Phase 2, bolt-master kiosk) and placeholder-flag cleanup (Phase 3) are out of scope here.
**Files:** src/pages/Armory.jsx; migration Docs/migrations/2026-06-23_blanks_phase1_category.sql.

### D-BLANKS-02 — Blanks inventory Phase 1b: Inventory Bars/Blanks split (2026-06-23)
**What:** Added a Bars/Blanks switch to the Armory Inventory tab. `loadInventory` now attaches `category` to each row via a batched `material_receiving` lookup (the `material_availability` view doesn't carry it). The existing By Lot / By Size bar views, the summary strip, and replenishment `fullTotalsByGroup` are filtered to `category='bar'`, so blanks no longer appear in bar inventory. A new Blanks sub-view renders a slim strip (blank-lot count, blanks available, est. value) and a compact table: Rack · Vendor · Type · Dash · Lot # · Qty Available · Cost/Blank. The By Lot/By Size toggle is hidden in Blanks mode.
**Why:** Completes Phase 1 (visibility): blanks are first-class in inventory with their own view while bar aggregates stay blank-free (scoping decision #4). Cost/Blank reads `price_per_bar` (cost per blank); Qty Available reads `available_bars` (received − used + Σadj), well-defined for null `bar_length_inches` per D-AVAIL-01.
**Scope notes:** Frontend-only, no migration (the `category` column shipped in D-BLANKS-01). Blanks intentionally excluded from replenishment min-on-hand and the Est-Value summary. Consumption (Phase 2, bolt-master kiosk) and placeholder-flag cleanup (Phase 3) remain out of scope.
**Files:** src/pages/Armory.jsx.

### D-BLANKS-03 — Blanks inventory Phase 2: bolt-master consumption (2026-06-23)
**What:** Bolt-master jobs now consume real blank lots. (1) Start (Kiosk.jsx, bolt-master only via existing `isBoltMaster`): the start button opens a dedicated blank-lot picker (on-hand `category='blank'` lots — Lot · Type · Dash · Qty Avail) instead of the bar material modal; the selected lot is stored on `jobs.blank_lot_number` and production starts (PLN minted from the blank lot). No deduction at start; the bar material modal is untouched. (2) Deduction (Finishing.jsx `handleAdvanceStage`, last-stage completion): when James records the verified finishing count, `consume_blank_lot(finishing_send, job, blank_lot, verified_count, operator)` inserts a `material_usage` row against the real blank lot. (3) Migration: `jobs.blank_lot_number`, `material_usage.finishing_send_id` (FK + partial unique index), and the idempotent `consume_blank_lot` RPC.
**Why / key decision (logged at Matt's request):** The deduction is driven by **James's verified finishing count (`finishing_sends.verified_count`), NOT the machinist/kiosk send count** — machinist counts are not trusted as accurate. All bolt-master jobs run through finishing (James handles everything post-machining), so a verified count always exists. This supersedes the earlier option of deducting the kiosk `finishingTotal` at machine-kiosk completion.
**Design notes:** Idempotency is per `finishing_send_id` (a job can have multiple finishing batches, each deducting its own verified count, summing to the job total) via a partial unique index + RPC guard + `unique_violation` catch. Hard block at start: the picker lists only real on-hand blank lots and Start is disabled until one is chosen, so bolt-master jobs can no longer mint unknown-lot placeholders. The deduction is non-blocking (logs `inventory_warning` on failure); the periodic blank cycle count is the drift backstop, and scrapped blanks are intentionally not deducted (verified good count only). Supersedes the legacy `isBoltMaster` material-type-named-'blank' start path (Kiosk.jsx:5263).
**Files:** src/pages/Kiosk.jsx, src/pages/Finishing.jsx; migration Docs/migrations/2026-06-23_blanks_phase2_consumption.sql.

### D-BLANKS-04 — Blanks start: free-lot entry, never block (reverses D-BLANKS-03 hard block) (2026-06-23)
**What:** The bolt-master blank-lot picker (Kiosk.jsx) now lets the operator type any lot number and start, with on-hand blank lots shown as tap-to-fill suggestions. Confirm & Start is enabled whenever a non-empty lot is entered; "no blank lots on hand" is now an informational note, not a block. Mirrors the bar-stock flow (operator enters a lot whether or not it's in inventory).
**Why:** Production must never be stopped because receiving paperwork isn't done. Per Matt: operators must always be able to proceed; the system prompts with what's on hand but allows lots that don't exist yet. Reverses the "hard block" portion of D-BLANKS-03.
**Unmatched lots:** consume_blank_lot finds no category='blank' receipt → inserts material_usage with material_receiving_id null ('consumed_unmatched_lot'), which the existing AFTER-INSERT trigger flags as unknown_lot — same as bars. The Phase 1 link nudge connects the orphaned usage to the receipt when it's later logged. Per-finishing-send idempotency unchanged. Frontend-only, no migration.
**Files:** src/pages/Kiosk.jsx.

### D-BLANKS-05 — Receive Blanks: catalog-driven blank type (2026-06-23)
**What:** The Receive Blanks "Blank Type" dropdown now reads blank material types from the `material_types` catalog (filter: name contains "blank"; list is already active-only) instead of the hardcoded "4000"/"2000" from D-BLANKS-01. The selected type name is stored as `material_receiving.material_type`, so naming is consistent across receiving, Inventory > Blanks, and the kiosk blank-lot picker, and new blank series can be added in the catalog with no code change.
**Why:** Shop catalog names blanks "Blank Studs - N Series"; the hardcoded labels didn't match. Material types carry no bar size (only the materials master does), so blanks still need no master row — this keeps the material_id=null, no-bar-size design from D-BLANKS-01 while sourcing the type name from the catalog. Name-based filter matches the existing kiosk convention (Kiosk.jsx `isBoltMaster`).
**Note:** Any blanks received under the old hardcoded "4000"/"2000" during testing keep those values (cosmetic); re-receive or correct if desired.
**Files:** src/pages/Armory.jsx.

### D-BLANKS-06 — Receive Blanks: default vendor AJ Fasteners (2026-06-23)
**What:** The Receive Blanks Vendor field now defaults to "AJ Fasteners" (via BLANK_EMPTY), still editable free text.
**Why:** AJ Fasteners is currently the only blank vendor; hard-coded as a convenience for now. Revisit (make it a managed list / source from a vendor table) when a second blank vendor is added.
**Files:** src/pages/Armory.jsx.

### D-BLANKS-07 — Blanks Phase 3: cycle count, auto-reconcile, bolt-master kiosk cleanup (2026-06-23)
**What:** (1) Cycle count (Armory.jsx adjustments tab): the 4ft/12ft bar grid is filtered to `category='bar'`; a separate Blanks count table (Rack · Type · Dash · Lot · single Blanks count) lets counters enter blank counts, filed through the existing submit/approval flow (no discovery receipts — blanks always have a real receipt), sharing `countInputs` and the single Submit (totalCountChanges includes blanks). (2) Auto-reconcile (Armory.jsx handleSaveBlank): receiving a blank links any orphaned `material_usage` for that lot (material_receiving_id null) to the new receipt and resolves open `unknown_lot` flags for the lot. (3) Bolt-master kiosk (Kiosk.jsx): the mid-run "Add Material / Add More" buttons are hidden when `isBoltMaster`.
**Why:** Get blank counts into the system (priority before historical cleanup) and let logged-but-unreceived blank lots reconcile automatically once inventory is in. Bars keep their confirm-nudge for linking; blanks auto-link since the receiver is explicitly logging that exact lot.
**Scope/limits:** Frontend-only, no migration. Printed Cycle Count Sheet stays bars-only (blank counts on-screen for now); the "lots in scope" counter reflects bars (it drives the print sheet). Auto-link matches by lot number (a bar/blank lot collision is theoretically possible, same as the bar nudge). Historical placeholder-flag cleanup (51254/50990/51118) remains deferred.
**Files:** src/pages/Armory.jsx, src/pages/Kiosk.jsx.

### D-BLANKS-08 — Receiving buttons: parallel naming "Receive Bars" / "Receive Blanks" (2026-06-23)
**What:** Renamed the bar receiving flow from "Log Receipt" / "Log Material Receipt" to "Receive Bars" (header button, empty-state hint, modal title, modal submit), pairing it with the "Receive Blanks" button. Display text only.
**Files:** src/pages/Armory.jsx.

### D-PLN-MATLOT01 — PLN captures material lot from DB, not stale kiosk state (2026-06-24)
**What:** PLN generation now resolves the job's material lot from job_materials (DB) at generation time via new resolveJobMaterialLot(jobId), on both the material-confirm and material-override paths, instead of reading only the machine kiosk's local jobMaterials state. generateProductionLotNumber also omits the empty lot segment when no lot is known (PLN-YYMMDD-NNNN instead of PLN--YYMMDD-NNNN).
**Why:** When material is loaded at the raw-material kiosk before the job is started on the machine kiosk, the machine kiosk's local jobMaterials is stale/empty at production start, so the lot was dropped from the PLN — e.g. J-000083 generated PLN-260624-0001 with no lot, corrected by hand to PLN-2592-260624-0001. job_materials.job_id is UNIQUE, so the DB read is the authoritative per-job lot.
**Edge:** The override path still records material_override=true even if a lot is found; that's intentional — it preserves the operator's skip action while keeping PLN traceability.
**Files:** src/pages/Kiosk.jsx.

### D-MAINT-CLOSE01 — Close in-progress maintenance/downtime from kiosk or scheduler (2026-06-24)
**What:** Added a "Complete Downtime — Return Machine to Service" button to the kiosk maintenance (Active Downtime) panel via handleCompleteMaintenance (job->complete, end now, work order->complete, frees the machine when unplanned), and un-gated the Schedule "Close Maintenance Order" control to also appear for in_progress maintenance (was assigned-only).
**Why:** An in_progress maintenance job had no close path anywhere — the kiosk excludes maintenance from completion (!is_maintenance) and the Schedule Close button was gated to status='assigned' ("Maintenance in progress cannot be closed from here"), so a started downtime held the machine DOWN with no way to clear it (e.g. DTU-000003 on MZ-3, fixed by hand). The existing handleCancelMaintenance handler already supports in_progress; only its trigger was gated.
**Edge:** Kiosk completion frees the machine only for unplanned maintenance (planned maintenance doesn't set the machine DOWN); the job/work-order are completed in both cases.
**Files:** src/pages/Kiosk.jsx, src/pages/Schedule.jsx.

### D-BLANKS-09 — Kiosk blank-lot stub capture + Materials panel display (Bolt Masters)
Date: 2026-06-24
Context: Bolt Master jobs record the blank lot on the job but write no job_materials row, so the kiosk Materials panel showed "No materials loaded", and a bare lot number entered for an un-received lot carried no type/dash for inventory or reconciliation.
Decision:
- Select Blank Lot modal now forces Blank Type (from material_types where name ILIKE '%blank%', matching D-BLANKS-05) and Blank Dash (1–20) when the entered lot is NOT on hand; Confirm & Start is gated on both.
- handleStartBlankJob creates a lightweight qty-0 "stub" material_receiving row (category='blank', vendor 'AJ Fasteners', rack 'Blank Rack', note "Entered at kiosk — not yet received") for any entered lot not already present as a blank receipt. No migration. The lot then appears in Inventory → Blanks and the blank cycle count; at finishing, consume_blank_lot matches the stub, and a later formal receipt reconciles via the D-BLANKS-07 auto-link.
- Materials panel: for Bolt Masters it now shows blank type • dash • lot (hydrated in loadJobs from the lot's latest blank receipt/stub, falling back to jobs.blank_lot_number) instead of "No materials loaded".
Frontend-only (Kiosk.jsx). No SQL.

### D-BLANK-CATALOG-01 — Blank catalog (blank_types) + Blank Catalog tab
Date: 2026-06-25
Context: Blanks were stored on material_receiving with free-text material_type + bar_size (dash). The 2000 series splits into 2600 vs 2700, and Steel (4037) vs Stainless (302) must be distinguished — we need to log blank material data like the bar Material Master.
Decision (Phase 1):
- New blank_types table (studs' Material Master): material_type CHECK ('Steel','Stainless'); stud_series CHECK ('4000','2600','2700'); stud_length text (dash '1'..'15' marked, or '1"','1-1/2"','2"' unmarked 4000 stock); is_unmarked boolean (auto-set when an inch length is chosen — unmarked blanks are dash-agnostic; machinist picks dash at run time); alloy nullable (302/4037 cert traceability); vendor; notes; is_active. UNIQUE (stud_series, material_type, stud_length). RLS: select to authenticated; manage to admin/compliance/purchaser.
- New 'blank_master' tab in Armory ("Blank Catalog") in the Raw Materials group next to Material Catalog, mirroring the material_master list + add/edit modal (dup-check, deactivate/reactivate). Deactivate-only (no hard delete) for now.
- Part-number ↔ blank linking deliberately deferred (not intuitive yet).
Deferred — Phase 2: blank_type_id FK on material_receiving (added with the AJ blanks seed load, which resolves each row's blank_type_id from this catalog). Phase 3: kiosk blank dropdown reads blank_types; unmarked → run-time dash prompt; consume_blank_lot resolves lot+dash (multi-dash-lot gap); retire the legacy %blank% material_types rows.
Frontend = Armory.jsx; migration = blank_types. RLS role-check to be verified against existing materials policies.

### D-BLANK-RECEIVE-01 — Receive Blanks reads the blank catalog
Date: 2026-06-25
Context: The Receive Blanks form used a legacy free-text material_types %blank% dropdown plus a separate 1–20 dash field, writing an unstructured material_type and no catalog link.
Decision: The form now selects a single Blank Type from blank_types (active rows), labeled "<series> <material> · Dash <n>" or "… · <length> (unmarked)". On save it writes blank_type_id = the catalog row, material_type = "<series> <material>" (consistent with the loaded physical-count inventory), and bar_size = the catalog stud_length. The separate Dash field and the %blank% material_types dropdown are removed from this form. Requires D-BLANK-CATALOG-01 (blankTypes state) and the blank_type_id FK (D-BLANK-CATALOG-02).
Deferred: retire the legacy %blank% material_types rows once the kiosk also reads blank_types (next step).

### D-BLANK-CONSUME-01 — Blank consumption resolves by lot + dash
Date: 2026-06-25
Context: Jobs stored only blank_lot_number; consume_blank_lot resolved the blank receipt by lot alone, so multi-dash lots (e.g. 50346, 51215, 50045, 50510) deducted an arbitrary dash. The kiosk picker also collapsed every receipt to its lot (duplicate React keys, no dash captured), so the operator couldn't pick the right one.
Decision: Added jobs.blank_dash. The kiosk blank-lot picker now selects a specific on-hand receipt (keyed by material_receiving_id) and captures its bar_size as blank_dash; typing a lot that maps to exactly one receipt auto-resolves the dash, and Confirm requires a dash for on-hand lots. consume_blank_lot gained p_dash (default null = legacy lot-only) and matches material_receiving on lot + bar_size. Finishing passes the job's blank_dash. Unmarked stock works automatically — its bar_size is the length, so consuming unmarked stock for a dash-N job deducts the unmarked line.

### D-BLANK-INV-UI-01 — Blank inventory filters/sort/columns + kiosk lot narrowing
Date: 2026-06-25
Decision: The Blanks inventory table gained Type/Dash/Vendor filters + lot search, clickable header-sort (shared invSortKey/invSortDir with Bars), and Rec'd/Used/Available columns (data already on the availability rows) so deductions are verifiable; footer totals all three. The kiosk blank-lot picker now live-filters its on-hand list by the typed lot so the operator sees it narrow toward the match. Filter state: invBlankFilterType/Vendor/Dash + invBlankSearchLot (separate from the bars filters since blank material_type values differ).

### D-BLANK-CATALOG-03 — Merge Blank Catalog into Material Catalog
Date: 2026-06-25
Decision: The standalone Blank Catalog tab was merged into Material Catalog behind a Bars/Blanks toggle (catalogCategory, mirroring the Inventory invCategory switch). Both catalog blocks render under activeTab==='material_master', gated by the toggle; the separate blank_master nav item was removed. blank_master remains in the role/permission arrays so canSeeTab('blank_master') still gates the blank catalog's write actions. No content was relocated.

### D-BLANK-CONSUME-02 — Kiosk stub path uses the blank catalog
Date: 2026-06-25
Decision: The kiosk blank-lot picker's "not on hand" stub path now reads the blank_types catalog (loaded when the picker opens) instead of the legacy materialTypes (%blank%), which was empty after receiving moved to the catalog. The two dropdowns (Blank Type + Dash) were replaced by one catalog selector that sets material_type="<series> <material>", bar_size=stud_length, and blank_type_id; Confirm validates blank_type_id for stub lots. Closes the step-4 deferral of the legacy stub dropdown.

### D-BLANK-CATALOG-04 — Header-sort on both catalog tables
Date: 2026-06-25
Decision: Added clickable column header-sort to the Material Catalog (bars) and Blank Catalog tables, each with independent sort state (matCatSort / blankCatSort) and a shared cycleCatSort helper. Bars sorts Material Type/Bar Size/Density/Vendor; Blanks sorts Series/Material/Length/Alloy/Vendor (Length numeric-then-string).

### D-BLANK-CATALOG-02 — Blank catalog expansion (76 types) + blank_type_id FK
Date: 2026-06-25 (logged retroactively — decision dates alongside CATALOG-01)
Context: D-BLANK-CATALOG-01 created blank_types and seeded the rows derivable from the AJ Fasteners certs (39). The physical shelf holds more than the certs cover, and the catalog needed a foreign key on material_receiving so a blank receipt can point at its catalog row (the Phase 2 deferral noted in D-BLANK-CATALOG-01).
Decision:
- Catalog expanded from 39 to 76 types: +37 covering the rest of the shelf — the 2600-Stainless rows, the 2700 gaps (Steel and Stainless), and the unmarked 4000 stock (1", 1-1/2", 2") plus 4000-Steel dash gaps. alloy set per the rule Steel=4037 / Stainless=302, with the 4000-Stainless dash-13 exception = 303. Unmarked rows carry is_unmarked=true and an inch-length stud_length. Counts after load: 2600-SS 12, 2600-Steel 9, 2700-SS 12, 2700-Steel 10, 4000-SS 17, 4000-Steel 16 (= 76). Seed is idempotent (ON CONFLICT (stud_series, material_type, stud_length) DO NOTHING).
- material_receiving.blank_type_id — new column, uuid references blank_types(id), indexed. Links a blank receipt to its catalog row (alter table material_receiving add column if not exists blank_type_id ...). This is the FK that D-BLANK-RECEIVE-01 and D-BLANK-CONSUME-02 write and that the opening-inventory backfill (D-BLANK-INV-LOAD-01) populates.
SQL only (catalog seed + FK migration); no frontend.

### D-BLANK-INV-LOAD-01 — Opening blank inventory load + blank_type_id backfill (PROD cutover)
Date: 2026-06-26
Context: With the catalog (D-BLANK-CATALOG-01/02), the catalog-driven receive/consume paths (D-BLANK-RECEIVE-01, D-BLANK-CONSUME-01/02), and the inventory UI (D-BLANK-INV-UI-01) in place, the physical blank shelf was loaded as opening inventory so availability, consumption, and the cycle count run against real starting stock.
Decision:
- 91-row load into material_receiving, each row category='blank', from a hand-transcribed physical count (six count sheets read by eye — OCR was unreliable on the older AJ Fasteners scans). Every row stamped received_at='2026-06-25 12:00:00+00', vendor 'AJ Fasteners', rack 'Blank Rack'; received_by resolved via a CTE (select id from profiles where role='admin' order by created_at asc limit 1) so the script is environment-agnostic. material_type written as "<series> <material>", bar_size as the dash (or '1"'/'1-1/2"'/'2"' for unmarked stock, matching the catalog).
- Lot number REQUIRED on every row — un-lotted lines excluded (traceability). price_per_bar re-derived per row from a Fishbowl PO/unit-cost analysis (all 91 exact, no fallback). Totals: 91 rows, 1,626,449 pieces, $206,717.05.
- Step-6 backfill: linked blank_type_id on all 91 rows by split_part(material_type,' ',1)=stud_series AND split_part(material_type,' ',2)=material_type AND bar_size=stud_length; verify unlinked=0 (all linked). A '1.5"'→'1-1/2"' normalization precedes the link (no-op in prod).
- Cleanup if needed: delete from material_receiving where category='blank' and received_at='2026-06-25 12:00:00+00'.
Cutover lesson (migration discipline): the blank schema objects had been applied to TEST only — prod initially had just the blank_types table. Before the load + backfill could run, prod needed material_receiving.blank_type_id added, jobs.blank_dash added, and consume_blank_lot upgraded from the original lot-only signature to the lot+dash 6-arg version (p_dash text default null). Prod order: schema objects → frontend deploy → catalog (76) → inventory (91) → step-6 backfill. All four schema objects and the p_dash arg were verified present before loading. Mirrors the D-MAY28-01 lesson: a table/column/RPC must exist on a Supabase project before the code or load that depends on it runs there.

### D-WOLOOKUP-CANCELLED01 — Active WO Lookup excludes cancelled/closed WOs (2026-06-24)
**What:** The active WO Lookup (Mainframe fetchWOLookup) now filters out work_orders with status 'cancelled' or 'closed' via a lookupWOs pre-filter, before its job-status/recency branches feed activeWOs and completedWOs.
**Why:** The active lookup keyed visibility only off job statuses + created_at and ignored work_orders.status, so a cancelled WO whose jobs were all terminal and created within the last 7 days still appeared under Active (the "recently completed" branch) — e.g. WO-2606-0052 after cancellation, causing confusion. Cancelled/closed WOs belong in the Closed tab.
**Files:** src/pages/Mainframe.jsx.
SQL only (catalog_PROD.sql 76 rows, load_blanks_PROD.sql 91 rows, step-6 backfill); frontend was the separate v4.1 deploy. Blank subsystem fully live on prod June 26, 2026.

### D-BOM-ADDSEARCH01 — Search box on BOM Add Parts list (2026-06-24)
**What:** Added a search input to the "Add Parts" section of the Bill of Materials modal (Armory). New bomAddSearch state filters availableComponents (already excluding current BOM parts) by part_number + description, case-insensitive, with a clear (X) button. Empty-state distinguishes "No parts match your search" from "All available parts have been added"; search resets on modal open (openBOMModal).
**Why:** The available-parts list is long; the compliance officer had to scroll to find a part to add.
**Files:** src/pages/Armory.jsx.

### D-BOM-ADDPRODUCTS01 — BOM Add Parts includes products (assemblies/finished goods) + cycle guard (2026-06-24)
**What:** openBOMModal's availableComponents now includes all part types (assembly, finished_good, manufactured, purchased) minus the assembly itself, so a sub-assembly/product can be pulled into another assembly via the Add Parts search. Excludes any product whose own nested BOM already contains the target assembly — a client-side circular-reference guard (addToBOM has none), walking the tree via a partsById map. Add-list rows show an "Assembly"/"Product" badge for product types; search placeholder updated.
**Why:** The compliance officer needed to nest an assembly inside another assembly; the previous list (and the new search over it) excluded assemblies/finished goods entirely.
**Edge:** parts carry one-level assembly_bom each, so partsById lookups traverse the full tree for the cycle check. Including finished_goods makes the unfiltered list large; the search box narrows it.
**Files:** src/pages/Armory.jsx.

### D-KIOSK-LOADDATE01 — Short date on the kiosk Loads log (2026-06-30)
**What:** The kiosk Materials "Loads" list now shows a short date before the time (e.g. "6/30/26, 12:32 PM") via a new formatLoadStamp helper, instead of time only. formatTime is unchanged (still time-only for the setup/production/scheduled displays).
**Why:** Loads can span days; the time alone didn't show which day a load happened.
**Files:** src/pages/Kiosk.jsx.

---

## 2026-07-13 — Cert Repository (SKY64 + SKY67) Phase 1

New `/certs` page (Cert Repository) plus `src/lib/certRepository.js` query/write
layer. Additive only — new page + new lib + App.jsx route/nav entry. No changes
to Finishing, Kiosk, MaterialKiosk, or receiving flows. New schema
(`component_lots`, `component_lot_documents`, `work_order_component_lots`) was
deployed ahead of the code per the standing prod-touch discipline (a table must
exist before the code referencing it ships).

### D-CERT-01 — Component lot traceability tables
Component lot traceability implemented as `component_lots` /
`component_lot_documents` / `work_order_component_lots`. SK# lot numbers globally
unique (`component_lots.lot_number` UNIQUE). Lot documents live in S3 under
`component-lots/{lotId}` (reusing `uploadDocument` from s3.js); the S3 key is
stored in `component_lot_documents.file_path` (note: `file_path`, matching
`material_documents`, NOT the `file_url` used by job/part documents).

### D-CERT-02 — WO ↔ component lot association is MANUAL
WO ↔ component lot association is manual: compliance links lots in the Cert
Repository WO VIEW (per-purchased-component "Link Lot" picker + "Receive New Lot"
inline form). Formal allocation at assembly check-in is deferred. The purchased
component set is discovered from the WO's assemblies' `assembly_bom` rows
(part_type = 'purchased'); linked lots come from `work_order_component_lots` for
that WO.

### D-CERT-03 — Parent→child lot chains explicit via parent_lot_id
Parent→child lot chains are explicit via `component_lots.parent_lot_id` (e.g. raw
purchase lot → post-plating lot). `process_description` is captured only when a
parent lot is selected (it describes the parent→child transformation). Lot search
(`searchLot`) traverses the chain in BOTH directions (up via parent_lot_id, down
via children) with a cycle-guarded BFS, and renders the lineage as a strip
(e.g. 51849 → 51859). The universal search spans component_lots,
material_receiving, job_materials, material_loads, finishing_sends (all five lot
columns), outbound_sends.vendor_lot_number, and
work_order_assemblies.assembly_lot_number — exact match first, then ILIKE-partial,
using only `.eq()`/`.ilike()`/`.in()` filters (never `.not(...,'in',...)`).

### D-CERT-04 — Readable by all roles; writes admin+compliance
Cert Repository is readable by all authenticated roles (`canAccessCerts =
!!profile?.role` in App.jsx); write actions (create lot, link/unlink, upload/
remove docs) are gated to `hasRole(profile, 'admin', 'compliance')` inside the
page. Betty receives lots; Roger owns documentation completeness. Nav follows the
existing `currentPage` pattern (like Armory / Customer Orders), not a dedicated
react-router route.

### D-CERT-05 — Traceability table is the Phase 2 cert-package cover dataset
The WO VIEW traceability table (header block + one row per component: Part Number
| Description | Source | Material + Heat/Lot # | PLN | FLN | Vendor Process Lots |
Qty | Docs) is the Phase 2 cert-package cover-page dataset. The docs-complete
indicator (per purchased component: n/m linked lots documented, green check when
every linked lot has ≥1 document) is the future package-build gate. Manufactured
component rows read from jobs (component_id, machines.code, job_materials/
material_loads, finishing_sends, outbound_sends, and material cert docs via
material_usage → material_receiving → material_documents); the WO search includes
closed WOs (retroactive doc loading is a requirement).

---

## 2026-07-13 — Cert Repository Round 2 (cross-WO sourcing, component rollup, cert status)

Follow-up to the Phase 1 Cert Repository. Additive, confined to
`src/pages/CertRepository.jsx` and `src/lib/certRepository.js`. New table
`work_order_component_jobs` (work_order_id, job_id, UNIQUE pair, linked_by,
linked_at, notes; RLS all-auth read, admin/compliance write) deployed on TEST
ahead of the code.

### D-CERT-06 — Cross-WO component sourcing links the producing JOB, not copies
A component on one WO can be sourced from a job produced on a DIFFERENT work order
or stock run. This is modeled as a link to the producing **job**
(`work_order_component_jobs`), and the linked job's FULL live document chain
(job docs, material certs via material_usage→material_receiving→material_documents,
and outbound vendor certs) is inherited by reference — **no documents are copied**.
`findJobByLotNumber` (searches finishing_sends production/finishing lot,
job_materials.lot_number, material_loads.lot_number; .eq/.ilike/.in only) powers a
confirm-before-link picker; the "Link SkyNet Job" candidate list is filtered to
jobs whose `component_id` matches the target BOM component. Linked job sources
render with a "from WO-XXXX" badge and are unlinkable by the wcj row id.

### D-CERT-07 — component_lots now serves manufactured parts too (manual/legacy records)
The `component_lots` create/link path is no longer purchased-only. Manufactured
components expose a "Manual Lot Record" action (the same component_lots form,
labeled for pre-SkyNet / legacy production) alongside "Link SkyNet Job".
Purchased components keep their existing Link Lot / Receive New Lot behavior
unchanged. This lets legacy production (made before SkyNet, no job row) be
represented as a documented lot source.

### D-CERT-08 — Cert package status is computed client-side; ready = every component documented
`computeCertStatus(traceability)` derives readiness with **no stored status
column**. Per BOM component: `ready` = ≥1 source AND every attached lot has ≥1
document AND every job source has ≥1 document somewhere in its live chain;
`partial` = has a source but a documentation gap; `missing` = no source at all.
Overall `complete` iff every component is ready. The header shows a pill (green
"Cert Package Ready" / amber "Cert Package Incomplete — N of M components ready")
whose click-popover lists each non-ready component's specific gaps (e.g. "no lot
linked", "lot 51853 has no documents", "job J-000123 has no documents").
Per-component green/amber/red dots on the traceability and document rows agree with
the popover. Traceability + Documents both roll up to exactly one entry per BOM
component (assembly_bom order), with sources revealed on expand — a component with
multiple sources aggregates qty (sum of good qty) and docs (documented/total
sources). Assembly- and finished_good-typed BOM entries are excluded from the
rollup (structural products/sub-assemblies, tracked via work_order_assemblies /
assembly lots), so cert status reflects only real machined/purchased components.

### D-CERT-09 — Job source rows show PLN/FLN inline in the Documents section
Each expanded job source header in the Documents section renders the job's PLN and
FLN inline (muted, comma-separated, deduplicated, em dash for absent values) after
job #/machine/qty — for at-a-glance lot identification while browsing documents.
Reuses the existing per-source `pln`/`fln` arrays from the traceability payload
(no new queries); applies identically to native and linked jobs.

### D-CERT-10 — PLN/FLN on Documents job rows are color-coded with label de-duplication
PLN/FLN values on the Documents job source rows are color-coded (PLN cyan, FLN
emerald, font-medium) with the muted "PLN"/"FLN" label dropped when the stored
value already carries its own prefix (e.g. "FLN-100032"); dedupe/comma/em-dash
behavior unchanged.

### D-CERT-11 — Drop the PLN/FLN text labels entirely on Documents job rows (supersedes D-CERT-10)
No text labels on the Documents job source lot numbers — color alone distinguishes
production (cyan) vs finishing (emerald) lots. A missing value renders nothing (no
bare em dash). Multi-pair comma separation retained. Supersedes the D-CERT-10
labeling.

---

## 2026-07-15 — CS/Scheduling date unification + Salesperson "My Orders"

### D-DATE-01 — WO due date is derived, not entered, when CO allocations exist
work_orders.due_date remains the single field downstream consumers read, but
it is now populated as the earliest due_date across active allocated CO lines
at WO create/edit time. The manual date input appears only for stock-only WOs
(zero allocations). Rationale: eliminates the WO date as a second,
disagreeing source of truth while requiring zero changes to the ~15 downstream
readers (Schedule sort/overdue, kiosks, dashboards, traveler).

### D-DATE-02 — CO→WO due date sync is one-way, via resyncWODueDates()
Editing a CO line due date resyncs due_date on all linked WOs (active
allocations only). WOs never write back to CO lines. Stock-only WOs are
skipped by the resync so manual dates are never clobbered. Helper lives in
lib/woDueDate.js and is shared by EditCustomerOrderModal and
EditWorkOrderModal.

### D-DATE-03 — Late scheduling warns, never blocks
ScheduleJobModal (step 3) and the SKY55 Adjust End Date modal show an amber
warning and require a confirm when the scheduled/adjusted end falls after the
customer due date (compared against end-of-day, since due_date is a DATE).
Scheduling proceeds on confirm — the schedule is reality; the flag surfaces
the miss to CS via the My Orders Late badge rather than preventing the plan.

### D-MYORD-01 — My Orders tab: salesperson-scoped CO line view
New tab on Customer Orders, visible when profile.is_salesperson. One flat row
per open CO line where customer_orders.salesperson_id = logged-in user:
part number, qty fulfilled/ordered, customer due, linked WOs, job status
rollup, scheduled finish (MAX jobs.scheduled_end across linked WOs), and a
LATE badge when scheduled finish exceeds customer due. Ownership is
salesperson_id, not created_by. Client-side join in lib/myOrders.js; no
schema or RLS changes.

### D-MYORD-02 — My Orders uses a wider container than the rest of the page
The Customer Orders page container is max-w-7xl (1280px). My Orders carries
materially more columns than Orders or Demand, so the wrapper width is now
conditional on coTab: max-w-[1800px] for 'my_orders', max-w-7xl elsewhere.
Scoped deliberately rather than widening the page — Orders and Demand are
legible at 1280px and were not in scope. If a third wide tab ever appears,
promote this to a per-tab width map rather than extending the ternary.

### D-MYORD-03 — My Orders is 7 columns, nothing wraps
Cut from 11 columns: Priority became a colored dot on the CO# shown only when
priority != 'normal'; Status merged into the WO cell (status is derived from
those WOs' jobs — one fact, one cell); the Flag column was removed in favor of
a red left border on the row. Every cell is whitespace-nowrap; customer and
CO/PO truncate with a title tooltip. Part description is not rendered (part
number is what CS triages on). Scheduled finish is date-only — day granularity
is what matters against a date-only customer due date. Rows collapse from ~5
lines to 2, and the reclaimed vertical space goes to row padding.

### D-MYORD-04 — Late is quantified, not just flagged
The LATE badge reads "{N}d late" rather than a bare flag. The due-vs-finish
delta is already computed for isLate, so surfacing the magnitude is free and
lets a rep triage a 2-day miss differently from a 60-day one. Computed in the
component from dueDate/scheduledFinish; the loader's isLate contract is
unchanged.

### D-NAV-01 — Cross-page navigation carries a payload; state setters can't
App.jsx passed onNavigate={setCurrentPage} to CustomerOrders. A React state
setter accepts one argument, so the second argument in
onNavigate('mainframe', { woLookupSearch, orderLookupTab }) was silently
discarded — WO deep links landed on Mainframe with no context and threw no
error. Navigation now goes through handleNavigate(page, payload) in App.jsx,
which sets currentPage and navPayload together. Mainframe accepts navPayload
and calls onNavPayloadConsumed after acting on it, so the payload is
consume-once and a stale deep link can't re-fire on a later remount. Schedule
keeps the raw setter — it only ever navigates with a single argument. Rule
going forward: any onNavigate that carries a payload must be a real function,
never a bare setState.

### D-MYORD-05 — My Orders CO number deep-links to the Orders tab, not the edit modal
Clicking a CO number in My Orders switches to the Orders tab, sets the search to
that CO number, resets the status and salesperson filters to 'all', and expands
the CO row. It deliberately does NOT open EditCustomerOrderModal: the actions CS
needs from this link — Cancel CO and mark-line-complete — live on the Orders tab
row and its expanded line panel, not in the edit modal. Filters are reset because
a stale status/salesperson filter would otherwise hide the CO the rep just asked
for. loadMyOrderLines() now also returns coId (expanded is keyed by co.id);
no other change to the loader.

### D-CERT-12 — Material cert docs keyed by distinct material_receiving lots per job, not per usage event; duplicate join rows deduped by document id.

---

## 2026-07-15 — Cert Repository Phase 2 (Build Cert Package)

New `src/lib/certPackage.js` (data + generation) and `src/lib/certPackagePdf.js`
(pdf-lib cover + document merge), plus Build/Sign/log UI in `CertRepository.jsx`.
Additive; new schema (`part_cert_profiles`, `cert_signatures`, `cert_packages`)
deployed ahead of the code. Added `pdf-lib` and `xlsx` (SheetJS) dependencies —
SheetJS was not previously present and is required for spreadsheet re-rendering.

### D-CERTPKG-01 — Cert packages are per JOB (one FLN per job)
A cert package certifies one job's output. Package number = `${FLN}-CP${n}` where
n = (# existing packages for that job) + 1. The Build modal's "All Jobs" option
fans out one draft package per job on the WO (native + linked). The job picker
warns — never blocks — when the selected job's component isn't fully documented.

### D-CERTPKG-02 — Cover-page data is a three-way split
Cover fields come from three sources: **auto** (live from
`getWorkOrderTraceability` — customer/PO/part/lots/qty), **part_cert_profiles**
(static per-part data reused across every package for that part — TSO/RoHS/
conflict-minerals/NADCAP/primer/country/component_origins), and **form_data**
(per-package entry — Lot Assembly Test block, QC Release block, qty shipped,
emailed-to, material-lot overrides). Editing the Part Profile in the draft form
saves to `part_cert_profiles` and applies to all future packages for that part.

### D-CERTPKG-03 — The PDF bears only the APPROVER'S own stored signature
`cert_signatures` is per-user (RLS: write own row only). At Approve & Sign the
current user's stored signature + stamp + title are applied — builders and signers
may differ. Approval is blocked with a clear message (prompt-link to My Signature)
when the approver has no stored signature. The signature is applied under the
approver's login, not copied from the builder.

### D-CERTPKG-04 — Approved packages are immutable; regeneration = new row
A DB trigger makes approved `cert_packages` rows immutable; the app never updates
or deletes them (soft-guarded to `status='draft'` on updates, and any trigger
error is surfaced gracefully). Approve & Sign generates the PDF and uploads it to
S3 **before** flipping the row to approved (the row is approved only once the file
exists). "Regenerate" on an approved package starts a NEW draft prefilled from the
old snapshot/form_data — it never mutates the approved row. `cert_packages` is the
permanent package log, shown newest-first below Documents.

### D-CERTPKG-05 — Non-PDF handling in the merged package
Merge order follows traceability (cover, then per component in BOM order: job docs
→ material certs → outbound certs → lot docs). PDFs are page-copied; JPG/PNG are
embedded one image per page (scaled to fit letter with margin); XLS/XLSX are parsed
with SheetJS and re-rendered as text tables (data fidelity, not visual fidelity);
anything else is skipped, recorded in `conversion_manifest`, and listed on a final
"Separate Attachments" page. Source files are fetched via the existing s3.js
signed-URL helper.

### D-CERTPKG-06 — QMS-10.4 cover text is controlled text (RESOLVED)
The four Certificate of Conformance paragraphs and the DFARs line in
`certPackagePdf.js` (CERT_PARAGRAPHS) were transcribed from the controlled
QMS-10.4 Rev 003 form, superseding the placeholder language this entry
originally flagged. Treat them as controlled text: re-verify on any revision
bump, and change them only to match the form.

Profile column types settled with the deployed schema (`PROFILE_BOOLEAN_FIELDS`
/ `PROFILE_TEXT_FIELDS` in `certPackage.js` are the single source of truth — the
draft form, the save path, and the cover renderer all read from them):
- **TEXT:** `tso_c148` (holds 'NA' or a TSO designation — a text input, not a
  toggle), `camloc_equivalent`, `monadnock_equivalent`, `primer`,
  `assy_country_of_origin`, `notes`
- **BOOLEAN:** `conflict_minerals`, `rohs_compliant`, `dfars_compliant`,
  `nadcap_plating`, `nadcap_heat_treat`

Booleans render Yes/No on the cover (DFARs renders YES/NO). `nadcap_plating` /
`nadcap_heat_treat` moved TEXT → BOOLEAN with the deployed schema; the cover
renderer was still printing them via the free-text path (literal "true"/"false")
and was corrected on 2026-07-16.

---

## 2026-07-16 — Working repo migrated from Google Drive to local SSD

### D-ENV-01 — The working repo lives on a local SSD, not Google Drive
- **Decision:** The working clone moved off the Google Drive-backed folder to a
  local SSD path. This closes the long-standing Drive instability risk tracked
  since Sprint 4 (see "Phantom git diff state on Google Drive folders" and the
  Sprint 8 note "The Google Drive repo location remains a latent risk").
- **What it fixes:** Drive's sync layer was corrupting git lock files and
  producing phantom "modified" files with no content drift. Worse, `npm install`
  never survived a session — Drive's file watcher churned `node_modules` (tens of
  thousands of small files) so builds could not be verified locally at all. The
  Cert Package Phase 2 work was written entirely without a single successful
  build as a result.
- **Confirmed by this session:** on local SSD, a clean `npm install` finished in
  ~1 minute and `vite build` in ~14s — the first green build of the Phase 2 code.
- **Unaffected:** GitHub remains the source of truth; Amplify CI/CD builds from
  GitHub and never saw the Drive path, so deployment is unchanged. The migration
  is local-workstation-only — no schema, code, or pipeline impact.

**Lesson:** an environment that can't run a build isn't a slow environment, it's
an unverified one. Code written against it should be treated as unreviewed until
it compiles somewhere real. The Phase 2 work proved the point: it imported
`pdf-lib` and `xlsx`, but neither was ever added to `package.json` — the code
could not have built for anyone. Both were added here (`pdf-lib` ^1.17.1,
`xlsx` ^0.18.5) and the build went green.

D-MACH-01 (2026-07-27) — Bolt Master 6 commissioned. machines.is_commissioned and
kiosk_enabled flipped to true on PROD; row matches BM-1..5 on machine_type,
location, and code/name conventions (code prefix BM drives Kiosk.jsx isBoltMaster;
name prefix "Bolt Master" drives Schedule brand grouping and MaterialKiosk
exclusion). No code change or deploy required — §5.3 lifecycle flag flip.
part_machine_durations backfill [pending / applied].

---

### D-SHORT-06 — Plan-only shortfall cards get Resolve; MTO never plan-only (2026-07-28)
**What:** Added Resolve (AllocationResolutionModal) to Stock Build Variance cards; isDemandRow now treats order_type='make_to_order' WOs as demand regardless of CO remaining; accordion auto-expands when non-empty; modal requeue path guarded for zero-allocation WOs.
**Why:** WO-2605-0014 (MTO, assembly rejections) had its QL8C62-1 shortfall classified plan-only because all CO lines read fulfilled, hiding it in a collapsed section with Acknowledge as the only action — Re-queue was unreachable and had to be done in SQL.
**Files:** src/components/WOLookupShortfalls.jsx, src/components/AllocationResolutionModal.jsx (if guards needed).

### D-COFUL-01 — Manual CO line fulfillment adjustment (2026-07-28)
**What:** adjust_co_line_fulfillment RPC + co_fulfillment_adjustments append-only event table; pencil control on WO Lookup CO Fulfillment and Customer Orders lines (admin/scheduler, reason required, bounds 0..ordered); line and parent CO status flip both directions; auto-fulfill unaffected (computes from live counters; idempotency via co_fulfillment_applied_at).
**Why:** Assembly rejections on WO-2605-0014 occurred after fulfillment was recorded; every line read Satisfied with no UI path to reopen demand until the Shipping module exists. Adjustments are audited events, not silent edits, so Shipping can reconcile later.

### D-NOTIF-01 — Generic user_notifications primitive + header bell (2026-07-28)
**What:** user_notifications table (recipient-scoped RLS) + NotificationsBell in the app header with realtime unread badge; first producer is the fulfillment-adjust RPC notifying the CO salesperson; payload deep-links My Orders.
**Why:** No general notification mechanism existed (Messages bell is schedule_change_requests, scheduler-scoped). Built as the durable primitive future modules (Shipping) will reuse.

### D-JOB-14 — Editable quantity on unscheduled jobs (2026-07-28)
**What:** Quantity pencil on WO Lookup job rows for pre-schedule, unassigned, non-maintenance jobs (admin/scheduler); audit-logged 'job_quantity_edited'.
**Why:** RQ-53613719 was created with the recorded shortfall (630) but post-rejection demand was higher; only path to correct was SQL.

### D-RMF-01 — Raw Material Forecast (Armory) (2026-07-28)
**What:** Five read RPCs (forecast_rm_bars/_bar_parts/_blank_demand/_blank_onhand/_rm_exceptions) power a Forecast section in Armory Raw Materials: weekly bar runout with on-hand and cumulative shortfall, blank demand vs on-hand by series/dash, part-level drill-down, and a Needs-Data exceptions panel that upserts part_dimensions inline. Estimator waterfall: empirical pieces-per-bar (self-upgrading as jobs complete) -> geometric from drawing length with fitted constants (kerf+facing 0.149", remnant 0.42", calibrated 2026-07-28 against four dual-source parts, all within ±2%) -> exception. bars_needed=0 on in-progress jobs means fully staged.
**Why:** No part->material/pieces-per-bar master data existed; forecast built from production history plus catalog/drawing lengths (part_dimensions, sources: catalog seed, manual, future ai_extracted) without a data-entry project. Purchasing signal validated in SQL (A v3) before UI: 303SS 0.500" and 6061 1.000" runouts surfaced immediately.
**Files:** src/pages/Armory.jsx, src/components/rmforecast/*.

**Implementation notes (UI side):**
- **Placement — its own tab, not a toggle inside Reconciliation.** Raw Materials is a *tab group* (D-RMNAV-01) and `scheduler` held no raw-materials tabs at all (`['customers']`). Nesting the forecast under Reconciliation would have required granting schedulers the reconciliation UI to reach it. Instead `rmforecast` ("RM Forecast") is a new member of the Raw Materials dropdown sitting beside Reconciliation, added to `TAB_ACCESS_BY_ROLE` for admin / scheduler / purchaser only. `'customers'` stays first in the scheduler array so their default Armory tab is unchanged.
- **Two gates, deliberately different.** View = admin/scheduler/purchaser (mirrors the RPC role gate; `RMForecastSection` also returns null defensively). Exception **Save** = admin/scheduler only, matching `part_dimensions` INSERT/UPDATE RLS — purchaser sees the panel with values read-only and an amber "Missing" marker in place of each editor, never a disabled control it can't use.
- **Select values are format-inferred from part_dimensions, not assumed.** The material / bar-size editors offer the `material_types` and `bar_sizes` catalogs, but the string actually stored is the one already present in `part_dimensions` for the same material name (case-insensitive) or the same numeric size — catalog text is only the fallback when nothing comparable exists. Without this the editor could write `0.500 dia` into a table grouping on `0.500"` (or vice versa), producing a phantom second group instead of migrating the part into an existing one. Same query supplies editor prefill; if the SELECT is ever blocked it degrades to no prefill and catalog strings rather than failing.
- **Upsert writes only what it knows.** One row at a time, `onConflict: 'part_number'`, carrying `source_file 'manual'`, `family 'component'`, `updated_at now()`, the newly entered missing fields, and any prefilled existing values. Fields with no known value are omitted so a PostgREST update can't null out a column it wasn't given. Save awaits a full five-RPC reload, so the part leaves the panel and appears in the bar table in one motion.
- **Refresh is manual and non-blanking.** No realtime (purchasing cadence, not transactional). The Refresh button and the post-save reload run "silent" — tables stay on screen while data swaps, so the exception→table migration is actually visible instead of flashing through a spinner.
- **Unscheduled sorts last everywhere** (`weekSortKey` returns `'9999-99-99'`), and a group whose first negative bucket is the unscheduled one reads "Short on unscheduled work" rather than "Short starting Unscheduled". Week labels parse `YYYY-MM-DD` via local date parts, never `new Date('YYYY-MM-DD')` (the local-noon-UTC rule).
- **Groups that run short open expanded**; the rest start collapsed. Expansion state lives in the table component so a refresh doesn't collapse what the user opened.
- **Blank net indicator is series+dash only.** Material (Steel vs Stainless) is not inferable from the part suffix/description, so demand is summed per (series, dash) via the prefix map {SK26:2600, SK27:2700, SK4C:4000, SK40:4000, ZG40:4000} and rendered as a "Needed N" chip on every on-hand row whose `stud_length` matches the dash — i.e. on both material rows of that length, with a footnote saying so. The chip tints red when that single row's `pieces_on_hand` is below the combined need. Demand with a NULL `blank_dash` or no prefix match drops to an "Unmapped demand" table at the bottom of the section with the reason stated per row.
- **Untouched:** the RPCs, the reconciliation UI, and all receiving flows. `npm run build` green.

### D-RMF-03 — Machine assignments on forecast drill-downs (2026-07-28)
**What:** forecast_rm_bar_parts and forecast_blank_demand return a machines
column (STRING_AGG DISTINCT of assigned machine names per part/week bucket,
"Unassigned" for pre-schedule jobs; functions dropped/recreated since return
signatures changed, grants re-applied). Rendered as a Machines column in both
drill-down tables.
**Why:** Purchasing/scheduling wanted to see where forecast demand lands on
the floor; parts can split across machines within a week.
**Files:** src/components/rmforecast/*.

**Implementation notes (UI side):** One shared `MachinesCell` component backs both
tables so the token treatment can't drift. It splits the string on commas and mutes
any `Unassigned` token (gray-500) against normal machine names (gray-300), so a row
that is partly unplanned reads at a glance without a second column. The cell is a
`block truncate max-w-[14rem]` with `title` carrying the full list, keeping both
drill-downs at their existing width when a bucket spans several machines. An empty
or null `machines` value renders an em dash rather than an empty cell. The unmapped-
demand table is deliberately left alone — it exists to explain a mapping failure, not
to plan floor work.

### D-BLANK-07 — Finishing sends inherit blank lot as material lot (2026-07-29)
**What:** Kiosk finishing-send creation (partial and final-batch paths) falls
back to jobs.blank_lot_number when no job_materials row exists, so Bolt Master
sends carry a material_lot_number. Historical NULL sends on blank jobs
backfilled from their jobs' blank_lot_number via SQL on 2026-07-29.
**Why:** Blanks jobs write no job_materials row; compliance post-mfg and Cert
Repository read finishing_sends.material_lot_number and showed "—" for every
BM job since the blank subsystem went live (Jun 26).
**Files:** src/pages/Kiosk.jsx.

### D-RMF-04 — Human material/size correction on RM Forecast (2026-07-30)
**What:** part_dimensions gains material_locked / correction_note / corrected_by
/ corrected_at (extraction_meta / confirmed_by / confirmed_at staged alongside
for D-RMF-05). Shared PartDimensionEditor serves the Needs-data panel and a new
"Correct material" action on forecast part drill-down rows; a locked correction
outranks any inferred or AI value in bucketing. Saves audit-log
'rm_material_corrected' with from/to. Lock badge with corrector/when/note
tooltip. Admin/scheduler write, purchaser read-only.
**Why:** Drawings carry wrong material callouts and ambiguous bar diameters
only the machinist can settle — SK247P forecast against 0.125 dia bar (a
phantom shortage group telling purchasing to buy 1/8" 303) when it is turned
from 0.375 dia. Corrections belong where the error is seen.
**Files:** src/components/rmforecast/PartDimensionEditor.jsx,
src/components/rmforecast/usePartDimensionEditor.js,
src/components/rmforecast/* (RMForecastSection, ExceptionsPanel,
BarForecastTable), part_dimensions migration,
Docs/migrations/2026-07-30_rmf_material_lock_precedence.sql (forecast RPCs —
precedence WAS amended; see below).

**Implementation notes:**
- **The RPCs did not source material/bar_size from part_dimensions, so Task 2
  was required.** Discovery of the deployed `forecast_rm_bars()` /
  `forecast_rm_bar_parts()` bodies showed a two-branch waterfall, not a
  part_dimensions read: `emp_profile` takes material_type/bar_size from the most
  recent `job_materials` row (`DISTINCT ON (component_id) ORDER BY last_run
  DESC`) and wins outright; `geo_profile` reads part_dimensions **only** where
  `NOT EXISTS` an emp_profile row. A correction written to part_dimensions was
  therefore invisible to bucketing for any part that had ever run. The migration
  amends `emp_profile` in both functions to
  `COALESCE(lk.material_type, h.mt)` / `COALESCE(lk.bar_size, h.bs)` against a
  `LEFT JOIN part_dimensions lk ON lk.part_number = p.part_number AND
  lk.material_locked = true`. Everything else is byte-identical, return
  signatures unchanged, so `CREATE OR REPLACE` carried the D-RMF-01 grants
  forward untouched (verified: `{postgres,authenticated,service_role}` before
  and after, no PUBLIC/anon). With zero locked rows the five-RPC output diffed
  identical before/after — the amendment is inert until someone corrects a part.
- **The lock settles the bar, not the yield.** COALESCE overrides only
  material/bar_size; the empirical pieces-per-bar and the `'empirical'` basis
  survive, because a lock is a statement about which bar the part is turned
  from, not about how many pieces come off one. Confirmed on TEST: SK203C22B
  (7 jobs of 0.875 dia history, no part_dimensions row) corrected to 0.375 dia
  moved buckets with `bars_needed` unchanged at 6 and basis still Actuals. The
  0.875 dia card disappeared entirely (it held only that part); the 0.375 group
  went cum 191 -> 197, on hand 126 unchanged, worst remaining -65 -> -71.
- **Phase 1's Needs-data save was broken and is fixed here.** `ExceptionsPanel`
  and `RMForecastSection` both used a column named `material`; the actual column
  is `material_type`. The `part_dimensions` SELECT therefore always errored and
  fell to its documented `setDimRows([])` degradation (so store-what-exists
  silently ran on catalog strings and prefill never populated), and the upsert
  payload would have been rejected by PostgREST as an unknown column. Both are
  corrected to `material_type`; the select also now pulls source_file and the
  four lock columns.
- **Store-what-exists is now enforced on the way in, not just in the option
  list.** `matchMaterialOption` / `matchBarSizeOption` snap any incoming value —
  an RPC prefill, a job-history string, an AI suggestion — onto the string
  part_dimensions already uses (case-insensitive for material, numeric for size)
  before it can reach a save. The selects additionally inject the current value
  as an option when it came from job history and has never been stored, so a
  correction modal can render `0.875 dia` even though no part_dimensions row
  uses that string.
- **One hook, two layouts.** The exceptions panel needs its fields as cells of
  an existing table; the correction path needs a stacked modal. Rather than fork
  the logic, `usePartDimensionEditor.js` owns all state, validation, the upsert
  shape and the audit write, and `PartDimensionEditor.jsx` exports the controls
  individually plus the stacked form. Splitting the hook out of the `.jsx` is
  what keeps `react-refresh/only-export-components` clean.
- **The upsert still writes only what it knows** (D-RMF-01): fields with no
  value are omitted so PostgREST cannot null a column it wasn't given. Correction
  mode sets `source_file = 'manual'` **only** when the row has none, so a catalog
  provenance is never overwritten by a size correction.
- **Lock-badge context is fetched only for locked parts**, as three flat queries
  joined in JS (parts -> jobs -> job_materials) rather than a nested select, per
  the two-level PostgREST nesting limit. The modal bar_size from history is
  compared to the locked value and shown as informational
  "history: 0.875 dia (7 jobs)" when they disagree. A failure here is swallowed —
  a badge detail must never fail the whole forecast load.

### D-RMF-05 — AI dimension extraction from job drawings (suggest-only) (2026-07-30)
**What:** Edge Function extract-part-dimensions (JWT + admin/scheduler gated,
Anthropic API, strict-JSON envelope with dim_reference/confidence/ambiguities)
fed by client-side S3 signed-URL fetch of the drawing Roger uploads to the
part's job (jobs.component_id -> job_documents drawing type, resolution order
per discovery). Pre-fills the Needs-data editors; human confirm required;
saves carry source_file 'drawing_ai', extraction_meta (suggested vs saved),
confirmed_by/at, audit 'dimension_ai_confirmed'. Function writes nothing;
no AWS credentials in Supabase — the browser resolves the signed URL.
**Why:** The drawing already exists on the job at WO creation; deriving bar
size and material from it removes the data-entry step while keeping a named
human on every committed value (AS9100). Golden case: SK26CP5.
**Files:** supabase/functions/extract-part-dimensions/index.ts,
src/lib/dimensionExtraction.js, src/components/rmforecast/*.

**Implementation notes:**
- **Drawings live on `job_documents`, not `part_documents` or snapshots.** TEST
  holds 85 approved drawing-type `job_documents` rows and **zero**
  `job_document_snapshots` of any type; every part currently in the Needs-data
  list has at least two job drawings reachable via `jobs.component_id`.
  Resolution order shipped: drawing-type `job_documents` for any job on the
  part, approved beating non-approved and newest beating older, then
  `job_document_snapshots` as a fallback that is checked rather than assumed
  empty. `document_types` is looked up by `name ILIKE '%drawing%'` and cached
  per session — the drawing type id differs between TEST and PROD.
- **`file_url` is a bare S3 key** (`jobs/<job_id>/<epoch>_<name>.pdf`), resolved
  through the existing `lib/s3.getDocumentUrl` presigner. The browser already
  holds the bucket credentials, so it fetches the bytes and base64s them; the
  function accepts `document_base64` and never touches S3 or Supabase Storage.
  That is the whole reason no AWS credentials had to be added to Supabase.
- **The lookup is batched at the panel, not per row.** One pass resolves every
  exception part (four queries total) so each row knows up front whether to
  enable Extract or show the disabled "No drawing found on this part's jobs."
  tooltip — a per-row lookup would have been four queries times sixteen rows.
- **The catalogs are the model's vocabulary.** The function fetches
  `material_types.name[]` and `bar_sizes.size[]` service-side and interpolates
  them into the §4 prompt; a returned value outside either list is moved to
  `material_unlisted` / `bar_size_unlisted` and nulled, and the client renders it
  as an amber warning without pre-selecting it. Combined with the
  store-what-exists snapping above, an extraction cannot mint a phantom group.
- **Rejects before it spends.** Non-PDF magic bytes (base64 `JVBERi0`) and
  payloads over 10 MB decoded are refused before the Anthropic call; the caller's
  JWT is verified via service-role `auth.getUser` and `profiles.role` must be
  admin or scheduler, mirroring the part_dimensions write RLS. `usage` is logged
  to the function console; nothing is written to the database.
- **`source_file = 'drawing_ai'` only when an AI value actually survived.** The
  save compares each saved value against its suggestion; if the human cleared all
  three and typed their own, it saves as plain `'manual'` with no
  extraction_meta and no audit row, exactly as a hand-entered row would.
  `edited` in the audit details is true whenever fewer than three of the
  suggested values came through unchanged.
- **Model is `claude-sonnet-4-6`** with `max_tokens` 1500 and the PDF as a
  base64 `document` content block (no beta header needed). Structured outputs
  are not offered on Sonnet 4.6, hence the strict-JSON-by-prompt approach plus
  defensive fence-stripping on parse.

### D-CERTPKG-07 — Assembly lot is a package entry until the assembly module lands (2026-07-30)
**What:** "Assembly Lot Number" is a field in the draft package's *This Package*
group, stored in `form_data.assembly_lot_number`, and the cover page's
"Assembly Lot Number (s)" block reads it (falling back to the live
`work_order_assemblies.assembly_lot_number` values). The field is prefilled from
`work_order_assemblies` for the package's `work_order_id` when a lot is already
stamped there.
**Why:** The assembly module is not live, so nothing writes the ALN today and
compliance has to type it. Wiring the prefill now means the takeover is
automatic — when the module starts stamping `assembly_lot_number`, the field
populates on its own and manual entry becomes the override. No code change is
scheduled for that cutover; a comment at the field records the intent.
**Files:** src/lib/certPackage.js, src/pages/CertRepository.jsx,
src/lib/certPackagePdf.js.

### D-CERTPKG-08 — Package form errors live below the action buttons (2026-07-30)
**What:** Every error on the draft form — signature-missing, validation, S3
upload, DB trigger — renders in one block directly beneath Save Draft /
Approve & Sign, with `scrollIntoView({ block: 'nearest' })` when it is set. The
top-of-form error banner is gone (the success notice stays at the top).
**Why:** The form is long enough that a failure at the bottom scrolled its own
explanation off screen — beta users pressed Approve, saw nothing happen, and
pressed again. The error belongs where the user's eyes already are.

### D-CERTPKG-09 — Heat numbers pair with material lots; write-back only fills NULLs (2026-07-30)
**What:** MATERIAL LOT OVERRIDES is now paired **Lot #** / **Heat #** inputs per
manufactured component (purchased components keep the single lot field — they
have no raw-material receipt). Both persist in `form_data`
(`material_lot_overrides`, `heat_number_overrides`). Heat # prefills from
`material_receiving.heat_number`. On Save Draft and on Approve, an entered heat
number is written back to `material_receiving` **only** when the component
resolves to exactly one receiving row *and* that row's `heat_number` is NULL;
the UPDATE additionally carries `.is('heat_number', null)` as a race guard. An
existing value is never overwritten, and an ambiguous/absent receiving row or an
RLS refusal is skipped silently (logged, never surfaced, never blocks the save).
The cover component table prints `lot / heat` when a heat is present and the lot
alone otherwise, matching the paper QMS-10.4 format.
**Why:** `material_receiving.heat_number` (deployed ahead of this work) is empty
for historical receipts, and the person who knows the heat number is the one
building the cert package. Capturing it there backfills the receiving record as
a side effect of work that was happening anyway. Resolution is by receiving ID
walked through the traceability chain (component → job sources → material_usage
→ material_receiving), never by matching lot-number strings, so a shared lot
label cannot write a heat onto the wrong receipt.
**Files:** src/lib/certPackage.js, src/pages/CertRepository.jsx,
src/lib/certPackagePdf.js.

### D-CERTPKG-10 — Blank production logs are excluded by default, not banned (2026-07-30)
**What:** `EXCLUDED_DOC_TYPE_CODES = ['production_log_blank']` in
`certPackage.js`. Documents of an excluded type default to UNCHECKED in the
Arrange Documents step but stay visible and re-checkable, and the choice
persists per package in `form_data`. Type resolution is by
`document_types.code` with a name match as a second net, so an environment whose
code drifted still excludes the right type.
**Why:** The blank log is a shop-floor artifact; the filled copy is what belongs
in a customer package. But "never" is too strong — some packages have
historically included it, so compliance keeps the per-package override rather
than having to work around a document the system refuses to merge.

### D-CERTPKG-11 — Package document order is compliance-arranged and persisted (2026-07-30)
**What:** The draft form gains an **Arrange Documents** section: an ordered list
of groups — Cover Page (fixed first, not movable, not excludable), Job Traveler
(always included, position movable, defaults to 2nd), then one group per
component in BOM order — with an include/exclude checkbox per document and
up/down move controls at both the group and document level. Order + inclusion
live in `form_data.doc_arrangement` (`{ groupOrder, itemOrder, inclusion }`,
keyed by a stable per-document `item_id`); `approveAndGenerate` flattens exactly
that arrangement into the merge list `certPackagePdf` consumes, and Regenerate
prefills the prior arrangement from the old snapshot. Groups rebuild from the
LIVE merge list on every load, so a document uploaded since the draft was saved
appears automatically (appended in traceability order, taking its type default).
**Why:** Traceability order is a sensible default but not a rule — customers and
auditors expect specific packet layouts, and compliance was previously stuck
with whatever order the walk produced. No drag-and-drop dependency was added;
move buttons cover the need at a fraction of the weight.

### D-CERTPKG-12 — The traveler in the package is generated, not captured (2026-07-30)
**What:** `certPackagePdf.renderTravelerPages()` draws Form 10-100 traveler
page(s) straight into the package PDF from live SkyNet data — Skybolt header,
part number/name, final process, manufacturing # (PLN), heat/lot #, material,
drawing rev, TSO rev, the process/operations table (step, station/vendor, new
lot, qty, date, operator initials) built from job routing steps +
`finishing_sends` + `outbound_sends`, a notes box, and a `Form 10-100` +
generation-date footer. It is always in the package and cannot be excluded. The
dataset is frozen into the approval snapshot alongside everything else, so an
approved PDF and its snapshot still agree years later even as the job's live
data moves on.
**Why:** Screenshotting or rasterizing the React print page would put an
un-searchable, resolution-bound image into a controlled quality record. Drawing
from the data keeps the traveler as real PDF text and lets the snapshot carry
the exact values that were printed.
**Implementation note — one derivation, two renderers.** The lot / qty / date /
operator precedence in the traveler (machine step carries the PLN, every
internal step after it carries the FLN, per-batch vendor lot beats
`step.lot_number`, and so on) is compliance-critical and was previously welded
into `buildTravelerHTML`'s string emission. It is now
`buildTravelerModel(travelerData)` in `src/lib/traveler.js`, returning plain row
objects; `buildTravelerHTML` renders that model to HTML for the four popup
surfaces and `renderTravelerPages` renders the same model to PDF. Duplicating
the precedence into the cert-package layer was the alternative and was rejected
— two copies of that logic drift, and a drifted traveler is a mis-stated lot
number on a shipped certificate. `fetchTravelerData(supabase, jobId)` was added
alongside it so a non-interactive consumer can assemble the dataset; the four
existing call sites still inline their own identical query block and were left
untouched. `buildPackageDataset` takes `{ includeTraveler }` — off for the draft
form and the "All Jobs" fan-out (four extra queries per job, nothing displays
it), on at approval, the only moment the dataset must be complete enough to
freeze.

### D-UI-MODAL01 — Backdrop click never closes a modal (2026-07-30)
**What:** Click-to-close was removed from every modal backdrop in the app:
Schedule (job detail, end-date edit, unschedule confirm, close-maintenance),
Mainframe (edit job, manual batch, WO-lookup cancel), Finishing (new job),
Assembly (send batch), CertRepository (My Signature, Build Package, Draft Form),
CreateMaintenanceModal (main + crash), CreateWorkOrderModal, EditWorkOrderModal,
PrintPackageModal, RoutingTemplatesTab, ScheduleJobModal, and
rmforecast/PartDimensionEditor. X / Cancel / Close controls and existing
Escape-key handlers are untouched; no other modal behavior changed. The
dropdown-menu scrim in `Armory.jsx` (`fixed inset-0 z-40` closing an open menu)
is deliberately kept — it is a menu click-away, not a modal backdrop.
**Why:** Beta users lost long forms to a stray click outside — the cert package
draft form and Create WO in particular. A modal that holds typed work should
only close on an explicit gesture; the cost of one extra click is far below the
cost of silently discarded entry.

### D-CERTPKG-13 — Save Draft and Approve persist the Part Profile too (2026-07-30)
Save Draft and Approve & Sign persist the Part Profile section along with
`form_data` in a single action (the separate Save Profile button stays for
profile-only saves); the profile upsert is keyed on `part_id`
(`onConflict: 'part_id'`, stamping `updated_by`/`updated_at`) and any error is
surfaced in the error block below the buttons instead of being swallowed — a
profile write failure now aborts approval rather than certifying stale cover
data.

### D-KSTC-01 — Kit & STC Registry: installation-centric binding (2026-08-02)
New module tracking serialized kit lots, aircraft, and STC paperwork. The binding lot↔aircraft is its own record (kit_installations) with a NULLABLE lot reference — installs can be evidenced (e.g., Form 337) without a recoverable lot, and recall/fleet queries resolve through installations so those cases are never silently dropped. "STC issued" is derived from stc_issuances via installations, never a maintained column. Schema in Docs/migrations/2026-08-01_kit_stc_registry_schema.sql; applied to TEST 2026-08-01, loaded from workbook v5_3 on 2026-08-02 (648 lots, 4,420 BOM lines, 477 SKUs, 71 requests, 70 aircraft, 2 verified installations).

### D-KSTC-02 — Lot identity and numbering source of truth (2026-08-02)
kit_lots unique on (book_id, lot_number); four books seeded with observed ranges. Ranges are disjoint today so bare-number search is unambiguous; the composite key protects against a future book restarting a sequence. Paper books remain the numbering source of truth during dual-run; kit_lots.source distinguishes paper_transcription from skynet rows; entry pre-fill is GREATEST(known max, book.last_lot)+1 and explicitly subordinate to the paper book. SkyNet-assigned numbering is a later mode flip, not a schema change.

### D-KSTC-03 — Registry masters kept separate from MES masters (2026-08-02)
kit_parties is separate from customers (numeric Fishbowl-ID check would reject installers/foreign distributors; avoids entangling CO-module data; fishbowl_customer_number optional). kit_skus/kit_components are separate from parts; kit_components.part_id optionally links to public.parts (163 matched at load) so component recalls can walk into MES lot traceability. Fishbowl stays export-based (kit_sales/kit_sale_lines/fishbowl_invoices mirrors) consistent with deferred import #31 and the QBO cutover freeze.

### D-KSTC-04 — STC applicability at SKU level, undetermined until ruled (2026-08-02)
stc_applicability lives on kit_skus (default 'undetermined'), not on books — options-book rows containing conversion parts (and vice versa) prove book-level classification leaks. SA3285SO/SA3287SO seeded as observed-unconfirmed; kit_sku_stc_map stays empty until Roger rules, with ruled_by/ruled_at captured per mapping.

### D-KSTC-05 — stc_issuances append-only; historical sends pending backfill (2026-08-02)
DB trigger blocks DELETE always and freezes every column except notes/void fields (void-with-reason, never edit). The six pre-system doc-sends from the intake workbook load as request status 'issued' + a note, with zero issuance rows — the workbook never recorded which certificate/version was sent; manual backfill by April/Christy once the UI exists. Loader contract: reference data upserts on natural keys; stc_requests/kit_installations are insert-only; notes are first-write-wins; the loader only touches lots with source='paper_transcription'.

### D-KSTC-06 — Kiosk-style module at /kits, not Mainframe (2026-08-02)
The registry lives at /kits outside MainApp with its own header nav (Kit Entry / Search / Log STC), following the kiosk precedent (machine kiosk, rack kiosk, Finishing) — entry volume drives the design and the warehouse bench is where the paper book lived. Dual-mode auth on one URL: no session → kiosk-authenticate JWT with PIN-per-entry confirmation stamping created_by with the PIN operator (auth.uid() never equals created_by, per D-RLS-DOWNTIME01 reality); signed-in session → office mode, no PIN. Log STC is office-only: issuances are immutable compliance records and must trace to a real authenticated user. Gated by FEATURES.KIT_STC_REGISTRY.

### D-KSTC-07 — Entry never blocks; verification echoes; kiosk RLS posture (2026-08-02)
Warehouse entry saves with as-written text and null FKs when kit part or customer matches nothing (office resolves via exception queues) — the same as-written/normalized discipline as the transcription data. Invoice entry echoes the Fishbowl match ("{customer} — SO {n}") for bench-time mis-key catching and stages the sale-line link automatically when the SKU resolves. kit_lots INSERT opened to authenticated WITH CHECK (source='skynet') per Docs/migrations/2026-08-02_kit_lots_kiosk_insert.sql (applied to TEST 2026-08-02); UPDATE stays role-gated so corrections remain office work.

### D-KSTC-08 — Search: explicit fields, lens dashboards, exceptions as the empty state (2026-08-02)
Search uses explicit AND-composed fields (Customer, Kit, Kit #, Component Part #, Invoice #, Aircraft, Date range) with per-field typeahead — matching how CS actually narrows, not a universal box. A single pinned entity resolves to an entity lens (stat cards + lists); a bare kit # opens the lot drawer directly; anything else is a filtered lots lens. The empty state is the global dashboard: entry pulse, registry totals, and five exception queues, with "Conversion kits with no STC activity" as the styled headline — the compliance gap number this module exists to burn down. All reads client-side against base tables (stepwise id-set fetches + client merges per Supabase nesting limits); no RPCs or views yet — revisit only if row volumes make the id-set pattern slow.

### D-KSTC-09 — MaterialKiosk anchor requires commissioned machine (2026-08-02)
Backported Round A's .eq('is_commissioned', true) to MaterialKiosk's machine-anchor query. kiosk-authenticate requires a commissioned machine; anchoring on the first is_active machine could select an uncommissioned one and 401 the rack kiosk. Found during Kit Registry Round A; one-line parity fix.

### D-KSTC-10 — SkyNet assigns kit lot numbers (supersedes the numbering stance of D-KSTC-02) (2026-08-02)
New kit lots get system-assigned numbers via public.kit_assign_and_log (SECURITY DEFINER, REVOKE/GRANT per RPC convention): per-book sequences continuing the paper ranges, computed as GREATEST(max transcribed lot, book.last_lot)+1 under a kit_books row lock — atomic, gapless, race-free across concurrent devices; source hard-coded 'skynet'. The Kit # is display-only in the UI (bare advisory number; the RPC return is authoritative, rendered large for copying onto the kit label). The paper book, where still kept, now mirrors the screen — never the reverse. Manual number entry is removed; paper/historical rows enter only via the transcription loader, the sole writer of source='paper_transcription'. Migration: Docs/migrations/2026-08-02_kit_assign_and_log_rpc.sql.

### D-KSTC-11 — Bench captures the Sales Order, not the invoice (2026-08-02)
Invoices don't exist yet when the warehouse logs a kit, so entry captures so_as_written (new column, as-written discipline) with an echo against the kit_sales mirror: hit → "{customer} — SO {n}", customer prefill, and immediate kit_sale_line staging when the SKU resolves; miss → neutral "not in the last Fishbowl sync" and never blocks, since the mirror is export-refreshed and new SOs lag it by design. The loader gained an SO-based link pass mirroring the invoice pass, so bench rows auto-link on the next refresh. Labels renamed to bench truth: "Kit Name" (first field, description-primary typeahead), "Stud Lot #", "Receptacle / Platemount Lot #" — the latter two are FLN-family lot numbers, a future bridge into MES lot traceability, captured as text today.

### D-KSTC-12 — Exception queues gain a configurable baseline lens (2026-08-02)
KIT_EXCEPTIONS_SINCE in config.js (default 2026-08-04) scopes the global dashboard's exception queues to items arising on/after the date — request received_date for intake queues, lot log_date for lot queues, post-baseline lot references for the no-BOM queue. This is a display lens over live-derived counts: nothing is written or altered, search/lenses/drawers always show full truth, and null restores full history. Cards carry a "since {date}" suffix when scoped so the screen never overstates completeness. Rationale: the historical backlog is disclosed in the FAA audit workbook; the dashboard's job is the go-forward operational queue, adjustable by a one-line config edit + deploy.

### D-KSTC-13 — RPC grants: revoke anon explicitly (amends RPC convention) (2026-08-02)
Supabase default privileges grant EXECUTE to anon on function creation, so REVOKE FROM PUBLIC leaves an explicit anon grant in place — and SECURITY DEFINER bypasses RLS, so anon could call kit_assign_and_log with the public key. REVOKE FROM anon applied to TEST 2026-08-02 and appended to the RPC migration. Standing convention for every future RPC: REVOKE ALL FROM PUBLIC; REVOKE EXECUTE FROM anon; GRANT to authenticated + service_role. Found by Claude Code during A.1 review.

### D-KSTC-14 — Paper kit books retired at PROD go-live (2026-08-02)
With the registry live on PROD (schema, kiosk policy, RPC with anon revoke, and the full v5_3 load all applied 2026-08-02), SkyNet is the kit log of record and the paper books stop receiving new rows — supersedes the dual-run stance of D-KSTC-02 and the "paper mirrors the screen" framing of D-KSTC-10: the screen is the log. Historical book pages continue entering via the transcription loader as source='paper_transcription' until the remaining ~82% is digitized. Entry UI copy updated to registry-native wording (Customer placeholder is now "Customer Name").

### D-KSTC-15 — Entry books become category-labeled; BEECH sequence frozen (2026-08-02)
The entry selector now offers three category-labeled go-forward books — Conversion Kits (code SK203), Replacement Kits (TRIM), Kit Plane Kits (RV) — and BEECH is retired from entry (is_active=false; the RPC's inactive guard backstops the UI filter). Merging conversion entry means new Beech conversion kits take 100075-series numbers; the 77xxx Beech range is frozen and the airframe distinction lives in the SKU, not the serial. No lot rows were re-pointed: the 168 BEECH lots keep their book identity, and is_active gates ENTRY only — history surfaces, search, totals, and the transcription loader (which keys on the unchanged codes) all see every book. Binder names preserved in kit_books.notes; nav reordered to Kit Entry | Log STC | Search in office mode.

### D-KSTC-16 — Required-field enforcement: UI clarity, RPC integrity (2026-08-02)
Kit Entry marks required fields (Kit Name, Log Date, Customer, Sales Order #, Stud Lot # on non-RV kit types) with asterisks and inline validation — kiosk mode validates BEFORE the PIN pad so no operator PINs a doomed save — while Receptacle/Platemount and Notes carry "(optional)". The same rules are enforced in kit_assign_and_log (blank-rejecting with field-specific messages, stud exempted for RV where the field doesn't exist), because the database doesn't trust the form; all text inputs are btrim'd at both layers. Paper-transcription rows are untouched (loader inserts directly, and historical book rows legitimately have blanks). Applied to TEST 2026-08-02. Stock-build convention if a kit ever has no order: SO = "STOCK".

### D-KSTC-17 — Stud lot # is optional after all (amends D-KSTC-16) (2026-08-02)
Stud Lot # joins Receptacle/Platemount as optional everywhere it renders: asterisk removed, "(optional)" suffix added, inline-required validation dropped, and the RPC's non-RV stud requirement deleted (CREATE OR REPLACE on TEST 2026-08-02; PROD receives this final RPC version at promotion, superseding the D-KSTC-16 block). Required set is now Kit Name, Log Date, Customer, Sales Order #. The RV visibility rule is unchanged — stud/receptacle fields simply don't render for Kit Plane Kits.

### D-KSTC-18 — STC intake: suggest-never-commit extraction, atomic numbering, salesperson access (2026-08-02)
The Log STC tab gains a request worklist and a New Request flow: sales staff upload the customer's email (.msg/.eml/PDF/image/text — .msg and .eml parsed client-side with attachments unpacked) and the stc-extract Edge Function (Anthropic-backed, claude-sonnet-4-6, per the RMF drawing-extraction precedent) returns field suggestions that prefill an editable form with per-field confidence chips. The AI never writes: a human verifies and saves, and the saved human is the author of record — extraction failure degrades to the same manual form. stc_create_request (SECURITY DEFINER, no-anon grants) assigns intake numbers atomically under an advisory lock, continuing the workbook sequence at #72; authz = workflow roles OR is_salesperson, with matching supplementary RLS policies so Christy/Peyton work intakes without role changes. Files store via the existing S3 document path under kit-stc/requests/{id}/ as kit_stc_documents rows. Claims save as-written, unvalidated — resolution and issuance are Round C2.

### D-KSTC-19 — Lot-first STC intake with an accountable escape hatch (2026-08-02)
New Request now opens on Find-the-kit: salespeople locate the warehouse's kit log entry (search by customer, SO, or kit #) before the upload/form step, and the request is created already linked (status 'matched'). The escape path — for requests referencing kits on untranscribed book pages — requires a typed reason, saves unlinked as status 'new', and lands in the claimed-kit-unresolved exception queue rather than back in an inbox. Mandatory set expanded per the bench annotation: received date, requester name, company, kit part, aircraft serial, registration, and order # unconditionally; kit identity satisfied by linked lot OR claimed kit # (mandating a claimed number the customer never wrote, when the log entry is already linked, would fabricate a claim — a claimed-vs-linked mismatch instead renders as a warning chip and saves as real data). RPC replaced with the 13-arg signature enforcing all of it server-side; TEST 2026-08-02.

### D-KSTC-20 — Claimed kit # unconditionally required (amends D-KSTC-19) (2026-08-02)
The claimed kit # is mandatory on every intake, linked or not — RPC and UI both enforce it, replacing D-KSTC-19's linked-lot-OR-claim rule. Bench convention when the customer's email states no number: enter the number from the located log entry or the customer's paperwork; the field records the kit identity as submitted with the request. The linked-vs-claimed mismatch chip remains the mechanism that surfaces disagreement between claim and log.

### D-KSTC-21 — STC requests are editable, with field-level audit and an issued lock (2026-08-02)
Requests gain an Edit mode in the drawer reusing the intake form's fields and validation (one derivation). stc_update_request (SECURITY DEFINER, no-anon) re-validates the required set, diffs server-side, updates only on real change, and writes audit_logs 'stc_request_updated' with per-field from/to under the editor's operator_id — every correction is attributable. Issued requests lock all fields except notes: claims underpinning a sent compliance document don't move after the fact. Status, linked lot, and intake # are not editable here — linking and status transitions belong to the C2 resolution workflow. Convention for historical workbook rows with genuinely absent data: "not given on form" satisfies the required fields honestly.

### D-KSTC-22 — Historical STC sends accepted as issued; no backfill (supersedes the backfill stance of D-KSTC-05) (2026-08-02)
The six pre-system doc-sends from the intake workbook (intakes 60, 61, 62, 65, 68, 70) are accepted as issued on the workbook's word: status 'issued' plus the sent date in notes IS the record for pre-system sends, and the certificate-identity backfill is retired — recording which document was sent would have required fabricating identities nobody captured. Boundary: intakes 1–71 are the only rows where 'issued' may exist without a stc_issuances row; for all subsequent requests, issued means an immutable issuance record exists, created through the C2 workflow. Notes reworded on TEST and PROD 2026-08-02.

### D-KSTC-23 — Edit validation is no-regression, not full-set (amends D-KSTC-21) (2026-08-02)
Round C1.3 revealed that mirroring creation validation into edit made 70 of 71 historical requests force-fill every blank on any edit — and locked all six issued rows out of notes editing, because the forced fills tripped the issued lock. stc_update_request now enforces no-regression only: a populated field cannot be blanked ('cannot be removed'), a historically blank field may stay blank until the information truly exists. Creation keeps the full D-KSTC-20 required set. Edit-mode asterisks mark can't-be-blanked; the "not given on form" convention becomes optional rather than a toll for touching a record. The three C1.3 verification audit rows on TEST are retained deliberately — they are the record.

### D-KSTC-24 — Component-lot traceability table (2026-08-03)
kit_lot_component_lots at grain (kit lot x component part x lot): as-written strings are the record, component_id is the normalized kit_components link, UNIQUE (kit_lot_id, part, lot) makes every load path idempotent. Sources: fishbowl_backfill / packing_slip / manual. Same SKU logged twice on one SO: both lots receive the same component-lot set. Writes are RPC/psql-mediated; RLS is SELECT-only until the packing-slip round adds admin/compliance correction policies copied from sibling kit tables.

### D-KSTC-25 — Backfill source is the curated Fishbowl shipping report (2026-08-03)
Per-lot tracking rows; lot_qty == qty_shipped verified 100% on the 2026-08-03 export, cross-checked line-for-line against packing slip S16373. Filter denylists pseudo-products, drops null-lot rows, collapses carton fan-out. Loader is report-first (dry run), preflight-guarded, TEST before PROD, ON CONFLICT DO NOTHING. Lot->SO resolution: bench lots direct (linked sale, else so_as_written); paper lots bridge invoice_as_written -> fishbowl_invoices.invoice_number -> so_number, because the paper books recorded invoices, not SOs (the D-KSTC-11 flip side). Bridge reach = the fishbowl_invoices export window; widen from 2024-01-01 to cover transcribed lots. Rerun the loader on every Fishbowl refresh or transcription batch.

### D-KSTC-26 — Component-lot search and drawer surface (2026-08-03)
Kit Search gains a Component Lot # AND-filter and a ComponentLotLens (exact match first, prefix fallback flagged in the UI); the lens groups by part number because lot strings collide across parts (e.g. one lot number spanning two screw sizes; instructions sheets all lot 0001). KitDrawer gains a Component Lots section ordered by SO line. Read-only round; renders empty until backfill or packing-slip capture populates rows.

### D-KSTC-27 — Paper "Invoice #" is the Fishbowl SO (2026-08-03)
Fishbowl invoice numbers inherit the SO number, so the books' invoice column resolves shipments directly: loader v3 added the invoice_direct path (priority: linked sale / so_as_written, fishbowl_invoices bridge, invoice-as-SO). Backfill result 2026-08-03: 574/646 active paper lots, 6,021 rows, TEST=PROD fingerprint 3f411e7ff9373d832677a55d01c591f5. Remainder tracked in Kit_Backfill_Review_Worksheet: 26 SKU mismatches + 46 era-gap lots; resolution = correct kit_lots (kit_sku_id / invoice_as_written + transcription_notes) then rerun the idempotent loader, TEST before PROD.

### D-KSTC-28 — Packing-slip capture at ship time (2026-08-03)
/kits gains a Packing Slip tab (kiosk + office; PIN-per-save at the bench). packing-slip-extract Edge Function (claude-sonnet-4-6, suggest-never-commit, verbatim transcription, kit-group inference from slip header lines, Notes "Lot:" hint preselects the kit lot). Operator-confirmed grid saves via kit_record_component_lots (SECURITY DEFINER, source='packing_slip', ON CONFLICT DO NOTHING — the table's unique key makes re-uploads idempotent). Slip stored to S3 kit-stc/lots/{id}/packing-slips/ with a kit_stc_documents 'packing_slip' row per affected lot; drawer lists them. kit_lot_component_lots gains admin/compliance UPDATE/DELETE correction policies; INSERT remains RPC-only. Shipping-report loader reruns remain the periodic sweep behind this real-time path. kit_stc_documents additionally gained a narrow kiosk INSERT policy (document_type = 'packing_slip' AND kit_lot_id IS NOT NULL), mirroring the kit_lots_insert_kiosk precedent, so bench-mode slip attachment passes RLS.

### D-KSTC-29 — Slip capture rides Kit Entry (2026-08-03)
The bench logs the kit and uploads the packing slip in one motion (one save, one PIN); the slip is optional and never blocks entry. The slip cross-validates the operator: extracted Order # vs typed SO and extracted kit group vs selected Kit Name render agreement chips, and any mismatch holds the slip portion (kit still saves) so lots are never recorded against the wrong kit. Low-confidence and lot-less lines surface expanded for review; remaining lines confirm behind an expander (suggest-never-commit preserved). Multi-kit slips record only the matching group per entry; re-uploading the same slip for sibling kits is safe (idempotent unique key). The Packing Slip tab remains as the catch-up/repair path for kits logged without their slip; both surfaces share one derivation of the flow (SlipDropzone / SlipReviewGrid / useSlipExtraction).

### D-KSTC-30 — SK203 PDF2 supplement batch (2026-08-03)
A second SK203 PDF log (kits 99431–100074, Mar 2025 – Jul 2026) was missing from the original digitization; workbook v5_5 adds it as the "SK203 PDF2 Supplement" tab (644 rows: 624 active, 20 no-entry; all other tabs data-identical to v5_4). Loaded via the standard kit_stc_load rerun (natural-key upserts), TEST before PROD. The supplement abuts the bench boundary (100074 | 100075); 99011–99430 remains the known SK203 transcription hole. Rerunning the component-lot backfill loader after this batch extends shipped-lot traceability to the new lots via the invoice≡SO direct path (D-KSTC-27). STATUS: loaded TEST + PROD 2026-08-03, both verified identical (1292 lots; 624 active + 20 no_entry added; no pre-existing lot mutated). The load bound 34 catch-up stc_requests to their now-transcribed lots and created 34 kit_installations (all status 'claimed'), authorized as the loader's designed transcription-catch-up behaviour (D-KSTC-19/21); the link passes leave request status untouched; no issuance rows were written, so D-KSTC-22 is unaffected and intakes 60/61/70 remain issuance-less. Party resolution is partial by design (491 of 624 active supplement lots; SO-based resolution is a future pass) and 10 active lots carry an unknown kit SKU as-written with kit_sku_id NULL. The exception headline "Conversion kits with no STC activity" grew 324 → 904 on both environments: +624 new active conversion lots, less the 34 now carrying STC activity, less 10 whose paper rows carry no log date (a null anchor falls outside the D-KSTC-12 baseline). Loader property: ON CONFLICT DO UPDATE re-fires the touch trigger on every staged row, so updated_at on kit_parties/kit_skus/kit_components/kit_sales/aircraft moves on every rerun without content change — never treat updated_at on those tables as a change signal; substantive-column fingerprints are the comparison method.

### D-RMF-06 — RM Forecast view access widened; gate honors multi-role (2026-07-31)
**What:** _rm_forecast_gate() allowed set widened to admin/scheduler/purchaser/
compliance/machinist and now resolves roles via profiles.role OR roles[]
(multi-role, Spec v4.0) — the original gate checked primary role only, which
locked out Sawyer (purchaser as additional role) despite correct frontend
gating. Frontend: 'rmforecast' added to compliance and machinist tab arrays;
canView widened; gated-panel copy updated. Write actions (Needs-data Save,
Correct material, Extract) remain admin/scheduler; part_dimensions RLS and the
Edge Function gate unchanged.
**Why:** Purchaser hit the "Forecast access is limited" panel — tab visible,
RPCs 403. Compliance and machinists need the forecast for material planning and
bar verification.
**Files:** Docs/migrations/2026-07-31_rmf_gate_roles.sql, src/pages/Armory.jsx,
src/components/rmforecast/RMForecastSection.jsx.

### D-KIOSK-01 — Session deactivation scoped to (operator, machine, device); logout reasons recorded (2026-08-05)
Kiosk/Finishing session deactivation is now scoped to (operator, machine, device); handleLogout records logged_out_at + logout_reason ('manual' | 'inactivity' | 'jwt_expiry' | 'session_displaced'). Fixes cascading forced logouts on multi-window tablets and Finishing-page crossfire. Finishing sessions now inserted (upsert removed — no unique constraint on operator_id+machine_id exists). Single-session-per-operator enforcement unchanged by design.

### D-KIOSK-02 — Kiosk hardened for iOS standalone (home-screen icon) launches (2026-08-05)
Expired JWT cleared synchronously before the machines lookup, Retry button added to the machine-error screen, and a visibilitychange/pageshow handler retries failed loads and forces re-PIN if the JWT expired during suspension. Root cause of "Failed to load machine" on tablet icons: isolated standalone storage container holding an expired 8h kiosk token, raced against the async cleanup effect.

### D-KSTC-31 — Slip upload hardening (2026-08-05)
Images are canvas-compressed client-side before extraction (2200px longest edge, JPEG, <=3MB) with EXIF orientation respected; PDFs cap at 8MB with an explicit message. functions.invoke in kiosk mode carries the kiosk JWT exactly like PostgREST calls. Extraction errors surface the underlying failure instead of a generic banner. (Bench report: fetch-level Edge Function failure; both suspects — oversized photo payloads and kiosk-mode invocation auth — are closed by this round.) Measured against TEST 2026-08-05: a kiosk JWT + small payload returns 200; no auth header is refused by the platform gateway (401 UNAUTHORIZED_NO_AUTH_HEADER) and the anon key as bearer is refused by the function itself (401 "Unauthorized") — the latter is exactly what supabase-js sends when the session has expired, because its authed fetch falls back to the anon key rather than failing, so the token is now read explicitly and a dead station sign-in is named instead of sent. Payload wall: a real 5.6MB image extracts fine, 8.3MB and up return "Extraction service error 400" from the model API, and only above the function's own 20MB gate does the operator get an actionable sentence — a phone photo lands squarely in that silent band, which is why 3MB is the target rather than the 20MB ceiling.

### D-KSTC-32 — Confirmation is terminal (2026-08-05)
A successful Kit Entry save replaces the form with the confirmation screen (huge number; "{lot} — {description} · logged by {operator}"; slip and STC result lines) and a single "Add new entry" action that performs a total state reset. The prior stale-form-with-advanced-number behavior invited double-logging and is removed.

### D-KSTC-33 — STC intake at Kit Entry, office mode only (2026-08-05)
A checkbox opens inline intake for the non-derivable fields; the request is created against the just-assigned lot with claimed kit # / part / order # derived from the entry itself, landing status 'matched' from birth. Failure-isolated from the kit save. Kiosk mode never shows it (device identity cannot satisfy intake authorization). Save order is kit → slip → STC, each result line rendering independently; the STC step is validated before the save (and before the kiosk PIN pad) so a request that would be refused never reaches a kit that already has a number. Verified on TEST 2026-08-05 by round-tripping the real RPCs: fixture lot via kit_assign_and_log then stc_create_request with the derived values landed status 'matched', all three claimed fields equal to the derived values, and intake_number sequencing to max+1; fixtures removed and TEST restored to baseline.

### D-INV-01 — FIFO receipt attribution; AVAIL (BARS) reads the view (2026-08-05)
Material consumption now attributes usage FIFO to the oldest receipt row with remaining bars (zero-quantity rows never charged; fully-exhausted lots charge the newest stocked row to keep over-consumption visible). Fixed identically in Kiosk.jsx and MaterialKiosk.jsx — the prior newest-first match piled usage onto stub rows and generated most open reconciliation flags. Armory inventory AVAIL (BARS) now reads the material_availability view's available_bars directly instead of dividing inches by the row's bar length, which mis-scaled lots with mixed bar lengths. Why the division was wrong: the view computes available_inches from material_usage.quantity_used_inches, which the kiosk logs at the bar length the OPERATOR typed, while the divisor is the receipt row's own bar_length_inches — the two disagree whenever a lot's rows carry different lengths, and a null quantity_used_inches makes the derived figure ignore the usage entirely. Verified on TEST 2026-08-05 by running the exact client query chain against three-row fixtures: stub skipped in favour of the stocked row; oldest stocked row with remaining bars preferred over a newer one; newest stocked row taken when all are exhausted. Fixtures removed. Scope note: the fix is forward-only — 22 PROD usage rows already attributed to zero-quantity receipts stay where they are and need a separate data correction. PROD had 20 multi-row lot groups (the population this affects) and zero lot groups consisting only of stub rows, so excluding quantity = 0 orphans no existing consumption.

### D-INV-02 — Inventory summary strip: bars subtotal, and low-stock threshold at 5 (2026-08-05)
Raw Material Inventory summary strip now shows total available bars across the filtered lots (negatives netted, matching the forecast's ON HAND per D-INV-01), and the low-stock threshold moved from <2 to <=5 available bars via the LOW_STOCK_BAR_THRESHOLD constant. Out-of-stock and negative styling unchanged. The subtotal reduces filteredInventoryRows, so it tracks the active filters rather than the whole table. Effect of the threshold change on PROD: amber lots go from 2 to 22 of 178, alongside 13 out-of-stock and 6 negative. Worked example (PROD, 303 Stainless Steel / 0.500 dia): four rows — 2605 at 0, 2581's 144" row at 38, 2617 at 0, and 2581's 48" stub at 2 — subtotal 40 bars, one amber. Same filter on TEST reads 160 across three lots with two amber, because TEST's usage data diverges from PROD; the figure is data, not a regression.

### D-RMF-07 — Purchaser granted full write access on the RM Forecast (2026-08-05)
Purchaser granted full write access on the RM Forecast — part_dimensions INSERT/UPDATE RLS, frontend canWriteDimensions, and the extract-part-dimensions role check all widened to admin/scheduler/purchaser; Edge Function check made multi-role aware (role OR roles[], D-MROLE-02). Compliance and machinist remain read-only. RLS applied by hand to TEST and PROD 2026-08-05; Edge Function redeployed to both (ylzmyjjqibpbqbwjsnqj, luzungoqfuplspzbqctb). NOT included, contrary to the plan for this round: the same-day extraction hardening (tolerant JSON recovery, max_tokens 3000, stop_reason surfaced in 422s). No such changes existed in the working tree — index.ts was unmodified since D-RMF-04/05 and still carries max_tokens 1500 — so the deployed function has the authorization fix only. Record the hardening under its own entry when it is re-applied.

### D-KSTC-34 — Claimed fields derive from the linked lot (2026-08-05)
On the lot-first intake path the Claimed kit #, Claimed kit part, and Order # inputs are removed and derived from the linked lot (shown as a read-only summary); extraction is not authoritative for them. The escape-hatch (unlinked) path retains all three inputs as the request's only identity. RPC contract and edit-mode no-regression validation unchanged.

### D-SCHED-01 — Mainframe machine card queues sort by schedule (2026-08-06)
Mainframe machine card queues now sort by scheduled_start (nulls last, created_at tiebreak), matching Kiosk.jsx and Schedule.jsx. Previously sorted by created_at, so the Mainframe showed a different run order than the kiosk the machinist works from. MachineCard.jsx applies no sort of its own — it renders the parent's order — so the fix belongs in the Mainframe fetch.

### D-DATA-01 — Wrong-job production reattributed: J-000136 -> J-000148; J-000183 re-homed (2026-08-12)
**What:** Operator set up Nexturn 7 for SK4C13S but selected J-000136 (SK4C7S,
WO-2607-0021) and ran the -13s under it: 1,464 pcs across two batches
(machinist-typed sends 491+929 = 1,420; finishing verified 491+973 = 1,464),
PLN-2592-260806-0002, FLN-100159, 16 of 20 staged bars of lot 2592 consumed
(four staging events of 5 — two machine-kiosk, two material-kiosk — confirmed
real against material_loads and a physical rack reconcile; the floor's "15
staged" was off by one event). Corrected via guarded single-block PROD SQL:
finishing_sends, job_materials, material_loads and usage moved to J-000148
(status manufacturing_complete, good_pieces 1420); the last 5-bar usage row
reduced to 1 so the 4 unmachined bars returned to on-hand for normal kiosk
restaging on J-000183; the first usage row's quantity_used_inches repaired
(0 -> 720, blank bar-length field on first load); J-000183 moved from
WO-2608-0036 to WO-2607-0021; J-000136 stripped of lots/counts/timestamps and
cancelled; WO-2608-0036 cancelled empty.
**Why this shape:** The PLN embeds the material lot (2592), not the part, so
physical bin labels stay valid on the -13s. good_pieces must equal the SEND
total (1420, not verified 1464) — ComplianceReview's canAdvance gate compares
the sum of non-rejected send quantities against good_pieces. Batch B's
929-typed / 973-verified delta is machinist under-typing (dock incoming_count
was 973; count_discrepancy 0) and is preserved for compliance. Routing steps
were left untouched on both jobs: nothing in the system marks internal steps
complete (only outsourcing and step-removal flows write them), so all-pending
steps on a finished job is normal state. Soft cancel over hard delete:
audit_logs FK on job_id, and an unbroken J-number sequence for AS9100.
**Also shipped:** Build Summary now excludes cancelled jobs from Ordered/Built.
**Lesson:** material_usage is written at staging time. When splitting a job's
material, keep only consumed bars attributed and RETURN leftovers to on-hand so
the next job stages them through the normal kiosk flow — never pre-attribute
leftovers to the next job, which either double-deducts on restage or requires
floor workarounds.

### D-DATA-02 — Late finishing batches added to closed-out jobs (2026-08-12)
**What:** Two jobs were completed at the kiosk with parts still sitting at the
machine, unsent to finishing, and had already advanced to pending_tco.
J-000143 (SK213-2B, WO-2607-0008, Mazak 4): 5 approved batches totalling 2,162
against a 2,018 target; 298 pcs added as a sixth batch -> 2,460 (+442).
J-000089 (SK247P, WO-2606-0034, Mazak 1): 5 approved batches totalling 2,072
against a 1,639 target; 349 pcs added as a sixth batch -> 2,421 (+782).
Each correction was a guarded single-block PROD transaction: insert a
pending_finishing finishing_sends row inheriting machine, sent_by, PLN and
material lot from the job's last batch, then step the job from pending_tco back
to manufacturing_complete with good_pieces re-derived to the new send total.
Neither job needed material work — material_usage is charged at staging, so the
rack was already correct. co_fulfillment_applied_at was left untouched on both;
CO line quantity_fulfilled was compared before and after.
**Why the step-back:** ComplianceReview's canAdvance gate requires
status === 'manufacturing_complete'. A job left at pending_tco will accept and
approve a new batch but never re-advance, and it stays in the TCO-ready pool
while unfinished parts are in flight. Stepping back is what lets the normal
compliance path close the job out again.
**Why good_pieces is re-derived:** the gate compares the sum of non-rejected
send quantities against good_pieces (falling back to job quantity when
good_pieces is 0), so a stale good_pieces either strands the job or advances it
early. Both corrections guard that every prior batch is compliance-approved,
since a rejected batch makes those two totals diverge.
**Manual Batch is NOT a finishing batch:** the "+ Manual Batch" control on the
WO Lookup job card writes missed_production_entries, which getEffectiveQty ADDS
on top of the tracked count. It is only for parts SkyNet will never otherwise
log (pre-go-live, prior-WO carry-over). Using it for parts that will then flow
through finishing double-counts them. Both transactions guard on
missed_production_entries being empty for exactly this reason.
**Lesson:** kiosk Complete does not verify that everything produced has been
sent to finishing, so an operator can close a job with parts still at the
machine — and the job then advances out of reach of the normal finishing path.
Recovery is always the same two moves: insert the missing send, step the job
back to manufacturing_complete.

### D-DATA-03 — "Taveres" corrected to "Tavares" across data and UI (2026-08-13)
**What:** The Tavares facility was misspelled "Taveres" throughout SkyNet. A
full scan of every text, varchar and jsonb column in the public schema found
exactly two: locations.name ('Taveres Facility') and locations.address
('Taveres Manufacturing Center, Taveres, FL'), both on one row, corrected by
targeted UPDATE. Four source files carried it in copy or literals:
Schedule.jsx (default collapsed group), ScheduleJobModal.jsx (ordering comment
and a spelling-tolerant includes check, now narrowed to 'tavares'), and
PresidentsBridge.jsx (two display strings).
**Latent bug fixed alongside:** Schedule.jsx's collapsedGroups default was the
bare string 'Taveres', but the collapse state is matched with
collapsedGroups.includes(group.name) where group.name is the FULL location name
from the database. 'Taveres' never equalled 'Taveres Facility', so the Tavares
group had never collapsed by default. Now set to 'Tavares Facility'.
**Lesson:** collapsedGroups, and anything else keyed on a location or machine
name from the database, breaks silently when the stored name changes. Prefer
matching on a stable id or code over a display string; where a literal is
unavoidable, it must be updated in the same change as the data.

### D-KIOSK-03 — Per-machine bar-length limits enforced at both kiosks (2026-08-13)
**What:** machines.max_bar_length (numeric inches, NULL = no limit) added on
TEST and PROD; Mazaks seeded at 48, Nexturns at 144, others NULL. Both the
machine kiosk (handleAddMaterial) and the rack kiosk (handleStage) hard-stop
any load whose effective bar length exceeds the machine's limit, where
effective length is the job's recorded bar length if present, else the form
entry. On machines with a limit, a bar length is now REQUIRED before loading —
previously the field could be left blank, which is how zero-inch
quantity_used_inches rows occurred (see D-DATA-01). Bar-length placeholders
show the machine's limit. Blanks are exempt. Optional DB trigger
trg_enforce_machine_bar_length on job_materials backstops every write path
including admin SQL; disable it per-statement for a sanctioned exception.
**Why a column, not a name check:** matching on machine names breaks silently
when names change (D-DATA-03). The limit is data on the machine record, so the
Mazak 7 replacement gets its limit as data entry, not a code change.
**Why max rather than exact:** remnants shorter than the limit are physically
loadable and remnant staging is a supported flow; the rule blocks only bars too
long for the feeder.

### D-JOBMERGE-01 — Job merge (co-production absorb), Round 1 schema + RPCs (2026-08-15)
**Context:** Second attempt at co-production, replacing SKY89's LINK model (reverted, D-JOBLINK-09). New model is ABSORB: the host job keeps its schedule slot, lot, material, finishing chain and documents; a member job is unscheduled (new status 'merged', machine + schedule cleared, jobs_no_machine_overlap never sees it) and holds a claim on the host's output. jobs.quantity is never mutated — run target is derived (host qty + active member claims). Lots attach to the physical run; merge is never a lot event. Host lot/dates stamp onto members only at allocation, after compliance resolves. Cross-WO traceability rides the existing work_order_component_jobs link the cert package builder already reads.
**What:** jobs.merged_into_job_id (+FK, self-merge CHECK, partial index); 'merged' added to jobs_status_check (old auto-named CHECK dropped dynamically); job_merge_allocations table (append-only via is_active; RLS SELECT authenticated via jma_select_authenticated, writes only via RPCs); _job_merge_gate (NULL-uid pass, user_has_role(p_uid, VARIADIC p_roles) otherwise, anon revoked); merge_job_into_host (host pre-start→in_progress, member untouched pre-start only, same component, any machine; inserts wocj link cross-WO); unmerge_job (window closes at host production completion; 'assigned' restores as 'ready'); allocate_merged_batch (atomic, idempotent via allocated_at; guard: host actual_end set + all sends compliance-resolved; fill by WO due date NULLS LAST then job_number; surplus to host WO; outsourced hosts require explicit p_total_good; lockstep member status = host status; stamps host lots/dates on members); merge_host_candidates (single eligibility source for all merge surfaces, SECURITY INVOKER).
**Deploy:** TEST applied 2026-08-15 (verification gate passed). PROD promotion only when Rounds 1–4 are complete — merge without allocation wiring strands members (SKY89 lesson).
**Files:** JobMerge_R1_TEST_Migration.sql.
**Next:** R2 Schedule surfaces → R3 Kiosk → R4 allocation wiring + read-throughs → R5 WO-creation prompt.

### D-JOBMERGE-02 — Job merge scheduling surfaces (2026-08-15)
**What:** New src/lib/jobMerge.js (RPC wrappers merge/unmerge/candidates + shared isMemberEligible/getRunTarget helpers; getRunTarget is the single run-target source the kiosk reuses in Round 3). ScheduleJobModal: when the job being scheduled is member-eligible and merge_host_candidates returns rows, Step 1 shows a promoted "already has an active run" card list above the machine picker; picking one opens a confirmation view (run-target math, allocation note) that calls merge_job_into_host and bypasses the 3-step scheduling flow entirely; footer Next hides in that view. Schedule board: fetchData loads active job_merge_allocations for all visible jobs (allocations query + separate member-job query, client-merged — two-level nesting rule); JobBlockContent shows a Layers badge + qty+N readout on hosts; the selected-job popup shows a merged-quantity readout and a JobMergePanel (module-level component — holds state, so not defined inside Schedule where re-renders would remount it) with host view (member rows: J#, WO, customer, qty, due + Unmerge) and member view (candidate hosts + Merge, window.confirm pattern).
**Why:** The scheduler asked for merge available directly in the scheduling flow (modal Step 1) and on the Schedule screen — the modal card is the "encourage" lever at the moment a duplicate becomes a physical plan. Merged members carry status 'merged' with machine/schedule NULL, so both board queries exclude them automatically; no filter changes needed.
**Deploy:** TEST only, with the D-JOBMERGE-01 migration already applied there. PROD only when Rounds 1–4 promote as a set.
**Files:** src/lib/jobMerge.js (new), src/components/ScheduleJobModal.jsx, src/pages/Schedule.jsx.
**Next:** R3 kiosk run target + combined-run banner; R4 allocation wiring at compliance + effectiveQty host adjustment + traveler/WO Lookup read-through; R5 CreateWorkOrderModal prompt.

### D-JOBMERGE-03 — Paperwork staleness + compliance notifications (2026-08-15)
**What:** jobs gains traveler_printed_at/by, paperwork_changed_at/reason, paperwork_ack_at/by/note. Stale is DERIVED: changed_at newer than both printed_at and ack_at — no clear-flag, reprint or ack self-heals, a later merge/unmerge re-stales past both. merge_job_into_host and unmerge_job (full CREATE OR REPLACE, same signatures) stamp paperwork_changed on host AND member with old→new run-target reason strings and call new _notify_compliance() helper, which inserts user_notifications rows for every active compliance-role holder (user_has_role canonical). New ack_job_paperwork(p_job_id, p_note) records the "continue on existing paper" decision (admin/compliance gate, audit_logs 'paperwork_ack').
**Why:** A merge invalidates the traveler already in the machinist's folder; the notice must be unskippable and the resolution auditable. Historical fleet unaffected (all stamps NULL until a merge touches a job).
**Deploy:** TEST only. PROD with the R1–R4 set.
### D-JOBMERGE-04 — Shop-floor + office paperwork truth (2026-08-15)
**What:** jobMerge.js gains isPaperworkStale (derived: paperwork_changed_at newer than both traveler_printed_at and paperwork_ack_at), fetchActiveMembers, ackJobPaperwork. Kiosk: run target replaces jobs.quantity at every machinist-facing quantity (send-exceed warning, active panel displays, send-modal remaining math, lot-change target, secondary-completion mismatch), plus a combined-run banner (members: J#, WO, customer, qty) and an amber stale-traveler banner — the kiosk is the machinist's notification. Mainframe WO Lookup: jobs select carries merged_into_job_id + paperwork stamps; member rows show "Merged → host J# · WO · machine" (host info resolved in one extra client-merged query); getJobBadges adds a "Traveler outdated" badge; the drill-down gains a compliance/admin "Acknowledge — continue on existing paper" action (ack_job_paperwork RPC, note recorded); printing the traveler stamps traveler_printed_at/by (staleness self-clears). traveler.js: fetchMergeInfoForTraveler export; host travelers show "qty (+N merged = RT run)" and a Combined Run section (member J#/WO/customer/qty/due) between the CO table and Assembly Genealogy; member travelers show a "produced under host" section and read the Machine Process station through the host; fetchTravelerData attaches mergeInfo so the cert PDF path inherits the content. PrintTraveler also stamps the print.
**Why:** A merge invalidates the traveler already sitting in the machinist's folder. Staleness is derived from three timestamps (no clear-flag bugs); resolution is a reprint or a recorded compliance decision; the D-JOBMERGE-03 RPCs stamp and notify server-side so the notice cannot be skipped.
**Known gap (R4):** PrintTraveler.jsx (/print/traveler/:jobId) does NOT go through fetchTravelerData or buildTravelerHTML — it has its own inline job query and its own JSX renderer, so its output carries no Combined Run section and no run-quantity suffix. Its print stamp therefore clears the staleness badge on a printout that is still missing the merge content. Either route it through buildTravelerHTML or drop its stamp before PROD. — RESOLVED by D-JOBMERGE-05 (PrintTraveler now renders the canonical document).
**Deploy:** TEST only, after JobMerge_R3_TEST_Migration.sql. PROD only when Rounds 1–4 promote as a set.
**Files:** src/lib/jobMerge.js, src/lib/traveler.js, src/pages/Mainframe.jsx, src/pages/Kiosk.jsx, src/components/PrintTraveler.jsx.
**Next:** R4 allocation wiring at compliance + effectiveQty host adjustment + member shortfall awareness; R5 WO-creation prompt.

### D-JOBMERGE-05 — PrintTraveler canonical wrapper (2026-08-15)
**What:** src/components/PrintTraveler.jsx replaced in full: the /print/traveler/:jobId route now fetches via fetchTravelerData (complete dataset incl. mergeInfo) and renders buildTravelerHTML into a full-viewport iframe with the original auto-print behavior preserved (toolbar self-hides via .no-print; landscape @page rules come from the built HTML). Print stamp resolves traveler_printed_by from supabase.auth.getUser() since the route runs outside the app shell; stamp is non-blocking.
**Why:** Closes the R3 "Known gap": the route was a 331-line drifted duplicate renderer (job + steps only), and R3's stamp there cleared staleness on a printout missing the combined-run content — the exact failure the staleness system exists to prevent. The route is orphaned (registration is its only in-code reference) but bookmarks keep such routes alive; rendering the canonical document makes both the printout and the stamp truthful. Also removes the Known gap (R4) line from D-JOBMERGE-04 scope — resolved here instead.
**Deploy:** TEST only. PROD with the R1–R4 set.
**Files:** src/components/PrintTraveler.jsx.

### D-JOBMERGE-06 — Merge hover tooltips (2026-08-15)
**What:** WO Lookup member-row machine cells collapse to "Merged → J-xxxxxx" (untruncatable in col-span-2) with the full detail on a native title hover; the "merged" status chip becomes a cyan "Merged" badge carrying the same tooltip (badge objects gain an optional title field, passed through the assembly-path badge renderer with cursor-help). New describeMergeHost(job) helper is the single string source: "Merged into J# · WO# · machine — this job's N pcs are produced under the host run". D-JOBMERGE-04's Known-gap line annotated as RESOLVED by D-JOBMERGE-05 (append-only: original text preserved).
**Why:** The inline host detail truncated; native title is SkyNet's established hover convention (shortfall badges, qty pencil, standalone machine cell). One builder feeding both surfaces keeps the wording from drifting.
**Deploy:** TEST only. PROD with the R1–R4 set.
**Files:** src/pages/Mainframe.jsx, Docs/Decisions.md.

### D-JOBMERGE-07 — Allocation stamps, shortfalls, and notification (2026-08-15)
**What:** jobs.merged_out_good (host's allocated-out total, NULL until allocation). allocate_merged_batch (full CREATE OR REPLACE, same signature): stamps merged_out_good on the host's final update; evaluates shortfalls for every party — members allocated below their ask and the host below its own quantity after surplus — mirroring lib/shortfall.js (idempotent open job_shortfall_resolutions row + has_open_shortfall on job and WO); notifies compliance ("Combined run allocated", part number, total, host/member split, shortfall count, full per-party payload) via _notify_compliance. Outsourced hosts still require explicit p_total_good (manual harness) by design.
**Why:** The sync effectiveQty lib needs the allocated-out number on the row itself; shortfalls must be unskippable at the moment shares become real; compliance owns the paperwork consequences of the split.
**Deploy:** TEST only. PROD with the R1–R4 set.

### D-JOBMERGE-12 — Merged members keep their compliance obligation (2026-08-15)
**What:** jobs.merge_requires_compliance_ack, set by merge_job_into_host when the member was pending_compliance at merge (the merge notification gains a sentence naming the pending review); allocate_merged_batch raises while any active unallocated member carries the flag; unmerge_job clears it (the member returns to its pre-merge status and the normal queue owns the obligation again); new ack_merged_member_compliance(p_member_job_id, p_note) — compliance/admin gate, flag clear, audit_logs 'merge_compliance_ack'. Function bodies extracted from the applied R3/R4 migrations and patched with minimal deltas, not retyped.
**Why:** J-000190 merged while pending_compliance and left the pre-production queue with status 'merged' — an unreviewed order producing pieces. The review is about the ORDER's paperwork, not the physical setup, so merging can't discharge it; blocking allocation (not the merge, not the run) is the control point that doesn't slow the scheduler.
**Deploy:** TEST only. PROD with the promotion set.

### D-JOBMERGE-14 — Explicit allocation + machinist paperwork ack (2026-08-15)
**What:** ack_job_paperwork gate widens to machinist (kiosk "New Paperwork Received" — operator in the note). New _reconcile_merge_shortfall(job, target, produced): below target opens/refreshes the open row + flags; at/above resolves open rows (status='resolved', resolution NULL per CHECK, notes "Superseded by reallocation", resolved_by/at) and recomputes job/WO has_open_shortfall from remaining truth. New set_merge_allocation(host, shares jsonb, total DEFAULT NULL): same readiness + acknowledgment guards as allocate_merged_batch, TCO-closed parties (status 'complete') lock it; shares cover every active member (0..ask), host = remainder ≥ 0; restamps member jobs/allocation rows/merged_out_good, reconciles via the helper, audits 'job_merge_reallocated' with previous vs new, notifies compliance. ack_job_paperwork body extracted from applied R3 and patched, not retyped.
**Why:** The live QL8C62 pair: the ack guard held correctly, but the scheduler had no hand on the split and sales reallocation had no path short of a SQL harness. Shortfall truth must follow the split in both directions or the flags lie.
**Deploy:** TEST only. PROD with the promotion set.

### D-JOBMERGE-16 — Acknowledgment is a worklist, not a gate (2026-08-15)
**What:** allocate_merged_batch and set_merge_allocation lose the D-JOBMERGE-12/-14 acknowledgment guards (bodies extracted from the applied migrations and patched, not retyped; verification gate asserts the guard string is absent while each function's core markers remain). The flag, review section, KPI count, badge, and ack_merged_member_compliance all stand — visibility and audit only.
**Why:** Process-owner ruling after living with the guard on the live QL8C62 pairs: pre-production acknowledgment of a merged member is compliance bookkeeping and must neither hinder nor trigger allocation. The original requirement said exactly that ("even if it does not interfere"); the gate was over-build.
**Deploy:** TEST only. PROD with the promotion set.

### D-SCHED-02 — Overrun jobs stay on the command grid (2026-08-15)
**What:** Schedule.jsx: module-scope isJobOverrun(job) (ongoing status + scheduled_end in the past); the scheduled-jobs fetch gains a fourth or-branch (scheduled_end before the window AND status ongoing) so fully-past ongoing jobs are fetched; getJobBlockStyle and getJobBlockStyleZoomed extend an overrun job's displayed end to now (let jobEnd + reassignment), which makes the block intersect today and ride the existing carryover left-pin; JobBlockContent shows a red pulsing Clock ("Running past scheduled end") on line 1, covering week/zoomed/mini-timeline surfaces with one edit.
**Third extension point (not in the original plan):** getJobsForMachineDay's WEEK branch duplicates the jobEnd computation and rejects jobEnd < dayStart, and it runs BEFORE getJobBlockStyle. Without the same extension there, every job the new fourth or-branch fetches (end before the window start) was filtered out before reaching the fixed style function — the fetch and the render fix would not have met. The zoomed branch of the same function needed nothing: it delegates to getJobBlockStyleZoomed. Three copies of this jobEnd ladder now exist; a shared resolveDisplayEnd(job, fallbackEnd) is the obvious next consolidation.
**Why:** A job running past its scheduled_end fell off a grid that starts today — invisible while physically occupying a machine. The extended bar is display-only; scheduled_start/end are untouched, so unmerge/reschedule/audit semantics are unaffected. Stale ASSIGNED jobs (never started, window fully past) still vanish — separate surface, logged as an open question.
**Deploy:** TEST only; frontend-only, no migration.
**Files:** src/pages/Schedule.jsx.

### D-NAV-02 — Page survives refresh (2026-08-15)
**What:** App.jsx currentPage initializes from localStorage ('skynet.currentPage', try/catch guarded), persists on every change, and a one-shot effect validates the RESTORED value against role access after the profile loads (schedule/customer_orders/armory/certs fall back to mainframe when blocked; unknown keys pass through; live navigation is never policed — the effect runs once via ref). The effect sits below the canAccess* declarations because it reads them in its dependency array.
**Why:** currentPage was plain state, so refresh reset everyone to Mainframe. localStorage persistence is the minimal fix; converting pages to real routes (deep links, back button) remains a future option and would supersede this.
**Deploy:** TEST only; frontend-only.
**Files:** src/App.jsx.

### D-SCHED-03 — Missed-slot jobs pin to today (2026-08-15)
**What:** Schedule.jsx: MISSABLE_STATUSES (ready/assigned/pending_compliance) + isJobMissedSlot (slot fully elapsed, never started) + getMissedPinSpan — the single source for the synthetic pinned span (today 00:00 + 2h) used by getJobBlockStyle, getJobBlockStyleZoomed, and getJobsForMachineDay's week branch, so the three paths cannot diverge. Fetch gains a fifth or-branch (scheduled_end before the window AND status in the missable set). Pinned blocks render only in today's column, amber + dashed via a getJobBlockColor override (covers every surface), with an amber AlertTriangle ("Missed slot — never started. Drag to reschedule.") in JobBlockContent. Blocks stay draggable (drag-to-reschedule is the recovery action) and openable (popup → Unschedule works). A slot missed earlier today renders at its real position in amber, no pin. Display-only — scheduled_start/end untouched.
**Why:** D-SCHED-02 covered running overruns; never-started jobs whose window passed still vanished — the more dangerous class (forgotten vs attended work). Chosen over auto-return-to-pool so the scheduler sees the miss in machine context and recovers it in one drag.
**Accepted trade-off:** the pin is absolute (today's midnight), not relative to the viewed window, so a pin-eligible job is now absent from PAST-week views where it previously rendered at its real slot — the pin follows the recovery action, not the history. Scrolling back to find where a missed job was originally scheduled no longer works; the job's real scheduled_start/end are still intact in the popup and the database.
**Deploy:** TEST only; frontend-only, no migration.
**Files:** src/pages/Schedule.jsx.

### D-SCHED-04 — Command board live projection (2026-08-15)
**What:** Schedule.jsx: module buildProjection(jobs) — per machine, sorted by scheduled_start: actual_end truncates the bar (machine freed; covers ALL post-machine statuses, fixing finishing-stage jobs holding their row to scheduled_end); ongoing extends to max(scheduled_end, now); queued work pulls forward/pushes back to the chain cursor (floored at now, durations preserved, gaps compressed) but ONLY once the chain has a live anchor — an idle machine's future plan never moves. Consumed via one projectedSpans useMemo by getJobBlockStyle, getJobBlockStyleZoomed, getJobsForMachineDay (day membership follows the projected span), and JobBlockContent (live time line; ⏩ FastForward marker with the original scheduled start in its tooltip; ✓ extends to machine-done with "Machining complete — in finishing"). Missed-slot jobs are excluded from chains (pins occupy nothing) and pins now apply only while today is on screen — past windows render missed jobs at their real slots (resolves the D-SCHED-03 history-browsability note). Display-only throughout: scheduled_start/end untouched; drag, popup, and conflict checks use the real schedule.
**Why:** "The command view should be a live view of what is going on at the kiosks." A job whose machining finished early still blocked its machine row (truncation only covered complete/manufacturing_complete), and the queue behind a freed machine never compressed. Live-anchor gating keeps deliberate future plans stationary.
**Known edge (unfixed, by design of this round):** the queued branch is a plain else — it catches ANY job that is neither ongoing nor actual_end-stamped, including a complete / manufacturing_complete job whose actual_end was never stamped. On a machine with a live anchor such a job would be "pulled forward" to now, i.e. finished work displayed as upcoming. Normal kiosk completion always stamps actual_end, so this only bites on data repaired by hand or by an interrupted completion. One-line fix if it ever shows up: skip terminal statuses in the else branch (treat them like actual_end using scheduled_end). — RESOLVED by D-SCHED-05 (pull-eligibility allowlist).
**Deferred:** minute-tick re-render so "now"-based spans drift between refetches; a per-job pin flag if the scheduler ever needs a queued job exempt from compression.
**Deploy:** TEST only; frontend-only, no migration.
**Files:** src/pages/Schedule.jsx.

### D-SCHED-05 — Projection integrity: allowlist, fixed maintenance, historic windows (2026-08-15)
**What:** buildProjection's queued branch inverts to an allowlist — only MISSABLE_STATUSES production jobs (`!is_maintenance`) are pull-eligible; every other fall-through (terminal rows missing actual_end, queued maintenance windows, exotic statuses) keeps its real span, renders unprojected, and advances the chain cursor. New windowEndsBeforeToday()/getLiveSpan() gate: all four projection consumers (both positioners, the machine-day filter, JobBlockContent) receive null on windows ending before today, so past weeks render the raw schedule everywhere — closing the queued-behind-running history gap the same way D-SCHED-04 closed the missed-pin one.
**Why:** A bare else pulled finished-but-unstamped work forward as future work; planned maintenance is an appointment, not a queue entry (a production overrun colliding into a maintenance window now renders as a real visual conflict — true information); and projection is a live lens that must never rewrite history. To let maintenance compress instead: drop `&& !j.is_maintenance` in the pull branch (sole change).
**Narrower maintenance test than the rest of the file:** the pull branch tests `!j.is_maintenance` only, while Schedule.jsx's own isMaintenanceJob() is `is_maintenance || work_order.order_type === 'maintenance'`. A legacy maintenance row with the flag unset but the WO typed 'maintenance' would still be pull-eligible. Kept narrow deliberately so the documented one-token knob above stays accurate, and because create_maintenance_atomic sets the flag (Schedule.jsx:493 and Mainframe.jsx:312 both find maintenance by the flag alone). Widen to the isMaintenanceJob test if such rows turn up.
**Gate granularity is the WINDOW, not the day:** zooming into a past day inside the current week still projects, because weekDates still contains today. Only paging to a window that ends before today falls back to raw. Consistent between week and zoomed views of the same window.
**Deploy:** TEST only; frontend-only.
**Files:** src/pages/Schedule.jsx.

### D-SCHED-06 — Completed-at-kiosk visuals + started-early pull-back (2026-08-15)
**What:** getJobBlockColor's gray-out (bg-gray-700/50 opacity-60 — the legend's Complete swatch) now also fires on actual_end, so finishing-stage jobs read as done on the machine row; the JobBlockContent ✓ becomes an emerald CheckCircle ("Completed at kiosk — parts in finishing" / "Complete"). buildProjection's ongoing branch starts a running job at actual_start when stamped — started-early work pulls back to reality instead of rendering as future work while it runs (mirror of the D-SCHED-02 overrun gap); 30-minute span floor; the chain cursor still holds at the running job's projected end, so queued work behind it correctly stays put.
**Why:** A machining-complete job wore bright priority green with a faint text check, and a host started ahead of its Sunday slot sat un-pulled at Sunday with scheduled times while physically running — both lies on a board whose whole purpose is now live truth.
**INERT for production jobs — jobs.actual_start is never written by the machine kiosk.** The kiosk stamps setup_start on Start Setup and production_start on Start Production (Kiosk.jsx 1947/2484/2640/3012/3053); the ONLY writer of actual_start anywhere in src/ is Finishing.jsx:1491 (pickup modal, finishing jobs). So the pull-back fires for finishing-stage ongoing jobs and for hand-set rows, and is a no-op for the case that motivated it (a production host started early on Nexturn 4) — that job's real start lives in production_start. Deliberately left as specified rather than widened, because the correct source is a judgement call across three columns with different meanings: in_setup jobs have setup_start but no production_start, and ONGOING_STATUSES includes in_setup / pending_passivation / in_passivation. Options: `j.actual_start || j.production_start` (running work pulls back, setup phase does not), or `j.actual_start || j.production_start || j.setup_start` (the machine is occupied from setup, which matches what the row is claiming). Pick one and the edit is a one-liner.
**Deploy:** TEST only; frontend-only.
**Files:** src/pages/Schedule.jsx.

### D-SCHED-07 — Ongoing start reads the real kiosk stamps (2026-08-15)
**What:** buildProjection's ongoing branch derives a running job's live start through setup_start → production_start → actual_start → scheduled_start (machine-occupancy order). Board fetch already selects *, so no query change.
**Why:** TEST rows proved actual_start is never stamped by the live kiosk flow (in_progress J-000098 carried setup/production stamps only; completed J-000134 had actual_end with actual_start null), making the D-SCHED-06 pull-back read an always-null field. A host started a day ahead of its slot now renders from its true Saturday start instead of tomorrow.
**Scope note:** the read-through covers the ONGOING branch only. The actual_end branch still starts at scheduled_start, so a job that ran early and is now finished keeps a left edge at its planned start while its right edge sits at actual_end — a still-wrong bar for started-early COMPLETED work (J-000134 class). Left alone deliberately: this round's evidence and VERIFY are about the running case, and widening the same read-through to the actual_end branch is a one-line follow-up if the truncated bars look wrong on the board.
**Deferred:** stamping jobs.actual_start at kiosk Start Production going forward (data hygiene — feeds the S5 traveler actual-dates backlog item and cost-model cycle recovery) is a separate kiosk-flow decision, not a board concern.
**Deploy:** TEST only; frontend-only.
**Files:** src/pages/Schedule.jsx.

### D-SCHED-08 — Completed bars carry their real occupancy span (2026-08-15)
**What:** buildProjection's actual_end branch derives the bar's start through setup_start → production_start → actual_start → scheduled_start (same occupancy order as D-SCHED-07's ongoing branch), with a 30-minute floor; truncated still keys on the raw actual_end vs scheduled_end.
**Why:** A started-early-then-finished job rendered half-real — actual right edge, planned left edge — so the bar's width misrepresented the work's true duration on the machine.
**Deploy:** TEST only; frontend-only.
**Files:** src/pages/Schedule.jsx.

### D-SCHED-09 — Completions never rewrite the schedule (2026-08-15)
**What:** Dropped trg_repack_on_completion + its function — a pre-projection DB-side pull-forward that physically rewrote the machine queue on completion into manufacturing_complete/complete (row evidence: every scheduled_start on Nexturn 4 equals its predecessor's actual_end plus seconds). Rebuilt jobs_no_machine_overlap with the predicate inverted to the physically-occupying allowlist (ready/assigned/pending_compliance/in_setup/in_progress), DEFERRABLE INITIALLY DEFERRED as before; post-machine rows (pending_tco, pending_passivation, …) keep their historical ranges without guarding machines they've left.
**Why:** Completing J-000098 fired the repack, which pulled J-000135 into J-000134's still-constraint-active pending_tco window — exclusion violation, completion aborted. Two compression systems existed: the trigger mutating the plan, and D-SCHED-04..08 displaying compression without touching it. One survives: the projection. The schedule is the plan — the permanent record for plan-vs-actual — and the inverted predicate also unblocks scheduling fresh work onto a machine that freed early.
**Deploy:** TEST now; PROD with the promotion set (this migration joins the R1–R4 consolidation).
**Files:** DB only.
### D-JOBMERGE-13 — Compliance acknowledgment surface for merged members (2026-08-15)
**What:** ComplianceReview gains a "Merged — awaiting pre-production acknowledgment" section (flagged members with part/description, job #, WO/customer, qty and host context; Acknowledge → ack_merged_member_compliance RPC, then refetch + onUpdate; amber header styled on the Lot-Change Paperwork pattern, self-hides when empty, loaded and refreshed with the component's other fetches); WO Lookup member rows carry an amber "Awaiting compliance ack" badge beside the cyan Merged chip (flag added to WO_LOOKUP_SELECT); fireAllocationIfHost treats the migration's new allocation raise as a quiet expected outcome — the section is the loud surface.
**Why:** J-000190 merged while pending_compliance and vanished from the review queue with an unreviewed order (Pending Compliance card read 0). The D-JOBMERGE-12 migration preserves the obligation and blocks allocation; this round makes it visible and actionable.
**RPC called with both parameters** (p_member_job_id + p_note: null) rather than the member id alone: it matches D-JOBMERGE-12's documented two-arg signature and works whether or not p_note carries a DEFAULT, where omitting it fails if it does not.
**Deploy:** TEST only, after JobMerge_R5_TEST_Migration.sql. PROD with the promotion set.
**Files:** src/components/ComplianceReview.jsx, src/pages/Mainframe.jsx.

### D-WOLOOKUP-01 — Verified qty cells always show produced/ordered (2026-08-15)
**What:** Every Mainframe job qty render drops the `eq.qty !== job.quantity` condition — any job with verified production shows produced/ordered (613/613), not a bare quantity that hides whether the number is an order or a count.
**Why:** A perfectly-filled host read "613" — indistinguishable from an unstarted job's order quantity. Live find during the combined-run walk.
**Five renders, not three — and the three specified were not the reported ones.** The brief's anchors resolve to the Active Jobs view (assembly-grouped job line and non-assembly job line) and the Standalone Finishing grid, all above the Work Order Lookup modal. The WO Lookup drill-down carries its OWN two qty columns (assembly path and no-assembly fallback, the same pair that carry the merge machine cells and badges), which the three anchors do not reach — so applying only those would have left J-000098 reading a bare "613" in the exact surface the finding came from. All five converted; the deeper-indented WO Lookup pair was edited first, since their blocks are indentation-shifted copies and a shallower anchor substring-matches the deeper site.
**Numbering:** the D-WOLOOKUP series had only suffixed entries (DOCDEL01, ROLLUP01-03, CANCELLED01); -01 is the first free plain number, following the precedent of D-SCHED-01 coexisting with D-SCHED-ZOOM01.
**Deploy:** TEST only.
**Files:** src/pages/Mainframe.jsx.

### D-JOBMERGE-15 — Allocation modal + kiosk paperwork ack + KPI + traveler order (2026-08-15)
**What:** Pending Compliance KPI adds a merged-awaiting-ack count (head-count query, same pattern as lot-change paperwork). Kiosk stale-traveler banner gains "New Paperwork Received" → ack_job_paperwork with the operator in the note (machinist gate from D-JOBMERGE-14). Traveler: Customer Orders section relocates after the routing steps, before Notes — one renderer, every surface. handleAckMergedMember fires fireAllocationIfHost on success, closing the gap where all batches resolved while the acknowledgment guard was up. New MergeAllocationModal (host rows in WO Lookup, scheduler/admin/compliance): distributable total from approved sends, typed member shares capped at ask, host as live remainder, Apply → set_merge_allocation (restamps, reconciles shortfalls both directions, audits with previous vs new, notifies compliance). Host detection is one ids-only query on job_merge_allocations alongside the lookup's existing merge resolution, kept in a Set.
**Why:** The live QL8C62 pair proved the ack guard works and exposed both gaps at once: nothing re-fired allocation after acknowledgment, and the scheduler had no hand on the split — the second explicit request for allocation control. Sales reallocation and short-run redistribution now take one modal instead of a SQL harness.
**Two unverifiable-from-repo dependencies:** D-JOBMERGE-14 is not in this log and set_merge_allocation appears nowhere in Docs/ or src/, so the RPC's parameter shape — p_shares as an array of {job_id, qty} — is taken from the brief and cannot be checked here. If PostgREST rejects the call, the payload shape is the first thing to look at. Same for ack_job_paperwork's machinist gate, which the kiosk button now depends on.
**Layers was missing from Mainframe's lucide import** — the Allocation button would have thrown at render (bundlers do not catch undefined JSX identifiers, so the build was green either way). Added; worth remembering that a clean `npm run build` is not evidence that a new icon resolves.
**Deploy:** TEST only, after JobMerge_R5b_TEST_Migration.sql. PROD with the promotion set.
**Files:** src/pages/Mainframe.jsx, src/pages/Kiosk.jsx, src/lib/traveler.js, src/components/ComplianceReview.jsx, src/components/MergeAllocationModal.jsx (new).

### D-JOBMERGE-17 — Ack informational · allocation from both rows · lookup warning retired (2026-08-15)
**What:** ComplianceReview: the ack→allocate chain and the retired raise's quiet-regex entry are removed; the merged-awaiting-ack section's copy drops every blocking claim ("Informational worklist — allocation is not blocked"). MergeAllocationModal converts to a hostJobId prop and self-fetches the host's basics, so member rows can open the run's allocation across WOs; Mainframe renders the Allocation button on member rows (merged_into_job_id) in both action areas, passing the host id. The WO Lookup traveler-outdated badge, both Ack affordances, and handleAckPaperwork are removed — staleness lives at the kiosk (banner + New Paperwork Received) and in Compliance Review; stamps and every other surface unchanged.
**Why:** Process-owner ruling after living with D-JOBMERGE-12/-15: the acknowledgment is compliance bookkeeping, not a gate — it must neither hinder nor trigger. The member J-000144 had no path to the run's allocation because its host lives on another WO. The lookup warning duplicated surfaces that already own the message.
**Mainframe no longer imports lib/jobMerge at all** — removing the badge, both affordances and the handler left isPaperworkStale and ackJobPaperwork with zero references, so the whole import line went. Both helpers remain live elsewhere (Kiosk banner, ComplianceReview); nothing in the lib was orphaned.
**The four batch/job allocation triggers are untouched** (handleApproveBatch accept + reject paths, handleApproveJob, handleApproveAndPrint) — only the ack-path trigger from D-JOBMERGE-15 came out, so a host still allocates the moment its last batch resolves.
**Deploy:** TEST only, after JobMerge_R6_TEST_Migration.sql. PROD with the promotion set.
**Files:** src/components/ComplianceReview.jsx, src/components/MergeAllocationModal.jsx, src/pages/Mainframe.jsx.

### D-DEPLOY-01 — PROD promotion of the 2026-08-15 set (2026-08-15)
**What:** Single-transaction replay of the seven TEST-verified migrations in application order (D-JOBMERGE-01/-03/-07, D-SCHED-09, D-JOBMERGE-12/-14/-16) with per-section gates plus a master census gate; pre-flight checklist (absence of new objects, presence of prerequisites) + archived rollback material (repack trigger/function, old overlap constraint, status CHECK) + mandatory status-array diff before the run. Frontend: one branch carrying merge R2–R6, D-SCHED-02..08, D-NAV-02, and the day's UI corrections, merged after DB COMMIT.
**Why:** Migrations before code, one motion, PROD never partial.
**Deploy:** PROD.

### D-AISCHED-01 — Historical run-stats layer (2026-08-15)
`part_machine_stats` + `family_machine_stats` views over jobs actuals (endpoint math; 5-min/30-day sanity fence excludes data-correction artifacts); `parts.family_key` added, NULL until the seeding pass — the family view returning 0 rows is expected and harmless; `v_schedule_estimate_accuracy` establishes the pre-AI baseline retroactively (weekly MAPE + on-time rate). Views-as-API: React reads views, never raw aggregates. Zero new data capture. finishing_sends waypoint-derived intra-run rates (the D-COST-31 method) are Phase 2. Migration: `Docs/migrations/2026-08-15_ai_scheduler_phase1.sql`, TEST→PROD.

### D-AISCHED-02 — AI proposal rail (2026-08-15)
`schedule_ai_runs` (full snapshot stored per run for audit) + `schedule_ai_proposals` with open/applied/dismissed/superseded/expired lifecycle; dismissal reasons captured as the preference-loop substrate. The Edge Function writes nothing; the authenticated scheduler's client inserts and updates under RLS via `_schedule_ai_gate()` (NULL-uid pass, `user_has_role(uid, VARIADIC roles)` for admin/scheduler, anon revoked — the `_rm_forecast_gate`/`_job_merge_gate` pattern). Staleness per Matt: NO wall-clock expiry (April's day is interrupt-driven; suggestions must wait for her). A proposal greys presentationally when its target machine's queue fingerprint (`evidence.queue_fp`, ordered job ids at snapshot time) no longer matches live; open proposals from a previous calendar day sweep to `expired` on panel open; a new run supersedes the runner's still-open proposals.

### D-AISCHED-03 — schedule-advisor Edge Function (2026-08-15)
`claude-fable-5` with extended thinking (budget 8000 / max_tokens 16000), single-shot snapshot→envelope, strict-JSON-by-prompt with defensive fence-strip parse, JWT + multi-role gate (admin/scheduler via profiles.role OR roles[]), reject-before-spend (shape + 1 MB cap + empty-pool short-circuit), reuses the existing ANTHROPIC_API_KEY secret. Covenants: unassigned-only, capable-machines-only (also ENFORCED server-side — violating placements are dropped and noted in data_gaps), evidence basis on every placement with estimate_only capped at medium confidence, pending_compliance treated as the NORMAL pool state (scheduling precedes compliance review by design — never caveated), shortfall jobs risk-listed not placed, drift-corrected durations declared, policies honored with conflicts surfaced. Extraction functions stay on claude-sonnet-4-6.

### D-AISCHED-04 — Uncle Bob advisor panel (2026-08-15)
Right-side drawer in Schedule.jsx behind `FEATURES.AI_SCHEDULER`; UI label "Uncle Bob" (T2's reprogrammed T-800 — takes orders from a human, learns as it goes; header Help popover explains the name and links the scene: https://www.youtube.com/watch?v=bOLGXgZ8ffE). All code names stay `schedule-advisor`. Apply routes the proposal through the EXISTING unified ScheduleJobModal (prefilled machine/date/time) → applySchedule → reschedule_with_cascade, so the human is scheduled_by and all live validation applies; applied_with_edits is detected by comparing the saved machine/start against the proposal. Dismiss captures an optional reason. Standing rules (scheduler_policies) managed in the panel footer, injected into every snapshot. Autonomy Level 0 of the agreed ladder; promotion to L1+ gated on v_schedule_estimate_accuracy, acceptance rate, and on-time rate vs the pre-AI baseline.

### D-AISCHED-05 — Part family nomenclature (2026-08-15)
family_key format `<stem>-<MATCODE>` (SK2600-SS style, Matt-approved). Stem rule R1 (alpha prefix + series token, S-number internal). Material precedence: description keyword > section header keyword > prefix inference (section headers bleed across sub-tables). Corrections from Matt's review of proposal v0.1→v0.3: ZG is ALUMINUM, never titanium — Skytanium is Skybolt's trade name for 7075 aluminum (interchangeable); ZG alloy is 6061 or 7075 with 7075 the Skytanium default; the word "titanium" appears nowhere in the Rev 81 pricing guide. R-token = Ring Handle: the ringed stud is a DIFFERENT machined part (ring is purchased and assembled in), so ring variants get their own family (`<stem>R-<MAT>`, 7 families / 106 parts) and purchased retaining rings are excluded from machining stats. -B suffix = externally anodized: a FINISH flag that rides along (finishing-send routing signal), never a family split. Workbook: SkyNet_Part_Family_Proposal_v0_3.xlsx (498 families / 2,465 sellable PNs). Seeding against the parts table export is a separate guarded pass, TEST first — recorded when it runs.

### D-AISCHED-06 — Shift handling for the advisor (2026-08-15)
No shift_calendar table: the person who would maintain it (the scheduler) is exactly the person never present for off-hours work, so it would rot. The advisor plans inside the hardcoded 07:00–16:00 Mon–Fri window and leans on jobs.requires_attendance — unattended jobs may run past the window (lights-out), attended may not — and states the assumption in every briefing. Observed actual worked hours derived from kiosk_sessions is the Phase 2 upgrade path (observed beats declared).

### D-AISCHED-07 — Streaming transport for schedule-advisor (2026-08-15)
**What:** schedule-advisor now streams SSE instead of returning a buffered response: heartbeat comments every 10s while the model generates, then exactly one `result` event carrying the same { model, envelope, usage } shape, or one `error` event. Fast-path failures (auth, validation, empty pool) remain plain JSON. The panel replaced supabase.functions.invoke with a fetch-based SSE reader (JWT + anon key headers, AbortController outer guard at 300s); everything downstream of the envelope is unchanged. Function still writes nothing (D-RMF-05); covenants and server-side enforcement unchanged.
**Why:** First live TEST runs failed with browser 502s. Function logs showed workers alive ~200s at 44ms total CPU before `EarlyDrop` — pure network wait on a Fable 5 extended-thinking generation that legitimately runs 2–4 minutes on a real board. A buffered response cannot outlive the gateway window; moving bytes can. Ceiling is now the runtime's own wall clock; if a board ever outgrows that, the Phase 2 background-run pattern (respond-then-persist) is the escape hatch.
**Files:** supabase/functions/schedule-advisor/index.ts, src/components/schedule/AIAdvisorPanel.jsx.

### D-AISCHED-08 — Fable 5 thinking API shape (2026-08-15)
**What:** The schedule-advisor Anthropic request now sends `thinking: {type:"adaptive"}` + `output_config: {effort:"high"}` instead of `thinking: {type:"enabled", budget_tokens:8000}`. Constant THINKING_BUDGET replaced by THINKING_EFFORT ("high").
**Why:** First post-streaming run returned Anthropic API 400: "thinking.type.enabled is not supported for this model. Use thinking.type.adaptive and output_config.effort" — claude-fable-5 (Mythos-class) scales its own thinking to the problem via adaptive + effort rather than a fixed token budget, which also fits a scheduler whose boards vary in complexity. Supersedes the "budget 8000" detail in D-AISCHED-03 on this point only; everything else in -03 stands. The streaming transport (D-AISCHED-07) surfaced the API error in-band within seconds — working as designed.
**Files:** supabase/functions/schedule-advisor/index.ts. Function redeploy only; no frontend or database change.

### D-AISCHED-09 — Capability sources & precedence (2026-08-15)
**What:** Machine eligibility for the advisor is now the union of three sources, in order of authority: (1) HISTORY — part_machine_stats rows prove capability, durations row or not; (2) STANDING RULES — an active scheduler_policies entry naming a part/family on a machine grants capability, model-mediated: evidence.basis "policy" with the rule quoted verbatim in evidence.policy, server-verified by literal containment of the machine's name or code in the rule text, confidence capped at medium without run history; (3) MASTER DATA — part_machine_durations, demoted from gatekeeper to suggestion. The snapshot builder unions sources 1+2's data structurally (capable_machines[] entries carry sources[], est_minutes_from_history) and sorts history-first; the job's own jobs.estimated_minutes now rides in the snapshot as the machine-agnostic fallback. Duration precedence: history-derived > master-data scaled > job estimate (uncorrected, said so) > none (scheduler sets the time). Part-number-first identification is baked into the envelope schema (risks and placements carry part_number; briefing/rationale lead with it) — the ad-hoc "use the part number" standing rule can be retired.
**Why:** First live run: seven pool jobs, sparse master data, zero placements — history was structurally invisible (attached only inside durations entries) and an explicit standing rule ("QL4-BASE can go on Carlos' machines (Mazak 1 and 2)") could not grant capability; the server guard would have deleted a compliant placement. Matt's directive: history > standing rules > master data. This also removes master-data backfill as a prerequisite: parts with prior runs unblock automatically; true first-timers are covered by one standing rule or April's manual path (the agreed new-part arrangement).
**Files:** src/lib/scheduleSnapshot.js, supabase/functions/schedule-advisor/index.ts, src/components/schedule/AIAdvisorPanel.jsx. No database changes.

## D-RPT-01 — Reports module is registry-driven with universal view / restricted export (2026-08-17)
Reports live in a `public.reports` registry table; each report is backed by a dedicated Postgres view named in `source_object`. Adding a report is a single migration (registry row + view) with no frontend redeploy. Every authenticated role can view every report whose `view_roles` is empty; CSV export is restricted to `export_roles` (Phase 1: admin, president, scheduler) via `canExportReports()` in `src/lib/roles.js`. Registry writes have no RLS policies by design — migrations/service role only. anon is fully revoked on the registry and all report views. Kiosk routes never mount the authenticated header, so no kiosk suppression work exists.

## D-RPT-02 — Report CSV output contract is frozen (2026-08-17)
The open-demand CSV replaces a file consumed by the weekly scorecard automation, which fingerprints files by header signature (`co_number, fishbowl_so, customer_po, customer_number`). Contract: headers come verbatim from the registry `columns` array (exact snake_case, exact order); dates are bare `YYYY-MM-DD`; nulls are empty strings; UTF-8 with NO BOM (fingerprint must start at byte 0); numbers raw; RFC 4180 quoting. Any column rename is a coordinated change with the weekly scorecard, never unilateral.

## D-RPT-03 — scheduled_finish cast ::date in report_open_demand (2026-08-17)
Sole deviation from the validated `Skybolt_SkyNet_Backlog_v1_1.sql`: `MAX(j.scheduled_end)` is timestamptz, which PostgREST serializes with a `T` and offset, violating D-RPT-02. The view casts it `::date`. All other joins/columns ported verbatim — several encode hard-won corrections (customer name via `customers`, jobs excluding `cancelled`/`merged`).

## D-RPT-04 — Report runner paginates to exact count and fails loudly on mismatch (2026-08-17)
PostgREST caps responses (~1000 rows), and a silently truncated CSV feeding the cash forecast would understate demand invisibly. The runner takes an exact count first, pages with `.range()` under the registry's `order_by` spec (stable ordering is required for correct pagination — the view's own ORDER BY does not survive LIMIT/OFFSET), retries once on drift, then throws with an explicit "do not use partial results" error surfaced in the UI. An empty result renders as an explicit "0 rows" state, never a blank table.

## D-RPT-05 — Uncle Bob Reports Advisor deferred to Batch B (2026-08-17)
An AI advisor panel in the report result view (admin/president/scheduler), reusing the schedule-advisor pattern (dedicated Edge Function, claude-fable-5, SSE + heartbeat). Deferred so Batch A ships independently. Deterministic summaries (`summarize()` in `src/lib/reports.js`) are the Phase 1 "what is this telling me" layer and remain the fallback.

## D-RPT-06 — Uncle Bob Reports Advisor is read-only commentary, gated to export roles (2026-08-17)
The Reports result view gains an AI advisor panel backed by a `report-advisor` Edge Function (claude-fable-5, adaptive thinking, high effort, SSE with 10s heartbeats per D-AISCHED-07). It mirrors the schedule advisor: the function writes nothing, and the authenticated client owns all `report_ai_runs` audit inserts. The advisor proposes nothing and has no Apply path — it reads and comments. Visibility is gated to REPORT_EXPORT_ROLES (admin, president, scheduler), narrower than report view access, because AI commentary on customer and backlog data is a different disclosure than the numbers themselves. `report_ai_runs` is append-only (SELECT+INSERT policies on own rows only, no UPDATE/DELETE) per the AS9100 traceability posture.

## D-RPT-07 — Advisor envelope carries aggregates plus a bounded sample, never the full result set (2026-08-17)
`buildReportEnvelope()` sends computed aggregates (totals, groupings, past-due and no-work-order breakouts capped at 15 lines each, top-10 rankings), the deterministic `summarize()` output, and an evenly-spaced sample of at most 40 rows with the sample's own provenance note. The full result set never leaves the browser. This bounds cost and exposure, and it makes the model reason over computed truth instead of re-deriving totals from raw rows. The system prompt requires the model to treat unsampled rows as unknown and to declare such limits in `data_gaps`.

## D-RPT-08 — The advisor is strictly additive to the frozen CSV path (2026-08-17)
`src/lib/reportAdvisor.js` imports only `summarize()` from `src/lib/reports.js`; it never touches `toCsv`, `runReport`, `reportFilename`, or `downloadCsv`, and advisor state never gates the Download button. An advisor failure surfaces an inline error that explicitly states the report and export are unaffected. The deterministic summary cards remain the Phase 1 "what is this telling me" layer and render independently of whether the advisor has been run, succeeded, or is visible to the user at all. Rationale: the weekly scorecard depends on the CSV; nothing experimental may sit in its path.

## D-RPT-09 — Advisor system prompt encodes the make-vs-buy caveat as a hard rule (2026-08-17)
SkyNet tracks manufactured demand only; purchased parts never receive a work order and correctly never appear in these reports. An AI reading backlog data will otherwise reliably misread that absence as a data-quality gap. The `report-advisor` system prompt names this as the single most important thing to get right and forbids characterizing SkyNet's backlog coverage as a problem. It also carries the shop's part-number-first standard and the fact that `pending_compliance` is a normal pre-scheduling state. Interpretation of coverage gaps belongs downstream in the weekly scorecard, not in this panel.

## D-SCHED-10 — Parts/Day Duration Calculator (Aug 18, 2026)

Step 3 of the Schedule modal gains a "Parts per day" input. Duration = qty ÷ rate × 24h × 1.10 (+10% buffer), rounded up to the whole hour (min 1h), written into the existing days/hours fields. Rate auto-suggested from up to 10 most recent completed runs of the same part using jobs.time_per_unit (minutes/piece, production_start → actual_end), weighted by pieces (good_pieces, fallback quantity). Suggestion prefers runs on the selected machine; falls back to all machines with the basis labeled in the UI. Prefill fires on entering Step 3 only when the parts/day field is empty; it never overwrites an existing non-zero duration (edit mode safe). Rate is fully editable; manual days/hours entry unchanged and authoritative. Client-side only — no schema changes.

## D-SCHED-11 — View-Only Command Access for Customer Service (Aug 19, 2026)

customer_service added to canAccessSchedule (App.jsx). Read-only enforcement rides the existing president/viewer pattern: canEditSchedule remains admin/scheduler only, and Schedule.jsx gates all mutations (drag/reschedule, maintenance, merge/unmerge, split, AI scheduler actions) on the canEdit prop. Nav button, D-NAV-02 restore validation, and page mount all key off canAccessSchedule, so no other changes were required. Primary-role check only — a user with customer_service in roles[] but a different primary role does not gain access. No schema or RLS changes shipped; RLS SELECT coverage for customer_service verified separately on TEST.

## D-SCHED-12 — Close Read-Only Write Leaks in Command (Aug 19, 2026)

D-SCHED-11 testing revealed the president/viewer read-only pattern had ungated write paths in Schedule.jsx, present since before customer_service was added: the unified ScheduleJobModal render, the unscheduled-pool Schedule button, list-view row click/drag (edit mode), and the job detail panel action buttons (maintenance Edit Schedule/Close; regular Edit/Adjust End Date/Unschedule). All are now gated on canEdit, with the modal render itself gated as a master guard so any future ungated opener fails closed. Drag handlers (handleDrop, handleListDropOnMachine) and toolbar actions were already guarded. Client-side enforcement only — RLS write policies do not distinguish scheduler roles from other authenticated roles; server-side hardening deferred to a dedicated RLS round (candidate: role checks in reschedule_with_cascade and jobs UPDATE policies).

## D-SCHED-13 — Parts/Day Retrofit in Adjust End Date Modal (Aug 19, 2026)

The D-SCHED-10 parts/day calculator is now available in the Adjust End Date modal so already-scheduled jobs can be re-durationed from history without unscheduling. Typing a rate computes end = locked start + qty ÷ rate × 24h × 1.10 (ceil to hour, min 1h) and writes it into the New end field; all existing modal machinery (cascade preview, D-DATE-03 late warning, running-job future-end validation, change_end_with_cascade RPC) operates on the computed value unchanged. Throughput logic extracted to src/lib/scheduling.js (fetchPartThroughputRuns, computePartsPerDaySuggestion, partsPerDayToMinutes) and ScheduleJobModal refactored onto the same helpers — single source of truth, no drift. Suggestion basis for the end-date modal is the job's assigned machine (falls back to all machines, labeled). No auto-apply in this modal: the field starts empty and the suggestion is display-only, since retrofit is a deliberate human pass.

## D-RPT-10 — Job Efficiency (Daily) Report (Aug 19, 2026)

New registry-driven report (slug job-efficiency, view report_job_efficiency): one row per job currently in_progress or completed in the last 7 days, with part_number first. Current parts/day = finishing-sends total over elapsed run time for running jobs (suppressed under 1h elapsed), or 1440 / time_per_unit for completed jobs. History = piece-weighted average of up to 10 most recent prior completed runs of the same part, per-row LATERAL with self-exclusion — the identical basis to the D-SCHED-10/13 scheduler suggestion. variance_pct = (current − history) / history; sorted worst-first, no-history rows last (these are the machinist-estimate candidates). View runs as owner (matches report_open_demand posture); granted to authenticated, revoked from anon/PUBLIC. Registry insert idempotent via ON CONFLICT (slug). All roles view; admin/president/scheduler export. Client summarizer added to SUMMARIZERS. SQL applied manually via Supabase SQL Editor (TEST → verify → PROD), never via CC.

## D-SCHED-14 — Current Parts/Day on Production Dashboard (Aug 19, 2026)

Active Jobs rows on the Production Dashboard show the current run rate (≈ N/day) beside finished/target quantity. Rate = finished × 86,400,000 / elapsedMs, where finished is the dashboard's existing pieces-passed-finishing metric (finishing_complete verified_count + missed_production_entries) and elapsedMs runs from production_start. Suppressed for in_setup, under 1h elapsed, or 0 pieces — same junk-rate guard as the D-RPT-05 report's running-job calc. Display-only; no schema changes. Known basis nuance: the report's running-rate uses total finishing_sends quantity while the dashboard uses verified finishing_complete counts + missed entries, so the dashboard reads slightly more conservative mid-run; both converge at completion.

## D-RPT-11 — Uncle Bob Envelope for Job Efficiency Report (Aug 19, 2026)

Slug-specific SAMPLE_COLUMNS and AGGREGATORS blocks added to src/lib/reportAdvisor.js for job-efficiency, replacing the generic fallback envelope. Aggregates carry computed truth per D-RPT-07: variance distribution (median/min/max) with single-run-history count as the thin-history caveat, behind-pace jobs (variance ≤ −10%, up to 15 full lines), well-ahead jobs (≥ +25%, up to 10 — retrofit candidates), the no-history worklist (up to 15, with the observed-current-rate count flagged as machinist-estimate seeds), and history-but-no-current-rate rows (data gaps). All line objects lead with part_number. No edge-function changes — report-advisor is envelope-generic and report_ai_runs.report_slug is free text. Bounded payload preserved: aggregates cap at 15/10/15/10 lines plus the standard 40-row evenly-spaced sample.

## D-RPT-12 — Sales Reports: Drop Calendar (8wk), By-Part Rollup, WIP Near-Term Supply (Aug 19, 2026)

Three registry-driven reports from the 18 Aug handoff: v_report_production_drop_calendar (linear Mon–Fri spread of remaining qty across the scheduled window — deliberately no S-curve), v_report_drop_calendar_by_part (aggregates the collapsed view, never re-joins the week spread — the §7.1 row-multiplication trap), and v_report_wip_near_term_supply (pending_tco deliberately excluded per §6.2). All views WITH (security_invoker = on) plus v_report_week_labels. View SQL verbatim from the validated handoff; applied manually via SQL Editor. Registry: slugs drop-calendar-8wk / drop-calendar-by-part / wip-near-term; view_roles and export_roles = admin/president/scheduler/customer_service/purchaser (handoff Q1: roles[]-aware via userRoles). Handoff header contradiction resolved: CSV keeps stable wk1..wk8 names (automation contract, D-RPT-02 philosophy); UI headers show W/E dates from the labels view; acceptance criterion 6 amended accordingly. Reports.jsx gains per-slug presentation config: standing notes + pull timestamp, customer/salesperson filter (filtered CSV gets _filtered filename suffix), client-side column sort, and row highlights (risk/late; past-due/parked). Deterministic summarizers include the §7.1 integrity check (qty_remaining must equal total_in_window; mismatch renders a do-not-quote failure narrative). Known limitation, accepted: with current authenticated-read RLS on base tables, security_invoker does not yet yield zero rows for excluded roles at the API layer — role gating is registry/UI-level until the deferred base-table RLS round (see D-SCHED-12); acceptance criterion 2 amended. TEST-first waived by Matt for this round (additive read-only); pushed to main and test directly. Excluded-role zero-rows, finishing_lag_days measurement, unassigned-jobs exception report, and Open Machine Capacity (§9) deferred.

## D-SCHED-15 — Scheduling onto DOWN Machines (Aug 19, 2026)

DOWN/OFFLINE machines are now selectable in Step 1 of the Schedule modal so their queues can be pre-loaded during expected-short downtime (driver: BM-2 air line repair, Aug 19). Silent hard-disable replaced with informed consent: red styling and a "DOWN — schedulable" badge in Step 1, plus a red warning banner in Step 3 before confirm stating that dates hold only once the machine runs. This also resolves a path inconsistency: drag-drop always allowed dropping onto DOWN machine rows (no guard in handleDrop) while the click path blocked them — both paths now behave identically with the same warning. Display-only change; scheduling writes are unchanged. Consistent with the D-RPT-12 drop calendar, which already flags jobs on non-running machines as risk rows ("dates hold only once the machine runs"). Note: the modal's DOWN detection uses machines.status only; Schedule.jsx's richer isMachineDown (ongoing downtime logs + active unplanned maintenance) is not consulted in the modal — acceptable, since those sources normally set machines.status via the kiosk flow.

## D-PARTHIST-01 — Armory Part History Modal (Aug 19, 2026)

Part cards in the Armory Products and Parts tabs gain an un-gated History button (visible to all roles with tab access, including read-only president/viewer) opening PartHistoryModal: full job history for the part (jobs.component_id key, most recent 300 with exact count and truncation flag), summary tiles (jobs/completed/open counts, good pieces, scrap with rate, historic parts/day), a per-machine run-rate breakdown, and a traveler-style print window. Rate basis is the D-SCHED-13 shared helper (computePartsPerDaySuggestion from lib/scheduling): completed runs with time_per_unit > 0, standalone-finishing jobs excluded; merged/cancelled jobs display with badges but never enter totals. Per-run display rate is 1440/time_per_unit. Read-only feature, no schema or RLS changes. Purchased parts show a forward-looking note — PO/receiving history is a planned future round once purchasing data lands.

## D-PARTHIST-02 — Part History Status Basis and Derived Run Rates (Aug 19, 2026)

D-PARTHIST-01 gated all Part History metrics on status = 'complete', which in SkyNet means past TCO, not past the machine. Jobs sitting at manufacturing_complete or pending_tco — the normal resting state for weeks — fell out of both the completed filter and ACTIVE_STATUSES, so SK203C22B reported 0 completed, 0 good pieces, and no run rate against ~37,000 real pieces. Basis corrected to PRODUCTION_DONE_STATUSES (manufacturing_complete through complete, plus incomplete, which represents real pieces made on a short-closed job); IN_FLIGHT_STATUSES covers pending_compliance through in_progress; cancelled and merged display with badges but never enter totals. This realigns the modal with fetchPartThroughputRuns, which gates on time_per_unit > 0 and never filtered on status — the D-PARTHIST-01 status gate was an addition on top of the shared basis, not part of it.

Second defect: time_per_unit is written only by the kiosk completion path and only when production_start is present, so legacy and alternate-path rows carry NULL and showed no rate despite having full production dates. Added effectiveTimePerUnit, which prefers the recorded value and otherwise derives it from production_start → actual_end ÷ good_pieces — the identical calculation Kiosk.jsx performs at completion, so no new basis is introduced. Derived rates render with a ~ prefix and a tooltip, and the summary caption reports how many of the weighted runs were derived. Runs with no production_start remain unrated and are surfaced with a count plus a pointer to the kiosk job-history admin edit, which recomputes time_per_unit when the dates are filled in. Weighted average still comes from computePartsPerDaySuggestion; runs are normalised before being handed to it so the helper stays single-source-of-truth. Frontend only, no schema or RLS changes.

Open follow-up: the D-RPT-10 job-efficiency view (report_job_efficiency) and its LATERAL history subquery may carry the same status assumption. Not verified in this round; flagged for a dedicated pass.

## D-PARTHIST-03 — Amendment to D-PARTHIST-02: Derived Rate Denominator (Aug 19, 2026)

D-PARTHIST-02 describes effectiveTimePerUnit as "the identical calculation Kiosk.jsx performs at completion." Precise: identical to the completion path (Kiosk.jsx:3592-3620), which divides by finishingTotal and writes that same value as good_pieces in the same update — denominator and good_pieces are one variable. Not identical to the admin-edit path (Kiosk.jsx:3799-3805), which divides by good + bad. No practical divergence: the admin edit writes a non-NULL time_per_unit whenever its guard passes, so rows it has touched never reach the derived fallback, which fires only on NULL time_per_unit. Denominator held at good_pieces — it matches the completion path and the computePartsPerDaySuggestion weighting basis, so changing it to good + bad would introduce drift from the shared helper. Raised by CC during D-PARTHIST-02 verification.

### D-JOBMERGE-18 — Documents attachable from the merged-ack card (2026-08-19)
**What:** The "Merged — awaiting pre-production acknowledgment" section in
Compliance Review gains an Add Document action, reusing AddJobDocumentModal
(typed picker + opt-in save-to-part) rather than a second upload path. An
attached-document count renders on the card once one or more documents exist.
**Scope:** The document attaches to the MEMBER job, not the host. The member
keeps its own work order, customer, and cert path after a merge; the host is
resolved for display only. A document on the host would not follow the member's
paperwork.
**Not a gate:** Acknowledge remains independent of whether a document is
attached. D-JOBMERGE-13 defines this section as informational and explicitly
does not block allocation; requiring a document would change that contract.
Revisit if compliance wants the merge itself to carry a documentation
obligation.
**No schema change:** job_documents already carries every field used.

## D-LOT-01 — In-Place Material Lot Correction (Aug 20, 2026)

A mis-keyed material lot had no supported correction: lotAllowed blocked a differing lot on both kiosks and both add paths were write-once, leaving Remove + Add as the only route. handleRemoveMaterial hard-deleted the job_materials row with no awareness that its lot was already embedded in the minted PLN, so the PLN kept the wrong lot and propagated it to finishing_sends and a printed traveler (J-000188: PLN-2580-260818-0001 against material lot 2605, undetected for two days; the delete also stranded a phantom material_usage charge against the wrong lot, double-counting consumption).

Correction is now a first-class action via the correct_job_material_lot RPC (SECURITY DEFINER, granted to authenticated, revoked from anon/PUBLIC), which atomically rewrites job_materials.lot_number, the PLN's lot segment (anchored on the -YYMMDD-NNNN tail so the date and sequence are preserved and hyphenated lot numbers survive), every finishing_sends row carrying the old PLN or old material lot, and re-points material_usage at the correct receipt using the D-INV-01 FIFO rule, logging an inventory_warning when no receipt matches. Both kiosk mismatch modals become a fork rather than a dead end: correct the typo, or declare a physical lot change and route to the existing Switch Lot split. The distinction is the machinist's to make — a typo means the bars never changed and the PLN should follow the correction, while a physical change means real pieces were cut on lot 1 and must keep their own PLN; no rule can infer which from the data. The rack kiosk offers correction only and directs physical changes to the machine, where good pieces can be declared. handleRemoveMaterial is now blocked once a PLN exists, closing the path that caused this.

Deliberately not done: material_loads is left untouched by the correction. It is the append-only record of what was actually keyed at the rack, its lot_number is not rendered in any UI, and rewriting it would destroy the evidence that a correction occurred — the audit_logs material_lot_corrected entry carries the before and after instead.

## D-LOT-02 — Multi-Load Guard, Silent Pre-PLN Correction, Fork De-Emphasis (Aug 20, 2026)

Field review of D-LOT-01 (RQ-57753498: 8 loads on lot 2631 over two weeks, 4,025 accepted pieces) showed the one-tap typo correction was offered in a state where it could not be legitimate: with one recorded load all material is a single physical batch and a lot correction is coherent regardless of whether the typo claim is true, but with multiple loads bars were drawn against the lot identity repeatedly and a retag rewrites confirmed history. Correction is therefore offered only when the job has at most one material_loads row; at two or more, both kiosk modals present only the switch path plus an admin-escalation note. Enforcement lives server-side in correct_job_material_lot v2 (v1 signature dropped — adding a parameter would otherwise create a second overload): post-PLN, more than one load raises unless p_force is passed by admin/compliance (checked inline against profiles.role and roles[]) or auth.uid() is NULL (SQL Editor — the deliberate escalation path). The guard applies only once a PLN exists; pre-PLN corrections always pass, because before minting nothing downstream carries the lot.

That same pre-PLN property drives the second change: a differing lot entered before production start is now corrected silently through the RPC (audit entry still written) with staging or the add continuing uninterrupted — typo versus physical change is a distinction without a difference until a PLN exists, honoring the no-stoppage principle with zero prompts in the common early-catch case. At the rack this required patching the stale local existing.lot_number after the RPC, since the write-once update reuses the pre-fetched object and would otherwise resurrect the old lot. hasPln was removed from the rack mismatch state as definitionally true post-edit. The fork's filled primary button was also removed — both options are equal-weight bordered buttons so neither reads as the default continue — and the D-LOT-01 removal-guard alert now describes the real recovery route (Add Material with the correct lot) instead of a nonexistent row button. The row-level Correct Lot affordance remains deferred. material_loads undercounting (dropped fire-and-forget writes, D-LOT-01 forensics) fails safe here: an undercount can only widen the correction window, never block a legitimate one, and the guard is advisory UI plus a force-able server check rather than a traceability record.

### D-LOT-03 — WO-2610-0042: J-000380 voided and retagged to blank lot 50346; J-000391 blanks deducted by verified count (2026-10-27)
**What:** Data correction by SQL, rehearsed on TEST against a seeded replica of the PROD rows, then applied to PROD. J-000380 (SK4-15P, Bolt Master 1) retagged from blank lot 47927 / dash 2" to 50346 / 15 — PLN-47927-261022-0003 → PLN-50346-261022-0003 under the D-LOT-01 tail-preserving rule, FLN-100340's production and material lot fields to match, job_splits.old_lot_number backfilled with 47927 (split_job_lot_change reads job_materials, which blank-lot jobs do not have) — then voided the way ComplianceReview's reject path does: status cancelled, compliance_outcome rejected, good_pieces 0, and FLN-100340 rejected 0 good / 0 bad so it leaves the compliance queue (fetchPendingBatches does not filter by job status). J-000391 given blank_lot_number 50346 / blank_dash 15 so the Finishing station's consume_blank_lot fires on every verified batch; consumption backfilled for FLN-100338 (352) against the SK4PB15 receipt (12,000 → 352 used; the 686-pc final batch deducts itself when Harry verifies it); the 1,000-blank kiosk Add Material charge voided (quantity 0, linked to that receipt so it is no longer an orphan) and its unknown_lot reconciliation flag resolved. material_loads untouched (D-LOT-01). Five audit_logs rows carry marker D-LOT-03 with before-snapshots.
**Why:** Scott keyed 47927 (the SK4P3 2" unmarked blank, SK4PB3-4037) at production start on Oct 22 and caught it on Oct 23. The kiosk's lot-mismatch fork (D-LOT-01/02) offers Correct Lot only where a job_materials row exists; a Bolt Master job started from the blank-lot modal has none, so the only route was Switch Lot, which requires at least one made piece — hence a 1-pc placeholder, a phantom batch (incoming 1, verified 0, Harry's note asking for the entry to be deleted), and a continuation job whose prefill landed in the bar-style Add Material screen ("Blank Studs - 4000 Series / N/A"). That left J-000391 with no blank identity (no finishing deduction — SK4PB15 lot 50346 showed 0 used), a floating 1,000-blank charge that link_unknown_lot_usage would never link (material type and size mismatch, D-INV-07) and that the next blank receipt under lot 50346 of any size would have auto-linked, and PLN-47927 on the WO's cert trail (the Cert Repository reads every job on a WO, cancelled included). Matt's call Oct 27: void and retag J-000380; deduct J-000391 by finishing verified count (Blanks Phase 2), not the kiosk count.
**Follow-ups, not done here:** (1) Correct Lot for blank-lot jobs — the kiosk fork should rewrite jobs.blank_lot_number / blank_dash and the PLN the way correct_job_material_lot does for job_materials, so a mis-key never needs a placeholder piece; (2) the lot-change continuation on a BM job should open the blank-lot modal, not Add Material; (3) decide whether the Cert Repository should exclude cancelled jobs; (4) sweep: on PROD as of Oct 27, 17 BM jobs past setup carry no blank_lot_number and 97 material_usage rows carry no receipt.
**Files:** Docs/migrations/2026-10-27_D-LOT-03_j000380_void_retag_j000391_blank_deduction.sql; Docs/migrations/2026-10-27_D-LOT-03_TEST_seed.sql (TEST only); Docs/Decisions.md.

## D-STKREQ-01 — Warehouse Stock Requests: a second demand source, not a fake customer (Aug 20, 2026)

The warehouse (Assembly role, signed-in PCs) needed a way to ask for a build of a stock part they'd run out of. Modeling the warehouse as a customer was rejected: customer_orders requires a Fishbowl SO (co_number is CO-<customerId>-<fishbowlId>), feeds v_sales_weekly_report_v3 / v_sales_mts_production / report_open_demand and weekly Fishbowl reconciliation, and its lifecycle ends in shipment. A stock request never ships and is not a sale. Instead, stock_requests is a separate table (part, qty, priority, mandatory reason, status open → allocated → complete / cancelled, nullable work_order_id) whose open rows are merged into the Demand tab as amber STOCK lines beside CO lines, grouped by part, so April sees customer demand and warehouse demand for the same part on one row and builds one WO. Consumption reuses the existing stock model: selected requests pre-fill additionalForStock (→ work_orders.stock_quantity), zero CO lines still derives order_type='make_to_stock', and allocate_stock_requests links the rows after the WO exists. Lifecycle follows the WO via a status trigger: complete/shipped/closed closes allocated requests; cancelled returns them to open (mirrors the CO-allocation release semantics). Reason is mandatory at both layers — the modal blocks submit and create_stock_request raises on a blank — because the database doesn't trust the form (same discipline as kit_assign_and_log). Roles: create/cancel admin+assembly (requester may cancel own while open), allocate admin+scheduler, all via SECURITY DEFINER RPCs with NULL-uid SQL-Editor passthrough; table has SELECT-only RLS and no direct writes. Assembly gained read-only access to the Customer Orders page (canAccessCustomerOrders migrated to hasRole per D-MROLE-02) so the button lives where demand lives; CAN_EDIT_ROLES unchanged, so assembly sees no CO write controls. April may still edit the stock qty in Create WO after the request pre-fills it; the request is allocated regardless (informational semantics, per D-JOBMERGE-13). Deferred: finished-goods min-stock rules that auto-raise a request (the D-REPLEN-01 analogue), and surfacing allocated-request quantity on the WO detail. Migration: Docs/migrations/2026-08-20_stock_requests.sql (TEST 2026-08-20).

**Implementation notes (deviations from the round brief, both narrow):** (1) DemandView memoizes the CO-line and stock-request splits rather than filtering inline in the CreateWorkOrderModal props. The modal's demand-prefill effect depends on both arrays, so a fresh array identity on every DemandView render would re-run the effect and reset selectedAssemblies — wiping any quantity April had already edited in the open modal. The existing preselectedCoLines was memoized for exactly this reason. (2) The allocate-failure branch in CreateWorkOrderModal sets the modal's error banner and then calls onSuccess?.(), which unmounts the modal in DemandView — so that message is not actually reachable by the user today. The stale-request case is still safe (the RPC raises rather than double-allocating, and the WO is already committed), but making the warning visible needs the parent's setActionStatus, i.e. threading a warning argument through onSuccess. Left as specified; tracked here rather than silently redesigning the shared modal's callback contract.

### D-JOBMERGE-19 — Run surfaces show combined targets; order surfaces unchanged (2026-08-19)
**What:** Production Display active rows and Mainframe MachineCard tiles now
compute their denominator as jobs.quantity + SUM(active job_merge_allocations
.requested_qty), matching the Kiosk's getRunTarget semantics. Merged rows get
a cyan denominator + explanatory tooltip. The Production Display dropdown
gains a "Combined run" table (host + members with WO/customer/qty) above the
CO allocation table, lazy-loaded on expand for hosts only.
**Principle:** order surfaces (WO rows, CO tables, member job rows) keep
per-job/per-order quantities; run-progress surfaces show the combined target.
The numerator on these surfaces was already combined — all production and
finishing for a merged run lands on the host job — so the mismatched
denominator overflowed the bar and misstated pacing.
**Data path:** bulk ids-only allocation queries mirroring each surface's
existing rollup pattern (two-level nesting rule); no schema change, no RPC
change. MachineCard falls back run_target ?? quantity so un-enriched callers
degrade to prior behavior.
**Known remaining (deliberately out of scope):**
1. ScheduleJobModal duration math uses job.quantity (lines ~111/~711) — a host
   scheduled BEFORE a merge keeps its pre-merge runtime estimate; scheduled_end
   and Uncle Bob pacing understate the combined run. Needs its own round:
   touching duration interacts with D-SCHED-13/14 and proposal staleness.
2. Whether merge_job_into_host should extend host estimated_minutes/
   scheduled_end server-side at merge time — same round as (1).
3. PresidentsBridge assembly ratios divide through-finishing by component
   job.quantity; a merge-host component job transiently inflates the ratio
   until member shares allocate back post-compliance. Revisit if observed.

### D-SCHED-16 — Stale-schedule detection via schedule_qty_basis (2026-08-19)
**Problem:** merges (and unmerges/splits) change a run target without any
prompt to revisit the host's end date; estimates understate combined runs,
mis-feeding BEHIND flags and Uncle Bob.
**Mechanism:** jobs.schedule_qty_basis records the run target each schedule
was computed from, written by a BEFORE INSERT/UPDATE trigger whenever
scheduled_end changes — covering both cascade RPCs, resizes, and Uncle Bob
applies with zero client writes. Staleness is DERIVED (basis ≠ current run
target on a scheduled job), never a flag to clear, per D-JOBMERGE-04's
precedent. Null basis (legacy, never re-saved) reads as not stale.
**Scheduler flow:** amber badge on stale bars; "Run target changed" section
in the Command page Messages drawer; one click opens Adjust End Date with the
recommendation pre-filled from the live run rate (accepted finishing over
elapsed production time, D-SCHED-14 gates: ≥1h, >0 pcs), falling back to
D-SCHED-13 history. Non-stale opens never auto-move anything. Both rate
sources now carry one-click Use buttons. Saving through the normal cascade
path records the new basis and the alert self-extinguishes.
**Also closed:** ScheduleJobModal duration math now uses getRunTarget
(D-JOBMERGE-19 known-remaining #1); whether the merge RPC should extend host
estimates server-side (#2) is RESOLVED by this decision: it should not — the
best estimate input (live rate) doesn't exist at merge time, and the
alert-and-review flow keeps the scheduler in charge.
**Deliberately informational:** staleness blocks nothing — the run is
physically underway; the cost of ignoring it is a wrong estimate, which is
what the worklist nags about.
**Numbering:** issued as D-SCHED-16; the round brief said D-SCHED-15, which
was already taken by Scheduling onto DOWN Machines (2026-08-19). Code comments
in this round cite D-SCHED-16 to match.
**Implementation notes (two deviations from the round brief, both narrow):**
(1) The brief asserted the scheduled-jobs fetch used select('*') so
schedule_qty_basis would arrive for free. That holds for the week-window
fetch (which feeds the grid bars and the bar-click modal) but NOT for
loadAllScheduledJobs, which used an explicit column list — and that is the
array the stale worklist filters. Left alone, the Messages section and its
badge would have been permanently empty and worklist-opened modals would
never compute a live rate. That select now uses `*` plus its existing joins,
matching the week-window fetch's convention in the same file: naming the new
column explicitly would have hard-failed the whole list-view query (PostgREST
400) on any database where the migration had not yet been applied, turning a
dormant feature into a broken page. With `*`, a pre-migration database simply
yields a null basis, which reads as not-stale by design. (2) Edit 2.4's target line lives in Step3Duration, a
sibling component that does not receive the new members prop, so members is
threaded through from ScheduleJobModal; as written the label would have
thrown ReferenceError on Step 3 render (esbuild does not catch this — only
lint/runtime does).

### D-SCHED-17 — Kiosk shows scheduled end; machinist change requests (2026-08-19)
**What:** The Kiosk Active Job header now leads with the job's scheduled end
(customer due date remains as a secondary line). For non-maintenance jobs the
date is tappable and opens a Request End-Date Change modal: requested end +
optional reason, inserted into schedule_change_requests with source='kiosk'
and the signed-in operator as requested_by. The scheduler's existing SKY57
Messages drawer picks it up with no scheduler-side changes — the table's
source CHECK already permitted 'kiosk'; only the kiosk half was unbuilt.
**Guards:** one open request per job (header shows "Change requested → date";
the modal shows the open request instead of allowing a duplicate). Production
jobs request rather than write — a direct scheduled_end write from the kiosk
would bypass the downstream cascade. Maintenance jobs keep their existing
direct Extend Duration flow, unchanged, by design.
**Relation to D-SCHED-16:** when the scheduler applies a request through the
normal end-date path, the schedule_qty_basis trigger records the new basis —
the two features compose without either knowing about the other.
**Numbering:** issued as D-SCHED-17; the round brief said D-SCHED-16, which
this log had already assigned to stale-schedule detection. The brief's
"Relation to D-SCHED-15" line was likewise retargeted to D-SCHED-16, since
schedule_qty_basis landed under that number and D-SCHED-15 is Scheduling onto
DOWN Machines.
**Open at time of writing — RLS:** unverified from the repo, as the schema
dump captures no policies. The kiosk clears expired JWTs and falls back to
anon, so it is likely writing as the anon role, while schedule_change_requests
was built for the scheduler's authenticated production-meeting flow. If the
insert is refused, the table needs an INSERT policy covering whatever role the
kiosk runs as, modelled on the policies already permitting kiosk writes to
audit_logs, machine_downtime_logs, finishing_sends, and kiosk_sessions.

### D-SCHED-18 — mergeAllocs is scope-complete, not window-scoped (2026-08-20)
**Bug:** false "Run target changed" alerts for merged hosts scheduled outside
the visible week (J-000142: displayed 3,507 → 2,000; true state 3,507 →
3,507, not stale). mergeAllocs was fetched for visible-week boardIds, but
D-SCHED-16's staleScheduled derives from allScheduledJobs (unwindowed);
missing map entries degraded getRunTarget to bare quantity via the `|| []`
fallback.
**Fix:** the active-allocation fetch is now unfiltered — one complete map for
every consumer (bars, popup, Adjust End Date modal, ScheduleJobModal members,
worklist). Cheap: active merges are tens of rows.
**Lesson (recurring class):** `|| []` / `|| 0` fallbacks convert MISSING data
into EMPTY data silently — third instance (Sales Dashboard views, merged run
targets on Production Display, now this). When a derived computation spans a
wider scope than the data fetch that feeds it, the fallback manufactures a
wrong-but-plausible answer instead of an error. Check scope alignment when
wiring any map keyed by job id.
**Numbering:** issued as D-SCHED-18; the round brief said D-SCHED-17, which
this log had already assigned to the Kiosk scheduled-end / change-request
round. The brief also referred to stale detection as D-SCHED-15; that number
is Scheduling onto DOWN Machines, so both this entry and the new code comment
cite D-SCHED-16, where schedule_qty_basis actually landed.

## D-DOWN-01 — Machine-DOWN banner at the kiosk, and reconciling three DOWN signals (Aug 21, 2026)

A machine carrying an open machine_downtime_logs row could become permanently DOWN with no UI path to clear it. The Machine Ready control lived in the else-branch of `activeJob ? … : orphanedDowntimes.length > 0 ? …`, so any active job made it unreachable, and the only other path — Activity-Log click-to-edit — lists only downtimes whose job_id matches the active job. MZ-5 hit both at once in PROD: an Aug 14 downtime attached to RQ-53613719 while J-000208 ran on the machine from Aug 19, accruing seven days of phantom downtime before being closed by SQL on Aug 21 (end_time set to Aug 19 12:00 EDT, midday of the day the tool was actually repaired, rather than now(), so the duration stays honest for downtime reporting). The fix decouples the DOWN presentation from the active-job branch: a slim collapsed strip renders above the job panel whenever orphanedDowntimes is non-empty, carrying the reason, start time, a Details toggle listing every open row, and Machine Ready for operators. Slim and collapsed by explicit requirement — the banner must not crowd job information — with the existing full-screen DOWN panel retained for the no-active-job case, where nothing else competes for the space. No data-layer change was needed: loadOrphanedDowntimes was already machine-scoped with a realtime subscription; the rows existed and simply were never rendered.

Root cause of the stranding was a fourth path: handleFinishingSend performs no ongoing-downtime review, while Complete Job has a review_downtimes step, so a job could leave the machine with its downtime still open. That is now a warning rather than a block, deliberately — the downtime is machine-level and a job may legitimately move to finishing while the machine is still down; the banner, not a gate, is what keeps the record visible. Separately, machines.status, open downtime rows, and active unplanned maintenance jobs are three independent DOWN signals ORed in MachineCard, but every clear path wrote status='available' unconditionally without consulting the others — the reason MZ-5 read 'available' in machines while the board showed DOWN. handleClearMachineDown now checks for a live unplanned maintenance job before clearing the machine flag and tells the operator when it deliberately holds DOWN. Deferred: an admin resolve control on the Mainframe MachineCard so a stuck machine can be cleared without walking to the kiosk, and the symmetric guard on the maintenance-complete paths (Schedule.jsx and the kiosk maintenance completion), which still clear status='available' without checking for open downtime rows.

## D-SHORT-07 — Shortfall cards reported unfulfilled balance as customer impact (Aug 21, 2026)

The Shortfalls tab labelled J-000139 "1 of 1 CO lines short by 750" on a job that produced 1,175 against a 750-piece allocation. getWOFulfillmentSummary computes remaining as quantity_ordered − quantity_fulfilled, and quantity_fulfilled only posts when a job enters pending_tco via trg_fulfill_co_on_tco (D-SHORT-05) — so any job with an open shortfall, by definition not yet through TCO, reports its entire order as short. buildImpactSummary then summed those remainders under the words "short by". J-000184 showed the same defect at larger scale, claiming 2,751 short on a 430-piece job, that figure being the outstanding balance on a 3,000-piece allocation whose covering job (J-000093, 5,293 good pieces) sat at manufacturing_complete with fulfillment not yet fired.

Exposure is now computed as max(0, Σ active allocations − projected production), where projected production sums non-maintenance jobs on the WO: those past the machine contribute getEffectiveQty (the precedence chain job_effective_qty() mirrors in SQL, so outsourced and finished counts are right), those in flight contribute their target, flagged isProjection so the UI can say so. Status sets mirror PartHistoryModal per D-PARTHIST-01 — machining finishes at manufacturing_complete, and gating on 'complete' would hide most real production. cancelled and merged are excluded; merged pieces are already carried by the host's own count (D-JOBMERGE-08). Both PROD cases return 0 exposure: WO-2607-0024 750 allocated against 1,175 produced, WO-2606-0038 3,723 allocated against 7,193 projected across three same-part jobs.

Deliberately NOT derived from work_orders.order_quantity / stock_quantity. Those are creation-time snapshots written once by CreateWorkOrderModal and never updated when allocations are attached afterwards; WO-2606-0038 reads order_quantity 723 against 3,723 in active allocations. An earlier draft of this fix used stock_quantity as the headroom source and would have produced a confidently wrong number — the same class of defect with better arithmetic. Presentation: the per-line figure keeps its math but is relabelled "awaiting fulfillment", the job-level "Short by N" is demoted to neutral grey (a true statement about the job carrying no customer meaning alone), and a coloured exposure chip carries the customer verdict. A null exposure from a failed load renders "—" rather than a false all-clear. isDemandRow is unchanged per D-SHORT-06, so an MTO card stays under Customer Impact with Allocate reachable — it simply now reports zero exposure instead of implying the customer is short.

Known limitation: exposure is WO-level, so on a multi-job WO two sibling shortfalls each report against the same shared headroom. Accepted — a WO normally carries one stock slice and concurrent shortfalls are rare — rather than building per-job headroom accounting. Two adjacent defects filed, not fixed here: (1) work_orders.order_quantity / stock_quantity drift post-creation, understating customer commitment on WO-2606-0038 by 3,000 pieces and feeding anything that reports committed-vs-stock at WO level; (2) J-000184 entered pending_tco with 400 good pieces but only 249 posted to its 3,000-piece CO line — neither the CO remaining nor the good count explains a 249 cap, so either job_effective_qty() is returning something other than good_pieces or the WO-commitment cap is computed off the stale order_quantity. If the latter, header drift is silently throttling fulfillment, and the two defects are one bug.

## D-STKREQ-02 — Warehouse demand is visible at the collapsed group level (Aug 21, 2026)

D-STKREQ-01 merged open stock requests into the Demand tab, but the STOCK chip lived only in the expanded sub-table, so a warehouse-only part group looked identical to a customer one in the collapsed list April actually scans — the sole tell was an em-dash in the due column, since stock requests carry no due date. The group memo now derives stock_demand / co_demand / has_stock / is_stock_only from the lines it already holds, and the card carries an amber glow (border-amber-700/60 plus a soft box-shadow) with a chip beside the part number: bare "STOCK" when the whole group is warehouse demand, "+N STOCK" when mixed, since a mixed group's demand column blends both figures and the warehouse portion is the part that isn't a customer commitment. Hover gives the full split.

Precedence in the card's className is deliberate: the transient cross-part selection warning keeps the top slot so it stays legible, selection-lockout dimming beats the glow so non-selected groups recede while a WO is being built, and the glow applies only in the default state. Kept in the amber family already established for stock in this feature (New Stock Request button, sub-table chip) rather than introducing a second orange scale — amber-500 reads orange on the dark theme. Note that stock-only groups still sort last under "Earliest due" because they have no due date; that is correct (no due date, no urgency) and was left alone. No data-layer change: is_stock_request was already on every merged line.

## D-SCHED-19 — Per-Machine Part History in the Schedule Modal (Aug 21, 2026)

Step 1 of the Schedule modal showed queue depth, running job, and the master-data Preferred star, but nothing about whether a machine had ever produced the part being scheduled — the scheduler's own capability hierarchy ranks run history above master data, and the picker exposed only the weaker signal. Machine cards now carry a "Ran this part" badge plus a line reading run count, piece-weighted parts/day, and last run date, sourced from fetchPartMachineHistory in lib/scheduling.js. That helper is deliberately broader than fetchPartThroughputRuns: it keeps runs with no usable time_per_unit, because a completed run proves capability even when it yields no rate, and it aggregates per machine rather than capping at the 10 most recent runs. Machine order is unchanged — the badge informs the choice without reordering the list.

The production-done status sets moved from PartHistoryModal to lib/jobs.js and effectiveTimePerUnit to lib/scheduling.js, with the modal importing both. Two surfaces answering "has this part run here" from separately-maintained definitions is the drift that produced D-PARTHIST-02; there is now one definition. jobs.js imports nothing, so the new scheduling.js → jobs.js edge introduces no cycle.

Known limitation, not addressed here: every part-history read in the codebase keys on jobs.component_id alone, while jobs also carries a legacy part_id column that certRepository.js still reads as a fallback (j.component_id || j.part_id). If any job rows populate part_id without component_id, they are invisible to PartHistoryModal, fetchPartThroughputRuns, fetchPartMachineHistory, and Uncle Bob alike. Flagged for a dedicated diagnostic pass; if confirmed, the fix belongs in the shared helpers rather than at each call site.

**Numbering:** issued as D-SCHED-19; the round brief said D-SCHED-14, which this log had already assigned to Current Parts/Day on Production Dashboard (Aug 19, 2026). D-SCHED-18 was the highest number in use, so this round takes 19, and the code comments in lib/jobs.js, lib/scheduling.js, PartHistoryModal.jsx, and ScheduleJobModal.jsx cite D-SCHED-19 to match. Third consecutive round to hit this — see the same note on D-SCHED-17 and D-SCHED-18.

## D-SCHED-20 — "Has run this part" Section in the Machine Picker (Aug 21, 2026)

D-SCHED-19 marked machines with prior runs on the part being scheduled, but left them scattered through the location/brand grouping, so the strongest capability signal was something the scheduler had to hunt for. Proven machines now lead Step 1 in their own section, sorted by parts/day descending, then run count, then name. They are moved rather than duplicated — the grouped list below excludes them and an "Other machines" divider marks the boundary — and each proven card carries a muted Location · Brand line so being lifted out of its group does not lose that context. The card markup was extracted into a MachinePickCard component shared by both sections so the two can never drift; the per-card "Ran this part" badge was dropped as redundant inside the section and unreachable outside it, while the runs/rate/last-run detail line stays.

When no machine has produced the part, the picker now says so explicitly and notes that job history begins at go-live (Apr 29, 2026). SK244-42 is the motivating case: it has genuinely run on Mazak 5, but only on paper before SkyNet existed, so the picker shows Nexturn 5 alone. Absent history is not evidence a machine cannot make the part, and the master-data Preferred star remains the carrier for capability the system was not around to observe — part_machine_durations is where pre-go-live knowledge belongs.

Also fixed: the Armory Part History no-rate note read "1 completed run carry no rate ... these can be repaired" in the singular, in both the UI and the print output. Both branches are now written out in full rather than pluralised by suffix.

The Step1Machines comment deliberately carries no D-### citation. This round's ID shifted twice during authoring, and every prior shift (D-SCHED-17, -18, -19) required hand-correcting code comments; keeping the ID in Decisions.md alone removes that failure mode for this block.

Open and unaddressed: the machine card's parts/day and the Step 3 duration suggestion can disagree for the same machine. fetchPartMachineHistory admits runs whose rate is derived from production_start → actual_end, while fetchPartThroughputRuns filters on time_per_unit > 0 and drops them. Both numbers appear in the same modal. Raised by CC during D-SCHED-19 verification; aligning fetchPartThroughputRuns onto effectiveTimePerUnit would fix it but changes duration suggestions the scheduler relies on, so it is deferred to a round with its own TEST pass.

## D-DEMAND-01 — Demand Tab No Longer Creates Work Orders for Non-Schedulers (Aug 21, 2026)

Work-order creation was already gated to admin/scheduler on Mainframe (canEditSchedule, D-SCHED-11), but the Demand tab's sticky-footer Create Work Order button carried no role check — its only guard was the inactive-part block — and because the demand pool includes warehouse stock-request lines, the bypass minted MTS work orders as easily as MTO ones. Discovered via WO-2608-0060, an MTS order created with no recorded creator (see the created_by gap, same date). DemandView now applies the identical primary-role predicate as Mainframe, deliberately not widened to roles[], so the capability reads the same on both surfaces and cannot silently diverge. Demand visibility is unchanged for all roles: the tab, selection, and footer totals remain as a read-only demand calculator; only the button and the modal mount are gated.

Client-side only, consistent with how D-SCHED-11 enforces the same rule on Mainframe. A server-side RLS backstop on work_orders INSERT was considered and deferred pending a pg_policies survey — adding a permissive policy alongside an unknown existing permissive set does nothing, so the existing policies must be read first.

## D-SCHED-21 — Queue rows in the position picker show due dates, coloured against the job being placed (Aug 21, 2026)

Step 2 of ScheduleJobModal listed a machine's queue with part, job number, and scheduled window but not the customer due date — the one fact that determines where a new job belongs. The scheduler was left inferring urgency from scheduled_end, which reflects when the job happens to be planned, not when it is owed. Both feeds into the modal (Schedule.jsx fetchJobs and fetchAllScheduledJobs) already selected work_order.due_date and customer, so this was render-only: each row gains a Due chip plus customer name, and the chip is coloured against the job being scheduled. Amber means the queued job is due later than the new one — the rows the new job is a candidate to slot ahead of; red means the queued job's own window already finishes past its due date, so inserting ahead of it compounds an existing problem; grey otherwise. The comparison uses end-of-day on the DATE column, matching the existing late-schedule warning. Deliberately informational rather than prescriptive — it does not pre-select a slot or reorder the queue, because priority, machine capability, and setup grouping all legitimately override pure due-date order (Uncle Bob's capability hierarchy weighs those; this picker is the manual path). Deferred: surfacing the same chip in Step 3's propagation preview, where the scheduler sees the knock-on shift to downstream jobs and would benefit from knowing which of them it pushes past due.

**Numbering:** issued as D-SCHED-21; the round brief said D-SCHED-16, which this log had already assigned to Stale-schedule detection via schedule_qty_basis (2026-08-19) — itself a renumber from that round's brief. D-SCHED-20 was the highest in use, so this round takes 21, and the new code comment in ScheduleJobModal.jsx cites D-SCHED-21 to match. Fourth occurrence of this collision (see D-SCHED-16, -17, -18, -19). D-SCHED-20 responded by omitting the D-### citation from its code comment entirely; this round's brief reintroduced one, so the correction was needed again. Worth settling a convention: either briefs check the log before assigning a number, or code comments stop carrying them.

## D-INV-03 — One Inventory Line per Lot per Shelf (Aug 24, 2026)

The Raw Material Inventory tab rendered one line per material_receiving row, so a lot restocked onto the same shelf appeared as multiple lines the reader had to sum by eye — lot 2605 on R3 read as 149 and -51 on separate rows against a shelf holding 98 bars. The By Lot view now groups on (rack, material_type, bar_size, bar_length_inches, lot_number), taking the bar racks from 95 receipt lines to 89.

Bar length is in the key deliberately: 19 of 22 multi-receipt groups mix 144" and 48", and those are not interchangeable at the machine, so collapsing them would show stock that cannot do the job. Rack is in the key because the same lot on two shelves is two places to walk to; no lot currently spans racks, so it never splits anything today.

Receipts are not merged in the database. Each retains its own PO, vendor, price, received date, and cert document, and each stays reachable through the expander on multi-receipt lines — merging would collapse cert traceability and orphan material_usage foreign keys. Single-receipt lines, which are 84 of the 89, behave exactly as before. On multi-receipt lines the docs button routes to the expander because certs belong to individual receipts, and a rack move shifts every receipt behind the line, since they share a rack by definition of the key.

Netting hazard handled explicitly: lot 2605's group nets to +98 while one of its receipts sits at -51, and a plain sum would have retired the negative-inventory signal D-INV-01 exists to surface. Groups carry has_negative, the row shows a warning icon when a constituent is negative but the total is not, and the summary strip counts those groups as negative.

Deliberately out of scope: the Adjustments cycle-count screen stays per-receipt. A monthly count was running the week this shipped, and changing the count workflow days before a count is the wrong risk. A rack-level count that distributes a counted quantity across constituent receipts client-side — no RPC change, every adjustment still landing on a real receipt — is the natural follow-up.

**Numbering:** issued as D-INV-03; the round brief said D-INV-02, which this log had already assigned to Inventory summary strip: bars subtotal, and low-stock threshold at 5 (2026-08-05). D-INV-02 was the highest plain number in the D-INV series, so this round takes 03, and the code comment in src/pages/Armory.jsx cites D-INV-03 to match. Same collision the D-SCHED series hit four times running (see D-SCHED-16 through -21); the convention question raised there — briefs checking the log, or code comments dropping the D-### citation — is still open.

## D-INV-04 — Receipt Lines Drop Availability; Cycle Count Goes Per Shelf (Aug 24, 2026)

Two consequences of the same mistake: exposing receipt-level granularity on screens where people reason about shelves. Builds directly on D-INV-03, which grouped the By Lot view into one line per lot per shelf.

Expanded receipt lines under a grouped inventory row no longer show used, available bars, or available inches. Availability is a property of the shelf — bars are indistinguishable once racked — and per-receipt balances only mislead, as with lot 2587 reading 40 available on the line while a receipt behind it showed -2.0. Receipt lines now carry only what is receipt-specific: received date, PO, bars received, cost, and certs. The value column on those lines therefore changes meaning from remaining value to receipt cost (received_bars x price_per_bar), which is the figure that belongs against a receipt.

The cycle count screen asked for a number per receipt inside each length bucket, which has no physical referent: nobody re-bundles steel to match a receiving history, and a counter facing three stacked inputs for lot 2592 on R3 has no basis for choosing which one gets the count. Each length bucket now takes a single input, and the client distributes the counted quantity across the receipts behind it — newest first, capped at what each actually received, remainder riding on the newest. FIFO consumes oldest first, so whatever remains physically came from the most recent deliveries. An older negative receipt therefore lands on zero and is trued up as a side effect of the count, which is the desired behaviour going into the monthly count. submit_inventory_adjustments is untouched: every adjustment still targets a real material_receiving row and files its own audit row, so approval and traceability are unchanged.

Verified against live data before shipping: lot 2587 (system 40, counted 40) distributes to P3726 40 and PO 2895 0, net delta zero, clearing the -2.0; lot 2605 (system 98, counted 98) distributes to P3754 98 and PO 3009 0, net delta zero, clearing the -51; lot 2605 counted at 105 yields net +7 with the older receipt still cleared.

The 4 ft / 12 ft split, new-length discovery inputs, the blanks table, and the approval workflow are unchanged. Blanks continue to address receipts directly because a blank lot always has exactly one receipt.

Note: the printed count sheet was already per-shelf — one system total and one write-in box per length bucket per lot. The screen form was the outlier, so this change makes the two agree rather than introducing a new convention.

**Numbering:** issued as D-INV-04; the round brief said D-INV-03, which the immediately preceding round in this log had taken for One Inventory Line per Lot per Shelf (Aug 24, 2026) — itself a renumber from that brief's D-INV-02. D-INV-03 was the highest in use, so this round takes 04. No correction was needed in the code: this round's comments carry no D-### citation, following the D-SCHED-20 precedent. Second consecutive D-INV round to hit this, and the sixth across the log (see D-SCHED-16 through -21); briefs are still being written against a stale view of the numbering.

## Fishbowl Bridge — Round FB1 (2026-08-24)

### D-FB-01 — Transport: on-prem read-only bridge, outbound only (2026-08-24)
Fishbowl Advanced 25.9 is on-prem (192.168.1.251:2456, embedded Jetty). A Node bridge on the Fishbowl server polls the REST API (`/api/login`, `/api/data-query`, `/api/logout` only) and pushes to Supabase over outbound HTTPS. Supabase never reaches into the plant; Fishbowl is read-only for this round. Bridge code lives in `tools/fishbowl-bridge/` (own package.json, outside the Vite build, `.env` git-ignored).

### D-FB-02 — Change feed is the Hibernate Envers audit (2026-08-24)
`revinfo` (384,669 revisions, live) + `soitem_aud` / `so_aud` give an ordered change log. The bridge tails `revinfo.id` (cursor `fb_sync_state.last_rev`) every 20 s, collects the SO ids touched in the window, refetches each SO in full and diffs — `REVTYPE` is never interpreted because Fishbowl re-saves every line on SO save. A 200-revision overlap is re-read each cycle (idempotent) to cover out-of-order commits; a 15-min reconciliation sweep of open SOs by `dateLastModified` is the safety net. Only the last chunk of a window carries `rev_to`, so the cursor cannot pass un-ingested work.

### D-FB-04 / D-FB-05 — Fingerprints and removals (2026-08-24)
Fingerprint = md5 of the substantive Fishbowl JSON minus `dateLastModified`; a re-save with no content change bumps `last_synced_at` only. Lines missing from a refetched SO get `removed_at`; SOs missing from Fishbowl get `removed_at`. Nothing is hard-deleted.

### D-FB-06 — Ownership split (2026-08-24)
Fishbowl-owned columns are written only by `fb_ingest_delta`. SkyNet-owned columns (`part_id`, `kit_sku_id`, `resolution`, `disposition*`, `customer_order_line_id`, `customer_order_id`) are set by ingest only on first sight of a row; re-sync never overrides a human disposition.

### D-FB-07 — Bridge identity (2026-08-24)
Supabase Auth user `fishbowl-bridge@skybolt.com`, profile "Fishbowl Bridge", primary role `integration` (new value in the profiles role CHECK), signing in with email/password over the anon key. Every `fb_*` RPC is SECURITY DEFINER behind `_fb_gate(text[])` (NULL-uid SQL-Editor passthrough, `user_has_role(uid, VARIADIC roles)` otherwise, anon revoked). No service-role key on the plant network.

### D-FB-08 / D-FB-09 — Resolution and auto-disposition (2026-08-24)
Part key is Fishbowl `part.num` via `product.partId` (98.4% equal to `productNum`; 110 parts carry several products), case-insensitive; fallback `productNum`. Kit lines (type 80) resolve to `kit_skus.part_number`. Unresolved `SK`/`ZG`/`QL` → `unlisted_skybolt` + `pending`; other unresolved → `unlisted`; non-product line types → `ignore`; resolved purchased parts → `purchased`; everything else `pending` for Ashley. Match analysis: 94% of SkyNet parts exist in Fishbowl; 4,398 active Skybolt-prefixed Fishbowl products are not in SkyNet (SkyNet holds the routed subset by design), so an unresolved Skybolt line is the normal case, not an exception.

### D-FB-10 — Due date (2026-08-24)
`effective_due_date = COALESCE("Remaining Parts Ship Date" (customfield id 30, from soitem.customFields JSON), dateScheduledFulfillment::date in America/New_York)`. Fishbowl defaults `dateScheduledFulfillment` to the creation timestamp; a user-entered date lands at midnight, so `due_date_is_default = true` flags lines where no real date was ever entered.

### D-FB-11 — Estimates never enter SkyNet (2026-08-24)
Only Issued (20) and In Progress (25) SOs are inserted. The bridge's affected-SO query excludes `statusId = 10` and `fb_ingest_delta` skips unseen non-open SOs; an Estimate that is later Issued enters at that moment (same `so.id`). Once mirrored, every later status keeps syncing (60/70 close, 80/85/90 dead + exceptions for linked CO lines).

### D-FB-12 — Quantities on Fishbowl-sourced CO lines (2026-08-24)
`customer_order_lines.quantity_ordered` keeps its meaning (what SkyNet must produce) and is set to Fishbowl `qtyToFulfill` at conversion. Three informational columns — `fb_qty_ordered`, `fb_qty_fulfilled`, `fb_qty_to_fulfill` — are kept live by ingest so the CO row reads Ordered / Shipped (FB) / To fulfill. Demand math (`getEffectiveQty`, allocations) untouched. (`fb_convert_to_co` ships in Batch B.)

### D-FB-13 — `order_processor` additional role (2026-08-24)
New additional role `order_processor` in `profiles.roles[]` (unconstrained per D-MROLE-02). Disposition, Create CO and exception ack: `order_processor` or `admin` (Ashley = assembly + order_processor). Customer Service and the other read roles see the full queue with no write controls. UsersTab ROLE_OPTIONS gains the value in Batch B.

### D-FB-14 / D-FB-15 / D-FB-16 — Propagation to linked CO lines (2026-08-24)
Auto-applied with an event: a `qtyOrdered` change (Δ added to `quantity_ordered`; a decrease only when the new value ≥ active allocations + `quantity_fulfilled`), due-date change, customer PO change. Fishbowl fulfillment movements are never propagated into `quantity_ordered` (SkyNet posts its own fulfillment at allocation; mirroring the shipment would double-count) — they only refresh the `fb_qty_*` columns. Line removed / line status 70/75 / SO status 80/85/90 / qty below allocations → `fb_sync_events.requires_ack`; no automatic cancel in v1 (deep link to the existing cancel flow). Line status 50 / SO status 60 → informational "Shipped in Fishbowl".

### D-FB-17 — Backfill = open orders only (2026-08-24)
`statusId IN (20, 25)` at backfill time (~140 SOs). History stays in Fishbowl until a later round needs it. `fb_link_existing_cos()` then links the manual COs by `fishbowl_order_id = so.num` (line match by `part_id`, exact-qty then line-order tie-break) and reports ambiguous / unmatched.

### D-FB-18 — RLS (2026-08-24)
Six `fb_*` tables: SELECT for `authenticated`, no direct write policies; writes only via the `fb_*` RPCs (stock_requests precedent). `v_fb_order_queue` is `security_invoker`.

### D-FB-20 — Inventory snapshot deferred to Batch C (2026-08-24)
`fb_part_inventory` and `fb_users` exist from Batch A; their pollers and `fb_upsert_*` RPCs land in Batch C once `qtyinventorytotals` / `sysuser` column names are confirmed. Migration: Docs/migrations/2026-08-25_fishbowl_bridge_a.sql (TEST 2026-08-24).

### FB1 Batch A closeout — field findings (2026-08-24)
Backfill on TEST: 144 open SOs / 1,732 lines, parity exact (count + Σid). Live: new Issued SO in < 30 s; Remaining Parts Ship Date drives `effective_due_date` (stored by Fishbowl as `"2026-09-04 00:00:00"`); Estimate edits correctly never arrive. Linkage: 42 manual COs / 55 lines linked. Findings the bridge surfaced on day one: `SK2500-55W` was a typo in SkyNet's parts master (renamed to `SK2500-5SW` on TEST — repeat on PROD at cutover); CO-5596-18014 #2 says AC48 where Fishbowl says AC58 (April to check the customer PO); SO 16311 lines 9–10 carry year-206 dates in Fishbowl; 9 open SkyNet COs are already Fulfilled/Closed Short in Fishbowl (one since Dec 2025), one CO points at an Estimate (17995), one at a non-existent SO number (17873) — cleanup list for April, recomputed on PROD. Resolution mix of open lines: 874 resolved parts pending, 375 hardware auto, 201 non-product, 70/72 kits resolved, 101 (6%) unlisted Skybolt parts — R-06 closed. Plan path correction: the plan lives at Docs/Implementation_Plans/FB1_Implementation_Plan.md (D-FB-01's cite is superseded).

### D-FB-21 — `covered` disposition (2026-08-24)
A Fishbowl line whose demand is already represented by an existing CO line (a hand-keyed CO line that aggregates several SO lines — CO-7480-17982 line 1 = FB lines 2 + 25) is marked `covered`, never converted. Set by hand only. Added to the fb_sales_order_lines disposition CHECK and to v_fb_order_queue as covered_lines.

### D-FB-22 — Linker tie-break (2026-08-24)
fb_link_existing_cos v2 orders candidates by exact quantity match, then matching due date, then line order. Motivated by CO-1081-15019 (two identical 5,000-piece lines, May and November): line order alone paired the November CO line with the May SO line. Relinked by hand on TEST.

### D-FB-23 — Re-resolution (2026-08-24)
`fb_reresolve_lines()` matches unresolved open lines (`part_id IS NULL`, types 10/12) against `parts.part_number` and unresolved kit headers against `kit_skus.part_number`; a resolved purchased part auto-dispositions `purchased`, an auto-`unlisted` line becomes `pending`, human dispositions are untouched. The Order Queue calls it on mount for acting roles, so a part added in the Armory lights up its SO lines on the next visit. Gate: order_processor / admin / integration.

### D-FB-24 — Suspect dates (2026-08-24)
`effective_due_date` outside 2000–2100 flags the SO (`v_fb_order_queue.suspect_dates`, red chip on the card and the line). Fishbowl has real year-206 dates (SO 16311); the fix belongs in Fishbowl, the queue just refuses to hide it.

### D-FB-25 — Batch B shape (2026-08-24)
Order Queue page: Queue tab (any `pending` line) / All Open; search + salesperson filter; SO cards roll up v_fb_order_queue; lines load on expand. Bulk actions per SO: Ship from stock / Purchase / Covered / Ignore / Back to pending (`fb_set_disposition`) and Create CO (`fb_convert_to_co`: find-or-create the CO by `fishbowl_order_id`, `quantity_ordered = qtyToFulfill`, due = effective date, priority mapped from Fishbowl, `created_by = auth.uid()`, salesperson by username, fb_qty_* seeded). CustomerOrders accepts a `coSearch` nav payload so the queue deep-links to the CO it just made. UsersTab lists `order_processor` under Additional Roles only. Exceptions / Recent Changes tabs, the CO-page FB chips and the users/inventory pollers are Batch C. Migration: Docs/migrations/2026-08-25_fishbowl_bridge_b.sql (TEST 2026-08-24).

## D-INV-05 — Bar length on the inventory adjustment review screen (Aug 25, 2026)

The adjustment review table rendered material, size, and lot but not bar length, so a session touching both the 144" bar and the 48" stub of one lot produced two visually identical rows — observed in PROD on lot 2629, where a -1 on the 144" and a +2 on the 48" were indistinguishable on the screen whose only job is verifying a count. inventory_adjustment_requests carries material_type, bar_size, and lot_number but not bar_length_inches; the length lives on material_receiving via material_receiving_id. Fixed with a read-time join in loadAdjustments and a length chip appended to the Size cell, rather than denormalizing a column onto the adjustment row: the join repairs historical sessions as well as new ones, and bar_length_inches never changes after receipt creation, so the join is stable. Blanks (category='blank') carry no length and render the size alone. Paired with D-INV-04, which stops create_count_discovery_receipt cloning the reference receipt's price_per_bar verbatim onto a shorter discovered length.

### FB1 Batch B closeout (2026-08-25)
Order Queue walkthrough on TEST: 148 open orders; bulk dispositions, Create CO (new header CO-7259-1496501 from SO 14965-01), append to an existing manual CO (CO-17140-17042), read-only for customer_service, Fishbowl date edit on a converted line propagated to the CO line. Walkthrough asks folded into C1 below. Fishbowl column checks done: `sysuser` (id, userName, firstName, lastName, activeFlag — never userPwd/mfaSecret), `qtyinventorytotals` (PARTID, LOCATIONGROUPID, QTYONHAND, QTYALLOCATED, QTYNOTAVAILABLE, QTYNOTAVAILABLETOPICK, QTYDROPSHIP, QTYONORDER — one row per part per location group), `kititem` (kitProductId, productId, kitItemTypeId, defaultQty, sortOrder …).

### D-FB-26 — One CO line per part; add to an open CO line for the same part (2026-08-25)
Fishbowl explodes every kit into its own component lines, so like parts recur across kits on one SO. `fb_convert_to_co` v2 groups the selected lines by `part_id`: quantities summed (Fishbowl qtyToFulfill each), earliest effective due date, notes listing every source Fishbowl line; if the target CO already has an open line (not_started/in_progress) for that part, the quantity is added to it and the note appended instead of creating a second line. All source Fishbowl lines link to the one CO line (many-to-one); the CO line's `fb_qty_*` columns are the sums over its linked lines, recomputed by ingest on every change and on removal. A Fishbowl qtyOrdered change on any one linked line still flows to the shared CO line (D-FB-14 is additive).

### D-FB-27 — Components Needed is mandatory for new CO lines (2026-08-25)
`fb_convert_to_co(p_fb_so_id, p_line_ids, p_components jsonb)` — `p_components` is `{part_id: text}`; a blank value for a part that needs a NEW CO line raises. When adding to an existing line the text is optional and appended to the line's `components_needed`. The old 2-argument signature was dropped so PostgREST sees one function.

### D-FB-28 — `assembly` disposition (2026-08-25)
Added to the disposition CHECK, `fb_set_disposition`, the action bar and the header rollup (`assembly_lines`). A chip only until the Assembly module round, when it becomes the hand-off into assembly.

### D-FB-29 — Kit children tagged from Fishbowl `kititem` (2026-08-25)
`soitem` carries no parent link. The bridge loads `kititem` (kitItemTypeId 10) for the kit products on each batch of SOs and tags each component line that follows a kit header, belongs to that kit's product set and has not already been claimed, until the set is used up or the next kit header starts (`tagKitChildren`, mapper.mjs). Sent as `parentId`; stored as `fb_sales_order_lines.parent_fb_soitem_id`. The queue renders children indented under the header, labelled 1a, 1b …, header shows "n components". Cosmetic only — conversion combines by part regardless. A re-run of the backfill tags the already-mirrored open orders.

### D-FB-30 — Inactive parts refused (2026-08-25)
A resolved part with `is_active = false` cannot become a CO line (skip reason "part inactive in SkyNet — reactivate in Armory"), matching the normal CO window's Pending-Master-Data rule. Seen on SO 14965-01 (SK-O18S, SK-R4GS, SK-R4TS).

### D-FB-31 — Fishbowl response decoding (2026-08-25)
Fishbowl can emit a description byte that is not valid UTF-8 (a cp1252 ®: "Diamondhead�"). The bridge decodes responses strictly as UTF-8 and falls back to latin1 per response. Bridge v1.1.0. Migration: Docs/migrations/2026-08-26_fishbowl_bridge_c1.sql (TEST 2026-08-25).

### D-FB-32 — Queue header shows the Fishbowl entered date (2026-08-25)
The SO card header shows "Entered <date>" (`so.dateCreated`, local calendar day) and the list sorts oldest-entered first. Fishbowl's header Date Scheduled is not surfaced — Matt: "only interested in the item dates"; each line keeps its effective due date, default-date `*` and Remaining-Parts `R` flags. Create CO placeholder reads "what needs to be produced".

### D-FB-33 — Inventory snapshot and "available to ship" (2026-08-26)
Every 5 min the bridge reads `qtyinventorytotals` (one row per part per location group) for every Fishbowl part on an open SO product line and upserts `fb_part_inventory` via `fb_upsert_inventory`: on-hand / allocated / not-available / on-order summed across all groups, `by_location` kept per group, and `qty_available` = on-hand − allocated − not-available summed over the groups listed in the bridge's `AVAILABLE_LOCATION_GROUPS` (default `1,6` = Main + Warehouse; Material and Manufacturing are excluded so raw stock and WIP never read as finished goods). The Order Queue shows it as the Avail column — green when it covers what is left to fulfill, amber when short — with the per-group breakdown and snapshot age in the tooltip. Nothing automates on it (D-FB-20 stands). Matt to confirm the group list; changing it is an .env edit, not code.

### D-FB-34 — Fishbowl users (2026-08-26)
Daily, the bridge reads `sysuser` (id, userName, firstName, lastName, activeFlag — explicitly listed; never userPwd or mfaSecret) into `fb_users` via `fb_upsert_users`, which also back-fills `fb_username` on earlier events. Events and the Recent Changes tab show who made the change in Fishbowl.

### D-FB-35 — Exceptions and Recent Changes tabs; Customer Orders tie-in (2026-08-26)
`v_fb_recent_changes` joins `fb_sync_events` to SO, line, CO and user. Exceptions tab = `requires_ack` events not yet acknowledged, each with a deep link to the CO and an Acknowledge button (order_processor / admin) — acknowledging records that the CO was reviewed or corrected by hand, per D-FB-15's no-auto-cancel rule. Recent Changes = the last 200 events, newest first. Customer Orders: FB chip on every CO linked to a mirrored SO (status live), per-line "FB ordered · shipped · to fulfill" from the `fb_qty_*` columns, "Shipped in Fishbowl" when a linked line reaches Fulfilled / Closed Short, the sync banner above the tabs; the Create CO modal warns when the typed Fishbowl SO number is already in the Order Queue. Bridge v1.2.0. Migration: Docs/migrations/2026-08-26_fishbowl_bridge_c2.sql (TEST 2026-08-26).

### D-FB-36 — Remaining = ordered − shipped; shipped lines are not pending (2026-08-27)
Fishbowl's `soitem.qtyToFulfill` is the quantity of the NEXT fulfillment and keeps its last value once a line is fully shipped (SO 12796: ordered 5 · shipped 5 · qtyToFulfill 5); on partially shipped lines it equals ordered − shipped. Remaining demand is therefore ordered − shipped everywhere: `fb_convert_to_co` v3 (validation and per-part sums), `coQtyForLine`, the Remaining column (renamed from To fulfill) and the Create CO modal. Lines Fishbowl has closed (status 50/60/70/75/95) need no decision: excluded from `pending_lines` / `actionable_lines`, not selectable, shown with their Fishbowl status instead of Pending, counted as `shipped_lines` on the card. `qty_to_fulfill` stays mirrored for reference only. Migration: Docs/migrations/2026-08-27_fishbowl_bridge_c2_2.sql (TEST 2026-08-27).

### FB1 PROD cutover — closeout (2026-08-26)
Batch D executed in one sitting, database → bridge → code → people. PROD (luzungoqfuplspzbqctb): preflight `user_has_role(uuid,text[])`, PG 17.6; migrations _a, _b, _c1, _c2, _c2_2 replayed in order with every verify row confirmed (A `last_rev 0`, B `fb_functions_b 5 · open_orders 0`, C1 one 3-argument `fb_convert_to_co`, C2.2 `null · null · 0`). A first run of the five files landed on TEST by mistake (cursor 385769 / 148 open orders in the rows gave it away); harmless — idempotent, and C1 dropped the 2-argument overload B recreates. Bridge identity `fishbowl-bridge@skybolt.com` → `integration` on PROD; `SK2500-55W` → `SK2500-5SW` renamed on PROD; Ashley `order_processor`. Server `skyserver` (Windows Server 2025, admin login confirmed, outbound 443 to Supabase confirmed): Node v24.20 installed, bridge bundle zipped from the repo without node_modules/.env/logs, `D:\SkyNetBridge`, `npm install --omit=dev` (9 packages, 0 vulnerabilities), `.env` (first saved as `.env.txt` by Notepad — renamed), `npm run backfill`: 144 open SOs / 1,740 lines, cursor 385842, linkage 62 COs / 75 lines, 15 ambiguous, 3 unmatched (13878, 17995, 18584), 6 CO lines without a Fishbowl line. NSSM service `SkyNetFishbowlBridge` installed from an elevated prompt (first attempt failed un-elevated and with two runbook lines pasted as one — nothing was created), `SERVICE_RUNNING`; PROD heartbeat 5 s, `bridge_host skyserver`, v1.2.0. `feature/fishbowl-bridge` fast-forwarded to `main` after the heartbeat (CC had correctly held the push: without migration _a the Customer Orders select on `fb_qty_*` would 400 — the D-MAY28-01 shape — but _a was already on PROD). skynet.skybolt.com: Order Queue 83 needing a decision of 145 open, 336 pending lines, Avail and Remaining populated, FB chips on Customer Orders. Runbook: Docs/FB1_Cutover_Runbook.md. Open for April: the 3 unmatched (status query), the CO-908-16311 ambiguous set, the 6 unlinked lines (part-number spelling), void test SO 18750.

### D-FB-37 — Two bridges, one Fishbowl user (2026-08-26)
One bridge per Supabase project: PROD from the Windows service on skyserver (SESSION_MODE=hold), TEST from Matt's PC only while developing, on SESSION_MODE=per_cycle so the two sessions of `skynet-bridge` never overlap for more than a second. Nothing on the server touches TEST; the banner names the host that feeds each app. A second Fishbowl user (`skynet-bridge-test`) is the cleaner long-term answer if TEST needs a permanent bridge. A TEST refresh from PROD now carries the fb_* tables and cursor; the TEST bridge resumes from them.

### D-FB-38 — Pricing is mirrored, not yet displayed (2026-08-26)
`unit_price` and `total_price` come over on every Fishbowl line (soitem.unitPrice / totalPrice) and sit in `fb_sales_order_lines`; nothing displays them. Matt: not the Order Queue's job — surface pricing in the forecasting round (order value by part / customer / due month, margin against the costing model, sales reporting). Product list price (`product.price`) and price-rule data are not mirrored yet; a daily product-pricing poll is the forecasting round's call.

### FB1 — round closed (2026-08-26)
Spec v4.4 (§3.1 roles, §5.27 Fishbowl Bridge & Order Queue, §10.8 schema, §11 D-FB rows, §12, §13.1 / §13.5). Reference for the next round: Docs/Fishbowl_Data_Context.md — everything the bridge passes over, field by field, with semantics and caveats, for the forecasting module.

### D-RMF-08 — Purchase-check flags on the RM Forecast (2026-08-27)
**What:** Two read RPCs behind _rm_forecast_gate(): forecast_rm_material_history() (bar receipts on record per material + numeric bar size — receipts, bars, first/last received; qty-0 stubs excluded) and forecast_rm_part_history() (per part with an open job: prior_runs = jobs that finished manufacturing, or incomplete with good pieces; first_run when none; jobs keyed by COALESCE(component_id, part_id); maintenance / standalone-finishing / merged never count). Bar Stock Forecast group header gains "Never received" (no bar receipt ever for that material + size) or "None on hand" (received before, on hand ≤ 0), and "First run" / "n first runs"; part rows gain a "First run" chip. Matching is material name case-insensitive + numeric bar size, so receipt and forecast string formats need not agree. Flags are advisory — no forecast math changes; parts missing from the history are never flagged.
**Why:** Purchasing has bought the wrong bar because the forecast bucketed parts on a wrong material callout from the drawing (geometric basis, D-RMF-04 explains the precedence). A material the shop has never stocked, or a part that has never run, is exactly where a drawing error surfaces — the flags tell the purchaser to verify before buying.
**Files:** Docs/migrations/2026-08-27_rmf_purchase_flags.sql, src/components/rmforecast/forecastUtils.js, src/components/rmforecast/BarForecastTable.jsx, src/components/rmforecast/RMForecastSection.jsx.

**Amendment (2026-08-27):** "None on hand" chip removed after the first look on TEST — a received-before material with nothing on hand is already carried by the shortfall chip and the On hand figure, and the purchasing risk this round targets is the material the shop has never stocked. `materialFlag(history)` now returns only 'never' | null; forecast_rm_material_history() is unchanged (receipts / last_received stay available for a later tooltip).

### D-PAPERWORK-01 — Paperwork issues flagged from the Kiosk, acknowledged by compliance (2026-08-27)
**What:** New table paperwork_issues (job, optional job document + a label snapshot that survives document deletion, machine, description ≥ 10 chars enforced by CHECK and RPC, open → acknowledged, logged_by/at, acknowledged_by/at, ack_note; SELECT for authenticated, no direct write policies, append-only — no delete). Two SECURITY DEFINER RPCs: log_paperwork_issue (machinist/admin; validates the document belongs to the job, falls back to the job's machine, audits 'paperwork_issue_logged', fans out a user_notifications row to every active compliance-role holder — role or roles[]) and ack_paperwork_issue (compliance/admin; refuses a second acknowledgement; audits 'paperwork_issue_acknowledged'). Kiosk: "Flag a Paperwork Issue" under the active job's documents opens a modal with an optional document picker and a mandatory description; open issues show as amber "Issue logged … awaiting compliance" chips so a flag is not logged twice. Compliance Review: "Paperwork Issues (n)" worklist above Lot-Change Paperwork, realtime on the table, optional note + Acknowledge. Mainframe: open count folded into the Pending Compliance KPI. Reports: registry-driven "Paperwork Issues Log" (v_report_paperwork_issues, security_invoker; local-time text timestamps so the CSV keeps them; days_open) — universal view, export admin/president/scheduler/compliance.
**Why:** Machinists complain about paperwork — mostly a drawing that does not match the production sheet — and nothing recorded it, so nothing got fixed. The R&D lead has no SkyNet account, so the flag goes to the compliance officer, who first confirms the mistake was not on his side and then works the fix with R&D. Deliberately narrow: machinist flags, compliance acknowledges, nothing on the job changes; the log is the accountability.
**Files:** Docs/migrations/2026-08-27_paperwork_issues.sql, src/lib/paperworkIssues.js (new), src/pages/Kiosk.jsx, src/components/ComplianceReview.jsx, src/pages/Mainframe.jsx.

### D-OVS-01 — Orders vs. stock on the Kiosk and the Production Display (2026-08-27)
**What:** New src/lib/ordersVsStock.js. Orders for a run = Σ active customer_order_allocations across every work order in the run (host WO plus each active member's WO), netted per work order against pieces already made by that WO's other jobs that are past the machine (post_mfg_good_qty ?? good_pieces, plus missed entries — a split remainder or a re-queue only owes the balance, a sibling on one WO never covers another WO's orders, and in-flight siblings contribute nothing until posted). Stock = target − orders, floored at 0; ordersOnRun = min(orders, target) so a job smaller than its demand never reaches stock. Never derived from work_orders.order_quantity / stock_quantity (D-SHORT-07). Kiosk: collapsible "Orders vs. Stock" card under the part card — header verdict ("N more for orders · then S stock" / "Orders covered — making stock (n of S)" / stock run), progress bar with the orders line marked, CO lines with due dates (plus Job column on combined runs) and a Stock row; made = pieces sent to finishing. Production Display: allocation lines now ride in with each active row from one batched fetch (the lazy per-row CO fetch is gone), the dropdown gains the orders-vs-stock line and lists every WO in the run, and a green STOCK chip sits beside RUNNING once the finished count clears the orders line; made = the row's finished metric (verified + missed), so each surface agrees with its own bar.
**Why:** Runs are deliberately overrun to build stock for future orders, and nobody at the machine or in the production meeting could see where the customer pieces end and the stock begins. Display only — no job, count, gate, or fulfillment changes; the shop-level "orders covered" moment is the informational goal.
**Files:** src/lib/ordersVsStock.js (new), src/pages/Kiosk.jsx, src/pages/dashboards/ProductionDisplay.jsx.

**Amendment (2026-08-27):** The Production Display's row bar carries the same orders-line tick as the Kiosk bar (white, 2px proud of the bar, at ordersOnRun / targetQty), so the crossover is visible on the board without expanding the row. Tick hidden when the run has no orders or is entirely orders.

**Amendment (2026-08-31, Command module):** The job detail modal carries an orders-vs-stock bar — track split into orders | stock, pieces sent to finishing filled over it, white tick at the orders line, verdict text — from fetchOrdersVsStock + a Σ finishing_sends.quantity read, lazy per selected job. The list view's row click now opens that modal instead of the Reschedule flow directly (Reschedule remains one click away via the modal's Edit button); loadAllScheduledJobs gained the machine join and order_type/maintenance_type so the modal renders identically from either view.

### D-LATEBATCH-01 — Late batches for jobs that already completed manufacturing (2026-08-31)
**What:** Finishing station gains a collapsed "Late Parts" panel: non-standalone, non-maintenance jobs with actual_end in the last 5 days and status manufacturing_complete, pending_tco, or ready_for_assembly, showing batches/sent so far, good_pieces, machine, and completion date. "+ Late Batch" opens a modal (PLN and material lot pre-filled — newest job_materials lot → blank_lot_number → last batch's lot — both editable and required; quantity required; notes) and writes exactly what handleManualPickupSubmit writes: a pending_finishing, is_partial_send finishing_sends row with sent_by = the PIN operator and the next batch letter by sent_at order. If the job was not already at manufacturing_complete it is set back to it, because ComplianceReview.handleApproveBatch only advances from that status; when compliance approves the late batch, canAdvance re-evaluates (Σ non-rejected sent ≥ good_pieces still holds) and the job returns to pending_tco / ready_for_assembly / ready_for_outsourcing through the existing branch. An audit_logs row 'late_finishing_batch_created' records batch, quantity, prior status, lots, and whether the status revert succeeded; if the revert fails the batch still exists and the operator is told to raise it before TCO. Complete (TCO closed) jobs are deliberately excluded — custody has transferred; makeup pieces ride a re-queue. On a combined-run host a late batch counts toward the host's own share (allocate_merged_batch already ran and is a no-op thereafter).
**Why:** Jobs get closed before the last parts arrive at finishing (J-000208, QL8C62-1: four approved batches, 563 sent, then 168 more pieces). Each instance was a SQL fix. The finishing operator now handles it from the station, through the normal batch pipeline, with the job's status kept honest until compliance sees the parts.
**Files:** src/pages/Finishing.jsx.

**Amendment (2026-08-31):** A late batch also re-derives jobs.good_pieces (+ batch quantity) in the same write as the status revert, matching the D-DATA-02 SQL fixes that set good_pieces to the new send total — good_pieces is the pieces-off-the-machine count and the late parts came off the machine. The advance gate (Σ non-rejected sent ≥ good_pieces) is unaffected; the reporting figure no longer understates. post_mfg_good_qty is compliance's figure and is untouched; a later rejection of the batch leaves good_pieces overstated by it, as the D-DATA-02 fixes accepted. The audit row records good_pieces_before/after; the modal previews the new count.

### D-RPT-13 — Part History: interactive report by part number, assembly and component lenses (2026-09-01)
**What:** reports.report_kind (nullable; null = flat registry report) and a registry row 'part-history' with report_kind 'part_history', universal view, export admin/president/scheduler/compliance/customer_service/purchaser. Helper _ph_job_rows(component_id, work_order_ids) returns one row per production job (non-maintenance, non-standalone) with sent / verified / approved-good / rejected (Σ quantity of rejected batches) / scrap (Σ compliance_bad_qty on approved batches) / batches / PLN / every material lot from job_materials and material_loads / RQ and combined-run markers, and an effective quantity by the effectiveQty.js precedence in SQL (latest outsourcing return step → Σ compliance-approved batch good → good_pieces → missed entries; missed added on top; merged_out_good subtracted for hosts; NULL when nothing has been made — planned quantity is never production). RPC report_part_history(p_part_number) (SECURITY DEFINER, STABLE, any active SkyNet user; NULL uid passes for the SQL Editor) returns one jsonb: kind from assembly_bom; part; SkyNet customer-order lines with open qty (ordered − fulfilled, zero when complete/cancelled) and WO allocations; Fishbowl open SO lines (SO status 10/20/25, Sale lines, matched on part_id or product_num) with remaining = ordered − shipped and the linked CO; the fb_part_inventory row; work orders reached through the part's jobs and through work_order_assemblies; the part's own jobs and lettered finishing batches. Assembly lens: assembly_runs (work_order_assemblies rows; assembled good/bad shown but blank until the assembly module is live) and components — one row per BOM line with produced (Σ effective of the component's jobs under the product's WOs), in flight, purchased received (component_lots via work_order_component_lots on those WOs), available = produced + purchased, builds = floor(available ÷ qty per), required_for_open = still_to_assemble × qty per, still_to_make, is_bottleneck, nested jobs/batches. Summary: open_order_qty, in_flight_qty, planned_not_started_qty, produced all time / 90 days, rejected and scrap totals, Fishbowl on hand / allocated / available / on order / open-to-ship, still_to_run = max(0, open − in flight − max(0, fb_available)); for assemblies still_to_assemble = max(0, open − max(0, fb_available)), buildable = min over components of builds, bottleneck_component, assemblies_short = max(0, still_to_assemble − buildable). Nothing is subtracted for assemblies already built — the assembly module is not live, so consumption is not tracked; when it is, consumed = (assembled good + bad) × qty per comes off available. Component lens: used_in — every assembly consuming the part with its open orders, free stock, Fishbowl open-to-ship, still_to_assemble, required of this part, this part's produced / in flight / purchased under that assembly's WOs, still_to_make. Component Fishbowl stock is out of scope until inventory is pulled into SkyNet (next phase); the mirror only holds parts on open SO lines. Frontend: src/components/reports/PartHistoryReport.jsx (type-ahead on parts; kind-specific cards; formula sentence with its numbers; components table with expandable per-component runs and batches; assembly runs; used-in; the part's own orders, Fishbowl, work orders, runs, batches; stacked CSV); Reports.jsx dispatches on report_kind before the flat view. Uncle Bob is not wired for this report — the advisor envelope is built around flat rowsets (D-RPT-06/07); a part-history envelope is a follow-up.
**Why:** SK35C38B1 ran for over a month across three large orders and repeated lot changes, and nobody could say how many had been made or how many were still owed without SQL — and the product's production lives on its components' jobs, not its own. Every number the shop needs to decide what still runs is now one search away with the derivation shown, from either end: the product tells you what it can build and which component holds it back; the component tells you what the products need of it. SkyNet's view (ordered − TCO'd, in flight) and Fishbowl's (ordered − shipped, stock) sit side by side so they never get confused for each other.
**Files:** Docs/migrations/2026-09-01_report_part_history.sql, Docs/migrations/2026-09-01_report_part_history_v2.sql, src/components/reports/PartHistoryReport.jsx (new), src/pages/Reports.jsx.

### D-PROD-READY — Production Display: Ready leaves the Running bucket (2026-09-02)
**What:** Machine Status buckets are now Running = derived running + staged; Setup; Down; and a fourth tile "Ready · Idle" = derived ready (blue — kiosk machine with queued work, nothing started) + derived idle (gray — nothing queued or active), with the split shown under the count and a hover title on each code. deriveMachineStatus and the Mainframe are unchanged; the machine total now sums five groups.
**Why:** Supersedes the May 18 bucketing that folded ready into Running. Mazak 5 sat at Ready on the Mainframe (queue of 5, no active job) while the board read 17 running / 0 idle — a machine nobody is at was inflating the producing count. Staged stays in Running because a non-kiosk machine never logs a start, so queued work is its only producing signal; a kiosk machine at Ready is the opposite case and the board should say so.
**Files:** src/pages/dashboards/ProductionDisplay.jsx.

**Amendment (2026-09-02):** The Ready/Idle split is gone — Matt: a machine with queued work that nobody has started is idle, and the board should say Idle. Derived ready now falls into Idle alongside derived idle; the fourth tile is plain gray "Idle" again, with no sub-caption, no per-machine tone, and no blue, and StatusTile is back to its original four colours and signature. What survives from the entry above is the part that mattered: ready is out of Running, so a kiosk machine with a queue and nothing started no longer inflates the producing count. The net change against the May 18 bucketing is now one condition — 'ready' dropped from the Running branch — plus the comment.

### D-S8-16 revised — Finishing-batch advance: no unresolved batch, no quantity gate (2026-09-02)
**What:** ComplianceReview.handleApproveBatch advances a job when it is at manufacturing_complete and no finishing batch is unresolved (compliance_status NULL or pending_compliance). The sent-vs-good_pieces comparison is gone. resolveCompletionStatus (Complete-Job path) already used this test; the two paths now agree. The backlog was swept by Docs/migrations/2026-09-02_advance_stranded_mfg_complete.sql (advance_stranded_mfg_complete: same next-status rule as resolveNextStatusAfterFinishing — pending external routing step → ready_for_outsourcing, else pending_tco; audit row 'mfg_complete_strand_advanced' per job; jobs with an unresolved batch held).
**Why:** D-S8-16 compared non-rejected sent to good_pieces. SKY74 (kiosk Complete sets good_pieces = Σ all sends, rejected included) made that comparison unreachable for any job with a rejected batch, and pre-SKY74 hand-entered counts never satisfied it either. On TEST, 55 jobs were stranded at manufacturing_complete with every batch resolved — some since May — which also meant their CO fulfillment never posted (SKY65 fires on entry to pending_tco), overstating open orders everywhere the figure is read, and pinned their work orders out of TCO (the 75 pending on PROD). A job whose batches are all resolved has nothing left for finishing to decide; whether it made enough is the shortfall system's question.
**Files:** src/components/ComplianceReview.jsx, Docs/migrations/2026-09-02_advance_stranded_mfg_complete.sql.

**Amendment (2026-09-02, reject-last):** the reject branch no longer returns early. A rejected batch skips the assembly check-in only, then reaches the same advance gate, allocation call, and refresh as an approval — so rejecting the last unresolved batch on a manufacturing_complete job advances it instead of stranding it. Previously the reverse ordering (reject first, approve last) worked and this one did not.

### D-S8-16 revised — effective quantity: all-rejected batches count as zero (2026-09-02)
**What:** effectiveQty.js step 2b and job_effective_qty() agree: when a job has finishing batches, all resolved, none approved, the effective quantity is missed entries only — never good_pieces. In-flight jobs (any batch pending) keep the good_pieces fallback. job_effective_qty() also now subtracts merged_out_good on its outsourcing and finishing branches, as the JS already did, so a combined-run host's CO is not credited for members' pieces. The stranded-job sweep (advance_stranded_mfg_complete v2) held all-rejected jobs until this landed; that hold can be lifted after both TEST and PROD carry this function.
**Why:** With the reject-last amendment a rejected batch can be the last resolution that sends a job to pending_tco, where SKY65 posts fulfillment from job_effective_qty(). Falling through to good_pieces (Σ all sends since SKY74) would have credited customer orders for parts that failed compliance.
**Files:** Docs/migrations/2026-09-02_job_effective_qty_all_rejected.sql, src/lib/effectiveQty.js.

### D-TCO-AUTOCLOSE — Work orders auto-close after 30 days pending TCO (2026-09-02)
**What:** tco_stale_candidates(p_days) computes per-WO eligibility: every non-cancelled job at pending_tco, ready_since older than p_days, no open shortfall, no open paperwork issue — with a human-readable reason for every skip. ready_since is the earlier of the job's SKY65 fulfillment stamp and the latest of its last compliance approval / actual_end (v2 clock fix: jobs the stranded-batch sweep advanced late must not restart the 30-day clock). auto_close_stale_tco(p_days, p_dry_run) performs the Approve TCO button's writes for each eligible WO — jobs pending_tco → complete, work order → complete, assemblies → complete — but records closed_by NULL and appends an explanatory tco_notes line so an auto-close is never mistakable for a compliance sign-off; one audit row 'tco_auto_closed' per WO and one bell to compliance/admin per run. Scheduled nightly at 06:00 UTC via pg_cron ('auto-close-stale-tco') on TEST and PROD. CO fulfillment is untouched — it posted on entry to pending_tco (SKY65). First PROD sweep (Sep 2) closed 66 work orders, skipped 49 with reasons, and the TCO Review list went 115 → 49 — a rolling 30-day window from here.
**Why:** 75 work orders sat in Pending TCO on PROD, the oldest from May, and the list had stopped meaning anything. Thirty days is long enough for compliance to act on anything that needs a human; past that, holding the WO open adds no control — the quantities and fulfillment posted at pending_tco entry — and only buries the reviews that matter. The two holds (shortfall, paperwork issue) keep every case a human flagged in human hands, and the NULL closed_by keeps the audit trail honest about what was signed and what was aged out.
**Files:** Docs/migrations/2026-09-02_auto_close_stale_tco.sql (functions + schedule), Docs/migrations/2026-09-02_auto_close_stale_tco_v2.sql (ready_since clock fix).

### D-SCHED — Early-started jobs and the week fetch: gap known, fix drafted and held (2026-08-28)
**What:** The Command grid's week fetch has no OR-arm for an ongoing job whose scheduled slot lies entirely after the visible window, so a job the floor starts ahead of its slot vanishes from the week view while physically occupying its machine. J-000207 (QL8C20-0FH, Mazak 1) ran in_setup on Aug 28 against a Sep 7–11 slot: invisible in Week, drawn correctly in 4-Week (arm 1 caught it and the D-SCHED-06/07 projection anchored the bar at its live setup_start). The instance was corrected by SQL — slot pulled to the job's own setup_start, span preserved (guarded one-shot, PROD). The class fix — replace the two backward-looking ongoing carryover arms with one unconditional 'fetch every ongoing job' arm — is drafted and anchor-verified as 2026-08-28_D-SCHED-early-start-fetch_CC_Prompt.md and deliberately HELD by Matt; run it the next time an early start makes a running job disappear.
**Why:** Data correction was enough for the day, and the fetch change touches the grid's hottest query — held rather than shipped under time pressure. Recording it here so the drafted fix isn't rediscovered from scratch.
**Files:** (held) 2026-08-28_D-SCHED-early-start-fetch_CC_Prompt.md; slot correction 2026-08-28_J-000207_slot_correction.sql.

### D-BLANK-INV-UI-02 — Blank inventory low-stock shading by blank type (2026-09-02)
**What:** Armory > Inventory > Blanks shades every lot row by its blank type's netted total (Σ available_bars over all lots sharing blank_type_id, falling back to material_type|bar_size for pre-catalog rows): amber below 5,000 pieces (BLANK_LOW_THRESHOLD), red below 3,000 (BLANK_CRITICAL_THRESHOLD). The Available cell takes the matching colour and, on multi-lot types, carries a "Σ n · k lots" chip so the basis of the shading is visible on the row. The summary strip gains Low / Critical type counts (over the rows shown) and a legend. loadInventory's category side-lookup now also returns blank_type_id. Type totals are computed over ALL blank rows, so the Type/Dash/Vendor/lot filters never change a row's shading. The existing isOut / isNeg treatments are unchanged (0 and negative both fall inside "critical"). Frontend-only, no migration. Companion read-only report for purchasing: 2026-09-02_blank_low_stock_report.sql (Block A one row per blank type with used_90d and last_received; Block B one row per lot under 5,000 carrying its type total).
**Why:** Matt wants a glance-level purchase signal on the blank shelf. The purchase decision is per blank type (series + material + dash/length), not per lot: judging the lot row would flag a 3,000-piece lot whose sibling lot holds 8,000, and would show a consumed kiosk stub (0 received, N used) as a spurious negative beside its later formal receipt — netting the type folds both into one correct number, and matches how forecast_blank_onhand already aggregates on-hand by series/material/length.
**Files:** src/pages/Armory.jsx.

### D-SCHED-22 — Week fetch: every ongoing job fetched unconditionally (2026-09-03)
**What:** The Command grid fetch's two backward-looking ongoing carryover arms (the null-end carryover and the D-SCHED-02 overrun arm) are replaced by one unconditional `status.in.(ONGOING_STATUSES)` arm, so every in_setup / in_progress / pending_passivation / in_passivation job is returned whatever the window. RESOLVES the D-SCHED gap entry held 2026-08-28: an ongoing job whose slot lies entirely AFTER the visible window was never fetched, so a job the floor started early vanished from the Week view while physically occupying its machine (J-000207 Aug 28; J-000158 / Nexturn 3 Sep 3 — the second occurrence, which triggered the held fix per its own run-when clause). No render change needed: the D-SCHED-06/07 projection anchors the fetched bar at its live setup_start, and on historic windows getLiveSpan is null so an out-of-window raw slot simply doesn't draw — past weeks unchanged. Cost: at most ~1 extra row per machine on the grid's hottest query. The Nexturn 3 instance was corrected by data one-shot the same day (2026-09-03_NT3_slot_correction.sql: J-000116 scheduled_end → actual_end first, then J-000158 slot → its recorded setup_start with span preserved — ordered so jobs_no_machine_overlap can never fire; proven against a scratch DB with the exclusion constraint active). Supersedes the held 2026-08-28_D-SCHED-early-start-fetch_CC_Prompt.md, which is discarded — its anchors predate the Aug-31 Command amendments.
**Why:** A running job must be on the grid in every view, wherever its slot sits; "fetch every ongoing job" is the whole rule, with no window arithmetic to get wrong. The plan data (scheduled_*) stays untouched by display — corrections to stale slots remain deliberate one-shots, not automatic mutations.
**Files:** src/pages/Schedule.jsx.

**Numbering:** issued as D-SCHED-22; the round brief said D-SCHED-09, which this log had already assigned to Completions never rewrite the schedule (2026-08-15). D-SCHED-21 was the highest in use, so this round takes 22, and the code comment in src/pages/Schedule.jsx cites D-SCHED-22 to match. Seventh occurrence of this collision across the log (see D-SCHED-16 through -21 and D-INV-03/-04); the convention question raised there — briefs checking the log before assigning a number, or code comments dropping the D-### citation — is still open.

### D-SCHED-23 — Slot hygiene: stale ends snapped, early starts pulled (2026-09-03)
**What:** One-shot PROD data rounds, every write audited under a new `schedule_slot_corrected` audit event: (1) Nexturn 3 pair correction — J-000116 `scheduled_end` → `actual_end` first, then J-000158's slot → its recorded `setup_start` with span preserved (predecessor-first ordering so the overlap rule cannot fire). (2) Shop-wide sweep from the same day's overlap diagnostic (71 pairs): 48 stale `scheduled_end` values on done jobs snapped to `actual_end` (rule-derived: earlier member of a live overlap pair, `actual_end` recorded, strictly inside the slot; deduplicated; includes RQ-36623267's 43-day phantom on Nexturn 1), 2 blocker snaps, and 3 early-started ongoing jobs pulled to their live starts with spans preserved (J-000153/Nexturn 6, J-000251/Bolt Master 5, J-000256/Bolt Master 1 — the 4th, 2nd, and 3rd instances of the D-SCHED-22 early-start class inside three days). 53 audit rows; every UPDATE ran in its own exception scope with per-row skip/blocked reporting; dry-run-first with a fingerprint match against the preview. 15 overlap pairs remain by design: all are inert under jobs_no_machine_overlap's occupying-status allowlist (D-SCHED-09) — owned by the 11 skip-listed jobs whose `actual_end` predates or overruns their own slot (start-side or wholesale slot errors; hand review, low value on terminal rows), the genuinely interleaved Nexturn 5 run (J-000083), and one start-side containment (Mazak 2) that no end-snap can reach.
**Why:** An early-started running job is an allowlist member, so its future slot phantom-reserves a machine window until completion, and before D-SCHED-22 it vanished from Week view entirely; stale terminal ends were pure data noise drowning diagnostics. No automation was added and none should be: D-SCHED-09's principle stands — completions never rewrite the schedule, the projection displays compression, and slot corrections remain deliberate, guarded, audited one-shots. (A kiosk-Complete auto-snap was considered and rejected against D-SCHED-09's plan-vs-actual record rationale; the removed trg_repack_on_completion is the cautionary precedent.)
**Deploy:** PROD (Supabase SQL Editor, guarded dry-run-first blocks; no app code).
**Files:** Docs/migrations/2026-09-03_NT3_slot_correction.sql, Docs/migrations/2026-09-03_slot_overlap_diagnostic.sql, Docs/migrations/2026-09-03_slot_hygiene_sweep.sql.

### D-SCHED-24 — Ignore action for run-target notices (2026-09-04)
**What:** The Command Messages panel's "Run target changed" rows gain an Ignore button beside Adjust End Date. Ignore stamps `jobs.run_target_ack_qty/_at/_by` (new additive columns, migration 2026-09-04_D-SCHED-24_ack_columns.sql) with the current run target and writes a `run_target_change_acknowledged` audit row — the end date is kept. `isScheduleStale` (src/lib/jobMerge.js) now treats a job as NOT stale when the current target equals `run_target_ack_qty`, so the panel row, the grid bar's amber triangle, and the Adjust End Date modal's warning all clear together. The ack is qty-anchored: any FURTHER target move (merge, unmerge, split) mismatches both the basis and the ack and re-flags purely by derivation — D-SCHED-16's "never a flag to clear" principle is preserved, and `schedule_qty_basis` remains trigger-owned with no second writer. Handler mirrors the lot-split acknowledgment shape (direct update + audit + refetch, non-blocking, busy state on the button). Unmerging back to the original basis also clears, ack or no ack.
**Why:** A merge that lands after scheduling can be deliberately absorbed by the existing slot (the added member fits the machine's real rate), and until now the amber notice for that decision could only be silenced by opening Adjust End Date and re-saving — a fake reschedule to record "I saw it." The ack records the decision honestly (who, when, at what target) without touching the schedule, following the D-JOBMERGE-04 precedent of acknowledgments that participate in staleness derivation rather than boolean flags.
**Deploy:** SQL on TEST → this round on TEST → verify → SQL on PROD → deploy.
**Files:** src/lib/jobMerge.js, src/pages/Schedule.jsx; Docs/migrations/2026-09-04_D-SCHED-24_ack_columns.sql (run by Matt, not CC).

## Pricing Portal — Sprint 11 (2026-09-05)

Discovery closed 2026-09-03; decisions locked in `Docs/Implementation_Plans/S11_Implementation_Plan.md` §4 and reproduced here verbatim. D-PRICE-26 records what Batch A actually built on the bridge side.

### D-PRICE-01 — Source of truth (2026-09-05)
The portal's active price book. The Excel guide is retired after cutover; Rev 81 is the seed.

### D-PRICE-02 — Price model (2026-09-05)
`unit price = Each × multiplier`. Each stored to **3 dp** (`ROUND(x,3)`). Displayed/quoted prices rounded half-up to 2 dp at use time.

### D-PRICE-03 — Columns (2026-09-05)
Quantity breaks 100 / 300 / 500 — everyone. Tier 1 / 2 / 3 / **Premier** — customer qualification, no quantity trigger. The quantities printed in the guide's tier headers are ignored.

### D-PRICE-04 — Tier vs break (2026-09-05)
A tiered customer pays the tier price at any quantity (tier multipliers are always below the 500-break in every rule). Non-tiered customers get the largest break their quantity reaches.

### D-PRICE-05 — Premier (2026-09-05)
One standard: **Premier = Tier 3 × 0.97** on parts flagged `has_premier` (the 66 that carry the column today). A Premier customer buying an unflagged part pays Tier 3.

### D-PRICE-06 — Customer-part specials (2026-09-05)
SK201-2…-6 (PinAir, 83.3% of T3) and SK40R17-1/-1E/-2 (Air Tractor, 82.4% of T3) become `price_exceptions` keyed on customer × part as a **percent of Tier 3**, so they move with the Each. Other Premier customers on those parts get the 97% standard.

### D-PRICE-07 — Rule table (2026-09-05)
F Tier 3 = 0.73. K → D. N → C. P retired; its 4 parts → A with ladder `each_t1_t2` (no breaks, no Tier 3). Rule table becomes 7 columns (incl. Premier as the global 0.97).

### D-PRICE-08 — Ladders (2026-09-05)
Per section, loaded as decided: standard (100/300/500/T1/T2/T3), tools (5/10/25), platemount (10/50/T1/T2/T3-Dealer), etc. Kit/set header ladders ignored. Every ladder is data (`price_ladders`), never schema.

### D-PRICE-09 — Kits / sets (2026-09-05)
17 SET rows + Cloc 2000 Kit = Σ component prices per column, computed live from `kit_components`. No stored kit price.

### D-PRICE-10 — Range rows (2026-09-05)
Kept as the price holder; expanded on load to the Fishbowl SKUs that exist (962). Ranges with no product (30) load nothing. Range syntax is never parsed at runtime.

### D-PRICE-11 — Duplicates / overrides (2026-09-05)
Duplicate part rows: higher Each wins. Hand-typed break cells ignored. Each-as-formula → its value. Each = 0 row dropped.

### D-PRICE-12 — Unpriced parts (2026-09-05)
76 guide rows without an Each and 120 resale items → `status = 'no_price'`; visible in Catalog as "No pricing available", excluded from sheets/quotes.

### D-PRICE-13 — Resale section (2026-09-05)
1,170 Fishbowl products sold since Nov-23 and not on the guide → section **Resale Items**: Each = Fishbowl `product.price`, ladder `none` (no breaks, no tiers, no Premier). Matt's proposal-sheet edits applied (8 removed, 3 priced, 3 aliased). Resale Eaches are **not** uplifted on Oct 1 (assumption — see §11).

### D-PRICE-14 — DFAR (2026-09-05)
`R` and blank → `N`.

### D-PRICE-15 — Oct 1 (2026-09-05)
Rev 82 = clone of Rev 81 with every catalog Each × 1.15 (3 dp), `effective_from = 2026-10-01`, status `scheduled`. Price resolution is by date, so activation is automatic and price sheets "as of Oct 1" can be produced in September.

### D-PRICE-16 — Book lifecycle (2026-09-05)
`draft → scheduled → active → superseded`. Only one book can be effective for a date. Edits only on drafts; a scheduled book reverts to draft to edit.

### D-PRICE-17 — Access (2026-09-05)
Edit (books, items, rules, tiers, exceptions): **admin** only. View everything (incl. tiers, history, sheets): admin, `customer_service` (April, Christy, Sawyer, Peyton), president, viewer. Office login only — no PIN, no kiosk JWT. Gate in `roles.js` (`canViewPricing`, `canEditPricing`) and in every RPC (`_pricing_gate`).

### D-PRICE-18 — Customer key (2026-09-05)
Fishbowl is the customer master. Tiers and exceptions key on `fb_customer_id`; SkyNet `customers.id` is linked where the Order Queue linker already set it.

### D-PRICE-19 — Purchase history (2026-09-05)
`fb_so_history_lines` = every SO line since 2023-11-27 (all statuses except Estimate/Void), refreshed nightly by `dateLastModified` + on-demand; open SOs continue to come from `fb_sales_order_lines`. `v_customer_purchases` unions both.

### D-PRICE-20 — Salesperson (2026-09-05)
`fb_customers.salesman` (Fishbowl username) → SkyNet profile via `fb_users`/email; rep tags in names are display-stripped (`name_clean`) until the Fishbowl rename runs.

### D-PRICE-21 — Price sheet (2026-09-05)
Guide-style sections; the customer's purchased parts by default (toggle: full catalog / chosen sections); one price column = their tier (or the three breaks for non-tiered); DFAR flag; "Prices effective <date>", book rev, salesperson; XLSX (SheetJS) and PDF (pdf-lib), generated client-side.
**RESOLVED by** D-PRICE-29 (2026-09-05): delivered as the Customers-tab price list (PL-YYMM-NNNN) with PDF + XLSX; “purchased parts + add” is the shipped mode, full-catalog lists stay in the backlog.

### D-PRICE-22 — Interim Fishbowl sync (2026-09-05)
Price Books page exports a Fishbowl **Products** import CSV (ProductNumber, Price) from any book so Matt can push list prices by hand until Phase F.
**Status (2026-09-05):** still the live write-back path (Price Books ▸ Fishbowl Products CSV) until Phase F (D-PRICE-24).

### D-PRICE-23 — Quotes (Phase E) (2026-09-05)
Lock the resolved prices for 14 days; `Q-YYMM-NNNN`; rep = logged-in user; layout from the Fishbowl acknowledgement; terms = the returns text.
**RESOLVED by** D-PRICE-32 / D-PRICE-33 (2026-09-05): saved quotes with the 14-day lock, branded PDF; email send deferred.

### D-PRICE-24 — Write-back (Phase F) (2026-09-05)
Outbound-only command queue polled by the bridge (D-FB-01 preserved). Qty breaks → all-customer rules; tiers → account-group rules; the 150 qty-triggered tier rules deactivated.
**Status (2026-09-05):** deferred to the next sprint; first item in Docs/Implementation_Plans/Pricing_Portal_Backlog_2026-09-05.md.

### D-PRICE-25 — Feature flag (2026-09-05)
`FEATURES.PRICING_PORTAL` (config.js). False → `/pricing` renders the "not enabled" card.

### D-PRICE-26 — Bridge v1.3: customers, products and SO history mirrors (2026-09-05)
**What:** Three read-only pollers added to the Fishbowl bridge (v1.2.0 → v1.3.0), all sharing the existing cycle's single Fishbowl session so no second session is ever opened (D-FB-37). **customers** every `POLL_CUSTOMERS_SEC` (900 s): full backfill when `fb_sync_state.last_customers_at` is NULL, then `customer.dateLastModified > last_customers_at − 1 hour`, joined to `sysuser` for the salesman username and `paymentterms` for the terms, with account groups mapped on by `customer.accountId` through `accountgrouprelation(id, accountId, groupId)` ⋈ `accountgroup`. **products** nightly at `PRODUCTS_NIGHTLY_AT` (02:10 local): the whole `product` ⋈ `part` table, 10,980 rows, no incremental mode. **so_history** nightly at `HISTORY_NIGHTLY_AT` (02:20 local): product lines (`soitem.typeId` 10 Sale / 30 Misc Sale) of every SO that is not an Estimate (10), Voided (80), Cancelled (85) or Expired (90) — open orders included so the table is complete on its own — paged `ORDER BY so.dateLastModified, soitem.id LIMIT 2000` from `fb_sync_state.history_cursor` (`HISTORY_BACKFILL_FROM=2023-11-27` when there is none), ~35k lines over ~20 pages on the backfill. All three write in 500-row batches through `_pricing_gate('integration')` RPCs — `fb_upsert_customers` / `fb_upsert_products` / `fb_upsert_so_history` — which stamp their own `fb_sync_state.last_*_at`; the history RPC also stores each page's max `dateLastModified` as the new cursor when that page's last batch lands (a partial batch passes NULL and leaves the cursor), so an interrupted backfill resumes instead of restarting. `name_clean` is computed server-side by `_fb_clean_name()` (strips a trailing `/AB /CE /PM /SG /HC` rep tag) and `fb_customers.customer_id` self-links to SkyNet `customers` by Fishbowl customer number. `--backfill` runs all three once from scratch and exits (`npm run backfill:pricing`); the SO backfill (`npm run backfill`) is unchanged. Nightly means "today's HH:MM has passed and the last run was before it", derived from the `fb_sync_state` timestamps rather than an in-process timer, so a restart cannot double-run a nightly job and a bridge that was down at 02:20 catches up when it returns. `paymentterms` and `accountgroup` are the two table names not confirmed on 25.9: either read failing degrades the poller for the life of the process with one logged warning — terms sent as NULL, the `groups` key omitted entirely so the RPC keeps the stored array — rather than guessing column names. A poll that finds nothing still calls its RPC with an empty payload, so the three ages the portal shows mean "last polled", not "last time anything changed"; and a pricing failure never stops the SO tail — it is logged and the three pollers stand down for 15 minutes, which also stops a nightly job whose clock was not stamped from hot-looping a broken query every 20 s.
**Why:** The portal keys tiers, exceptions and purchase history on Fishbowl's customer id (D-PRICE-18/19) and needs Fishbowl's list prices for the Resale section (D-PRICE-13) and Phase F's write-back parity. D-FB-17 deliberately kept everything but open orders in Fishbowl until a round needed it — this is that round, so the history slice is added beside the open mirror rather than replacing it, and `v_customer_purchases` unions the two by `fb_soitem_id`. Salesman is taken from `sysuser.userName` and never from the denormalised `so.salesman` text, because D-PRICE-20 maps it onto a SkyNet profile. The rep tag is stripped in the RPC, not the bridge, so the display name self-heals when Matt's Fishbowl rename runs and the mirror re-reads.
**Deploy:** Schema applied to TEST by Matt (2026-09-04). Bridge run from Matt's PC against TEST on `SESSION_MODE=per_cycle` (D-FB-37); PROD service on skyserver in Batch D.
**Files:** tools/fishbowl-bridge/src/pricing.mjs (new — the three pollers and the nightly-due rule), src/queries.mjs (`customers`, `accountGroups`, `products`, `soHistory`), src/mapper.mjs (`bool`, `fbDateTime`, `mapCustomer`, `mapProduct`, `mapHistoryLine`), src/skynet.mjs (the three RPC wrappers + `pricingState()`), src/index.mjs (`pricingCycle`, `--backfill`), src/config.mjs (v1.3.0 + the new keys), package.json, README.md, .env.example; Docs/migrations/2026-09-04_pricing_schema.sql (applied by Matt, not CC); Docs/Fishbowl_Data_Context.md (customer / product / SO-history sections).
**CORRECTED by** D-PRICE-28 (2026-09-05): the history filter is `typeId IN (10, 12)` — 30 is Discount %, not drop ship. PROD confirms Skybolt writes no type-12 lines (D-PRICE-35).

### D-PRICE-27 — Portal shell, Lookup, Catalog, Customers (2026-09-08)
**What:** `/pricing` is a standalone office-session route outside MainApp (the `/kits` and `/dashboards/sales` pattern), self-gated by `FEATURES.PRICING_PORTAL` and `canViewPricing`; a kiosk JWT (`app_metadata.kiosk`) is bounced to `/`, so there is no PIN path into pricing. Four tabs. **Lookup** prices through `pricing_get_price` — the authority for anything that leaves the screen — and renders the item's full ladder beside it from the client-side mirror, with the RPC's chosen column highlighted, so the two are visibly compared on every lookup. **Catalog** renders a section from one `price_items` query using that same mirror (`src/lib/pricing.js` `columnPrice`, positional multiplier lookup identical to `_pricing_multiplier`: the Nth qty column takes m_q100/m_q300/m_q500), plus book-wide search across part / description / xref / NSN. **Customers** shows the tier badge with its full history, customer-part exceptions, and Fishbowl purchase history with last-paid against the price on the as-of date and a Δ column. **Price Books** is a read-only list this round. Gates `canViewPricing` / `canEditPricing` in roles.js mirror `_pricing_view_roles()` / `_pricing_edit_roles()`: everyone who can open the portal sees tiers, exceptions and history (D-PRICE-17); only admin sees Set Tier / Add exception / End, and the RPCs enforce the same gate server-side so a stray control would fail rather than leak. UI copy states D-PRICE-03 explicitly — 100/300/500 are quantity breaks for everyone, Tier 1–3 and Premier are customer qualifications that never depend on quantity.
**Why:** The RPC is the single authority for a price; the client mirror exists only so a grid does not need a 23k-row RPC call to draw one section (§5.4 of the plan). They are deliberately shown side by side on Lookup rather than hidden behind a test, so a divergence is caught by whoever is using the page — and the rule is that a disagreement means the mirror is wrong, never the RPC.
**Deviation from the round brief:** the six files were delivered whole and created verbatim, except that eleven `// eslint-disable-next-line react-hooks/set-state-in-effect` comments were added (the codebase's existing convention for that rule, as in CreateWorkOrderModal.jsx and StockRequestModal.jsx), `PriceCatalog`'s `sections` was wrapped in `useMemo` as the deps rule instructs, and one `exhaustive-deps` directive in PriceCustomers.jsx that the current plugin no longer needs was removed. No logic changed; the brief's own VERIFY step requires eslint clean on these paths, and the repo-wide lint count is unchanged at 35 errors / 38 warnings.
**Files:** src/pages/Pricing.jsx, src/components/pricing/{PricingTypeaheads,PriceLookup,PriceCatalog,PriceCustomers}.jsx, src/lib/pricing.js (all new), src/lib/roles.js, src/config.js, src/App.jsx; Docs/migrations/2026-09-08_pricing_b.sql (the `last_paid` view fix, applied by Matt, not CC).

### D-PRICE-28 — Quote Builder, statistics, exclusions, drop-ship line type (2026-09-09)
**What:** Lookup is renamed **Quote Builder** and is the portal's default tab. `pricing_get_price` stays authoritative, but its answer is now presented as the ★ **recommended** column rather than the only one: every column chip on the ladder strip is clickable, and choosing another records the override on the line (`is_override`, `recommended_col`, `recommended_price`) with **no reason required** (Matt, 2026-09-04). **Add to Quote** builds a browser-local draft under `skynet.pricing.quote_draft.<uid>` — qty edit, remove, clear, subtotal, override count — shaped exactly like the coming `quote_lines` table so nothing is re-keyed when Batch C gives quotes a number and a PDF (reordered ahead of the price sheet at Matt's request). Adding a line for a different customer starts a new draft behind an amber notice. `pricing_excluded_products` (54 rows: the 8 resale removals plus non-inventory part types — CUSTOMER NOTES, CATALOG, freight, labor) is honoured by the view, both statistics RPCs and the Fishbowl-product typeahead (`loadExcludedKeys`, cached per session). `pricing_top_customers` powers a top-10-by-trailing-12-month-revenue landing panel on Customers (click a row to open it); `pricing_part_customers` powers "Who buys this part" under the Quote Builder result. The customer's last SO lines of the part gain column headers and a status pill (line status, falling back to SO status, labelled from `lib/fishbowl.js`). The Catalog sidebar shows full section names that wrap, with a drag handle (220–720 px) and a collapse button, both remembered in `skynet.pricing.catalog_sidebar`. Sets now resolve their components across the whole book via `loadItemsByKeys`, not just the current section — in the Catalog grid and the Quote Builder ladder strip alike.
**Correction:** the SO-history poller filtered `si.typeId IN (10, 30)`. **30 is Discount %, not drop ship** — drop ship is 12, and 10/12 is the pair D-FB-08 already calls `PRODUCT_LINE_TYPES` (see `FB_LINE_TYPE` in src/lib/fishbowl.js). The Batch A brief and D-PRICE-26 both carried the error, so discount lines were being counted as purchases and drop-ship lines were missing entirely. The filter is now `(10, 12)`; the migration purged the type-30 rows and reset `fb_sync_state.history_cursor`, so the next `npm run backfill:pricing` re-reads history from 2023-11-27. Note the literal lived in `tools/fishbowl-bridge/src/queries.mjs` (`q.soHistory`), not `pricing.mjs` as the round brief assumed — the SQL has been in queries.mjs since Batch A.
**Why:** Matt's TEST walkthrough of Batch B on 2026-09-04, six items. The override model is the substantive one: reps priced from the Excel guide by eye and sometimes quoted a different column deliberately, so the portal has to permit that and record it rather than force the book's answer — the recommendation is advice with an audit trail, not a gate.
**Deviation from the round brief:** the five files were replaced whole as delivered, except that five `// eslint-disable-next-line react-hooks/set-state-in-effect` comments were added (the codebase convention, as in Batch B), `PriceCatalog`'s `sections` was wrapped in `useMemo`, the now-unused `todayIso` import was dropped from QuoteBuilder.jsx (the prop of the same name shadows it, so the import was dead and tripped `no-unused-vars`), and the unused `exhaustive-deps` directive in PriceCustomers.jsx was again omitted — same three classes recorded under D-PRICE-27. No logic changed; repo-wide lint is unchanged at 35 errors / 38 warnings.
**Files:** src/components/pricing/QuoteBuilder.jsx (new — replaces PriceLookup.jsx, deleted), PriceCatalog.jsx, PriceCustomers.jsx, src/pages/Pricing.jsx, src/lib/pricing.js, tools/fishbowl-bridge/src/queries.mjs (the line-type fix), Docs/Fishbowl_Data_Context.md (line-type correction), Docs/migrations/2026-09-09_pricing_b1.sql (applied by Matt, not CC).

### D-PRICE-29 — Customer price lists; specials from lists; part images (2026-09-10)
**What:** `price_lists` / `price_list_lines` with `PL-YYMM-NNNN` numbering (`pricing_counters` + `pricing_next_number`, shared with quotes in C2). Reps — view roles, not just admin — open **Create Price List** from a customer card and get every part that customer has bought, priced at their level on a chosen date (`pricing_customer_sheet`), with Last paid / Each (list) / Book price / **Your price** columns. They may add parts by typeahead, drop rows, change prices and add notes. **Save & issue** numbers the list, supersedes that customer's previous issued list, and records each changed price as a **fixed** customer-part special (`price_exceptions.mode = 'fixed'`, note "from price list PL-…") unless the list opts out of it — the "Record changed prices as customer specials" toggle, default on. PDF (pdf-lib) and XLSX (SheetJS) are generated client-side **from the saved rows**, not from the builder's state, so a re-download months later is what the customer actually received; the customer card lists every issued list with a re-download button. Email send is deliberately out of scope this round — reps attach the PDF themselves until there is an app-level SES sender. Also: the Catalog grid gains a thumbnail column and a section header image, and the Quote Builder shows the part image beside the result, from `price_images` (part key, or the range row's key for range-derived items) over the public `pricing-images` bucket — 198 files extracted from the Rev 81 workbook's drawing anchors (149 part, 49 section). Two fixes from Matt's review: a walk-in quote draft compared `undefined` with `null` and so started a new draft on every Add (now `sameCustomer` normalises both sides with `?? null`), and the Top-10 panel drops its Rep column.
**Why:** Matt, 2026-09-04 — a price list that has gone out to a customer is a commitment, so the portal has to remember what was sent and honour it afterwards; recording changed prices as specials is what makes the next quote and the next list agree with the paper the customer is holding. Regenerating documents from the saved rows rather than from the screen is the same principle: the artifact of record is the row, not the render.
**Known risk — PDF text encoding:** pdf-lib's StandardFonts use WinAnsi and **throw** on any code point outside it, and `dl('pdf')` has no try/catch, so a bad character means the rep clicks PDF and silently gets nothing. Verified offline against the real `buildPriceListPdf`: cp1252 text is safe (®, °, ½, smart quotes, em dash, ellipsis, bullet all render), but U+2011 non-breaking hyphen, CJK and emoji all throw — and a non-breaking hyphen is exactly what a Word/Outlook paste into the Notes field produces. `src/lib/certPackagePdf.js` already solved this with a `safe()` sanitiser written for the same reason. Not applied here because priceListDoc.js was delivered whole; the fix for C2 is to run `part_number` / `description` / `customer_name` / `notes` through that sanitiser and wrap the download handlers in try/catch. Pagination itself is sound — verified 3 rows → 1 page, 40 → 2, 120 → 6.
**Deviation from the round brief:** the seven files were created as delivered except that `PriceCatalog`'s section-image lookup read `meta?.sections` inside an effect that did not depend on it (a real `exhaustive-deps` warning); it now uses the already-memoised `sections` and lists it in the deps. No behaviour change. The unused `exhaustive-deps` directive in PriceCustomers.jsx stays omitted, as in D-PRICE-27/28. `pdf-lib` and `xlsx` were already dependencies (certPackagePdf.js uses both), so nothing was installed. Repo-wide lint unchanged at 35 errors / 38 warnings.
**Files:** src/lib/priceListDoc.js (new), src/components/pricing/PriceListBuilder.jsx (new), PriceCustomers.jsx, PriceCatalog.jsx, QuoteBuilder.jsx, src/pages/Pricing.jsx, src/lib/pricing.js, Docs/migrations/2026-09-10_pricing_c1.sql (applied by Matt, not CC — with the `pricing-images` bucket upload).

### D-PRICE-30 — Catalog pictures: gallery below the grid + lightbox (2026-09-10)
**What:** C1 rendered pictures in two different places — a thumbnail column on rows that had a part image, and the section drawing above the table — so a section looked different depending on which pictures existed. Both are removed. Every picture for a section now appears in one place, **below the rows**: "Pictures in this section — click to enlarge", a wrap of 176×144 white cards captioned with the part number. The section drawing is the first card (captioned with the section name), then one card per pictured part, de-duplicated by image URL so parts sharing a picture — a range — collapse to a single card captioned with the range string. Clicking any card opens `ImageLightbox`: full-screen, Esc / backdrop / click-the-picture to close, ← → keys and on-screen arrows to move, and "n / N" beside the caption. The Quote Builder's part image beside the result became a button that opens the same lightbox with a single image. Note the gallery is built from the section's full item list, not the filtered view — typing in "filter this section" narrows the grid but not the pictures, which matches the "Pictures in this section" label.
**Why:** Matt's C1 review on TEST — uniform placement beats per-row thumbnails when only some rows have a picture, and reps need to see the drawing large enough to read.
**Deviation from the round brief:** the delivered `PriceCatalog.jsx` reverted the three lint fixes carried since B.1/C1, so they were re-applied to keep eslint at its zero baseline for this module: `sections` wrapped in `useMemo`, the section-load effect using that memo and listing it in its deps rather than reading `meta?.sections`, and three `// eslint-disable-next-line react-hooks/set-state-in-effect` comments (the codebase convention). No behaviour change. Repo-wide lint unchanged at 35 errors / 38 warnings.
**Files:** src/components/pricing/ImageLightbox.jsx (new), PriceCatalog.jsx, QuoteBuilder.jsx. No SQL, no new dependency — the pictures are the `pricing-images` bucket and `price_images` rows from D-PRICE-29.

### D-PRICE-31 — Admin picture management in the Catalog (2026-09-11)
**What:** The section gallery gains admin controls: a target picker — **Section picture** or any part in the section, with "(replace)" beside parts that already have one — and **Add picture** (JPEG/PNG/WebP). The file uploads browser-side straight to the public `pricing-images` bucket under a unique `parts/<KEY>_<ts>.<ext>` or `sections/<source_row>_<ts>.<ext>` name, then `pricing_upsert_image` registers it; if the RPC fails the just-uploaded file is removed again, so a rejected write cannot leave an orphan in the bucket. Each card gets a hover **×** that calls `pricing_delete_image` and then deletes the file. A part holds one picture (adding replaces it); a section may hold several, all shown first in the gallery with "· section" on the caption. `loadPartImages` now returns `{ id, path, src }` per key and `loadSectionImage` becomes `loadSectionImages` returning an array — Quote Builder reads `?.src` for the new shape. Non-admins see the gallery exactly as before: no picker, no Add, no ×, and the RPCs and Storage policies are admin-only server-side, so a stray control would fail rather than leak.
**Why:** Matt, 2026-09-04, once the gallery landed — the Rev 81 extraction got 198 pictures but the book keeps changing, and re-running an extraction is not how a picture should get fixed.
**Deviation — the round brief asked for the `set-state-in-effect` directives to be re-applied; they are deliberately absent.** Carried since B.1, they were verified dead on this version of the file: removing all three leaves eslint reporting nothing, while keeping them produces three "unused eslint-disable directive" warnings. The memoised `sections` was tested the same way and IS still load-bearing (two `exhaustive-deps` warnings without it), so it stays. The intent of the instruction — keep the module lint-clean — is met at 0 problems; following its letter would have added the warnings it was meant to prevent.
**Also fixed:** `addTarget` was not reset when the section changed, so an admin who picked a part, switched sections and then clicked Add picture would silently attach the image to a part in the *previous* section — a wrong write with no visible error. The section button already cleared search, filter and lightbox; it now clears the picture target and any upload error too. One line, in the handler that already existed for exactly this.
**Files:** src/lib/pricing.js, src/components/pricing/PriceCatalog.jsx, QuoteBuilder.jsx, src/pages/Pricing.jsx, Docs/migrations/2026-09-11_pricing_c1_2.sql (applied by Matt, not CC).

### D-PRICE-32 — Saved quotes (2026-09-12)
**What:** `quotes` / `quote_lines`. View roles — not just admin — save a Quote Builder draft as `Q-YYMM-NNNN` with every line's unit price, quantity, chosen column, the book's recommendation and the override flag frozen onto the quote; `valid_until` = issue date + 14 days, the D-PRICE-23 lock, so those prices stand for that customer through that date whatever the book does in between. The draft panel gains the header the document needs: walk-in customer name (when no customer is picked), contact, email, customer PO/RFQ, payment terms and printed notes. Save issues the number, generates the PDF from the *saved* rows and clears the draft, leaving a green "Saved Q-… · valid until …" note. A Recent quotes card (last 12, all customers) carries a status pill, subtotal, PDF, Reopen, Won and Lost; Reopen loads the lines into a new draft and saving issues a fresh number and supersedes the original; Won prompts for the Fishbowl SO number. Statuses are issued / won / lost / cancelled / superseded, with "Expired" derived from `valid_until` rather than stored. The customer card lists that customer's quotes above their price lists. Quotes deliberately do **not** create customer specials — only price lists do (D-PRICE-29): a quote is an offer with an expiry, a price list is a standing commitment.
**Why:** Matt's 2026-09-04 reorder put quotes ahead of the price sheet, and the 14-day lock came out of discovery. Regenerating the PDF from the saved rows rather than the screen is the same rule the price lists follow — the row is the artifact of record.
**Fixed in the delivered code — quote totals printed on one line.** `buildQuotePdf`'s `right()` helper closes over the outer `y`, and the Subtotal / Sales Tax / Total loop stepped only its *boxes* down (via a local `yy`) while never moving `y` — so all three labels and all three amounts drew on a single baseline under three stacked boxes, on every quote. The three rows are now anchored to `yy` with the same fonts, sizes and x-anchors as delivered, and `y` is left alone for the terms block that follows. Unconditional, would have shown on the first PDF.
**Known risk carried from D-PRICE-29, now sharper: PDF text encoding.** pdf-lib's StandardFonts are WinAnsi and throw on anything outside it. Verified offline against the real `buildQuotePdf`: ®, °, smart quotes, em dash, en dash, ellipsis and bullet all render, but U+2011 non-breaking hyphen, CJK and emoji throw — and this round adds five rep-typed fields (contact, email, PO, payment terms, notes) where a Word or Outlook paste plausibly carries one. The failure is worse here than on price lists: `saveTheQuote` runs `pricing_save_quote` **before** building the PDF, so a throw leaves the quote saved and numbered while the rep sees an error over a still-full draft — pressing Save again issues a second number for the same quote. Not fixed here: the remedy touches customer-facing output (silently substituting characters via the `safe()` sanitiser in src/lib/certPackagePdf.js) or the save ordering, and both are Matt's call. Recommended for the next round: sanitise in quoteDoc.js / priceListDoc.js and move the PDF step out of the path that gates `setDraft(null)`. Pagination itself is sound — verified 2 lines → 1 page, 40 → 4, 150 → 11.
**Files:** src/lib/quoteDoc.js (new), src/lib/pricing.js, src/components/pricing/QuoteBuilder.jsx, PriceCustomers.jsx, Docs/migrations/2026-09-12_pricing_c2.sql (applied by Matt, not CC).

### D-PRICE-33 — PDF branding, WinAnsi-safe text, save-before-PDF (2026-09-12)
**What:** Quote and price-list PDFs carry the Skybolt logo and brand colours (red #B8222E, grey #6D6E70) via `src/lib/pdfText.js`; all drawn strings pass `safe()` so rep-typed text cannot crash rendering; a quote is committed (draft cleared, list refreshed) before its PDF renders so a PDF failure cannot cause a duplicate number.
**Why:** Matt's review of the first quote PDF 2026-09-04 and CC's C2 risk note.
**Verified offline against the real builders:** the four inputs that threw under D-PRICE-32 — U+2011 non-breaking hyphen, NBSP, CJK, emoji — now all render, with the hyphen printing as `-` and unencodable characters as `?`, while cp1252 (®, °) survives unchanged and newline/tab are preserved. The logo embeds in both documents, and with the logo missing (fetch rejecting, as a rename would) both still render — `drawLetterhead` swallows the failure and the letterhead falls back to text. Pagination unaffected: quote 2 lines → 1 page, 60 → 4+; price list 120 → 3+.
**Deviation:** `safe()` is the pattern from `src/lib/certPackagePdf.js`, including its final `[^\x09\x0A\x0D\x20-\xFF]` guard, which trips `no-control-regex` — that file already carries the same error as one of the repo's pre-existing 35. Rather than add a 36th, the line has an `eslint-disable-next-line no-control-regex` and a comment saying the control characters are matched deliberately, keeping the pricing module at zero problems and the repo at its baseline.
**Files:** src/lib/pdfText.js (new), public/skybolt_logo.jpg (added by Matt), src/lib/quoteDoc.js, src/lib/priceListDoc.js, src/components/pricing/QuoteBuilder.jsx.

### D-PRICE-34 — Price Books editor (2026-09-13)
**What:** The Price Books tab becomes the admin editor over the Batch A RPCs — clone with uplift, draft-only edits of items / sections / rules, bulk uplift, diff between any two books, schedule / unschedule / publish, and the Fishbowl Products CSV export (D-PRICE-22 interim write-back); `pricing_roll_books()` runs on portal load so status follows the date. Ladder columns remain SQL-maintained. Everyone who can open the portal sees the list, the sections/items and the diff read-only; only admin gets Clone, the inputs and Save/Remove — and the RPCs enforce the same gate, so a stray control would fail rather than leak. Editing is confined to drafts by status: a scheduled book must be unscheduled first (D-PRICE-16), and the active book is read-only with a note pointing at Clone.
**Why:** Last piece of the S11 plan (§8.4) before the PROD cutover; the Oct 1 book was already seeded and scheduled, and this gives Matt the tools to change it without SQL.
**Verified offline** (both are pure functions, exercised against the real source): `diffBooks` reports changed / added / removed correctly, ignores unchanged rows, treats null → null as no change, and catches rule / ladder / status / Premier moves as well as price moves — the walkthrough figure 5.275 → 6.100 comes out at **+15.6%**, and on a +15% clone the resale rows correctly do not appear (D-PRICE-13). `productsCsv` emits the header, only `priced` rows with a non-null Each, 2 dp, CRLF line endings, and RFC-4180 quoting for part numbers containing a comma or a quote.
**Fixed in the delivered code — a stale diff survived a book change.** `diffAgainst` / `diffRows` were only ever written by `runDiff`, so switching books (or editing items) left the previous comparison on screen under the new book's name. The round's own walkthrough triggers it: diff Rev 82 against Rev 81, then open the "Rev 83 test" clone and the Diff tab still shows the +15.6% rows where +7.1% is expected. Both are now cleared in `loadBook()`, the single funnel for "the items behind the diff just changed".
**Deviation:** one `// eslint-disable-next-line react-hooks/set-state-in-effect` on `RuleRow`'s prop-reset effect — the codebase convention, keeping the pricing module at zero problems. (`ItemRow`'s identical pattern is not flagged; the rule is inconsistent about which it catches.) Repo-wide lint unchanged at 35 errors / 38 warnings.
**Files:** src/components/pricing/PriceBooks.jsx (new), src/lib/pricing.js, src/pages/Pricing.jsx. No SQL — every write goes through the Batch A RPCs.

### D-PRICE-35 — PROD cutover (2026-09-05)
**What:** The Pricing Portal is live on skynet.skybolt.com/pricing as of 2026-09-05, per the Batch D runbook: Batch A schema + the Rev 81 seed (fingerprints identical to TEST — Rev 81 `4454|e6db5d47…`, Rev 82 `4454|af73b50e…`), then migrations b / b1 / c1 / c1_2 / c2, 198 images in the public bucket, bridge v1.3.0 running on skyserver, and `FEATURES.PRICING_PORTAL` true. The PROD backfill read 20,535 customers, 10,980 products and 70,227 history lines — **all line type 10**, confirming Skybolt writes no drop-ship (12) lines, so the D-PRICE-28 correction from `(10, 30)` to `(10, 12)` costs nothing and the type-30 Discount % rows are gone for good. Rev 82 (every catalog Each × 1.15) is scheduled for 2026-10-01; activation is by date, so the Oct 1 increase needs no deploy and no action.
**Why:** S11 plan §9 Batch D. The cutover ran 19 days ahead of the Sept 24 target because Batches A through C3 verified clean on TEST.
**Files:** Docs/Implementation_Plans/S11_Batch_D_PROD_Cutover_Runbook.md.

### D-PRICE-36 — Tab order (2026-09-05)
**What:** Catalog becomes the first tab and the default landing tab; Quote Builder moves to the far right. Order is now Catalog · Customers · Price Books · Quote Builder.
**Why:** Matt, first day on PROD — looking a price up in the book is the common errand, and quoting is the occasional one, so the portal should open where the traffic is.
**Files:** src/pages/Pricing.jsx.

### D-PRICE-37 — Sprint 11 close-out (2026-09-05)
**What:** Sprint 11 is closed. Spec bumped to v4.6 (§3.1 gates, new §5.32 Pricing Portal, §10.10 schema, §11 D-PRICE index, §12–13 history/flags/go-live); `S11_Implementation_Plan.md` renamed `S11_Implementation_Plan_CLOSED.md` with a close-out section; deferred work consolidated in `Pricing_Portal_Backlog_2026-09-05.md`. Note on dates: D-PRICE-27 … 34 carry the *planned* batch dates from their prompt filenames (2026-09-08 … 09-13); every batch was actually delivered and accepted on 2026-09-04/05 — the headings are left as written (append-only), and this entry is the record.
**Why:** The plan targeted a Sept 24 cutover; TEST verification ran clean batch by batch, so PROD went live 2026-09-05 with the Oct 1 book already scheduled.
**Files:** Docs/SkyNet_Specification_v4_6.docx, Docs/Implementation_Plans/S11_Implementation_Plan_CLOSED.md, Docs/Implementation_Plans/Pricing_Portal_Backlog_2026-09-05.md, Docs/Decisions.md.

### D-PRICE-38 — Per-section uplift (2026-09-08)
**What:** The Sections & items view gains a section toolbar: name, item / priced counts, an average Each movement "vs <in-effect book>" for the parts also present there, and — on a draft, for non-resale sections — a % input with **Uplift section** that calls `pricing_uplift_book(p_book, p_pct, p_section)` for the selected section only. The RPC and `upliftBook(bookId, pct, sectionId)` already took a section id since S11 Batch A; the editor never passed one. Verified on PROD 2026-09-08: the RPC updates `price_items` in `catalog` sections only (`s.kind = 'catalog'`, so resale is skipped per D-PRICE-13), skips null Eaches, rounds to 3 dp and returns the row count — the flash shows that count. The confirm states that the percentage compounds on the draft's current Each and quotes the resulting position vs the in-effect book (a +10% on a +15% clone = +26.5% vs Rev 81). The in-effect book's items are loaded once per active book and only when a different book is open. Sets (`component_sum`) are not multiplied — they remain Σ of their components and follow them; resale sections show the D-PRICE-13 note and no control.
**Why:** Matt, 2026-09-08 — the Oct 1 book needs family-level increases on top of the 15%, and the editor only offered one row or the whole book.
**Not done:** no undo — a wrong section uplift is reversed by re-cloning Rev 81 at 15% (only safe if Rev 82 carries no other hand edits yet), or by hand; prefix-scoped uplift across sections (e.g. every `SK2603-`) is a follow-on that would need a new RPC parameter.
**Files:** src/components/pricing/PriceBooks.jsx. No SQL.
**SUPERSEDED by** D-PRICE-39 (2026-09-08): the section control now sets a total % over the in-effect book via `pricing_set_section_vs_base`; the compounding "Uplift section" path was never used on PROD.

### D-PRICE-39 — Section repricing anchored to the in-effect book (2026-09-08)
**What:** The Sections & items toolbar's **Uplift section** (D-PRICE-38) is replaced by **Set section**: the input is the section's total % over the in-effect book (placeholder = where it sits today), and the write is `pricing_set_section_vs_base(p_book, p_section, p_base, p_total_pct)`, which sets every priced row in the section to `round(base_each × (1 + pct), 3)` matched on `part_key` against the base book (higher Each wins on a duplicate key, D-PRICE-11); rows with no priced base row are left unchanged and counted as `unmatched`. Gates as `pricing_uplift_book` (edit roles, draft only) plus: base ≠ book, section belongs to the book, section kind = catalog. Returns `{updated, unmatched}`; the confirm quotes the current and target position, the ×factor and the skipped count, and the flash repeats the counts. The control is hidden until the in-effect book's items have loaded. **Uplift all** is unchanged — a clone's Each is exactly base × (1 + uplift), so the two controls agree.
**Why:** Matt's TEST run of D-PRICE-38 the same morning: +10% on the +15% draft landed at +26.5%, when +25% was meant. Percentages in a price book are stated over the book customers hold today; anchoring to the base also makes the operation absolute and re-runnable and removes stacked 3-dp rounding.
**Not done:** the same anchoring for the whole book (not needed while books are clean clones); prefix-scoped repricing across sections.
**Files:** src/lib/pricing.js, src/components/pricing/PriceBooks.jsx, Docs/migrations/2026-09-08_pricing_set_section_vs_base.sql (applied by Matt, not CC).

### D-PRICE-40 — pricing_counters on the guardrail allowlist (2026-09-08)
**What:** `pricing_counters` (D-PRICE-29/32) is added to the service-role-only allowlist in `Docs/migrations/rls_guardrail.sql` (Profile E, D-S7-08). RLS stays enabled with no policies: the table is written only by `pricing_next_number`, a SECURITY DEFINER function called from `pricing_save_price_list` / `pricing_save_quote`, and no client code references it.
**Why:** The RLS Guardrail workflow failed on every push to main since the S11 cutover with "NO POLICIES … not on the allowlist" for this table; the S11 rounds created it without the D-S7-08 allowlist step.
**Files:** Docs/migrations/rls_guardrail.sql.

### D-PRICE-41 — Whitespace removed from price-book part numbers (2026-09-08)
**What:** Rev 81 and Rev 82 rows whose `part_number` carried internal whitespace from the Excel extraction (`SK2601- 1SFW`) were set to the stripped form, on both books, in one guarded one-shot (`Docs/migrations/2026-09-08_part_number_whitespace_fix.sql` Blocks 0–1/3 and `…_block2_amended.sql`). Rule, not a blanket strip: Fishbowl carries 551 product numbers with real internal spaces and the Resale section is made of them, so catalog rows strip unless the spaced form is itself an exact Fishbowl product number, and resale rows strip only when the stripped form is the Fishbowl number and the spaced form is not. 7 catalog rows per book keep their spaces because Fishbowl names them that way (`SK2018 ZLOC SET`, `SK-R500 SET`, `SKN4-4S SET`, `SK220-2S w/o Nut`, `SK214-16S Rev D - Short`, `SK-RVC1 14`, `SK-RVC1 19`), as do 5 resale rows (`AN380-2-2 (100) piece bag`, `MFG CERTS`, `NADCAP CERT`, `PLATING FEE`, `SK214-16S - Standard`). Override: `SK-N114 -2S/-3S/-4S` stripped although a spaced Fishbowl product exists, because that product is the retired one ("(OLD DO NOT USE)" siblings) and all 2025–26 sales are on `SK-N114-2S/-3S/-4S`. `price_kit_components.component_part_number` stripped likewise; `price_exceptions.part_number` aligned to the active book's row by `part_key`. `quote_lines` / `price_list_lines` untouched — issued documents stay as issued. Verified TEST and PROD identical: catalog still spaced 14 (the 7 × 2 keeps), resale 10, kit components 0, key mismatches 0, exceptions unaligned 0.
**Why:** Found by Matt in the Catalog. Pricing was never affected — `part_key` / `component_key` were already whitespace-free, so search, kit sums, exceptions and the D-PRICE-39 base join all worked — but the display, the PDFs and above all the Fishbowl Products CSV (D-PRICE-22) carried the spaced number, and Fishbowl matches on the exact product number, so those parts would not have updated on Oct 1.
**Schema correction:** `price_items.part_key` and `price_kit_components.component_key` are GENERATED columns (the first fix attempt failed with 428C9 assigning them); `Docs/Supabase SQL Database.txt` records them as DEFAULT expressions and should be refreshed.
**Fishbowl follow-up (backlog D):** inactivate the retired spaced `SK-N114 -2S/-3S/-4S` products with the never-sold batch so a future re-seed does not re-import them.
**Files:** Docs/migrations/2026-09-08_part_number_whitespace_fix.sql, Docs/migrations/2026-09-08_part_number_whitespace_fix_block2_amended.sql. No code.

### D-LATEBATCH-02 — Late batches for outsourcing-routed jobs; vendor-return step guard (2026-09-09)
**What:** Late Parts eligibility (Finishing station) widens from manufacturing_complete / pending_tco / ready_for_assembly to also admit ready_for_outsourcing and at_external_vendor, and the window widens from 5 to 14 days. The status revert is now status-aware: pending_tco / ready_for_assembly still drop back to manufacturing_complete (ComplianceReview.handleApproveBatch advances only from there); the two outsourcing statuses keep their status, because the job is already past the point approval would advance it to — the approved late batch surfaces on the Outsourcing screen as its own send (that list is keyed on approved finishing_sends with an external step and no outbound_sends row, and does not exclude these statuses). Modal copy, confirmation alerts, and the audit's status_reverted flag follow the same predicate. Separately, OutsourcedJobs' vendor-return handler gains a guard: a routing step is marked complete (and the job advanced to pending_tco / ready_for_assembly) only when every returned send is back AND no non-rejected finishing batch for the job lacks an outbound send for that step — a batch still in finishing, awaiting compliance, or approved-but-unsent holds the step open. Complete (TCO closed) remains excluded from Late Parts; custody has transferred.
**Why:** J-000206 (SK212-10AB, external Plating, batches A/B at Electrolab, 698/850) was closed at the kiosk before its final pieces were batched and did not appear in Late Parts — the D-LATEBATCH-01 status list was written for the non-outsourced path. The guard closes the race the widening exposes: without it, batches A/B returning while late batch C is still upstream would mark the Plating step complete and advance the job to pending_tco, stranding C approved-but-never-plated and invisible to the Outsourcing list. The guard is also correct on its own — the same race exists today for any final batch still in compliance when earlier batches return. Merging Late Parts into Recent Completions was considered and rejected: Recent Completions is keyed on finishing batches (one row per FLN), so the most common premature close — a job with zero batches — would never appear there, and multi-batch jobs would appear once per batch; the panels answer different questions (what finishing produced vs. which jobs can still receive a batch).
**Deploy:** TEST first; frontend-only, no migration.
**Files:** src/pages/Finishing.jsx, src/components/OutsourcedJobs.jsx.

**Amendment (2026-09-09):** The upstream-batch guard is also applied inside handleReturnGroup, the consolidated-lot return path, which runs its own copy of the step-complete → advance cascade; CC flagged the gap on the first round. Behavior is identical: a non-rejected finishing batch without an outbound send on the step holds the step open (`continue`), and the step/job advance runs on the final return. The guard's finishing_sends read throws into handleReturnGroup's existing try/catch on error, like the rest of that loop's reads.

### D-DOWN-02 — Kiosk DOWN strip renders on any DOWN signal, including a bare machine flag (2026-09-09)
**What:** The kiosk's Machine DOWN strip (and its Machine Ready control) now renders when `machine.status === 'down'` OR open downtime rows exist, instead of on open rows alone. With no open row the strip summarises the flag's own `status_reason` / `status_updated_at`, the Details block states plainly that the machine is flagged on status only, and the Machine Ready modal copy no longer promises to close "0 open downtime records". No handler change: handleClearMachineDown already tolerates zero rows and already refuses to clear the flag while an unplanned-maintenance job is open (D-DOWN-01), so the existing guard still protects the DTU path. Frontend-only.
**Why:** Ganesh 1 sat DOWN with no way back into service: flag set, zero open downtime rows, no DTU job in its queue. D-DOWN-01 established that the flag, open downtime rows, and an open unplanned-maintenance job are three independent signals — but left the only clear control keyed on one of them. Any path that sets or leaves the flag without an open row strands the machine: the kiosk downtime modal flags DOWN even when the logged row was given an end time; a DTU job cancelled from Mainframe (rather than completed at the kiosk or via Command) never clears the flag; and every prior SQL fix cleared an instance. Rule going forward: if any signal says DOWN, the kiosk offers the way out, guarded only by an open unplanned-maintenance job.
**Files:** src/pages/Kiosk.jsx.

### D-CODATE-01 — Three dates per customer-order line: entered, SkyNet target, Fishbowl due (2026-09-10)
**What:** A read-time view `v_co_line_dates` (security_invoker; migration 2026-09-10_D-CODATE-01_co_line_dates.sql, with an immutable `add_business_days(date, int)` helper) derives, per CO line: `entered_on` — the Fishbowl SO creation date (`fb_sales_orders.fb_date_created`, America/New_York, earliest over the line's linked Fishbowl lines) for Fishbowl-sourced lines, else the SkyNet line's `created_at`; `target_date` = entered_on + 45 business days (Mon–Fri; no holiday table yet); `fb_due_date` = Fishbowl's live effective due (earliest linked `effective_due_date`), else the line's own `due_date` for manual COs, with `fb_due_is_default` carried through; `scheduled_finish` = latest `scheduled_end` across non-cancelled, non-maintenance jobs on the line's actively allocated WOs, plus `has_unscheduled_jobs`. Nothing is stored and nothing is added to the bridge, ingest, or `fb_convert_to_co`; `customer_order_lines.due_date` keeps its meaning. `getCOLineDates` (chunked by 150 ids) attaches the fields in `getAllOpenCOLines` and the Orders loader. Demand: the group header and the "Earliest target ↑" sort key on the earliest target (Fishbowl due beneath, muted); the line table's Entered column now reads the view's entered_on (fixing a UTC-midnight day slip in the old `new Date(created_at)` render) and Due splits into Target and FB Due. Orders: the CO row shows Target / FB Due; the line table shows Entered, Target, FB Due, Finish. Cues: FB Due amber when earlier than the target (the customer wants it sooner than the rule allows — a conversation, not a plan); `*` when Fishbowl never received a real date; Finish red when later than the target, "unsched." when allocated work has no slot, "+" when some of it does not.
**Why:** SkyNet had no due-date rule of its own — the only sources were Fishbowl's effective date (which defaults to the SO creation timestamp when the rep enters nothing, so orders arrive "due today") and the manual entry field. The shop's commitment is entered + 45 business days regardless of what Fishbowl says, Fishbowl's date can change on any sync, and the schedule's finish is a third thing; conflating them in one column made the Demand pool sort by a date nobody meant. Deriving at read time keeps all three honest without a second writer to any stored column; if a per-line negotiated target is ever needed, it becomes an override column layered over this rule.
**Deploy:** SQL on TEST → this round on TEST → verify → SQL on PROD → deploy.
**Files:** src/lib/customerOrders.js, src/pages/CustomerOrders.jsx; Docs/migrations/2026-09-10_D-CODATE-01_co_line_dates.sql (run by Matt, not CC).

### D-MACHINFO-01 — Sticky machine column in every scrolling view; machine hover card (2026-09-10)
**What:** The Command grid's row header (machine name / code / utilization) is now `sticky left-0` whenever the body can scroll sideways — day zoom AND the 2-/4-week windows (`windowDays > 7`, which set `min-w-max`) — instead of day zoom only, so the machine label stays in view while scrolling right. Hovering the row header shows a card with the machine's model, model year, max bar diameter, max bar length, type, location, and free-text capabilities. The data lives in four additive columns on `machines` (`model`, `model_year`, `max_bar_diameter_in`, `capabilities`; migration 2026-09-10_D-MACHINFO-01_machine_model.sql), seeded by machine name from the costing model's Machine Master sheet with NULL-only fills so hand edits survive re-runs; bar capacity comes from the model designation (SA-20 = 0.787", SA-32 / Gen-Turn 32 / Cyclone 32 = 1.260", Syncrex 25 = 0.984"), Mazak Multiplex capacities left for Matt. Maintained by SQL until a machines admin screen exists. The Schedule machines fetch already selects `*`, so no select-list change.
**Why:** In the 4-week view the machine label scrolled off with the timeline, leaving bars with no row identity; and the scheduler could not see from the grid which Nexturn is a 20 mm vs 32 mm machine when deciding whether a part in the pool can run there. Nexturn 3 (SA-32B) and Nexturn 7 (SA-32PYII) are the 32s; the rest are SA-20B.
**Deploy:** SQL on TEST → this round on TEST → verify → SQL on PROD → deploy.
**Files:** src/pages/Schedule.jsx; Docs/migrations/2026-09-10_D-MACHINFO-01_machine_model.sql (run by Matt, not CC).

**Amendment (2026-09-10, stacking context + default zoom):** The hover card rendered BEHIND job bars in the 2-/4-week windows and in day zoom — everywhere the cell is pinned. Cause: `sticky` + `z-index` makes the machine cell a stacking context, so the card's `z-50` is confined inside it and the cell's own `z-10` lost to the bars, which sit at `z-10` (multi-day) / `z-20` (highlighted) as later siblings in the same row. Week view was unaffected precisely because the cell is not pinned there, so the card competed at row level and won. Fixed by raising the pinned cell to `z-30`, above every bar layer; the day-zoom hour header moved `z-20 → z-40` (its corner `z-30 → z-50`) so the pinned column still scrolls UNDER it. An active resize drag draws its bar at `z-30` and can still cover the card — unreachable in practice, since the header cannot be hovered mid-drag. Separately, `windowDays` now initialises to 28: 4-Week is the view the scheduler works in, so the grid opens there instead of Week. Amends D-SCHED-ZOOM01's "zoom is session-only (resets to Week on reload)" on the default only — it is still session-only, and still resets on reload, now to 4-Week.

### D-CODATE-02 — SkyNet target in the schedule modal and Job Pool (2026-09-11)
**What:** A read-only view `v_wo_dates` (security_invoker; migration 2026-09-11_D-CODATE-02_wo_dates.sql) gives each work order the earliest SkyNet target, earliest Fishbowl due, and earliest entered date across its ACTIVE customer-order allocations (built on D-CODATE-01's `v_co_line_dates`); MTS work orders have no row. ScheduleJobModal fetches the row on open and its summary band now reads "Target <date>" with the Fishbowl due muted beside it (falling back to "Due <work_orders.due_date>" for MTS). D-DATE-03's late-schedule warning and confirm dialog now compare the scheduled finish against the target when one exists — the copy names which date it used. Job Pool cards show "Target:" with "FB" beneath; the pool fetch attaches the WO dates in one query. The modal fetches independently of the pool so it is correct from any opener.
**Why:** The band showed `work_orders.due_date`, which for Fishbowl-sourced orders is the Fishbowl effective date — often the entry date — so the scheduler was warned against a date nobody committed to and saw no sign of the real one (SK26CS6 / J-000273: "Due Sep 2" on a Sep 2 order). The commitment is entered + 45 business days; the plan should be judged against it.
**Deploy:** SQL on TEST → this round on TEST → verify → SQL on PROD → deploy.
**Files:** src/components/ScheduleJobModal.jsx, src/pages/Schedule.jsx; Docs/migrations/2026-09-11_D-CODATE-02_wo_dates.sql (run by Matt, not CC).

**Amendment (2026-09-11, D-CODATE-02b):** (1) Step 2's queue chips now show each queued job's commitment on the same basis as the job being scheduled — the SkyNet target when its WO has CO allocations ("Target <date>", Fishbowl due muted beside it), else "Due <work_orders.due_date>" — and D-SCHED-21's amber/red colouring compares target-to-target; the modal fetches v_wo_dates for every WO in the machine queues on open (chunked). (2) Schedule.jsx's `formatDate` now anchors bare YYYY-MM-DD values at local noon — it parsed them as UTC midnight, so the Job Pool cards (and the bars' "Due:") rendered a day early in Eastern time; CC caught it on the D-CODATE-02 round and the screenshot confirmed it (pool "Oct 20" vs modal "Oct 21"). (3) v_co_line_dates ignores Fishbowl and line due dates before 2000-01-01 (migration 2026-09-11_D-CODATE-02b_suspect_dates.sql) — WO-2606-0043's year-0007 Fishbowl typo had become its earliest due.

### D-RMF-09 — Config switch for "Extract from drawing" (2026-09-11)
**What:** `FEATURES.RM_DRAWING_EXTRACTION` in src/config.js gates the Needs-Data panel's per-part "Extract from drawing" button (D-RMF-05) and the panel's batched drawing lookup. Off (the shipped value): the button and its result card do not render, no job/part-document lookup runs for this purpose, and no extraction edge-function calls are made; the manual bar-length / material / bar-size fields and Save are unchanged. On: identical to before. Changing it is an edit + commit + deploy, like every other flag in that file.
**Why:** Matt wants the AI drawing read switched off in the forecast for now without losing the manual path or the code; a config flag keeps it one line to bring back.
**Files:** src/config.js, src/components/rmforecast/ExceptionsPanel.jsx.

### D-RPT-14 — Inventory Movement: interactive raw-material report by date range, with deterministic period summary (2026-09-12)
**What:** Registry row 'inventory-movement' (report_kind 'inventory_movement', universal view, export roles as part-history, source_object = RPC name — the column is NOT NULL even for interactive reports; upserted on slug, sort_order set on insert only as MAX+10 so a hand-tuned position survives a re-run). Two RPCs, both DROPped before create because the Sep 4 SQL Editor run may have left a different result type behind. report_inventory_movement(p_start,p_end) returns one row per raw-material movement (Received from material_receiving; Used from material_usage with quantity_used ≠ 0, job number cited; Adjustment from approved inventory_adjustment_requests), dated in America/New_York and filtered BETWEEN inclusive, valued at lot cost (price_per_bar, else weight × price/lb ÷ pieces; adjustments prefer price_per_bar_at_count; NULL cost carries no value and is counted). report_inventory_movement_summary(p_start,p_end) returns jsonb aggregates for the range and the immediately preceding equal-length range by selecting from the detail RPC twice in one query, tagged current/previous — one definition of a movement. Frontend InventoryMovementReport.jsx renders six cards, a templated narrative, a period-over-period table, receipts, draws by material, top jobs, a requeue watch (cumulative across both periods), data quality, a scorecard block, and the raw detail; CSV keeps registry columns verbatim (D-RPT-02); a Markdown export (clipboard, with a .md download beside it and as the fallback when the clipboard is blocked) reproduces the weekly Cowork story structure. D-RPT-12 integrity check: the component re-adds the detail rows by category and movement type and compares against the summary's current aggregates, plus net and row count; anything over $0.05 renders "INTEGRITY CHECK FAILED — do not quote this output" and disables both exports. No LLM anywhere; Uncle Bob not wired (envelope is flat-rowset, D-RPT-06/07) — follow-up.

Four decisions taken where the build prompt was silent or self-contradictory. (1) **Prior period is calendar arithmetic, not week alignment.** §4.2 specifies prior_end = p_start − 1 and prior_start = prior_end − (p_end − p_start), which is also what the registry explainer promises and the only rule that generalises to a 3-day or 45-day range; it makes the prior period for Mon Sep 7 – Fri Sep 11 be **Wed Sep 2 – Sun Sep 6**, so acceptance criterion 2's expectation that the previous column reproduces criterion 1 (Mon Aug 31 – Fri Sep 4) does not hold as written. The computed prior range is printed in the header, the narrative and the Markdown so nobody has to remember which window they are looking at. If the weekly story wants week-over-week, that is a business-day-aligned variant and a one-line change in the summary RPC. (2) `requeue` gained `current_bar_value` / `previous_bar_value` / `previous_share_of_bar_draw`: the share is requeue **bar** draw over total bar draw, so it is genuinely 0–1, while `current_value` stays the full bar+blank draw that `by_job.total_value` reports — the extra fields make the ratio auditable instead of implied. (3) Requeue detection runs off the detail row's `reference LIKE 'Job RQ-%'` rather than re-joining jobs, because references are built as 'Job ' || jobs.job_number — same rule as the Part History RQ chip, still one definition of a movement. (4) The scorecard block's rows were chosen here (§6.3 named the section but not its contents).
**Why:** The opening inventory valuation (Sep 2) made raw material a tracked balance; the weekly pack now needs the flows behind it without hand-run SQL. Inclusive dates match how people pick a week; the prior-period comparison is computed, not remembered. No LLM: the story is arithmetic, and the same numbers feed month-end COGS. Inch-only partial usage deliberately excluded (measured negligible).
**Deploy:** SQL on TEST → this round on TEST → verify against the two hand-produced weeks → SQL on PROD → deploy. The migration's DO block proves the RPCs exist with the right guard and grants, that the detail RPC's 12 output columns equal the registry `columns` (the CSV contract), and that the summary re-adds to the detail over a live 180-day window before it commits.
**Open:** the auth guard is inlined in both RPCs rather than routed through a shared helper — report_part_history's SQL is not in the repo (D-RPT-13 cites Docs/migrations/2026-09-01_report_part_history*.sql, which were never committed), so its guard could not be read and reused; the inlined version implements the documented behaviour (any active SkyNet user, NULL uid passes for the SQL Editor). Worth reconciling into one helper when that SQL is recovered.
**Files:** Docs/migrations/2026-09-12_D-RPT-14_inventory_movement_v2.sql (run by Matt, not CC), src/components/reports/InventoryMovementReport.jsx (new), src/pages/Reports.jsx.

**Amendment (2026-09-12, v2 — 42804 on the detail RPC):** v1 never applied. It failed in the verification block with `42804: Returned type character varying(100) does not match expected type text in column 11` — PL/pgSQL's RETURN QUERY requires an exact type match against RETURNS TABLE, and `profiles.full_name` (column 11, recorded_by) is varchar(100), as are several other source columns. The whole migration rolled back on its own BEGIN/COMMIT, so there was no partial state to unwind. v2 casts all twelve outputs explicitly in the detail RPC's final projection, which also makes the column contract immune to a source column changing type later; the summary RPC inherits the fix because it consumes the detail RPC's typed output, and the registry row and verification block are untouched. v1 was deleted rather than kept beside v2 (unlike the D-RPT-13 pair) because it cannot be run successfully and nothing was ever applied from it.

### D-PRICE-42 — Customers: tick-to-list, bought date range, sortable columns; DFAR off printed lists (2026-09-13)
**What:** Purchase history gains a tick column (row + tick-all-shown, scoped per customer), a **Bought from / to** range (part kept when `last_bought >= from` and `first_bought <= to`), click-to-sort headers (shared `useSortedRows` / `SortableTh` in PricingTypeaheads.jsx: asc → desc → off, blanks last, numeric-aware string compare) and a "shown of total · ticked" caption. **Create Price List** passes `partKeys` = ticked parts, or every part shown when none are ticked; the builder narrows `pricing_customer_sheet` to them (compared as a joined string so parent re-renders do not reload the sheet), sorts with the same hook and saves lines in the on-screen order, so the PDF / XLSX print as arranged. The purchase table now prices every row (40 RPC calls per batch, painted as they land) instead of the top 200 by revenue. `priceListDoc.js` drops the DFAR column from the PDF and XLSX; description takes the width; the flag is still stored on `price_list_lines` and shown in the builder.
**Why:** Matt, 2026-09-13: reps need to choose which parts go on a list and in what order; DFAR is not a customer-facing field; the 200-row cap left Irwin's $0 kit-component lines permanently unpriced ("…") and was mistaken for missing prices.
**Deviation from the round brief:** the sort hook lives in src/components/pricing/hooks.js (react-refresh/only-export-components, per D-RMF-04), an empty partKeys array yields an empty sheet, and the DFAR sentence was removed from the printed terms as well as the column. On the first: the brief put `useSortedRows` in PricingTypeaheads.jsx, which exports components, so the rule broke the round's own "0 problems" gate; the file now exports `SortableTh` only and the hook moved out, matching kitregistry/hooks.js and rmforecast/usePartDimensionEditor.js. Repo-wide lint unchanged at 35 errors / 38 warnings; the pricing module, hooks.js included, is at 0.
**Verified:** `useSortedRows` driven directly (17 assertions) — numeric asc/desc, numeric-aware part collation (SK1 < SK2 < SK10, not lexicographic), blanks last in **both** directions for null / 0 / empty string, pass-through on no-sort / null rows / unknown key, no mutation of the source array, the full asc → desc → off cycle plus switching columns, and that the sorted view is what `save` sends. Not verified by execution: the range predicate, the tick/pre-fill wiring and the PDF / XLSX column drop — those are read-through and Matt's TEST pass.
**Not done:** the range is applied client-side on first/last dates, not per SO line; the same picks/range are not yet offered in Quote Builder.
**Files:** src/components/pricing/hooks.js (new), PricingTypeaheads.jsx, PriceCustomers.jsx, PriceListBuilder.jsx, src/lib/priceListDoc.js. No SQL.

### D-PRICE-43 — Instruction sheets excluded from lists (2026-09-13)
**What:** The 14 Fishbowl instruction-sheet products (SK*.DOC, B35-INSTRUCTIONS, Instructions-ZLoc, RV Instructions, PA30C2.DOC) were added to `pricing_excluded_products` with reason "instruction sheet — free document (D-PRICE-43)" (`Docs/migrations/2026-09-13_instructions_exclusion_and_irwin_check.sql`). No code: the table is honoured by `v_customer_purchases`, `pricing_customer_sheet`, both statistics RPCs and the Fishbowl-product typeahead (D-PRICE-28); verified on Irwin — 0 instruction rows in the purchase view and the builder sheet. 1,415 history lines carried these products.
**Why:** Matt, 2026-09-13 — instructions are free documents shipped with kits and must not appear on a customer's price list. Diagnostic on the same day: 15,797 of Irwin's 21,219 shipped lines are $0 kit-component lines (Fishbowl prices the kit header, type 80, which the poller skips by design), which — together with the 200-row pricing cap fixed in D-PRICE-42 — is why parts appeared "without prices".
**Files:** Docs/migrations/2026-09-13_instructions_exclusion_PROD.sql (the block-by-block PROD run, applied by Matt). The TEST run was made from 2026-09-13_instructions_exclusion_and_irwin_check.sql, which is not in the repo.

### D-PRICE-44 — Kit header lines imported into purchase history (step 1) (2026-09-14)
**What:** The bridge's SO-history poller (`q.soHistory` in tools/fishbowl-bridge/src/queries.mjs) now includes Fishbowl line type 80 (Kit) alongside 10 and 12; `fb_so_history_lines.line_type_id` already carried the type. Matt reset `fb_sync_state.history_cursor` and ran `npm run backfill:pricing` to re-read history from 2023-11-27 (the D-PRICE-28 pattern). No schema change. `PRODUCT_LINE_TYPES` (D-FB-08, open-SO dispositioning) is unchanged.
**Why:** Kits are sold on type-80 header lines and their components ship as type-10 lines at $0. Discovery 2026-09-13/14: the SOs the Kit Registry records as kit sales contained only components in SkyNet — the kit itself was never imported. Fishbowl, Irwin International alone: type 80 = 1,373 lines / $693,844 against type 10 = $1,819,380, so 27% of the account was invisible, and the 15,797 $0 component lines read as unpriced direct purchases. Statistics used for tier seeding (D-PRICE-18) and the top-customer panel were computed without kit revenue.
**Next (step 2):** kits into the book under their Fishbowl product numbers; `via_kit` on `v_customer_purchases` (component line on an SO that carries a type-80 line) with a Direct / Via kits / All toggle on Customers; kit-dealer discount as a book rule after the paid/book histogram on header lines; Kit Registry price panel via `pricing_get_price`.
**Files:** tools/fishbowl-bridge/src/queries.mjs (+ version bump).

### D-REFRESH-07 — The PROD→TEST refresh was double-encoding every non-ASCII character (2026-09-14)
**What:** `Docs/refresh-test-from-prod.ps1` read the PROD dump with `Get-Content $pubSql -Raw` and no `-Encoding`. Windows PowerShell 5.1 defaults `Get-Content` to the ANSI codepage (WIN1252 on this machine), so pg_dump's UTF-8 bytes were decoded as cp1252 and then written back out as real UTF-8 by the `WriteAllText` that follows — double-encoding the damage into the load file before psql ever saw it. `®` (`C2 AE`) became `Â®` (`C3 82 C2 AE`) and `—` (`E2 80 94`) became `â€”`, which is the `Skybolt CLocÂ® 2000 Series Kit` and `Rev 81 â€” Jun 2026` seen on TEST 2026-09-14. Reproduced on Matt's machine through the script's exact read→write pattern and confirmed at byte level; the corrected path round-trips byte-identical. Two further `Get-Content` reads of the profiles backup had the same defect — the second (`$pbLines`, written back to `$profSafe`) would corrupt any non-ASCII character in a TEST profile name. All three now pass `-Encoding UTF8`, and `$env:PGCLIENTENCODING = 'UTF8'` is set at the top so libpq cannot derive `client_encoding` from the Windows locale as an independent second path to the same corruption. Shipped alongside the D-REFRESH-06 `SET CONSTRAINTS ALL IMMEDIATE` fix.
**Why it was invisible:** PROD is never round-tripped through the script, so only TEST carries the mojibake — the natural read is an app bug, and the app is identical on both. It is also not confined to pricing: it hits every text column of every table the dump carries, which is why the Reports list showed `Production Drop Calendar â€” 8 Weeks` as well.
**Sweep on TEST (Matt, 2026-09-14):** the information_schema sweep found **29 affected text columns** across the public schema. Fixing the script does not repair rows already loaded, so the remedy is to re-run the corrected refresh — TEST is a disposable copy of a clean PROD, and a text repair would have to touch every column and is single-use (running it twice corrupts in the other direction).
**Now the post-refresh check:** the sweep query is a standing verification step after every refresh, beside the row counts and the trigger count. It is read-only and must return **zero rows with `bad_rows > 0`**; anything else means the load mangled the encoding again.
```sql
SELECT c.table_name, c.column_name,
       (xpath('/row/cnt/text()', query_to_xml(format(
         'SELECT count(*) AS cnt FROM public.%I WHERE %I LIKE ''%%Â%%'' OR %I LIKE ''%%â€%%''',
         c.table_name, c.column_name, c.column_name), false, true, '')))[1]::text::int AS bad_rows
FROM information_schema.columns c
JOIN information_schema.tables t
  ON t.table_schema = c.table_schema AND t.table_name = c.table_name AND t.table_type = 'BASE TABLE'
WHERE c.table_schema = 'public' AND c.data_type IN ('text','character varying')
ORDER BY 3 DESC NULLS LAST;
```
**General principle:** any tooling that reads a database dump into a PowerShell string must state the encoding on the way in and on the way out. A silent ANSI read is lossy in a way that survives the load, passes every row-count and trigger check, and only shows up as garbled text in the UI.
**Files:** Docs/refresh-test-from-prod.ps1. No SQL, no app change.

### D-PRICE-46 — Kits priced as component sums; hardware at 2× cost; Trim / Fuel Tank retired (2026-09-14)
**What:** Rule (Matt): a kit's list price is the sum of its BOM components at the current book's Each; hardware components are valued at 2 × latest received purchase cost; family ratios 1.0; no minimum-increase floor. `kit_skus.family` added (Cowling / Option / RV / Lancair / Trim / Fuel Tank, seeded from Skybolt_Kit_Pricing_Analysis_v4_072826.xlsx, 405 kits); the 87 Trim and Fuel Tank kits set inactive (discontinued). Rev 82 gained four sections "Skybolt Kits — <family>" with 318 `component_sum` items (`price_items.kit_sku_id` → registry), 2,937 `price_kit_components` rows rebuilt from `kit_bom_lines`, and a "Kit Hardware (cost-based)" resale-kind section (never uplifted) seeded at 2 × last PO cost (17) or Fishbowl sale price marked REVIEW (23); 10 pre-existing unpriced hardware items priced at 2 × cost; instruction sheets (pricing_excluded_products) removed from kit component lists as zero-value documents (61 rows). Result on TEST and PROD: 289 of 318 kits price by rule; 29 blocked by 13 components with no cost on file (MS21059L3 alone blocks 25 RV/Lancair kits). Engine check: Rev 82 Σ = 1.15 × the July workbook Σ to within rounding; kits at ~1.6× Fishbowl list are the 116 never-sold kits July left unpriced (kept rule-priced; Fishbowl inactivation on the backlog). 20 kits land below today's Fishbowl list once the July 10% floor is gone (April's BOM review list; seven have sales this year).
**Why:** Fishbowl kit lists were set on 2026-07-28 to Σ components at Rev 81 (workbook), but only for kits with sales, by hand, with a floor — and the price book had no kits at all. Discovery 2026-09-13/14 (D-PRICE-44) showed kit sales concentrated (Irwin 1,345 header lines / $684K) and Fishbowl kit list prices not maintained for zero-sales kits. One systematic rule replaces the annual spreadsheet and follows every book revision automatically.
**Editor lessons (recorded once, for good):** the Supabase SQL Editor's SELECT…INTO check also fires on *comments*; creating temporary tables inside a DO body triggers the RLS injection and splits the `$$`; DO blocks beyond a screen go through psql (`$env:TEST_DB_URL` / `$env:PROD_DB_URL`, `PGCLIENTENCODING=UTF8`), never the Editor.
**Not done:** Irwin's kit specials — measured against the engine's Tier 3 kit price after Oct 1 rather than assumed; kits without a family (72 registry SKUs, incl. King Air and firewall-only kits) await April; the 13 zero-cost components (D-PRICE-47 fills them from PO history).
**Files:** Docs/migrations/2026-09-14_D-PRICE-46_kits_into_book.sql, …_part2_unblock_and_reports.sql. No code.

### D-PRICE-47 — Latest purchase cost mirrored from Fishbowl; hardware Each = cost × 2 (2026-09-15)
**What:** New mirror `fb_part_costs` (one row per part: latest received PO line — cost, date, PO, vendor, qty — plus Fishbowl std cost), written nightly by the bridge's new part-costs poller via `fb_upsert_part_costs(jsonb)` and on `npm run backfill:pricing`. `price_items.cost_plus` marks cost-derived items (the Kit Hardware section). `pricing_refresh_hardware_costs(p_book, p_markup default 1.0)` — draft only, edit-role gated — sets Each = round(cost × (1 + markup), 3) for cost_plus items and auto-adds any kit component that has a cost on file but no book row, so kit sums unblock as costs arrive. Published books never move; a new draft or the Refresh costs action picks up current costs. `v_hardware_cost_drift` lists active-book hardware more than 10% away from 2 × today's cost.
**Why:** Matt, 2026-09-14: hardware inside kits should be priced from what Skybolt pays, at 100% markup (today's hardware sale prices average 2.07 × PO cost, so no kit steps back). Fishbowl sale prices for kit hardware were unmaintained ($0 on 40 SKUs); PO history is the only reliable source and the bridge already reads Fishbowl's MySQL nightly.
**Bridge notes (CC, 2026-09-14):** the poller has no clock of its own — `fb_sync_state` carries no `last_part_costs_at` column — so it runs immediately after each products poll rather than on a `nightlyDue()` of its own, which with a null clock would fire on every 20 s cycle. `PART_COSTS_ENABLED` (default true) skips it. Two Fishbowl assumptions are unverified and marked TODO in `q.partCosts`: `po.statusId = 70` for Void (the bridge has no PO-status constants; `FB_SO_STATUS` is the sales-order list) and the existence of `part.defaultProductId`. Rows are de-duplicated on the RPC's own key (`upper(coalesce(product_num, part_num))` minus whitespace) before sending, because the whole batch goes through one `ON CONFLICT` statement and Postgres errors on a key repeated within it. `fb_upsert_part_costs` is the only `fb_upsert_*` RPC with no `_pricing_gate`/`_fb_gate` role check while granted EXECUTE to `authenticated` — flagged for Matt, not changed (no SQL by CC).
**Files:** tools/fishbowl-bridge/src/queries.mjs, src/partCosts.mjs (new), src/mapper.mjs, src/skynet.mjs, src/index.mjs, config.mjs, .env.example, README, package.json (1.4.0); Docs/migrations/2026-09-15_D-PRICE-47_part_costs.sql (applied by Matt). UI ("Refresh costs" on a draft, drift badge, Kit Registry price panel) is D-PRICE-48.
**v3 (2026-09-14):** `pricing_refresh_hardware_costs` also adopts kit components that exist in the book unpriced and have a cost on file (sets `cost_plus`, prices at cost × (1 + markup)); found on MS21059L3. File: Docs/migrations/2026-09-15_D-PRICE-47_v3_refresh_adopts_unpriced.sql.
**Result (2026-09-14, PROD):** bridge 1.4.0 first run: 2,116 parts read, 2,109 costs written (7 duplicates collapsed by the bridge's key de-dupe). Refresh on Rev 82: 29 hardware items repriced at 2 × cost, MS21059L3 adopted from an unpriced Resale row ($1.20 → $2.40), 22 seeded items still without PO history. Kit coverage 314 / 318 (RV 37/37, Lancair 6/7, Cowling 163/169, Option 95/105); the 17 open kits hang on 11 components with no cost or no book row (April's list) and one BOM placeholder (VANS RV KIT on LANCAIR-C1P-F); none sold in the last 12 months.

### D-PRICE-48 — Kits in the portal: Fishbowl CSV carries sets and kits; Refresh costs; cost drift; Kit Registry price panel (2026-09-15)
**What:** (A) `productsCsv` now emits `component_sum` items at their resolved Each (`columnPrice` over `_components`), skipping and counting unresolved sums; the export flash reports priced / sets-kits / skipped. (B) Draft toolbar gains **Refresh costs** → `pricing_refresh_hardware_costs(book, 1.0)`; sections containing `cost_plus` rows are tagged cost-based and lose Set section. (C) Active book row shows an amber drift pill from `v_hardware_cost_drift` (>10% from 2 × today's cost). (D) Kit Registry drawer gains a read-only Pricing card: book price today and next-book price via `pricing_get_price`, and the BOM priced line by line with unpriced components marked — one RPC call per component, no bulk load.
**Why:** Finding during D-PRICE-46: the Products CSV exported only `priced` rows, so sets never reached Fishbowl (their Fishbowl list has sat ~25% under book since Rev 81) and kits would not have on Oct 1. Matt's rule (D-PRICE-46/47) needs the refresh action and the drift signal to be usable without SQL, and the Kit Registry is where kit prices are looked up — it reads the book rather than storing a price (single source of truth).
**The $0.00 trap (CC, 2026-09-14):** `loadBookItems` returns bare `price_items` rows with no `_components` — only `loadSectionItems` attaches them — and `columnPrice` sums an empty component list to **0, not null**. Exporting straight from a whole-book load would therefore have written `$0.00` into Fishbowl for all 318 kits and 13 sets. Fixed on both sides: `loadKitComponentsForItems(itemIds)` loads the book's components alongside its items in `PriceBooks.loadBook`, and `productsCsv` treats a `component_sum` with no components as unresolved rather than free. The engine itself is untouched.
**Files:** src/lib/pricing.js, src/components/pricing/PriceBooks.jsx, src/components/kitregistry/KitDrawer.jsx, src/components/kitregistry/KitPricePanel.jsx (new). No SQL.

### D-PRICE-48 addendum — computed sums shown in the Price Books editor and Diff (2026-09-15)
**What:** `component_sum` rows no longer render a bare Σ placeholder. The grid shows the resolved Each (`Σ $3,380.44`, title "Sum of N components"), or `Σ —` in rose titled with the components that block it ("1 of 18 components unpriced: MS21059L3"). The section toolbar counts resolved sums with the priced rows and adds `· K unresolved` in rose; the "vs in-effect book" average still ignores sums, which carry no `list_price` of their own. `diffBooks(base, new, { baseMeta, baseBook, newMeta, newBook })` now compares the resolved Each on both sides, each resolved **within its own book**, so an added kit shows an Each, a set whose components moved shows before / after / % like any priced row, and an unresolved sum shows `Σ —` and is excluded from the Δ. The Diff tab therefore loads the other book's components and meta as well as its items.
**Why:** The editor could show 318 kits with no price at all on screen, so there was no way to see what a kit costs — or which component was blocking it — without running SQL. The diff was worse than blank: sets compare on `list_price`, which is NULL for every one of them, so a kit whose components had all moved read as unchanged.
**Note on the resolve map:** the sum of a set is resolved through a `part_key → item` map memoised once per item load, not rebuilt per row — with 4,500 items and 331 sums a per-row map is quadratic. Components come from `loadKitComponentsForItems` (D-PRICE-48); a sum with no components stays `null`, never 0.
**Verified on TEST (Rev 82):** AC500-C1 `Σ $3,380.44` over 10 components, matching D-PRICE-46 Block 4; RV1014J-C1P `Σ —` naming MS21059L3, 1 of 18; Cowling `169 items · 163 priced · 6 unresolved`.
**Files:** src/lib/pricing.js, src/components/pricing/PriceBooks.jsx. No SQL.

**Addendum 2 (2026-09-15):** A fourth tab, **Kits**, sits between Sections & items and Rules & ladders. Sections are partitioned by **content, not name**: a section belongs to Kits when it holds at least one `component_sum` item, plus the section matching `/kit hardware/i` (which holds cost rows, not sums). Everything else stays in Sections & items, so the catalog no longer scrolls past 300 kit rows and the Common Sets move with the kits. `Resale Items` stays on the catalog side — it carries 10 `cost_plus` rows but no sums, which is exactly why the rule keys on sums rather than on `cost_plus`. Both tabs render the same section list, toolbar, item grid and row renderer — one code path under `view === 'items' || view === 'kits'`, not a second copy — and each remembers its own selected section. Kits-tab section list is ordered Common Sets · Cowling · Option · RV · Lancair · Kit Hardware with `items · resolved · unresolved` counts inline; Set section is hidden there (a sum is not repriced by percentage) in favour of the note "Kit price = sum of components at book price · hardware at 2× cost". Every `component_sum` row carrying a `kit_sku_id` gets a ↗ link to `/kits?sku=<part number>`, a react-router `Link` so a plain click is a client-side nav and Ctrl/⌘-click still opens a tab; `KitKiosk` lands on the Search tab when `?sku=` is present and `KitSearch` opens the drawer on that SKU via the new `skuIdByPartNumber()`, which is deliberately not filtered on `is_active` so the 87 retired Trim / Fuel Tank kits still open. The SET badge reads **KIT** when the row has a registry row and stays **SET** otherwise. Refresh costs is now on the Kit Hardware section toolbar **and** still on the draft toolbar at the top — one shared handler, two buttons, kept in both because the top one reaches a reprice without first finding the right section. Verified on TEST Rev 82: every one of the five sum-bearing sections moves to Kits and none is left behind; AC500-C1 and SK2600FW-SET1 both resolve, so **SK2600FW-SET1 does get a link** (it has a registry row, family NULL); the three Common Sets with no registry row — SK2600RS-SET2, SK2600SW-SET2, ZG2600W-SET1 — correctly show no arrow. **Files:** src/components/pricing/PriceBooks.jsx, src/lib/kitRegistry.js, src/components/kitregistry/KitSearch.jsx, src/pages/KitKiosk.jsx.

### D-PRICE-49 — SkyNet publishes kit prices to the skybolt-kits site (2026-09-15)
**What:** `pricing_kit_prices(p_as_of)` returns each registry kit's resolved Σ, book, unpriced components and BOM from the book in effect on a date. Edge Function `sync-kits` (SkyNet project) reads it and writes the skybolt-kits project (`xqemckrgbirjkicpjfpn`): `kit_pricing` gets a new current row per changed kit (`source = 'SkyNet <book>'`, old row `is_current = false`), unresolved kits keep their price with `source` marked STALE (the site's existing badge), discontinued registry kits are set `status = 'discontinued'` with no current price, `kits.family` follows the registry, and `kit_components` is rewritten from the book's BOM. Matching by exact then whitespace-stripped kit number; unmatched reported both ways; the function never creates or deletes `kits` rows. Dry run is the default; every run is logged in `kits_sync_runs`. Triggers: the portal after Schedule / publish, and the bridge nightly after the products cycle. The site's code is unchanged.
**Why:** Matt, 2026-09-13: "when prices change, we need to immediately update our kits." The site's `kit_pricing` (482 current rows) was the July workbook plus hand edits — a third copy of kit truth beside the registry BOM and the book. With kits priced by rule (D-PRICE-46/47) the book is the single source; the site becomes a mirror. Note: today the book in effect (Rev 81) has no kits, so the first real push is the morning of 2026-10-01 after Rev 82 takes effect.
**Third matching pass (CC):** whitespace stripping alone cannot bridge `4P3-T26` ↔ `SK4P3-T26`, so a third pass drops a leading `SK` from both sides. It runs only for kits still unmatched after the exact and normalised passes, and only when it resolves to exactly one free candidate, so it can never re-point a kit that already matched.
**Precedence (CC):** an inactive registry kit is discontinued even when it is still in the book — a retired kit must never take a new price. The brief listed the in-book branches first; the order here is `!is_active` → `!in_book` → unresolved → priced.
**Safety:** planning is a pure module (`plan.ts`) with no I/O, unit-tested from Node over a fixture covering exact / SK-prefix / site-only / registry-only / changed / unchanged / unresolved / discontinued (31 assertions). Statically verified: no `insert` into `kits`, no `delete` on `kits` or `kit_pricing` — a superseded price keeps its row. `kit_components` is the one table replaced, per kit, because it is derived data.
**Not done:** `dealer_price` / `volume_price` on the site (the engine has Tier 3 and 500+ for kits — a later round); the 6 site-only kits and the spelling variants are reported, not fixed.
**Blocked on Matt:** `pricing_kit_prices` does not yet exist on TEST or PROD, and `kits_sync_runs` exists on PROD only — neither migration is in the repo. The function is written to the documented contract and cannot run until both are applied to both databases.
**Files:** supabase/functions/sync-kits/index.ts, plan.ts, plan.test.mjs, src/lib/pricing.js, src/components/pricing/PriceBooks.jsx, tools/fishbowl-bridge (src/skynet.mjs, src/index.mjs, config.mjs 1.5.0, .env.example, README); Docs/migrations/2026-09-15_D-PRICE-49_pricing_kit_prices.sql, …_kits_sync_runs.sql (applied by Matt — not yet in the tree).

### D-JOBMERGE-20 — Lot-change split measures remainder against the run target (2026-09-15)
**What:** split_job_lot_change (same signature, CREATE OR REPLACE) computes v_run_target = jobs.quantity + Σ active job_merge_allocations.requested_qty and takes v_remainder = v_run_target − p_good_pieces, mirroring getRunTarget(). Merged members are refused (the lot change is declared on the host). Job A finalizes at the made count and keeps its merge allocation rows; Job B is a plain remainder job on the host work order, so D-SHORT-07 orders-vs-stock already treats it as owing only the balance and no allocation rows move. When the host carried members, Job A's paperwork_changed_at/reason are stamped (D-JOBMERGE-03 derived-staleness pattern). job_splits.original_qty_before now records the run target so the row reads target → made + remainder. The error message names the run target. Kiosk guard text aligned.
**Why:** J-000229 (SK27CP8, own qty 2,700 + J-000255 3,000 merged = 5,700) had 4,539 sent across seven batches when the machinist declared lot 2700-series finished. The kiosk (moved to run target in D-JOBMERGE-04) showed a 1,161-pc continuation; the RPC still read jobs.quantity alone, computed 2700 − 4539 < 0 and raised "No remainder left", stopping the machine. D-JOBMERGE-04 updated every machinist-facing quantity in the client and missed the one server-side quantity the kiosk hands off to.
**Known gap:** if a host's made count is below its members' total ask, the members' balance is not carried onto Job B; it surfaces through _reconcile_merge_shortfall at allocation time (D-JOBMERGE-14) for compliance/scheduler to re-merge onto Job B if desired. Separate decision if this occurs in practice.
**Deploy:** Migration applied TEST then PROD 2026-09-15; J-000229 split retried from the kiosk after PROD.
**Files:** Docs/migrations/2026-09-15_split_job_lot_change_run_target.sql, src/pages/Kiosk.jsx, Docs/Decisions.md.

### D-SCHED-25 — Machine change on an approved job is a traveler event, not a compliance reset (2026-09-15)
**What:** reschedule_with_cascade (same signature, CREATE OR REPLACE) no longer reverts an assigned job to pending_compliance or resets job_documents when the target machine differs; p_revert_compliance is retained for signature stability but ignored, and a p_new_status of pending_compliance on an assigned job is coerced back to assigned. The RPC instead stamps paperwork_changed_at/reason ('Machine changed: A → B') — the D-JOBMERGE-03 derived-staleness pattern — calls _notify_compliance('machine_changed', …) and writes an audit_logs 'machine_changed' row. ScheduleJobModal drops the confirm dialog and the "Reschedule & re-review" label; the red panel becomes a blue informational note. applySchedule always passes revertCompliance=false. Compliance Review gains a "Traveler Outdated (n)" worklist (fetchStalePaperworkJobs in jobMerge.js, client-filtered by isPaperworkStale over assigned/in_setup/in_progress/manufacturing_complete) with Print traveler and Acknowledge (ack_job_paperwork); it covers every staleness cause — machine change, merge, unmerge, lot-split host (D-JOBMERGE-20) — and self-clears by timestamp. Kiosk unchanged: the amber stale-traveler banner already renders and start was never gated on it.
**Why:** The S9 flip treated a machine change as if the job were new — compliance status reset, every document back to pending, Roger re-approving the same drawing and production log. Field use (SK27CP3 J-000196 moved to Ganesh 1 while down) showed the documents are part-specific, not machine-specific; the only artifact that changes is the machine on the traveler, which is generated from live data and swaps on reprint. The cost of the reset was a stalled machine and duplicate review work; the compliance need is awareness and a reprint, which the stale-traveler mechanism already provides.
**Deliberately not done:** no change to pending_compliance reschedules (still silent) or to in_setup/in_progress jobs (not reachable from the modal). Server-side role hardening on reschedule_with_cascade remains the D-SCHED-11 RLS-round candidate.
**Files:** Docs/migrations/2026-09-15_machine_change_no_revert.sql, src/components/ScheduleJobModal.jsx, src/lib/scheduling.js, src/lib/jobMerge.js, src/components/ComplianceReview.jsx, Docs/Decisions.md.

### D-SCHED-26 — Traveler Outdated worklist labels the cause (2026-09-15)
**What:** classifyPaperworkChange(reason) in jobMerge.js maps the fixed RPC prefixes of paperwork_changed_reason to a typed chip — Machine change (blue), Merge (amber), Unmerge (purple), Lot split (emerald), Paperwork (grey fallback). Each Traveler Outdated row leads with the chip; the header shows per-type counts. Classification is prefix-only, on strings the RPCs write, never on free text.
**Why:** TEST verification of D-SCHED-25 surfaced eight rows, seven of them merges from Aug 20–Sep 9 that had never been reprinted or acknowledged — correct by the D-JOBMERGE-04 staleness rule, but indistinguishable from the new machine-change rows at a glance. The compliance officer needs to tell "reprint because the run grew" from "reprint because the machine moved" without reading each line. No data change: nothing was newly flagged; the worklist exposed what the Kiosk banner and Mainframe badge already reported.
**Files:** src/lib/jobMerge.js, src/components/ComplianceReview.jsx, Docs/Decisions.md.

### D-SCHED-26a — classifyPaperworkChange prefixes verified against live data (2026-09-15)
**What:** Ordered prefix checks: "Machine changed:" → Machine change; "Merged into" → new Merged member chip (muted amber); "Unmerge" → Unmerge; "Merge:" → Merge; "Lot-change split:" → Lot split; else Paperwork. The colon-anchored host/lot patterns and the "Merged into" test placed ahead of "Merge:" stop the member phrasing from being labeled as a host merge.
**Why:** D-SCHED-26's prefixes were specified from memory because merge_job_into_host and unmerge_job have no source in the repo (JobMerge_R3_TEST_Migration.sql was never tracked; the schema dump has no function bodies). A distinct-value query of jobs.paperwork_changed_reason on TEST confirmed the host and member strings and exposed the overlap. Unmerge remains unconfirmed — no unmerge has ever been performed — and is the first thing to re-check when one is.
**Follow-up:** recover merge_job_into_host / unmerge_job / _job_merge_gate bodies via pg_get_functiondef and commit them under Docs/migrations/ so RPC source is in the repo (same gap as D-PRICE-47/49).
**Files:** src/lib/jobMerge.js, Docs/Decisions.md.

### D-JOBMERGE-21 — Job-merge RPC source recovered into the repo (2026-09-15)
**What:** Docs/migrations/2026-09-15_recover_job_merge_rpcs.sql holds the verbatim PROD bodies of _job_merge_gate, merge_job_into_host and unmerge_job (pg_get_functiondef, 2026-09-15). CREATE OR REPLACE with identical bodies — a no-op against a current database; grants were not captured and are not restated. The file documents the four paperwork_changed_reason prefixes these RPCs write. classifyPaperworkChange gains the matching unmerge split: "Unmerged from" → Unmerged member (muted purple) tested before "Unmerge:" → Unmerge, closing the D-SCHED-26a open item.
**Why:** JobMerge_R3_TEST_Migration.sql (D-JOBMERGE-03) was applied but never committed, and Docs/Supabase SQL Database.txt carries no function bodies, so the only source of these RPCs was the live database. D-SCHED-26 had to guess a prefix as a result. Every deployed function should have a file in Docs/migrations/; this closes the known gap for the merge set. Remaining candidates for the same treatment: any RPC referenced in Decisions.md without a matching Docs/migrations/ file — list them in the next close-out round rather than here.
**Files:** Docs/migrations/2026-09-15_recover_job_merge_rpcs.sql, src/lib/jobMerge.js, Docs/Decisions.md.

## Costing Model — SK2003-10C1 and SK4002-(x)SFW rounds (2026-09-16)

Costing decisions D-COST-01 … D-COST-33 live in `Docs/SkyNet_Costing_Specification` (v0.1 – v0.5) and the workbook README. From this round forward the D-COST series is also logged here so one file carries every decision. Numbering continues from D-COST-33; the collision check was run against the spec and this file (only a D-COST-31 cross-reference existed here).

### D-COST-34 — Highest eligible machine is the costing basis when a part can run on several (2026-09-11)
**What:** When a part is eligible for more than one machine (e.g. "any Mazak or the Ganesh"), the headline cost uses the machine with the HIGHEST burden $/hr among the eligible set; every other eligible machine is shown as a sensitivity row, not as the headline. Burden stays on the lights-out 4,500-hr basis (D-COST-27) for 24-hr bar-fed parts and the 1-shift basis for attended setup.
**Why:** Machine assignment is the largest single swing in a machined-part cost and is an allocation choice (whose labor a pool carries), not a manufacturing fact — SK2003-10C1 moves 4× between the Ganesh ($0.13) and Mazak 1/2 ($0.52) with nothing about the part changing. Costing high is the conservative internal standard; the sensitivity block keeps the cheaper truth visible. First use: SK2003-10C1 on Mazak 1/2 ($11.72/hr lights-out) vs Ganesh 1 ($1.63/hr).
**Files:** SkyNet_Costing_Model_v0_9_9.xlsx (tab SK2003-10C1 Product §5), Skybolt_Part_Cost_Breakdown_SK2003-10C1_DRAFT1.pptx, Docs/Decisions.md.

### D-COST-35 — Internal components with no sell price are costed to factory cost with volume from the parent product (2026-09-11)
**What:** A component that is never sold on its own (e.g. SK2003-10C1, shipped to the rubber vendor and returned inside the SK2003-X Platemount) is costed to factory cost INCLUDING the 20% manufacturing-support overhead, with no margin, quote or price-to-target section. Annual volume is taken from Fishbowl shipments of the parent product(s), one component per parent unless the BOM says otherwise.
**Why:** The Platemount carries the price; the component has none, so a margin section would be invented. Overhead is included because the component is the whole product from Skybolt's side (there is no later Skybolt roll-up to carry it — D-COST-21 applies once, here). First use: SK2003-10C1 = $0.518/pc at 42,567/yr (2025 SK2003-14A/-24A/-42A shipments).
**Files:** SkyNet_Costing_Model_v0_9_9.xlsx (tab SK2003-10C1 Product §1/§4), Docs/Decisions.md.

### D-COST-36 — Comparable-part cycle time is admissible when the part has no timestamped run (2026-09-16)
**What:** Where a part has no SkyNet job with production_start → actual_end and no send-waypoint recovery is possible (D-COST-31), the elapsed cycle of the closest MEASURED comparable — same feature set, same bar size and material, same machine class — is admissible as the costing rate, flagged COMPARABLE in the workbook and deck. It is superseded by the part's own harvest the first time one exists (D-COST-26 precedence: measured → send-derived → proxy → comparable → hand estimate).
**Why:** The SK4SFW(x) stud has one legacy manual batch (J-000007) with no timestamps, and the SK4C8W1 / SK4C10W1 wing studs (J-000169, J-000241) are still in setup; a hand estimate would have been the only alternative. The 2000-series folding wing stud SK26SFW3/5 — same slotted head + cross-pin geometry, 3/8" 303, Mazak 1 — has three measured jobs (9,706 pcs, 844 hrs, 5.22 min/pc). First use: SK4SFW(x) ← SK26SFW3/5. Re-harvest when J-000169 completes.
**Files:** SkyNet_Costing_Model_v0_9_10.xlsx (tab SK4002-SFW Product §3/§8), Skybolt_Part_Cost_Breakdown_SK4002-SFW_DRAFT1.pptx, Docs/Decisions.md.

### D-COST-37 — DFARS / US-sourced components: domestic quote + tooling pass-through, no duty, post-processing in-house inside conversion, assembly rides the standard list (2026-09-16)
**What:** A purchased component re-sourced to a US vendor to meet DFARS is costed at the domestic quote for the actual release quantity, plus any one-time engineering / die charge as a pass-through (D-COST-32) amortized over that release (conservative; longer amortization shown as sensitivity), with no import-duty layer. Any finishing the domestic vendor does not perform (deburr, polish, stamp) and Skybolt does in-house is a direct-labor line INSIDE the conversion / 20% overhead base. The assembly keeps its standard Pricing Portal price — no separate DFARS part number or uplift — so the sourcing premium is absorbed in margin and reported as its own line (DFARS cost vs. import-comparison cost).
**Why:** The customer requirement is DFARS material, not a new product; Matt's call is that it rides the standard list. The China comparison stays on the deck to size the premium, not as an option. First use: SK4FW2S wing via Wrico (quote 105782-26) — $0.517 @2,500 + $3,600 die ÷ 2,500 + $0.037 in-house tumble/polish/stamp = $1.99/pc vs Maxtrust $0.21 FOB + 35% duty = $0.28 landed; premium $1.72/unit, assembly $4.97 vs $3.25.
**Files:** SkyNet_Costing_Model_v0_9_10.xlsx (tab SK4002-SFW Product §4), Skybolt_Part_Cost_Breakdown_SK4002-SFW_DRAFT1.pptx, Docs/Decisions.md.

### D-COST-38 — Dash families are costed at the average dash unless a single dash is asked for (2026-09-16)
**What:** For a part family that differs only by length (grip dash), the headline cost uses the arithmetic mean of the length-driven geometry across the dashes in the family (stud L over -2 … -20; cup Dim A over the standard-cup dashes), machine cycle blended across the measured runs of the family, and the headline price is the simple mean of the family's Pricing Portal list prices (Tier 3 = list × the rule multiplier). Single-dash costs are derived from the same tab by overriding the length cells.
**Why:** Length moves material by a few cents (SK4SFW -2 → -20 is ~$0.04 of bar) while list price moves 3× ($11.58 → $33.63); an average-dash cost against an average price is the honest family view, and per-dash margin is read off the price table, not re-costed. Per Matt, 2026-09-16. First use: SK4002-(x)SFW — stud L 1.160", cup A 0.397", avg list $25.53 / Tier 3 $16.08.
**Files:** SkyNet_Costing_Model_v0_9_10.xlsx (tab SK4002-SFW Product §3/§6/§7), Docs/Decisions.md.

### D-PRICE-50 — Engine: kit sums all-or-nothing and set-based; customer sheet prices the book once (2026-09-16)
**What:** `pricing_item_prices` computes kit sums with one grouped join (was a correlated subquery per sum-row-per-column): Rev 82 9.9 s → 0.86 s. Both it and `pricing_get_price` now return NO price for a kit with any unpriced component (was a partial sum: B95-C1 $515.86 with 1 of 7 missing); `pricing_get_price` reports "N of M component(s) without price". `pricing_customer_sheet` calls the book pricer once and pivots q100/q300/q500 (was three calls per row); Lanzen's Oct 1 sheet 1.2 s (was a statement timeout). Same signatures.
**Why:** A sales rep's Oct 1 price list timed out (D-PRICE-46 added 331 sums to Rev 82). Diagnosis found the partial-sum flaw — the client and CSV already treated such kits as unpriced; the engine (Quote Builder, price lists, kits site) did not.
**Files:** Docs/migrations/2026-09-16_D-PRICE-50_engine_kit_sums.sql (applied TEST + PROD by Matt).
**Deployment confirmed (CC, 2026-09-16):** `pricing_item_prices` on both TEST and PROD carries the grouped `simple_prices` rewrite and the `COUNT(kc.item_id) = COUNT(cp.unit_price)` all-or-nothing test, and `pricing_get_price` on both carries the "component(s) without price" branch. This entry's claims are as deployed.

### D-PRICE-51 — Column tiers; tier assignment = admin or pricing_manager; quote deviations view (2026-09-16)
**What:** `customer_pricing.tier` accepts q100/q300/q500; `pricing_get_price` prices a column-tier customer at that column regardless of quantity (`basis = 'column'`), or Each if the ladder lacks it — "never worse, never better" (Matt). `pricing_set_customer_tier` gated by `_pricing_tier_roles()` = admin, pricing_manager; April (abraun) given `pricing_manager` in `profiles.roles[]`. `v_quote_deviations` exposes every quote line priced away from the recommendation with kind (manual / special / column / price) and Δ.
**Why:** Sales-team requests 2026-09-16: some customers should live on the 100/300/500 column; only Matt and April assign tiers; Matt and the sales manager want to see manual prices and off-tier quoting.
**Files:** Docs/migrations/2026-09-16_D-PRICE-51_column_tiers_roles_deviations.sql.
**Deployment as at 2026-09-16 (verified by CC, read-only):** applied to **TEST only**. On PROD none of it is present — `customer_pricing_tier_check` is still the five-value list, `_pricing_tier_roles()` and `v_quote_deviations` do not exist, `pricing_get_price` has no column-tier branch, and April's `profiles.roles` is empty. **The D-PRICE-52 UI is written to this contract and the column-tier picker, the Set tier gate and the Deviations tab cannot work on PROD until this migration is run there.** Separately, the migration's `update … where username = 'abraun'` matched no row on TEST (TEST has no such profile), so on TEST only `admin` holds the tier/deviations rights until someone there is given `pricing_manager`.

### D-PRICE-52 — Sales-team round: search finds sections, Export all, column tiers, manual price, Deviations, Kits in the Catalog (2026-09-16)
**What:** (A) Catalog search lists matching sections above parts. (B) Export… builds a book-wide internal XLSX from the client engine with a column picker (all columns default). (C) Tier picker gains 100/300/500 column; Set tier renders only for admin/pricing_manager; badges and Quote Builder recommendation handle column tiers. (D) Quote Builder Manual chip: price + required reason, `basis = 'manual'`, `is_override`, never a special; rose MANUAL tag internally, plain price on the customer PDF. (E) Deviations tab (admin/pricing_manager) over `v_quote_deviations` with filters and a summary strip. (F) Catalog Kits tab: reads the scheduled book with a *Fishbowl today* column while the book in effect has no kits; becomes the current book on Oct 1.
**Why:** Sales-team feedback session 2026-09-16 (Matt). Kits: option (a) chosen — show Oct 1 prices beside today's Fishbowl list rather than seed Rev 81.
**Files:** src/lib/pricing.js, src/lib/pricingView.js (new), src/lib/catalogExport.js (new), src/lib/roles.js, src/components/pricing/PriceCatalog.jsx, PriceCustomers.jsx, QuoteBuilder.jsx, PriceBooks.jsx, PriceDeviations.jsx (new), src/pages/Pricing.jsx; tests src/lib/pricingEngine.test.mjs, pricingView.test.mjs, catalogExport.test.mjs (all new). No SQL.

**Two pure modules, because the round is testable only if they exist.** `pricing.js` imports the Supabase client, which reads `import.meta.env` and cannot be constructed outside Vite, so nothing that imports it runs under Node. The tier vocabulary, the deviation filter/summary, the Catalog section-name match and the kit-section partition therefore live in `pricingView.js` (no I/O), and the export's column derivation and row builder in `catalogExport.js` (SheetJS only, with the pricer injected). `pricing.js` re-exports `TIERS / TIER_LABELS / TIER_COLORS`, so every existing `import … from '../../lib/pricing'` is unchanged. The engine mirror itself cannot move, so `pricingEngine.test.mjs` loads the real `pricing.js` with only its Supabase import textually stubbed — the functions under test are the shipped ones.

**`bookPricer(meta, book, resolve)` — new in pricing.js, and the round's one real correctness find.** `columnPrice()` is the raw multiplier maths; the two guards the RPC applies were until now written inline in the Catalog grid only. Reading the deployed `pricing_item_prices` body showed the column set is built **per item, from that item's own ladder** (+ Each, + Premier only when `has_premier`), and only then are components summed. So a kit on the `q100_q300_q500` ladder has **no Tier 1/2/3 price in the book at all**, even though every component does — confirmed on TEST Rev 82: 334 kit rows at q100/q300/q500, **0** at tier1/2/3 and 0 at premier. A whole-book export applies every column to every row, so without that guard the sheet would have invented Tier 3 and Premier prices for all 331 kits. `bookPricer` applies the ladder and Premier guards before the sum and is used by the grid and the export alike; `columnPrice` is untouched (round constraint). `sumDetail()` returns the same sum with its workings (`{ value, total, missing[] }`) so a blocked kit renders `Σ —` naming the component that blocks it.
**Verified against the deployed engine** on real Rev 82 rows pulled from TEST: SKFO65-40.25 (Each 59.296, 100+ 56.92416, nothing at 300+ — it is on the `q100` ladder), SK2600FW-SET1 (21.130 / 20.2848 / 19.0170 / 17.5379 and no Tier 3), AC500-C1 (Each only — MS51957-45 sits on the `none` ladder, so the quantity columns do not resolve), RV1014J-C1P (nothing anywhere, blocked by MS21059L3). 47 assertions, the mirror matching `pricing_item_prices` to 1e-6 including every null.

**Which book the Catalog's Kits tab reads — the brief's premise was wrong, so the rule is a comparison.** "The book in effect has no kits until Oct 1" is not true of the data: Rev 81 already carries one sum-bearing section, the 16 CLoc 2000 Common Sets, 13 of them linked to the Kit Registry. Neither "holds a `component_sum`" nor "links to the registry" separates Rev 81 from Rev 82. What actually arrives on Oct 1 is the four kit families plus Kit Hardware — **Rev 81 has 1 kit section, Rev 82 has 6** — so the rule implemented is: *the scheduled book wins while it has MORE kit sections than the book in effect; otherwise the book in effect; otherwise an empty state.* It needs no section names, gives Matt the Oct 1 kits today with the Fishbowl column, and self-corrects on Oct 1 when the comparison ties. The Catalog tab keeps every section of the book in effect until the Kits tab is reading that same book — otherwise today's Common Sets would disappear from Rev 81's catalog to make room for a tab showing Rev 82.

**Columns in the export: 14, not the 8 the brief listed.** The picker is built from `price_ladders.columns` as specified, and Rev 81/82 carry twelve distinct ladder columns (q2 q5 q10 q20 q25 q50 q100 q300 q500 tier1 tier2 tier3) beside Each and Premier. All are ticked by default; All / Each-only shortcuts sit under the list. The count line on PROD today therefore reads **4,244 priced parts · 16 sets/kits · 14 columns** (the brief's "327 sets/kits" is Rev 82's number, not the book in effect's).
**Frozen header.** SheetJS community writes a fixed `<sheetViews>` with no pane element and exposes no hook for one, so `freezeTopRow()` rebuilds the finished workbook's zip with the pane patched in — safe because SheetJS stores entries uncompressed, and it returns the bytes untouched if anything is not as expected, so the worst case is an export without the freeze rather than a broken file. Verified by round-tripping through `XLSX.read` and by `unzip -t` on a 4,500-row workbook. The sheet also carries an autofilter on the header and `0.00` on every price cell; it is written STORED, so a full 14-column Rev 81 export is a few MB.

**Deviations.** `loadQuoteDeviations({ from, to, rep, kind })` pushes all four filters to the view, but the tab loads the date range only and narrows rep and kind with the pure `filterDeviations()`, so the rep list stays complete and switching a dropdown costs no round trip. There is no standalone quote view in the portal to open, so a row click opens a **read-only** panel over `loadQuote` (header, lines, the manual reason, a PDF button) rather than reopening the quote into the Quote Builder draft — this screen writes nothing.

**Smaller decisions.** The Manual chip sits beside the column chips and is therefore offered only where the book prices the part; quoting a part the book cannot price is not part of this round. Manual lines carry `note` through `pricing_save_quote` (the RPC already accepted it; the client simply never sent it) and back through Reopen. `override_count` counts `is_override`, which a manual line sets, so it already includes them — confirmed in the RPC body. The kit-section partition and ordering moved from `PriceBooks.jsx` into `pricingView.js` and PriceBooks now imports them, so "same partition rule as the Price Books Kits tab" is the same code rather than a copy.
**Gates, statically checked:** `setCustomerTier` is called from `SetTierPanel` only, which renders only under `canSetPricingTier`; `PriceDeviations` renders only under `canSeePricingDeviations` and its tab is filtered out of the strip otherwise; `upsertException` appears only in `AddExceptionPanel`, never on any manual-price path.
**Gates:** CRLF throughout; pricing module lint 0; repo baseline unchanged at 35 errors / 38 warnings; `npm run build` clean; 115 assertions across the three new test files, plus the 31 of `sync-kits/plan.test.mjs` still passing.
**Addendum (2026-09-16):** customer PDFs print MM/DD/YYYY; FOB Point column and "FOB Origin" removed from the quote (and price list, if present). One formatter `fmtUsDate` in pricing.js, printed pages only — ISO stays in the database, the portal and every sort. Also applied to the quote's `(as of …)` line, which is a printed date too. The price-list XLSX header is unchanged and still carries the ISO effective date. Files: src/lib/pricing.js, quoteDoc.js, priceListDoc.js, pdfDocs.test.mjs (new — renders both documents and reads the text back: three US dates on the quote, two on the price list, no ISO date and no FOB anywhere in either).

### D-WOLOOKUP-QTYEDIT01 — Quantity edits allowed on scheduled jobs until production starts (2026-09-17)
**What:** EditWorkOrderModal's isEditable widens from pending_compliance/ready to also cover assigned/in_setup. Unscheduled jobs keep the direct client write; scheduled jobs call new RPC update_job_quantity (SECURITY DEFINER, _job_merge_gate admin/scheduler, NULL-uid passthrough), which refuses in_progress and later, merged members, and maintenance jobs; floors at 1; stamps paperwork_changed_at/reason 'Quantity changed: A → B (run target X → Y) — <reason>' (D-JOBMERGE-03 pattern) and notifies compliance ('job_quantity_changed') only for assigned/in_setup; audits every change. Window rule: an assigned job's reduction scales estimated_minutes by new/old run target and pulls scheduled_end in (cannot create an overlap); an increase leaves the window and the return payload says to re-plan on the board; in_setup windows are never touched. Traveler Outdated gains a cyan "Qty change" chip. The WOA Order/Stock inputs unlock with the jobs.
**Why:** J-000279 (2,000) was merged into stock host J-000231 (5,000, assigned) on WO-2608-0075, taking the run target to 7,000 when the intent was to fold the demand into the existing 5,000. The stock quantity could not be cut to 3,000 because the modal locked quantities once a job was scheduled. The lock existed to protect the printed traveler and the schedule window; both are now handled — the traveler by the stale stamp compliance already works from, the window by the shrink-only rule. Production start remains the hard line: after pieces exist, quantity changes are lot splits and merges with their own audit trails.
**Files:** Docs/migrations/2026-09-17_update_job_quantity.sql, src/lib/jobMerge.js, src/components/EditWorkOrderModal.jsx, Docs/Decisions.md.

### D-SCHED-27 — Length-family scheduling history, rate ladder, first-run flag (2026-09-22)
**What:** Machining families keyed as the part number with the length dash masked (`parts.length_family_key`, e.g. SK4C#S; `length_dash`, `length_family_source`), derived by `derive_length_family()` — tier 1 from a leading "-N " in the description, tier 2 from the trailing digit run when the description has no dash (SK26CS#, SK27CP#, SK26-S#…); tier 2 trusted only for families with ≥2 members or already present; stored, never overwritten by the rule, manual edits recorded as `manual`. Strike list at seed: SK244-# (thread sizes), SK21077-5-# (insert sizes). Seed: 306 parts / 28 families. `family_key` (D-AISCHED-05, pricing grain) untouched. Views: `v_part_run_rates` (one row per production-done run; calendar rate on the effectiveTimePerUnit basis, steady rate on the D-COST-31 waypoint basis, paper-era rows flagged and never rated), `v_length_family_machine_history`, `v_length_family_material`, `v_part_observed_material`, `v_job_first_run`. `part_machine_stats` repaired to `coalesce(production_start, actual_start)` and the app's pieces basis — it saw 21 of 184 production-done runs because the kiosk never writes `actual_start`; Uncle Bob's HISTORY source now sees kiosk-era runs. Schedule modal: Step 1 gains FAMILY HAS RUN HERE (violet, between proven and other machines), projected finish vs target per card, material affinity per card (same bar / same material / change), standing rules panel, first-run banner; Step 3 gains the evidence block and Target row. Rate ladder (lib/scheduling.js buildRateLadder), calendar basis only: part on machine → family on machine → part elsewhere → family on same model → family anywhere; steady rate is context and a one-click override, never the default. Adjust End Date shows family evidence with Use buttons, display-only. `fetchPartThroughputRuns`/`fetchPartMachineHistory` moved onto `v_part_run_rates` — resolves the D-SCHED-19 drift note (derived rates now enter the duration suggestion; paper-era rows cannot). scheduleSnapshot reads `length_family_key` + `v_length_family_machine_history` mapped to the existing envelope shape. First-run flag (`part_and_family` / `part`) on the kiosk active-job header and the Production Display (row badge + "First runs — production meeting" panel).
**Why:** SK4C4S (J-000277): the modal showed one machine at 502/day while six neighbouring lengths had run on Nexturn 7 at ~1.4× the rate, invisible because `family_key` merged steel and stainless (SK4-S) and `part_machine_stats` keyed on a column the kiosk never writes. SK26CS6 (J-000273) was scheduled at 500/day from an empty Step 3 while the family's run on the same model said 321 calendar / 435–511 steady. Matt, 2026-09-22: lead a scheduler who may know nothing about the parts or machines; calendar rate is the guide, the end date is the judgment; material changes cost scrap-bin swaps and bar pulls, so "prefer to stick with what's running"; first runs must be visible to the scheduler, the machinist, and the production meeting.
**Deferred to D-SCHED-28:** weekend behaviour per machine (advisory only — the Monday-pickup measure is real but noisy at today's sample sizes and confounded by part mix at the machine level; machine monitoring supersedes it), material sufficiency (bars needed vs material_availability), family campaigning in the pool. Reliability badge held (Matt).
**Files:** Docs/migrations/2026-09-22_D-SCHED-27_length_family_history.sql (TEST→PROD, manual), src/lib/scheduling.js, src/lib/scheduleSnapshot.js, src/components/ScheduleJobModal.jsx, src/pages/Schedule.jsx, src/pages/Kiosk.jsx, src/pages/dashboards/ProductionDisplay.jsx, Docs/Decisions.md.

**Also found (CC, TEST verification 2026-09-22):** moving `fetchPartThroughputRuns` onto `v_part_run_rates` silently fixed a second defect nobody had logged. The old fetcher gated only on `time_per_unit > 0` and carried **no status filter at all**, so cancelled jobs fed the duration suggestion — SK4C15P's only "history" was J-000123, a cancelled run, and it was quoting 188/day off it. The view applies the production-done status set, so cancelled and merged runs are now excluded, which is what D-PARTHIST-02 already said should happen everywhere. Measured across TEST's 100 parts that carry a suggestion: 90 unchanged, 9 changed by the intended derived-rate alignment (largest movers SK212-12S 333→150 and SK28C 616→393, both because a big kiosk-era run with production dates but a NULL `time_per_unit` was previously invisible — J-000093 at 5,293 pcs and J-000059 at 12,851 pcs), 1 new (SK26R8S, no suggestion before → 663), 1 withdrawn (SK4C15P, the cancelled-job case above). The direction is consistently downward toward observed reality, which is the point of the alignment. Pre-existing junk rates left untouched and still visible (SK26C8W1 144,000/day; ZG26-1W1 and "Tools for Assembly" 72,000/day) — data-quality candidates, not scheduling logic.

### D-SCHED-27a — Material affinity against the queue neighbour; material on the grid; part hover card (2026-09-23)
**What:** The Step 1 material line compares this job's material with the job it will land behind — the queue tail (`lastJob`, which is the running job when nothing else is queued) — and names it: "Material change after SK26FB4 (last in queue): 41L40 Steel → 303 Stainless Steel (scrap bins + bar pull)". Step 3 recomputes against the actual predecessor once the slot is chosen. Materials resolve by ladder (`resolveJobMaterial`): loaded `job_materials` row → part's observed bar → family's observed bar → master `material_types` (alloy only, no bar size; 316/436 parts). Blank-stud stock reads "Same stock as / Stock change after", never "bar pull"; unknown bar size reads "Same material as … (bar size unknown)". Timeline blocks (medium/large) show the material short code beside the part number. A hover card (250 ms) on blocks and Job Pool cards shows part · job, description, material + source, family + dash + first-run flag, qty/customer/due, and scheduled range; native `title` tooltips removed from blocks. Board/pool selects embed `length_family_key, length_dash, material_type(name, short_code)` (two levels).
**Why:** Matt, 2026-09-23 (PROD, SK27CP19 J-000280): the card compared against the running part, not the tail, and did not say which — unreadable for exactly the scheduler D-SCHED-27 is meant to lead. Queued jobs carry no material row until the kiosk load, so the neighbour's material has to come from the part. Description and material on the grid because "a scheduler who may know nothing about the parts" was the goal.
**Files:** src/lib/scheduling.js, src/components/ScheduleJobModal.jsx, src/pages/Schedule.jsx, Docs/Decisions.md. No migration.

**Notes from the build (CC, 2026-09-23):** (1) A fourth read was added beyond the three the brief specified — `material_types(name, short_code)` once per page load, cached by name. Master data carries a short code but `job_materials` and the observed-material views do not, so without it a loaded or observed material rendered on the grid as a 12-character truncation ("303 Stainles") rather than a code. The tag now reads the short code whatever the source, falling back to the truncation only when no code exists. (2) The two block wrappers lost their native `title`, but the per-icon `title` attributes *inside* `JobBlockContent` (overrun, missed slot, projected, combined run, stale target, complete) were kept — they carry state the card does not, and the brief's card contents do not cover them. Hovering an icon can therefore still raise a native tooltip alongside the card; worth a look if it reads badly. (3) The neighbour resolution matters more than expected: of 21 machine queue tails on TEST, only 2 had a `job_materials` row (both `in_progress`) — every other tail resolved through the part, the family, or master data, so before this round 19 of 21 cards had nothing to compare against at all.
### D-FB-39 — Fishbowl inventory and SkyNet open jobs in Create Work Order (2026-09-23)
**What:** Create WO shows the D-FB-33 snapshot for the product being ordered (full line on "Job to Create" for finished goods/single parts, and beside "Select parts to add jobs" for assemblies) and a compact chip on every BOM row (nested tree and flat fallback), plus a freshness line under Products. One helper, `summarizeFbInventory` (lib/fishbowl.js), now also drives the Order Queue Avail cell, so the two surfaces cannot drift. Product lines use the ship basis (`qty_available`, Main + Warehouse, D-FB-33 unchanged); BOM rows use a use basis (free stock across every location group, because components sit in Material/Manufacturing). States: current; stale (`snapshot_at` more than 10 min before `fb_sync_state.last_inventory_at` — the part left the bridge's scope and its row froze; 113 of 443 rows on 2026-09-23); not synced (a Fishbowl part the bridge doesn't read); not in Fishbowl (no `fb_products` row). Each line also shows the SkyNet quantity in open jobs, because Fishbowl alone misleads: SK-O read 6,426 short while J-000219 had 7,550 in progress. Read-only; nothing automates on it (D-FB-20); `+ Stock` is never prefilled.
**Why:** Matt, 2026-09-23 — see Fishbowl inventory for the selected part and its components when creating a WO.
**Open (bridge, Matt):** component inventory needs the bridge to read `qtyinventorytotals` for SkyNet parts beyond sales-order lines, and to write zero rows for parts with no totals so absence means zero and rows cannot freeze. No frontend change is needed when it lands — the chips light up.
**Files:** src/lib/fishbowl.js, src/components/FbInventoryChip.jsx (new), src/components/CreateWorkOrderModal.jsx, src/components/NestedBomTree.jsx, src/components/orderqueue/SOCard.jsx, Docs/Decisions.md. No migration.

**Notes from the build (CC, 2026-09-23):** (1) `fetchOpenJobQtyByPart` landed in `CreateWorkOrderModal.jsx`, not `lib/jobs.js`: that module imports no supabase client, and it has no constant for this terminal set either — `EXCLUDED_STATUSES` is cancelled/merged only, so `['complete','cancelled','merged','incomplete']` is declared beside the loader. (2) The AvailCell refactor was proved rather than assumed: the pre-refactor computation was copied verbatim into a test and run against 11 real PROD `fb_part_inventory` rows (multi-location-group, on-order, negative and positive availability, frozen rows) × 5 `need` values — **55/55 identical tone and tooltip**. The ship-basis title deliberately keeps the original expressions on the original raw fields, including the truthiness test on `qty_on_order`, so any quirk there is reproduced rather than "fixed". (3) `by_location` is the use basis's source; when a row somehow carries no groups it falls back to the aggregate columns rather than reporting zero free.

### D-CODATE-02c — Job Pool sort: Part # and Target Date (2026-09-23)
**What:** The Job Pool "Sort by" menu is Work Order #, Part #, Target Date, Customer, Priority. Due Date is removed. Target Date sorts on the date the pool card shows — the D-CODATE-02 SkyNet target from `v_wo_dates`, else the WO due date — earliest first, undated last, tie-break WO number then part number. Part # sorts naturally (SK27CP9 before SK27CP19). Priority sort fixed: `|| 2` had turned critical (0) into normal, so critical jobs never sorted first; now `?? 2`.
**Why:** Matt, 2026-09-23. The pool card already leads with the SkyNet target; sorting on the WO due date sorted on a date the card doesn't show.
**Files:** src/pages/Schedule.jsx.

**Note (CC):** `numeric: true` collation compares each digit run as a number, which is what makes SK27CP9 precede SK27CP19 — and, by the same rule, SK26CS6 (26) precede SK2018-A21 (2018) and SK4C4S (4) precede SK27CP19 (27). That is inherent to natural ordering, not a defect, but it is the behaviour to expect when the pool mixes series. Dates compare as `slice(0,10)` strings so DATE and timestamp forms sort together without reintroducing the D-CODATE-02b UTC-midnight shift. Wrapping the priority case in braces also clears a pre-existing `no-case-declarations` error, so Schedule.jsx lints one error cleaner than `main`.

### D-FB-39a — Correction before merge: one no-row state, one availability basis (2026-09-23)
**What:** D-FB-39 as first built labelled a part "not in Fishbowl" when it had no `fb_products` row, and gave BOM rows a separate "free to use" basis summed across all location groups. Both were removed before merge. A part with no inventory row always reads "Not synced from Fishbowl" (`FB —`); every line — product and BOM — uses `qty_available`.
**Why:** A read-only Fishbowl query on 2026-09-23 showed SK4FB13S with 53 on hand in Main but no Fishbowl product, so `fb_products` cannot identify parts that aren't in Fishbowl. The same query put 4,784 of 4,787 inventory-totals rows in Main and none in Material or Manufacturing, so the second basis produced the same number under a different explanation. The D-FB-39 entry stands as the record of what was first built; this entry supersedes its "not in Fishbowl" state and its use basis. Once the bridge reads every SkyNet part (open item under D-FB-39), a part with no row genuinely isn't in Fishbowl, and the no-row text becomes "Not in Fishbowl" — a one-line follow-up.
**Files:** src/lib/fishbowl.js, src/components/CreateWorkOrderModal.jsx, src/components/FbInventoryChip.jsx, the D-FB-39 tests, Docs/Decisions.md.

### D-PROC-01 — CC builds, Matt reviews in Dev, then CC commits (2026-09-23)
**What:** From here on, CC builds a change in the working tree and stops: no commit, merge or push until Matt has reviewed it in Dev (localhost) and says so. CC's report ends with what to check and which branch is checked out. One change is in flight at a time, because uncommitted work would otherwise collide. When Matt approves, CC commits, merges to test and main, and pushes, in one step.
**Exception:** Dev runs against the PROD database, so a change that needs a migration cannot be reviewed there until the migration is on PROD. Those keep the TEST-first route: migration on TEST, review on test-skynet (or Dev pointed at TEST's database), then PROD.
**Why:** Matt, 2026-09-23 — CC committing and merging before Matt could see the change made the branch state confusing (two parallel branches, a Decisions.md append conflict on test).
**Files:** Docs/Decisions.md.

### D-FB-39b — Open jobs in the inventory tooltip; leftover basis argument removed (2026-09-23)
**What:** `fbSummaryFor` now passes each part's SkyNet open jobs to `summarizeFbInventory`, so every inventory tooltip — product lines and BOM rows — lists them (up to three with status, then +N more). Compact BOM chips also show `· {qty} in jobs` when a component already has open SkyNet jobs. SOCard's leftover `basis: 'ship'` argument (ignored since D-FB-39a) and the comment describing it are removed.
**Why:** CC audit, 2026-09-23. The open-jobs option was never passed, so no tooltip showed it. Compact BOM chips have no visible SkyNet line, so a component with an open job — SK4FB13S, J-000292, 150 pcs, pending compliance — showed no sign of it, which invites a duplicate job.
**Files:** src/components/CreateWorkOrderModal.jsx, src/components/FbInventoryChip.jsx, src/components/orderqueue/SOCard.jsx, Docs/Decisions.md (plus a test file if the repo has a runner).

**Note (CC):** the repo does have a runner — the `node src/lib/*.test.mjs` convention from D-PRICE-52 — so the AvailCell equivalence check is now standing as `src/lib/fbInventory.test.mjs`. It loads the shipped `fishbowl.js` with only its Supabase import stubbed (the D-PRICE-52 shim pattern), embeds the pre-D-FB-39 AvailCell computation from `af5900d^` verbatim as the oracle, and compares tone and tooltip across 11 synthetic rows shaped like the PROD ones (multi-group, on-order, negative and positive available, unmapped group, no `by_location`, no snapshot, frozen) × 5 need values — 55 pairs, plus the D-FB-39 state rules and the D-FB-39b tooltip. 149 assertions. It was mutation-checked rather than trusted: moving the tone boundary, dropping the On-order line, collapsing the breakdown separator and swapping the U+2212 minus for an ASCII hyphen each fail it.

### D-FB-40 — Bridge 1.6.0: inventory snapshot for every SkyNet part; absence written as zero (2026-09-23)
**What:** The inventory poller's scope is the union of parts on open sales orders (D-FB-33), every SkyNet `parts.part_number`, and every part already in `fb_part_inventory` — about 1,300 parts, resolved to Fishbowl parts through `part.num`. `q.inventory` now starts from `part` and left-joins `qtyinventorytotals`, so a Fishbowl part with no stock record is written as a zero row (`by_location = {}`) instead of being skipped; a number Fishbowl does not know gets no row, so "no row" means "not a Fishbowl part". Every in-scope row is sent every cycle, which keeps the D-FB-39 stale test valid. New `INVENTORY_DRY_RUN` switch (only the literal `true` enables it) builds and logs the payload without writing. Aggregation and zero-fill are a pure function. `fb_upsert_inventory`, `AVAILABLE_LOCATION_GROUPS`, batching (300 in / 500 out) and cadence (5 min) are unchanged.
**Why:** Matt, 2026-09-23: all inventory should flow into SkyNet. Under D-FB-33, 3 of 402 manufactured and 8 of 61 purchased SkyNet parts had a row, and 113 of 443 rows had frozen at their last values after leaving the open-SO set. Fishbowl holds the missing parts (SK4C13C 1,750, SK4FB13S 53, SK26FB 33,633 on 2026-09-23). Create WO (D-FB-39) fills in with no frontend change; the "Not synced" wording becomes "Not in Fishbowl" in a follow-up once PROD passes the coverage check.
**Deploy note:** ships together with D-PRICE-49's 1.5.0 (never deployed); Matt sets `KITS_SYNC_ENABLED=true` on skyserver at deploy — the nightly kits push is wanted for the 2026-10-01 Rev 82 release. TEST's kits secrets were removed on 2026-09-23 so no TEST run can reach the live kits site.
**Files:** tools/fishbowl-bridge/src/index.mjs, src/skynet.mjs, src/queries.mjs, src/config.mjs (1.6.0), package.json, .env.example, README (+ test file if the bridge has a test convention); Docs/Decisions.md. No SkyNet migration.

**Deployment confirmed (2026-09-23):** bridge 1.6.0 on skyserver at 21:27 UTC after a TEST run from Matt's PC (1,284 rows, 218 zero, 0 stale) and a PROD dry run skipped by choice. PROD coverage: 1,306 rows (was 443), 1,178 linked to SkyNet parts (was 317), 0 stale (was 113), 223 zero rows, no error; all eight probe parts present including SK4FB13S (53) and SK203C22 current at 2,979. Missing 3 = Fishbowl products filed under other part numbers (SK244-116, SK244-216, SK2600-TS1); no-row 22 = SkyNet numbers Fishbowl does not know. KITS_SYNC_ENABLED=true set on skyserver; first nightly kits push due 02:10 on 2026-09-24. 1.4.0 kept at D:\SkyNetBridge_v1.4.0_2026-09-23.

**Notes from the build (CC, 2026-09-23):** (1) `tools/fishbowl-bridge` had no test files, but the repo convention (`node <path>.test.mjs`, plain `node:assert`, no framework) already reaches outside `src/lib` — `supabase/functions/sync-kits/plan.test.mjs` — so the pure function landed as `src/inventory.mjs` with `src/inventory.test.mjs` beside it, 37 assertions, no shim needed because the module has no imports. It caught a real defect while being written: `Number(null)` is `0`, so the part-id guard copied from the old poller would have turned a null `partId` into part 0; the module now rejects null before coercing. (2) `queries.mjs` had no string-quoting helper — every existing interpolation is numeric (`idList`) or a bridge-controlled date — so `strList` is new: it doubles quotes and escapes backslashes, and emits `NULL` for an empty list because `IN ()` is a MySQL syntax error. Part numbers come from SkyNet's own `parts` table and carry spaces and slashes (`SK2600FW-SET 2`, `10RX1/2THBS`), so they are escaped rather than trusted. (3) The inventory query keeps Fishbowl's own column casing (`q.QTYONHAND`) rather than the brief's lower-case form — MySQL identifiers are case-insensitive, and leaving the proven spellings alone keeps the diff to `FROM`/`JOIN`/`WHERE`. `partId` had to move from `q.PARTID` to `p.id`, which is null on a left-join miss. (4) `INVENTORY_DRY_RUN` logs each probe part explicitly, including the ones with no row, so a part missing from scope is visible rather than silent, and names the unknown-to-Fishbowl numbers (sorted, capped at 100) rather than only counting them. Also fixed: `openPartIds()` paged without an ORDER BY, so a page boundary could skip a part; both pagers now order on the column they page.

### D-FB-41 — Inventory chip wording after bridge 1.6.0: "Not in Fishbowl" (2026-09-23)
**What:** With D-FB-40 live, a part with no `fb_part_inventory` row is not in Fishbowl (or filed there under another part number), so the no-row state is renamed `not_in_fishbowl` and reads "Not in Fishbowl" (`FB not in FB` compact) with a tooltip saying so. The stale tooltip no longer talks about scope — nothing can leave scope now — and points at the bridge instead. Order Queue unchanged.
**Why:** D-FB-39a's "Not synced from Fishbowl" was true only while the bridge read sales-order parts alone.
**Files:** src/lib/fishbowl.js, src/components/FbInventoryChip.jsx, src/lib/fbInventory.test.mjs, Docs/Decisions.md.

## Session close — 2026-09-22/23 (D-SCHED-27 → D-FB-41)

*Appended at conversation close. Records what the round entries above do not: deployment state, open findings, queued work, and operating notes. Nothing here rewrites an entry.*

### Deployment record — D-SCHED-27 (2026-09-22/23)
Migration `2026-09-22_D-SCHED-27_length_family_history.sql` v1.1 applied to PROD by Matt: 306 parts / 28 families keyed, sources 198 rule_desc / 108 rule_tail / 0 manual; `part_machine_stats` 21 → 168 visible runs; five new views `authenticated / SELECT` only, no anon rows; SK4C4S → SK4C#S / 4, SK26CS6 → SK26CS# / 6. TEST received v1.0 plus `2026-09-22_D-SCHED-27_TEST_hotfix_source_and_grants.sql` (v1.0's trigger relabelled the seed as `manual` — 0 / 0 / 305 — and left the inherited ALL privileges on the views; both fixed in v1.1, hotfix filed TEST-only). Frontend fast-forwarded to `main` at `461394d`; D-SCHED-27a, D-FB-39/39a/39b and D-CODATE-02c followed on 2026-09-23 with `main` == `test` throughout.

### D-RLS-VIEWS01 — Finding: anon grants on owner-run PROD views (2026-09-22, OPEN)
**What was found:** on PROD, `part_machine_stats`, `family_machine_stats`, `v_wo_dates`, `v_schedulable_jobs`, `report_job_efficiency` and `material_availability` carry ALL privileges for `anon` (and `authenticated`). Supabase default privileges grant ALL on new tables/views to `anon`, `authenticated` and `service_role`; views run as owner, so RLS on the underlying tables does not apply. D-SCHED-14 records `report_job_efficiency` as revoked from anon — on PROD it is not. The D-SCHED-27 views were created with `REVOKE ALL … FROM authenticated, anon, public; GRANT SELECT … TO authenticated` and are clean.
**Remedy queued (Matt to say go):** a read-only census of every view's anon grant, then a revoke sweep, then `ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM anon` so new views stop inheriting it. S7 posture, not new policy.

### D-PRICE-49 follow-ups and Oct 1 readiness (2026-09-23)
- **Deployed:** the D-PRICE-49 nightly kits push reached skyserver for the first time with bridge 1.6.0 (D-FB-40); `KITS_SYNC_ENABLED=true` set explicitly in skyserver's `.env`. First nightly run due 02:10 skyserver time on 2026-09-24 (Rev 81: 13 Common Sets, $13.19–$18.37) — the rehearsal for 2026-10-01, when Rev 82 (331 kits in book, 314 priced) goes to the kits site by the same run. Check: `2026-09-23_DIAG_kits_push_check_READONLY.sql` (expects a `nightly` row, `dry_run = false`, no error).
- **TEST safety (done 2026-09-23):** TEST's `sync-kits` was deployed and TEST's `pricing_kit_prices` and Rev 81 (13 priced kits) all existed, so only TEST's `KITS_SUPABASE_URL` stood between a TEST bridge run — or a publish on test-skynet — and the live kits site. Matt removed `KITS_SUPABASE_URL` and `KITS_SERVICE_ROLE_KEY` from TEST; TEST's `kits_sync_runs` shows dry runs only, so nothing was ever written. The PC bridge `.env` carries `KITS_SYNC_ENABLED=false` as a second lock.
- **Hardening queued (write-path changes, CC round when Matt calls it):** (1) flip the default — only an explicit `KITS_SYNC_ENABLED=true` enables the push (absent = off; today only the literal `false` disables); (2) `sync-kits` refuses to write unless it runs on PROD, so a copy with the wrong secret cannot reach the site; (3) write the `kits_sync_runs` row first and update it at the end — today the site writes happen before the log row, so a failure mid-run leaves writes and no record; (4) surface nightly failures somewhere visible — today the bridge swallows them (log-only, never `fb_sync_state.last_error`).
- **Before Oct 1:** 17 Rev 82 kits are unresolved by nine components and would carry a STALE badge: NAS1097AD4-5C (B35LC40P/S), LOCTITE271 (B35UC40P/S), SK2600-SWS (B60-LP1P/S, B60-LP2P/S), SK294290-2-160W (B95-C1), SSP-32 (C150C2800P, C172C2800P), MS24693-C4 (C182-C6/C6P), MS51957-28 (C310-C3/C3P), VANSRVKIT (LANCAIR-C1P-F), and 85-11-140-16 / 85-11-200-16 / 85-14-060-16 / 85-32-150-18 (PA18-C2). Section 4 of the kits check watches the count fall to 0.

### D-SCHED-28 / D-SCHED-29 — queued (defined 2026-09-22/23, not built)
- **D-SCHED-28:** (a) weekend behaviour per machine as an advisory badge with sample size — the Monday-pickup measure is real but noisy: within-job medians run −0.5 to +0.9 weekday-equivalents per weekend day on 2–14 spans per machine, the machine-level version is confounded by part mix (Nexturn 7's apparent 1.83 was slow SK244-42 weekdays against fast SK4C Mondays), and a Monday-out finishing lead is handled by classifying span hours weekday/weekend; machine monitoring supersedes the proxy; (b) material sufficiency — qty ÷ family median pieces-per-bar (SK4C#S ≈ 130, range 46–250) vs `material_availability`; (c) family campaigning — other pool jobs in the same length family ("queue it behind this one; same bar, same tooling"). Reliability badge held by Matt.
- **D-SCHED-29:** weekend-aware duration (weekday steady rate × weekdays + weekend yield × weekends) promoted into the duration math and the cascade only after `v_schedule_estimate_accuracy` shows it beats today's calendar-rate + uniform-days model.

### Bridge operations notes (2026-09-23)
- Source: `tools/fishbowl-bridge/`; skyserver runs a deployed copy at `D:\SkyNetBridge`. Deploy = zip the folder's contents (no `node_modules`, `.env`, `logs`) → extract over `D:\SkyNetBridge` → `npm install --omit=dev` → `sc stop` / `sc start SkyNetFishbowlBridge` from an elevated cmd. `nssm` is not on skyserver's PATH (it lives in `C:\Users\admin\Downloads\nssm-2.24\`); `sc` does the same job. Runbook: `2026-09-23_Bridge_1.6.0_SkyServer_Deploy_Runbook.md`. Backup of 1.4.0 at `D:\SkyNetBridge_v1.4.0_2026-09-23` (delete after a week).
- PC runs against TEST (the D-PRICE-26 route): `SB_URL` = TEST, `SESSION_MODE=per_cycle`, `KITS_SYNC_ENABLED=false`, `INVENTORY_DRY_RUN=true` for the first start. Skyserver's own `.env` runs `SESSION_MODE=per_cycle` too — leave it.
- Bridge 1.6.0 first-cycle facts (PROD): 1,306 rows; 22 SkyNet numbers Fishbowl does not know (NED R&D PRODUCT, SK201/203, SK2018-A21, SK2018-A22, SK244-116, SK244-216, SK244-INS, SK245C161, SK2600-38W, SK2600-TS1, SK29693, SK400CGP-01, SK4C17, SK4C18, SK4C18C, SK4C19, SK4C20, SK4FW2S, TEST-MANUAL-001, TEST-SS-001, TEST-ST-001, TOOLS FOR ASSEMBLY — the SK4C17–20 cups and SK4FW2S look like spelling gaps worth reconciling); 3 Fishbowl products filed under other part numbers (SK244-116 → "SK241-16 OLD", SK244-216 → "SK242-16 OLD", SK2600-TS1 → no part) — a product→part mapping in the poller would pick up the first two.

### Read-only diagnostics delivered this session (suggested home: Docs/diagnostics/)
`2026-09-17_DIAG_length_family_run_history_READONLY.sql` (family run history for any part; edit the literal); `2026-09-23_DIAG_fb_inventory_coverage_READONLY.sql` (Fishbowl inventory reaching SkyNet — the D-FB-40 pass/fail, header carries baseline and acceptance); `2026-09-23_DIAG_FISHBOWL_inventory_scope_READONLY.sql` (runs against Fishbowl's MySQL — sizing); `2026-09-23_DIAG_kits_push_check_READONLY.sql` (kits push: bridge state, last runs, what the book in effect would publish, Oct 1 preview). Each is a single SQL-Editor statement returning labelled sections with expected values in the header.

### D-KIOSK-04 — PIN-in session enforcement is scoped to the station class (2026-09-24)
**What:** Machine Kiosk completeLogin and Finishing handlePinSubmit no longer deactivate every kiosk_sessions row for a non-admin operator. A machine-kiosk PIN-in deactivates the operator's other active sessions whose machine is not machine_type 'finishing' (one machine at a time, any device — enforcement unchanged); a Finishing PIN-in deactivates only the operator's other active finishing sessions. Rows are selected with an embedded machines(machine_type), filtered client-side and deactivated by id (.in), not via .not('…','in',…), which silently matches nothing in Supabase JS. A select error falls back to the old deactivate-all. The Kiosk 30-second session poll gains .order(logged_in_at desc).limit(1) to match the realtime recheck, so duplicate active rows cannot force a wrongful logout.
**Why:** Harry Swinnes (machinist, also covering finishing) runs the Nexturn 5 kiosk and Finishing on one PC. Each PIN-in at one station deactivated his session at the other, whose listener force-logged it out ('session_displaced'); kiosk_sessions on 2026-09-24 shows five alternating logins in four minutes. Each machine-kiosk logout calls signOut({scope:'local'}), which — because every SkyNet page in a browser shares one supabase-js session — also signed him out of the main app (four logout?scope=local calls in the edge logs, none from the main app's global Sign Out). Finishing's forced logout cleared its on-screen queue, batches, notes and verified counts; no database rows were lost (J-000244 and J-000254 completed normally).
**Deferred (D-KIOSK-05 candidate):** auth-storage isolation. The machine Kiosk adopts a kiosk-minted JWT with setSession, calls stopAutoRefresh, and signs out with scope 'local' — all against the same storage key the main app uses, on the stated assumption "kiosk pages are dedicated". Any PC that uses a machine kiosk and the main app in the same browser will still lose the main-app session at every kiosk PIN-in and logout. Proper fix is a kiosk-only Supabase client with its own storageKey (and the lib helpers the kiosk calls accepting a client); interim workaround is a separate browser or browser profile for the machine kiosk.
**Files:** src/pages/Kiosk.jsx, src/pages/Finishing.jsx, Docs/Decisions.md.

### D-KIOSK-ZERO01 — Kiosk number inputs start empty, never with a typeable 0 (2026-09-24)
**What:** Machine Kiosk materialForm.bars_loaded initialises and resets to '' instead of 0, so the Bars Loaded field shows its grey placeholder rather than a literal 0; existing validation already rejects ''. Thirteen other Kiosk number inputs whose state is numeric (secondary-op good/bad pieces, bars remaining at completion, downtime edit hours/mins, extend duration hours/mins, edit-downtime hours/mins, tool-change hours/mins, log-downtime hours/mins) now bind value to `x || ''` with placeholder "0" — display only: state and onChange are unchanged, so every save path receives the same number as before and an empty field still saves 0. Finishing.jsx inputs already bind to '' and were not changed.
**Why:** On 2026-09-24 a machinist typed 4 bars on J-000230 and it saved as 40: the field displayed a real 0, the caret landed in front of it, and "4" became "40". The 36 phantom bars drove lot 2587's receipt negative and raised a negative_inventory flag (data corrected same day by 2026-09-24_PROD_material_corrections_J-000230_J-000267.sql). The same trap existed on every Kiosk count or duration box that displayed 0 when empty; bars remaining at completion also feeds inventory, and duration boxes turn 5 minutes into 50.
**Note:** The Bars Loaded over-inventory warning exists but did not fire: it converts to bars via available inches ÷ entered bar length, and lot 2587's receipt is 144" bars loaded as 48" pieces, so it saw roughly three times the real headroom. Not changed here.
**Files:** src/pages/Kiosk.jsx, Docs/Decisions.md.

### D-PRICE-53 — Fishbowl pricing link: bridge v1.7.0 (push queue, rules + tree mirrors) — 2026-09-25

**Context.** Phase F (D-PRICE-24) delivered. Until now the book reached Fishbowl by hand: D-PRICE-22 CSV → Data Import.
On 2026-09-25 Fishbowl held 507 of 4,247 Rev 81 prices wrong (155 of them $0.00) and 150 legacy quantity-triggered
rules that pre-date the tier model. Rev 82 goes live 2026-10-01.

**Decision.** SkyNet is the source of truth for Fishbowl's product prices, pricing rules, the `Product:SkyNet:*` product
tree and the `SkyNet Tier 1/2/3`, `SkyNet Premier`, `SkyNet Column 100/300/500` customer groups (D-PRICE-01 extended).
Migration `2026-09-25_D-PRICE-53_fb_pricing_link_schema.sql` (applied by Matt) adds the mirrors, the queue
(`fb_push_commands`, `fb_push_next/finish/cancel/auto/enqueue`), the expected-set generators
(`pricing_fb_expected_products/tree/categories/groups/rules`), drift views and `pricing_fb_sync_status()`.
Bridge 1.7.0 (this entry) adds: `rulesTree.mjs` (nightly full mirrors of `pricingrule` and the product tree, paths
built in JS), `push.mjs` (claims queued commands every cycle, POSTs them to `/api/import/<name>`, records the result,
re-mirrors what it touched), `Fishbowl.importRows` (the only write path), config `FB_PUSH_ENABLED` (literal `true`
only) + `FB_PUSH_SB_HOST` (PROD) + `FB_PUSH_AUTO`, `--mirror-rules`, `scripts/fb-columns.mjs` (read-only discovery).

**Rule model pushed** (all names `SN …`, ≤ 30 chars; Round to nearest 0.01 ± 0; retire_legacy deactivates every
other active rule): quantity breaks = All-customer Percent rules on `Product:SkyNet:<rule>:<ladder>` with bounded
ranges; tiers = Customer Group Percent rules with the RPC's tier3→tier2→tier1 fallback; Premier = Tier 3 rules plus
tier3×premier_pct on the `:Premier` child node; column groups = the column or 100 %; sets/kits = Fixed price rules on
the product (All bands from the kit ladder, one rule per group, banded only when quantity-dependent, priced with
`pricing_get_price` semantics — hardware at Each); exceptions = Customer × Product rules.

**Safety.** A push is real only when `FB_PUSH_ENABLED=true` AND the bridge's SkyNet host is `FB_PUSH_SB_HOST`; anything
else is a forced dry run recorded with `result.dry_run=true`, which `fb_push_auto` ignores. Payloads are built and
stored at enqueue time. A push that fails leaves the command `failed` with Fishbowl's body; nothing partial lands
(Fishbowl applies a file whole or not at all). Resale rows stay Fishbowl-owned unless `include_resale` is passed.
`fb_push_auto` never makes the first push of a kind: the first prices push and the rules cutover (`retire_legacy`) are always queued by hand, so deploying 1.7.0 to PROD cannot trigger either at 02:10. After that it re-pushes prices and rules only when the book in effect changes.

**Verified before shipping.** Migration ran end to end in a scratch Postgres 16 on a 223-item PROD slice covering all
38 (rule, ladder) combos; kit fixed prices equal `pricing_get_price` (SK2600FW-SET1 each 18.37 / q100 17.64 / T3
10.97; AC500-C1 Q100 3,131.19, T3 1,946.87); exception `SN X 552 SK40R17-1` = 32.9808 % → 2.523; queue lifecycle and
`in_sync` true only after legacy rules are retired and no drift remains. Fishbowl table/column names for `pricingrule`,
`producttree`, `producttotree` and the five type tables are confirmed by `scripts/fb-columns.mjs` (see the CC log for
this entry) — `accountgroup` is Fishbowl's customer group.
API calls run under the `authenticated` role's 8 s statement timeout. Rev 82 rule generation (3,433 rules, 317 kits) first took ~10 s; kit prices are now computed once per distinct component and banded with window functions — output byte-identical (md5 on TEST for Rev 81 and Rev 82) in 1.24 s; the Oct 1 auto-push path (prices + rules for Rev 82) 2.25 s; `pricing_fb_sync_status` 1.03 s (one `pricing_item_prices` pass; the old version double-counted three Fishbowl products that differ only by a space, `SK-N114-2S` / `SK-N114 -2S`, -3S, -4S).

**Knock-ons (told to CS before the first PROD push).** Rev 81 push raises 507 prices (155 from $0) and lowers 20
(SK4002-xHS at Rev 81 × 1.385, SK-P3-1125; no sales since Jan 2025). Rule cutover: non-tiered customers lose the
quantity-triggered tier prices (500+ paid 64 %, now 83 %); tiered customers get their tier at any quantity; the
misfiled `Rule E | T1` and the K/N/P nodes stop mattering. Tier changes still need the OLD group membership removed
in Fishbowl by hand (the relations import only adds) — `v_fb_group_drift` lists them.

**Open.** Fishbowl precedence assumptions (Customer > Group > All; lower node > higher; Product rule > tree rule) are
checked with an Estimate SO before rules go live on PROD (S12 §9). `pricing_item_prices` and `pricing_get_price`
disagree on kits with `none`-ladder components (grid: no q100; RPC: hardware at Each) — the push follows the RPC;
reconciling the grid is a follow-on.

**Discovery (CC, 2026-09-25, Fishbowl via the PC `.env`, read-only).** `npm run fb:columns` confirmed every name the
queries assumed, `isTier2` included: `pricingrule` has all 22 columns used (plus `spcApplies/spcBuyX/spcGetYFree/userId`,
not read); `producttree(id, description, name, parentId)` — the root `Product` has `parentId = 0`, not NULL, which
`buildPaths` already treats as "no parent"; `producttotree(id, productId, productTreeId)`; the five type tables and
`accountgroup` are `(id, name)`. No column name changed. Type values: productincltype All / Product / Product Tree /
Part Category; customerincltype All / Customer / Customer Group; rndtype Round to nearest / up / down. Counts: 7,606
rules (150 active, all Product Tree × All), 430 nodes (66 under `Product:SkyNet`), 8,228 memberships, 0 orphans;
every tree rule resolves to a path, all 30 group rules to an `accountgroup`. Rules payload ≈ 5.0 MB, tree ≈ 0.5 MB.

**Two value translations added in `queries.mjs` (not in the prompt; approved by Matt 2026-09-25).** Checked against
Matt's `PricingRules.csv` export (7,606 rows), which is the Pricing Rules import's format:
1. `patype` id 6 is named **`Set price`** in the table but **`Fixed price`** in the export/import (6,989 rules each
   way; every other patype / rndtype / pabaseamounttype label matches). The query now returns `Fixed price` for it.
   Without this, every SkyNet kit and exception rule would read `Set price` in `fb_pricing_rules`, fail the exact
   `pa_type` comparison in `v_fb_rule_drift` / `only_changed` / `pricing_fb_sync_status`, be re-sent on every push
   and keep `in_sync` false.
2. `pricingrule.paPercent` is stored as a **fraction** (`Rule A | T1 | 5` = 0.96) but exported as `96%`, and the
   migration's expected set uses percent points (`round(mult * 100, 4)`). The query now returns `paPercent * 100`
   (exact decimal in MySQL). Without this, all 150 legacy rules and every future SN Percent rule would compare 100×
   off, and `retire_legacy` would re-send 0.96 where SkyNet's own rules send 96.

**Import format.** `fb_push_enqueue` emits the Pricing Rules export's own spelling — percents `96%` / `58.2%`, money `$17.60` / `$0.01`, booleans lower-case — through `_fb_pct` / `_fb_money` (migration final revision, applied on TEST 2026-09-25). Acceptance is checked on PROD before the Batch C cutover by importing `2026-09-25_D-PRICE-53_import_format_probe.csv` (two inactive rules on SK2600-1) through Data Import, not by a bridge push. The mirror stores percents x 100 and maps `Set price` to `Fixed price` (`queries.mjs`), so mirror, export and payload agree.

### D-CODATE-03 — Schedule job modal shows Target Date and FB Due Date (2026-09-28)
**What:** The Schedule board's job detail modal fetches v_wo_dates for the selected job's work order on open (one maybeSingle, cancelled on change) and replaces its single "Due Date" with "Target Date" (SkyNet: entered + 45 business days) and "FB Due Date" (live Fishbowl effective due) side by side; FB Due is amber with a tooltip when earlier than the target, the D-CODATE-01 cue. Stock-only work orders (no CO allocations, so no v_wo_dates row) and fetch errors fall back to the previous "Due Date" from work_orders.due_date; nothing renders while the fetch is in flight, so the label does not flip. For a merge host the dates are the host's own WO, like every other field in the modal.
**Why:** The modal's "Due Date" read work_orders.due_date — for CO-backed WOs a copy of the CO line date taken at WO create/edit (D-DATE-01), which matches Fishbowl only until Fishbowl changes it, and it never showed the SkyNet target at all. The Job Pool card for the same job (WO-2609-0021 / J-000271: "Target Nov 5 · FB Sep 3") and ScheduleJobModal already read v_wo_dates (D-CODATE-02); the modal now agrees with them.
**Files:** src/pages/Schedule.jsx, Docs/Decisions.md.

### D-NEST-13 — A childless finished good in a BOM is a job leaf, not a sub-assembly (2026-09-28)
**What:** nestedAssembly.js gains isJobLeafNode(node) — manufactured, or finished_good with no children in the exploded BOM — and isGroupNode(node) — assembly, or finished_good with children. The Create WO nested tree (NestedBomTree), the leaf-key helper (manufacturedLeafKeys) and the recursive submit (submitNestedTree) all classify through them, so a finished good used as a component renders as a selectable part and becomes a pending_compliance job under its enclosing woa with its routing and current part documents pulled forward, exactly like a manufactured leaf. Edit Work Order's Add Component picker admits finished_good direct components alongside manufactured. Assembly nodes and finished goods that have their own BOM are unchanged.
**Why:** SK221-2AN (assembly, added 2026-09-23) is SK221-2A + a purchased stainless nut. SK221-2A is a finished good — sold on its own, machined with its own routing and documents — and the nested path treated every finished_good node as a sub-assembly (D-NEST-04's "finished goods are never nested"), so the SK221-2AN work order showed SK221-2A as an empty group and could not be created. The shop does sell parts both standalone and inside kits; what makes a node a job is that it is machined and has no BOM below it, not its sales classification. This amends D-NEST-04: finished goods are never the top of a nested tree and never have nested children, but may appear as a leaf.
**Deferred (prerequisite for FEATURES.ASSEMBLY_MODULE = true):** after finishing, resolveNextStatusAfterFinishing (finishingCompletion.js) and the matching branches in ComplianceReview.jsx (3) and OutsourcedJobs.jsx (2) send a job whose component is a finished_good straight to pending_tco. With the assembly module off every job goes there, so nothing changes today; once it is on, a finished-good component job inside an assembly (SK221-2A under SK221-2AN) would skip assembly. The fix is to skip assembly only when the job's component is its work_order_assembly's own assembly_id (a standalone finished-good WO), and must land before the module is enabled.
**Files:** src/lib/nestedAssembly.js, src/components/NestedBomTree.jsx, src/components/EditWorkOrderModal.jsx, Docs/Decisions.md. CreateWorkOrderModal.jsx unchanged — its nested counts (empty-WO check, totalJobs) count selected keys and never test part_type.
**Notes from the build (CC, 2026-09-28):** (1) PROD has three kits with a childless finished-good component — SK220-1S (SK220-1N), SK220-2SN (SK220-2S), SK221-2AN (SK221-2A) — all now job leaves. (2) PROD also has a finished good WITH its own BOM used as a component: SK2003-10A inside SK2003-14A, SK2003-24A, SK2003-42A and SK2003-51ADJ. It stays a group, so it still creates a sub-woa typed finished_good; Assembly.jsx skips woas whose assembly is a finished_good (D-NEST-04), so once ASSEMBLY_MODULE is on that sub-woa would never reach 'complete' and would block its parent (D-NEST-08). Pre-existing, not changed here; belongs with the Deferred item above. (3) certRepository's component rollup skips finished_good BOM entries as structural; a finished-good leaf job still appears (job sources are added by component_id) but without its BOM quantity or sort position, and a finished-good component with no job is not flagged as unsourced. Cosmetic until cert packages cover these kits; not changed here. (4) TEST differs from PROD: it has no SK221-2AN, SK220-NS is finished_good (PROD: purchased), and SK4002-6W's SK4-6W2 is manufactured with no children, so the SK4002-6W sub-assembly regression only reproduces on PROD data; on TEST use SK220-2SN / SK220-1S for the leaf case and e.g. SK2500-2SW (SK26C2W2) for the sub-assembly case.


### Refresh record — TEST from PROD (2026-09-28)
- **Preflight:** exit 1. A — the known false positive (`report_job_efficiency`, a `report_*` view classified by name, not relkind). Overridden after comparing base-table columns only: PROD 1570, TEST 1570, **0 unique to either side**. B ok (298 columns), C ok, D ok (40 triggers). E — `cert_signatures` (2 distinct users) and `kiosk_sessions` (8) flagged, both already excluded since v3. F — the only definition difference is `kit_stc_documents_document_type_check`, where TEST additionally allows `packing_slip` (TEST-ahead; part of the un-promoted `2026-08-03_kit_packing_slip.sql`). C notes the same two TEST-only functions (`kit_find_lots_by_so`, `kit_record_component_lots`), still un-promoted.
- **Pre-run:** TEST idle (platform connections only; no local Fishbowl bridge process running, though its `.env` targets TEST). Trigger definitions captured to `Docs/test_triggers.sql` (40, none disabled).
- **Exclusions:** unchanged — `profiles`, `kiosk_sessions`, `cert_signatures`. No migrations replayed.
- **Run:** `refresh-test-from-prod.ps1` v3 (with the `SET CONSTRAINTS ALL IMMEDIATE` fix), run by Matt; completed and removed its own temp directory.
- **Profiles:** 11 before, 11 after; `auth.users` 11 both. `Compare-Object` of `test_profiles_baseline.txt` vs `test_profiles_after.txt` returned **no differences** (`role` and `roles[]` intact).
- **Row counts:** TEST equals PROD on all eleven spot-check tables — customer_orders 220, finishing_sends 1237, job_routing_steps 1267, jobs 373, kit_lot_component_lots 16977, kit_lots 1497, material_receiving 206, **material_reconciliation_flags 42**, material_usage 856, stc_requests 72, work_orders 263. `kiosk_sessions` and `cert_signatures` 0 by design (PROD 3600 / 2).
- **Triggers:** 40 user triggers, 0 left disabled. **Sequences:** none with a null `last_value`. **Encoding sweep (D-REFRESH-07):** Clean.
- **Still outstanding:** the §5 UI smoke test by role. Check A's relkind fix (still open from 2026-09-13). Stale `%TEMP%\skynet_refresh_*` directories from 2026-05-21 through 2026-09-13 (seven) remain and can be deleted.

### D-CERT-13 — Additional documents on a Cert Repository component line (2026-09-28)
**What:** New table work_order_component_documents (work_order_id → work_orders ON DELETE CASCADE, part_id → parts, document_type in the component_lot_documents set, file_name, file_path, file_size, mime_type, notes, uploaded_by, uploaded_at; RLS: authenticated read, admin/compliance write; anon no grants, authenticated SELECT/INSERT/UPDATE/DELETE only). Every component panel in the Cert Repository DOCUMENTS section gains "Add Additional Documents" beside its link buttons: document type, optional note, one or more files; S3 key wo-component-docs/<wo>/<part>/. The documents list as "Additional Documents (n)" under the sources, open via the existing signed-URL path, and are deletable by compliance/admin (row first, then S3 best-effort; an upload whose row is refused removes its S3 object). getWorkOrderTraceability attaches them as component.additionalDocs; buildMergeList adds them to cert packages per component as "Additional Document", so drafts pick them up automatically and approved packages stay frozen.
**Why:** Compliance needs to keep order-specific paperwork — customer correspondence, test reports, a supplier CoC for a line with no lot — with the component it concerns, and have it travel into the cert package. Job documents belong to a job and lot documents to a lot, so neither fits paperwork that belongs to this order's line.
**Deliberately not done:** additional documents are supplementary, not a source — they never change sourceCount, documentedSourceCount, docsComplete, the traceability DOCS column or computeCertStatus. A line with no source still reads "no source"; documenting a purchased part is still done by linking a lot. Documents are per work order: the same component on another WO does not see them.
**Files:** Docs/migrations/2026-09-28_work_order_component_documents.sql, src/lib/certRepository.js, src/lib/certPackage.js, src/pages/CertRepository.jsx, Docs/Decisions.md.

### D-SCHED-30 — Production Display drops the first-runs meeting panel; row badges stay (2026-09-29)
**What:** ProductionDisplay.jsx no longer renders the "First runs — production meeting" panel (D-SCHED-27) and no longer runs its two board-wide queries (v_job_first_run for every assigned/in_setup/in_progress job, and the jobs detail lookup for flagged jobs not on an active row) on each dashboard load. The FIRST RUN (part_and_family) and FIRST OF LENGTH (part) badges on the Today's Production rows are unchanged and still come from v_job_first_run, looked up for the active rows only. v_job_first_run itself is unchanged.
**Why:** The shop reads first runs off the row badges; the board-wide list (41 rows on 2026-09-28) duplicated them and pushed Machine Status off the screen. Jobs not yet on an active row are no longer named in advance — their badge appears when they reach a machine's row.
**Numbering:** D-SCHED-28 and D-SCHED-29 are reserved by the queued entry (defined 2026-09-22/23, not built), so this takes the next free number.
**Files:** src/pages/dashboards/ProductionDisplay.jsx, Docs/Decisions.md.

### D-PRODDASH-QUALITY01 — Dashboard Rejected counts partial rejects; quality rows show the producing machine (2026-09-29)
**What:** ProductionDisplay's Rejected tally now also sums compliance_bad_qty on post-mfg batches accepted that day with a Bad Quantity > 0, alongside rejected-outcome batches (compliance_bad_qty ?? verified_count, unchanged). Accepted count and Parts Accepted still use compliance_good_qty; Reworked is unchanged. Rejected and Reworked rows group by the job's machine (jobs.assigned_machine_id) instead of finishing_sends.machine_id.
**Why:** Post-mfg Accept takes Good + Bad, and the bad portion is scrapped — it is how the shop records a partial reject, and by far the most common rejection path (16 batches / 2,018 pcs since 2026-05-22 vs 5 Reject/Rework batches ever). Release A's Rejected query read only outcome 'rejected'/'rework' and treated partial reject as not-yet-built, so every accepted-with-bad batch was invisible; found when J-000226 (SK26SFW5) 138 good / 283 bad on 2026-09-29 didn't appear. finishing_sends.machine_id is overwritten with the finishing tank at Treatment (1,222 of 1,250 completed batches), so the old grouping named a tank, not the producing machine.
**Known limit:** the machine shown is the job's current machine; a job moved after a batch was sent shows where it runs now. Accurate per-batch producer needs the send's original machine preserved at Treatment — separate change if wanted.
**Files:** src/pages/dashboards/ProductionDisplay.jsx, Docs/Decisions.md.

### D-INV-06 — Raw-material traceability cleanup on PROD (2026-09-29)
**What:** One-time data correction applied to PROD by psql on 2026-09-29 (Docs/migrations/2026-09-29_PROD_material_traceability_cleanup.sql: guarded DO block, dry run, commit; the idempotent re-run applied 0 and skipped 8; eight audit_logs rows tagged TRACE-0929). It voided three usage entries staged before Start Production and never run — J-000087 lot 2587 (12 bars), J-000147 lot 2566 (6 bars), J-000223 lot 2634 (2 bars) — by zeroing quantity and inches, clearing lot and receipt, noting the row and auditing its before-image; re-pointed J-000094's Jun 26 staging of lot 2610 (2 bars) to J-000043, the job that ran it (bars_loaded left at 27: trg_enforce_machine_bar_length blocks updating that 144"-on-MZ-4 row); corrected three job_materials material types keyed wrong (J-000096 4140 → 41L40, J-000155 6061-T6 → 7075-T6, RQ-98484131 4140 → 4130); and resolved lot 2634's unknown-lot flag without linking. Lot 2587's 144" line went from −15 to −3.
**Why:** The lot 2587 investigation (48" pieces charged as 144" bars, see D-INV-07) also found entries that moved stock the shop never used, and job records naming the wrong alloy, which inventory and cert packages both read.
**Referred to Quality (Roger Danforth), not changed:** RQ-98484131's approved cert package FLN-100052-CP2 (Jul 30) carries lot 2611's mill cert (PO P3279, from J-000017 on the same WO) and none for lot 2616 (PO P3438), the lot the job ran. J-000087's part SK12339738-1 is 8620 Steel in the part master but the job ran 41L40 lot 2548. No other affected job had a cert package.
**Left as found:** null-lot usage rows; 61 unlinked usage rows from before the opening physical count (a cert gap on the earliest jobs; see D-INV-07, deferred); the Nylon naming duplicate (6/6 Nylon vs Nylon 66 (PA66)); receipt bar lengths.
**Files:** Docs/migrations/2026-09-29_PROD_material_traceability_cleanup.sql, Docs/Decisions.md.

### D-INV-07 — Length-aware inventory charging (2026-09-29)
**What:** material_usage.charge_bars records what a usage row consumes of its receipt, in that receipt's own bar length: a 48" piece cut from a 144" bar charges 1/3 (a piece within an inch of an even division snaps to it, so a keyed 47.75 is also 1/3; a full-length pull is 1; an unknown length is 1:1). material_availability now subtracts charge_bars (available_bars = received − Σcharge + approved adjustments), derives available_inches from it so bars and inches agree, and appends charged_bars; its other 17 columns, grants and security_invoker are unchanged. A BEFORE trigger fills charge_bars for any writer that does not supply it and rescales it when quantity_used is corrected. Both kiosks now charge through one RPC, record_material_load(job, bars, used_by, notes): it reads the job's saved material record (lot, material, size, bar length) rather than the form, charges receipts of the loaded length first and then longer bars cut to it (shortest first), oldest receipt first with id as the tie-break, treats count-created receipts as stock, never draws more than a length's net shelf balance (an old negative receipt nets against its siblings), splits a load across receipts when one runs out, and lands any shortfall on the newest receipt of the loaded length with an inventory_warning. Removing a material entry or cancelling setup before Start Production now voids the job's usage (trg_void_usage_on_jm_delete), the D-INV-06 way, and resolves unknown-lot flags those entries alone raised. The Reconciliation link (link_unknown_lot_usage) links only live entries whose job ran the receipt's material and size, never usage from before an opening-load receipt, charges them by length, and leaves the flag open when mismatched entries remain (the Armory banner says how many). raise_material_reconciliation_flags and the link's negative check judge the shelf bucket (lot + material + size + bar length), not one receipt. correct_job_material_lot prefers the job's bar length, is availability-aware, recomputes the charge and never touches voided rows. report_inventory_movement reports Used at the charge. Both kiosks require a bar length and a lot on every bar load, and reject a new length under 12" as feet typed for inches. Armory Inventory: one line per rack/material/size/lot with 12 ft (whole bars) and 4 ft (pieces, including pieces already cut from bars) columns, Total (ft), and Est. Value at the lot's weighted-average cost (weighted by received quantity, per inch) × net on hand, with a No price marker; every line expands to show Rec'd − Used ± Adj = On hand at each length, then its receipts. By Size, the summary strip and min-stock rules (12 ft bar-equivalents) follow the same figures. Cycle count: the system figures are the shelf's (12 ft = whole bars; 4 ft includes cut pieces); a lot whose count differs posts both lengths against exact balances (a blank length keeps its displayed figure; a short length must be counted, and submit is blocked until it is); the count sheet prints the same figures. The machine kiosk's availability banner and over-inventory warning read the whole lot; before, they read whichever receipt came first.
**Why:** The Mazaks run 48" pieces cut from 144" bars, and every piece was charged as a whole bar: lot 2587's 26 post-count pieces were charged as 26 bars, and about 754 bars were overstated lifetime across the bar racks. Charging is forward-only: history keeps its bar basis (charge = quantity_used) because every approved count was measured against it, and re-charging it would add the counts' corrections a second time. The full physical count that follows (4 ft and 12 ft separately) trues up what history got wrong.
**Supersedes:** D-INV-03's bar length in the grouping key and its per-receipt negative icon (a line is now negative when a length on its shelf is short); D-INV-01's rule that zero-quantity receipts are never charged; D-INV-02's tie between the summary strip and the RM Forecast ON HAND.
**Assumed / deferred:** cut stock reads as 48" pieces (the fraction of a 12 ft balance; a 72" Ganesh cut reads as a piece plus an offcut in inches). forecast_rm_bars still sums available_bars across lengths, so a 48" piece counts as a bar there, to be aligned with bar-equivalents. Linking the 61 pre-count unlinked usage rows to their receipts at charge 0, which would close the cert gap on the earliest jobs, waits on Quality. material_availability's anon grants are unchanged (13.2 sweep).
**Files:** Docs/migrations/2026-09-29_D-INV-07_length_aware_charging.sql, src/lib/materialLengths.js, src/lib/materialLengths.test.mjs, src/pages/Armory.jsx, src/pages/Kiosk.jsx, src/pages/MaterialKiosk.jsx, Docs/Decisions.md.

### D-INV-08 — One lot number, one vendor: correction and guard (2026-09-29)
**What:** Two receipts were entered under the wrong vendor, and nothing stopped a lot number from spanning vendors. Lot 2592, PO P3961 (644 × 144", received 2026-09-21) was entered as Alro; its packing list (SSP-107838) and cert (CC0000124964-00) are Tri Star, heat 572882, the same heat as PO P3660. Lot 2376's two opening-load receipts (PO SK2021082, 11 × 144" and 4 × 48", 2026-06-11) were entered as Alro; the cert on both is EMJ (invoice T943445, heat 10081093). The migration sets those three receipts to Tri Star and EMJ, re-points them and their usage rows at the matching vendor's catalog row, and writes each before-image to audit_logs (material_receipt_corrected, tag LOTVENDOR-0929); balances do not move. It then adds trg_material_receiving_lot_guard (BEFORE INSERT or UPDATE of lot, vendor, material, size, category or catalog row), which refuses a receipt whose lot number — ignoring case and spaces — is already on file under a different vendor (ignoring case, spaces and punctuation), category, material, size or dash, or blank type; and refuses a receipt whose vendor differs from the vendor of the catalog row it points at. Bars and blanks follow the same rule: one lot number, one vendor, one material, one size or dash. The message names the lot, the vendor, material, size and PO already on file, and what this receipt says.
**Why:** A lot number is how a bar traces to its cert. Lot 2592 showed "2 vendors" on the inventory line, and FIFO charged every job that pulled it after Sep 21 to a Tri Star receipt, so a real second vendor under one lot would have put the wrong cert in front of those jobs. The Receiving form's vendor dropdown also filters the material list, so a wrong vendor pick carries through to the catalog row.
**Allowed on purpose:** the same vendor on a new PO under an existing lot, since Skybolt bar lots follow the heat and one heat arrives on several POs (lot 2592: P3660 and P3961, heat 572882). Count-discovery receipts copy their source and pass. Rack moves and other edits to unguarded fields don't fire the guard.
**Blanks:** a pallet of mixed dash numbers used to be labeled as one lot; that practice is discontinued. The 11 lots it left on PROD (47269, 47580, 47938, 48096, 48371, 49999, 50045, 50346, 50509, 50510, 51215) stay as history. An edit to one of their rows is refused only for a dash or material conflict the edit itself creates, so those rows can still be moved, noted, corrected or renumbered; vendor and category conflicts are never grandfathered. A new receipt on one of those lots is refused: new material gets its own lot number.
**For Matt / Quality:** lot 2376's Aug 24 EMJ receipt (95 × 144") carries the 2021 PO and cert, whose shipment was 148 lb, about 92 bars of 3/8" 7075 at 12 ft; with the 15 bars from the opening load, SkyNet shows 110 received against that one delivery. Blank lot 50346's dash 7 receipt (5,000 pcs, 2026-09-16 09:30) was saved from the Armory under Matt's login but not by Matt; under review, not changed. Blank lot 48096's dash 9 receipt (7,950 pcs, 2026-09-29) was keyed as 2700 Steel and corrected to 2700 Stainless on PROD the same day (2026-09-29_PROD_blank_lot_48096_material_fix.sql, audit tag BLANK-48096-0929); its cost, keyed as a $0.11 total, was corrected to $0.11 per piece ($874.50) the same day (2026-09-29_PROD_blank_lot_48096_cost_fix.sql, audit tag BLANK-48096-COST-0929).
**Files:** Docs/migrations/2026-09-29_D-INV-08_lot_vendor_guard.sql, Docs/migrations/2026-09-29_PROD_blank_lot_48096_material_fix.sql, Docs/migrations/2026-09-29_PROD_blank_lot_48096_cost_fix.sql, Docs/Decisions.md.

### D-FB-42 — Components Needed is a structured pick from the BOM; Purchase names the components (2026-09-30)
**What:** New table `customer_order_line_components` (one row per CO line × component; SELECT authenticated, writes only through
RPCs). The Create CO modal replaces the free-text field with `ComponentPicker` (`src/components/orderqueue/ComponentPicker.jsx`):
the choices are the job leaves of `explode_bom` — manufactured parts and childless finished goods, exactly the nodes Create WO turns
into jobs (D-NEST-13, `isJobLeafNode`) — purchased leaves muted, sub-assemblies grouping their children, Fishbowl Avail per component.
Nothing is pre-checked; the RPC refuses a new CO line without at least one component, and every component must be the part itself
or a node of its BOM (`_co_line_component_ok`). A part with no BOM offers itself, pre-selected and locked ("machined part — this is
what production makes"). The free-text `components_needed` survives as an optional note. Open lines on BOM-less parts were backfilled
with themselves. The same picker in `purchase` mode backs `PurchaseComponentsModal`: when Purchase is chosen for a line whose part
is an assembly or finished good, the order processor picks which BOM node(s) are being bought (any node — a sub-assembly can be bought
complete); `fb_set_disposition` v2 stores them in `fb_line_purchase_components` and refuses a purchase on a BOM part with no list; any
other disposition clears the list. The old 3-argument `fb_set_disposition` was dropped (D-FB-27 precedent). Demand, Orders and the
Create WO pickup show the component list as chips beside the note. `co_line_set_components()` exists for the Edit CO modal (Batch C).
**Why:** "Need cups and studs" / "Manu." told production nothing it could act on, and the Order Queue could not show which components
an order was waiting on (Matt, 2026-09-30, annotated screenshots). Forcing the pick at the moment the order processor knows the answer
is cheaper than reconstructing it later.
**Files:** Docs/migrations/2026-09-30_D-FB-42_co_line_components_releases.sql (TEST applied by Claude 2026-09-30; PROD by Matt),
src/components/orderqueue/ComponentPicker.jsx (new), src/components/orderqueue/PurchaseComponentsModal.jsx (new),
src/components/orderqueue/ConvertToCOModal.jsx (rewritten), src/pages/OrderQueue.jsx, src/lib/fishbowl.js, src/lib/customerOrders.js,
src/pages/CustomerOrders.jsx, src/components/CreateWorkOrderModal.jsx.

### D-FB-43 — One CO line per Fishbowl line (supersedes D-FB-26 / D-FB-27) (2026-09-30)
**What:** `fb_convert_to_co` v4 no longer groups by part and never adds to an existing CO line: every selected Fishbowl line becomes
its own CO line with its own quantity (remaining), due date and `fb_qty_*`, in Fishbowl line order; `p_components` is keyed by part and
applied to every line of that part. `groupLinesByPart` is replaced by `groupLinesForConversion` (grouped by part only so the picker is
answered once per part). Data correction: CO-6256-19146 line 1 (SK-OS, 20,630 pcs, due 3/26/27 — five Fishbowl release lines merged by
D-FB-26) split into lines 1 / 10 / 11 / 12 / 13 = 3,205 @ 3/26/27, 3,025 @ 6/30/27, 10,620 @ 12/31/27, 1,340 @ 6/30/27, 2,440 @ 12/31/27
(guarded one-shot, audit tag SKOS-RELEASE-0930; TEST 2026-09-30, PROD by Matt). Four other open lines still carry D-FB-26 merges
(CO-2311-19121 #1, CO-6256-19146 #4/#6/#8); each is fully allocated to a pending WO and stays as is by Matt's call.
**Why:** A customer's release schedule was invisible in SkyNet — Demand showed 20,630 SK-OS due 3/26/27 and the 6/30/27 and 12/31/27
releases were gone, so the first run would have been sized for the whole year. D-FB-26's kit-combination benefit moves to Create WO,
where the scheduler can still allocate several CO lines of the same part to one run. Side effect fixed: D-FB-14's due-date propagation
was last-writer-wins across the merged Fishbowl lines.
**Files:** same migration as D-FB-42; Docs/migrations/2026-09-30_CO-6256-19146_SK-OS_release_split.sql; src/lib/fishbowl.js,
src/components/orderqueue/ConvertToCOModal.jsx.

### D-FB-44 — Order Queue line dropdown and Prod Due column (2026-09-30)
**What:** Every CO-linked line (and every purchased line with a purchase list) gets a chevron in its # cell that opens
`LineDetailPanel` (`src/components/orderqueue/LineDetailPanel.jsx`): the CO line's target / FB due / Prod Due, the work orders its
demand is allocated to, and one row per component — the requested ones (D-FB-42) plus any the WO makes that nobody asked for ("on WO
only") — with state chip, jobs (J-number, status, machine, qty) and "Ready by" (latest scheduled end, `+` when a job is unscheduled).
New view `v_co_line_component_status` supplies the rows; `getLineDetail` reads it with `v_co_line_dates` and the allocations in three
chunked selects when an SO expands. New "Prod Due" column after Due: scheduled finish from `v_co_line_dates` (the latest scheduled job
end on the allocated WOs = the last component off the machine), red past the target, `+` when part of the work is unscheduled;
"unsched." when a WO exists but nothing is scheduled; the SkyNet target muted and tagged T when nothing is scheduled at all.
`prodDueForLine` in `lib/fishbowl.js` is the one definition. The legend and the panel both say assembly, plating and finishing are not
included. Read-only, so Customer Service sees it. Both views now follow a merged job to its host for the scheduled end.
**Why:** Customer Service could not answer "when will my parts be done" from the queue, and nobody could see which components an
assembly was waiting on without opening the WO (Matt, 2026-09-30). The line's date is the latest component's date by definition.
**Files:** src/components/orderqueue/LineDetailPanel.jsx (new), src/components/orderqueue/SOCard.jsx, src/pages/OrderQueue.jsx,
src/lib/fishbowl.js; view in the D-FB-42 migration.

### D-CODATE-04 — Target date is the later of the 45-business-day rule and a real Fishbowl due date (2026-09-30)
**What:** `v_co_line_dates` v3: `target_date = GREATEST(add_business_days(entered_on, 45), fb_due_date)` where `fb_due_date` counts
only when Fishbowl holds a real date (`fb_due_is_default = false`; a manual CO's own `due_date` counts as real). `v_wo_dates`, the Job
Pool, ScheduleJobModal, the Command modal and the Demand / Orders tabs inherit it; tooltips now read "later of entered + 45 business
days and the Fishbowl due date". The D-CODATE-01 amber cue (FB due earlier than target) is unchanged; when FB due is later, target now
equals it. Nothing stored, nothing in the bridge.
**Why:** A release due 12/31/27 carried a Nov-2026 target and would have sorted as urgent in the Job Pool for a year (D-FB-43). The
customer's later date is the commitment. On TEST 26 open lines moved to a later target; PROD will move similarly — April should expect
Job Pool target dates to shift later for orders with far-out Fishbowl dates.
**Files:** D-FB-42 migration; src/pages/CustomerOrders.jsx, src/components/ScheduleJobModal.jsx, src/pages/Schedule.jsx (tooltip text).

**Amendment (2026-09-30, D-FB-42a):** From CC's Batch A review. The exploded-BOM cache (`loadBom` / `clearBomCache`) moved from
`ComponentPicker.jsx` to `src/lib/nestedAssembly.js` — the picker file now exports only its component, clearing two
`react-refresh/only-export-components` errors. The picker's Fishbowl figure reads "avail / needed" and takes the D-FB-39 tone against
unit qty × the pieces being converted (Create CO: the part's total across its lines; Purchase: the line's remaining), so it is green
when stock covers the need instead of always amber. A Purchase save failure renders inside `PurchaseComponentsModal` (the page banner
sits behind its overlay); a failed line-detail read marks the CO lines with the error so Prod Due shows "—" with the reason and the
dropdown reports it, instead of "…" / "Loading…" indefinitely.

### D-FB-45 — CO line number = Fishbowl line number, kept in step with Fishbowl (2026-09-30)
**What:** For every customer-order line linked to a live Fishbowl line, `customer_order_lines.line_number` is that Fishbowl line's number
(the lowest, for the D-FB-26 merges still in place). One rule, one function: `_co_sync_line_numbers(co_id)` computes the wanted numbers,
steps the moving lines onto temporary negative numbers so swaps and shifts never trip UNIQUE (customer_order_id, line_number), moves any
hand-keyed or orphaned line that sits on a wanted number to the next number above everything on the CO, then sets the Fishbowl numbers,
and writes one `co_line_renumbered` audit row per CO with every from → to. `fb_convert_to_co` v5 calls it after inserting, so a new CO
line lands on its Fishbowl number (the modal shows "→ CO line #n" per release; the success message counts any other line it moved).
`fb_ingest_delta` calls it for every linked SO it ingests, inside its own exception block — a failure is logged as
`co_line_renumber_failed` and never stalls the bridge. The patch to ingest was applied in place (guarded by the function's 2026-09-30 md5,
identical on TEST and PROD, and a unique anchor) rather than re-typed. `co_sync_all_line_numbers(p_dry_run)` is the one-shot and can be
re-run any time. The Order Queue labels kit children with their own Fishbowl line numbers (was 1a, 1b … — D-FB-29 display only), so the
queue and the CO agree there too. Every screen that reads `line_number` needed no change.
**Why:** Matt, 2026-09-30: "the line numbers should come from the Fishbowl line number and should be the same all the way through SkyNet."
Under D-FB-26 they could not (several Fishbowl lines per CO line); D-FB-43 made it possible. Fishbowl renumbers lines when one above is
deleted — PROD showed three shifts (SO 15548: Freight moved up to line 9 on 9/9 when line 9 was removed) — so copying the number once
would drift; following it on every sync does not.
**Known limits:** the D-FB-26 merges left in place (4 on TEST, 6 on PROD — each fully allocated to a pending WO) carry the lower of their
Fishbowl numbers; the other Fishbowl line points at the same CO line. A line added by hand in Edit CO to a Fishbowl-linked CO takes the next
free number and is moved if Fishbowl later uses that number. Travelers printed before the sweep show the old CO line numbers (CO number and
part are unchanged); they are not flagged for reprint.
**Files:** Docs/migrations/2026-09-30_D-FB-45_co_line_numbers_follow_fishbowl.sql (TEST applied and swept by Claude 2026-09-30: 45 COs,
78 lines followed, 5 hand-keyed lines bumped; PROD by Matt), src/lib/fishbowl.js, src/components/orderqueue/SOCard.jsx,
src/components/orderqueue/ConvertToCOModal.jsx, src/pages/OrderQueue.jsx.

### D-FB-46 — Combined CO lines with no work order are split, one CO line per Fishbowl line (2026-09-30)
**What:** `co_split_combined_lines(p_dry_run DEFAULT true)` (admin; SQL Editor passthrough) finds every CO line still linked to more than
one live Fishbowl line — the D-FB-26 combinations — and splits the ones that are free to split: open, no active allocation, nothing
fulfilled, every linked Fishbowl line open with something left, and the CO quantity equal to what those lines have left. The existing CO
line keeps the lowest Fishbowl line (its quantity, due date and fb_qty_*); every other Fishbowl line gets a new CO line with its own
quantity and due date, the same priority, note and Components Needed rows; the Fishbowl lines are relinked; then `_co_sync_line_numbers`
(D-FB-45) puts every line on the CO on its Fishbowl number. Anything else is reported with its reason and not touched — "on a work order
(WO-…) - left combined", a quantity mismatch or a shipped line ("split by hand"). One audit row per split (`co_line_release_split`, tag
D-FB-46). Dry run performs the splits, reports the final CO line numbers, and rolls itself back.
PROD on 2026-09-30: splits CO-6256-19146 #1 SK-OS (20,630 → 3,205 / 3,025 / 10,620 / 1,340 / 2,440 on FB lines 2, 3, 4, 26, 27) and
CO-687-19325 #1 SK2600-3W (100 → 50 / 50 on FB lines 2 and 3); leaves CO-2311-19121 #1 SK215-4D (WO-2609-0027) and CO-6256-19146 #4
SK4002-12S (WO-2609-0048), #6 SK4002-7 (WO-2609-0055), #8 SK4002-6W (WO-2609-0053) combined — 4 on PROD, not the 6 D-FB-45 counted before
this ran. TEST: nothing to split (SK-OS was split there by hand; SO 19325 is not in TEST's copy); the same four are reported.
It supersedes 2026-09-30_CO-6256-19146_SK-OS_release_split.sql for PROD — that file is NOT run on PROD; it stays in Docs/migrations as the
record of what ran on TEST (D-FB-43). Going forward nothing new combines (D-FB-43), so this is a one-time cleanup that is safe to re-run.
**Why:** Matt: fix every combined line that has no work order yet, like SK-OS, so each Fishbowl release is its own line in Demand and can be
put on its own run. Lines already on a work order keep their allocation untouched.
**Files:** Docs/migrations/2026-09-30_D-FB-46_split_combined_lines_without_wo.sql (TEST function installed by Claude 2026-09-30; PROD by
Matt), Docs/Decisions.md.

### D-FB-48 — Fishbowl exceptions are resolved in the Order Queue; a product change is an exception (2026-09-30)
**What:** The Exceptions tab offers the resolution next to Acknowledge, and resolving acknowledges in the same step
(`fb_resolve_exception`, order_processor / admin). **Apply Fishbowl qty** — for a quantity cut that ingest held back (D-FB-14): refused,
naming the WO and the figure to cut to, until the allocation has been reduced in Edit WO; then the CO line takes the Fishbowl quantity and
its status is recalculated. **Cancel CO line(s)** — for a removed or voided line, a voided / cancelled / expired / deleted SO, or a product
change: the open CO line(s) are cancelled through `co_cancel_line` with a reason built from the event ("Fishbowl line removed (SO 19276
line 4)"); on a product change the live Fishbowl line goes back to the Queue resolved to its new part, to be converted again. A CO line that
still carries other Fishbowl lines (a pre-D-FB-43 combination on a WO) is refused and handled by hand. `co_cancel_line` is the one cancel:
the four writes Customer Orders made from the browser (line cancelled first, allocations read, released, WOs flagged
has_cancelled_allocation) in the same order, then the WOs' due dates re-derived (D-DATE-04), audited `co_line_cancelled`; Customer Orders'
own Cancel line / Cancel CO now call it. Ingest raises `requires_ack` for a product change on a linked open CO line (previously an event
only; 1 on PROD in 5 weeks, on an already-cancelled line). The Order Queue line dropdown shows "+N pcs not on a WO yet" when a CO line
carries more than its WOs are making — how a Fishbowl quantity increase (applied to the CO line, never to a WO) becomes visible. The
line-detail and purchase-list reads settle independently (`Promise.allSettled`; CC, Batch A2).
**Why:** Matt: nobody changes customer orders directly in SkyNet; the Order Queue and Fishbowl drive everything. Resolving an exception
still required Customer Orders, and a part swap on a linked line would have gone unnoticed. SkyNet still never resizes or re-plans a WO on
its own — jobs may be scheduled, running, or have material pulled — so the WO side stays a person's call in Edit WO; the CO side follows
Fishbowl. PROD, 5 weeks to 2026-09-30: 66 lines added to SOs that already had a CO (normal Queue work), 84 due-date changes, 1 quantity cut,
2 removals / voids.
**Numbering:** D-FB-47 was issued to the Batch C Edit CO component picker, which Matt retired before it merged (Customer Orders is being
phased out, so components are not edited there); its TEST-only gate change is undone by this migration.
**Files:** Docs/migrations/2026-09-30_D-FB-48_exceptions_resolve_and_wo_due_follow.sql (TEST applied by Claude 2026-09-30; PROD by Matt
before the push), Docs/migrations/2026-09-30_TEST_ONLY_D-FB-48_seed_exceptions.sql (TEST only), src/lib/fishbowl.js,
src/lib/customerOrders.js, src/components/orderqueue/ExceptionsTab.jsx, src/components/orderqueue/LineDetailPanel.jsx,
src/pages/OrderQueue.jsx, src/pages/CustomerOrders.jsx.

### D-DATE-04 — work_orders.due_date follows its CO lines, automatically (2026-09-30)
**What:** Trigger `trg_co_line_due_resync` (AFTER UPDATE OF due_date on customer_order_lines, only when the value changes) runs
`_wo_resync_due_date` for every WO the line is actively allocated to — the SQL twin of `resyncWODueDates` (D-DATE-01 / 02): the earliest
real due date across the WO's active allocations, skipped for stock-only WOs (no allocations), complete or cancelled WOs, and dates before
2000-01-01 (D-CODATE-02b typos). Both twins gained the last two rules this round. So a Fishbowl date change (ingest updates the CO line,
D-FB-14), a D-FB-46 split, or an admin edit all reach the WO's own due date — which Schedule sort / overdue, kiosks, dashboards and the
traveler still read — not only the Target / FB Due views. The trigger never fails the statement that fired it (errors →
`wo_due_date_resync_failed`); each move is audited `wo_due_date_followed_co`. `wo_resync_all_due_dates(p_dry_run)` is the one-shot: TEST
moved 19 WOs; PROD had 35 of 101 open WOs stale.
**Why:** The CO → WO sync was one-way from the browser only (Edit CO / Edit WO), so Fishbowl date changes — 84 in five weeks — never reached
the WO. Once nobody edits customer orders by hand, nothing would have.
**Files:** the D-FB-48 migration; src/lib/woDueDate.js.

### D-FB-49 — Customer Orders is phased out; orders come from Fishbowl through the Order Queue (2026-09-30)
**What:** On Customer Orders, New Customer Order, Edit, Cancel CO, Cancel line and Mark complete are admin-only (`canEdit =
hasRole(admin)`; CAN_EDIT_ROLES removed), and the Orders tab carries a banner: change the order in Fishbowl; anything SkyNet cannot
apply is resolved on the Order Queue's Exceptions tab. Demand (Create WO), Stock Requests, My Orders and manual fulfillment adjustment
(its own narrower grant, D-COFUL-01) are unchanged. The admin escape hatch is temporary: remove Create / Edit Customer Order after
2026-10-31 unless the audit log shows a reason to keep them.
**Why:** Matt: every order is driven by the Fishbowl link and the Order Queue; nobody should create or change customer orders directly in
SkyNet. PROD: no manual CO in the five weeks to 2026-09-30.
**Files:** src/pages/CustomerOrders.jsx.

### D-PRICE-53 — Fishbowl pricing link: PROD rollout record (2026-09-25 → 2026-09-28)

**Applied.** Migration `2026-09-25_D-PRICE-53_fb_pricing_link_schema.sql` on PROD 2026-09-25 (psql), then three
patches, all folded back into that file: `2026-09-25_D-PRICE-53_product_pricing_import_fix.sql`,
`2026-09-25_D-PRICE-53_rules_live_groups_fix.sql`, `2026-09-28_D-PRICE-53_three_decimal_list_prices.sql`.
Book corrections before the first push (Matt): the 19 SK4002-xHS rows and SK-P3-1125 aligned UP to Fishbowl in Rev 81
(Rev 82 = new Rev 81 × 1.15); the 11 SK2018 tooling rows lost their guide asterisk and their Resale duplicates, so they
take the Oct 1 uplift. Bridge 1.7.0 on skyserver 2026-09-25 by the zip routine, pushes off first, then `FB_PUSH_ENABLED=true`.

**Found and fixed during the rollout.**
- Prices go through Fishbowl's **Product Pricing** import (`Product`, `Price`). The **Product** import creates and edits
  whole products and wants PartNumber first; PROD command #1 was rejected on line 1 and created nothing.
- The **Customer Group Relations** import creates a group that does not exist. Rules are generated only for groups that
  exist in Fishbowl (seen in the customer mirror): Column 100/300/500 have no members, so no column rules until someone
  holds that tier (groups push, then rules push).
- Every rules push switches off SkyNet's own `SN` rules the book no longer has (closed exceptions, kits gone, bands
  renamed by a new book); `retire_legacy` also switches off every other active rule.
- API calls run under the `authenticated` 8 s statement timeout: kit rule generation rewritten (Rev 82: 10 s → 1.2 s,
  byte-identical output), the sync status reads `pricing_item_prices` once.
- `fb_push_auto` never makes the first push of a kind; dry runs, asked for or forced by the bridge, never count as a push.
- Pushed prices join Fishbowl products on the unique product NUMBER (`SK-N114-2S` and `SK-N114 -2S` share a key).

**PROD pushes.** #2 smoke (ZG2600-21B $0 → $30.61) · #3 Rev 81 prices (499) · #4 tree (56 categories + 3,121) ·
#5 groups (109; created SkyNet Tier 1/2/3 and Premier) · #6 SkyNet rules (286) · #7 legacy rules off (150) ·
#8 each rules (38) · #9/#10 three-decimal prices (1 + 2,632). `pricing_fb_sync_status().in_sync = true` at
2026-09-28 20:42 UTC: 3,137/3,137 prices, 324/324 rules, tree and 109 groups matching.

**Fishbowl behaviour, verified with Estimates S19302–S19304 (deleted).** A Customer Group rule beats an All-customer
quantity break; a rule on a tree node applies to products filed in its child node (Premier items get the breaks);
Fixed-price rules on a product price a set; a Customer × Product exception applies; "Round to nearest 0.01" rounds a
half cent up (1.705 → 1.71).

**Operations.** `nssm restart` can return `SERVICE_STOP_PENDING` and never start the service: stop, check status, start.
Bridge logs are named by UTC date. Oct 1 at 02:10: `fb_push_auto` queues the Rev 82 prices (~3,438) and rules (~2,956,
mostly the ~300 kits; obsolete SN rules switched off). Bridge 1.7.1 makes `Product-Pricing` the built-in default
(skyserver's `.env` already sets it, so deploying 1.7.1 changes nothing and can wait for the next bridge change).

### D-PRICE-54 — Fishbowl list prices carry the book's three decimals (Matt, 2026-09-28)

**Context.** Fishbowl applies a rule's percentage to its own list price. 2,630 book list prices have three decimals;
with 2-decimal list prices in Fishbowl, 3,019 of 18,264 discounted prices came out one cent from the book.

**Decision.** Items Fishbowl prices through the SkyNet percentage rules (catalog section, priced, a rule and a ladder
with columns) get the book's list price to the last decimal; Fishbowl's Product Pricing import accepts up to four.
A new `SN <rule> <ladder> EA` rule per node (Percent 100 %, Round to nearest 0.01, quantity 1 to the first break − 1;
every quantity on a ladder without breaks) keeps quantity-1 lines in whole cents. Sets, kits and items without
percentage rules keep a 2-decimal Each. The sync status compares list prices at 4 dp.

**Verified** with one product first (82-11-080-20 at 1.705: $1.71 × 1, $1.53 × 300, $1.02 Tier 3), then pushed.
**Knock-on:** Fishbowl's product screen and exports show 3-decimal list prices on those items; 1,786 items' discounted
prices moved by a cent to match the price guide.

### D-PRICE-55 — Pricing Portal: Fishbowl Sync tab (D-PRICE-53 Batch B)

**Decision.** A **Fishbowl Sync** tab in the Pricing Portal (after Price Books) shows the D-PRICE-53 confirmation and
lets admins push.
- Everyone with portal access (admin, customer_service, president, viewer) sees: whether Fishbowl matches the book in
  effect (or a preview of the next scheduled book); one row each for prices, pricing rules, product tree and customer
  groups (matching, differences, last push, last read from Fishbowl); the difference lists from the four drift views
  (first 500 rows, part numbers on every row); the last 20 pushes with Fishbowl's reply; the bridge heartbeat (the
  Order Queue's SyncStatusBanner).
- Admin only (`canEditPricing`, the same set `fb_push_enqueue` / `fb_push_cancel` enforce): Push buttons sized from the
  status counts, a dry-run switch, "include resale" for prices and "also switch off non-SkyNet rules" for rules, a
  confirmation that names what goes out, and Cancel on a command still queued. Pushes pass the portal's local date,
  not the database's UTC date (which turns over at 8 pm Eastern). The page polls every 20 s while a push is queued or
  running. Pushing is hidden while previewing a future book: `fb_push_auto` sends it at 02:10 on its first day.
- Price Books' "Fishbowl Products CSV" becomes **"Fishbowl Product Pricing CSV"**, built from
  `pricing_fb_expected_products(book, false)`: the rows a full prices push would send, under Fishbowl's own product
  numbers (the book can spell a product differently, e.g. `Cloc2000Kit` / `CLoc 2000 Kit`, and 87 book items have no
  Fishbowl product), header `Product,Price`, the book's three decimals for rule-priced items (D-PRICE-54), no resale
  rows (the resale-kind Kit Hardware section included, as in the push). It is the manual fallback when the bridge is
  down: Fishbowl Data › Import › Product Pricing. The client-side `productsCsv` (D-PRICE-22/48) is removed.
- The push confirmation does not close on a backdrop click (D-UI-MODAL01).

**No SQL.** Uses `pricing_fb_sync_status`, `fb_push_enqueue`, `fb_push_cancel`, `fb_push_commands` and the four
`v_fb_*_drift` views as D-PRICE-53 left them. `fb_push_commands.payload` is never selected (up to ~1 MB per command).

### D-PRICE-56 — A superseded book still prices its own dates; books roll on the Eastern date

**Context.** At 8:27 pm Eastern on 2026-09-30 the portal's book roll (`pricing_roll_books`, run on every portal load)
used the database date — UTC, already Oct 1 — and made Rev 82 active and Rev 81 superseded. `pricing_book_for_date`
and the portal's `bookContext` only counted scheduled and active books, so the portal's local date (2026-09-30) had no
book: the Catalog spun forever and any price asked for that date came back empty, until local midnight.

**Decision.** (1) The book in effect on a date is the latest published book (scheduled, active or superseded) that took
effect on or before it — in `pricing_book_for_date` (SQL) and `bookContext` (`src/lib/pricing.js`). (2)
`pricing_roll_books` rolls on the Eastern business date (`now() AT TIME ZONE 'America/New_York'`), so a book changes
over at local midnight. (3) With no book in effect the Catalog says so instead of showing a spinner.
SQL: `Docs/migrations/2026-09-30_D-PRICE-56_superseded_books_price_their_dates.sql`, applied TEST and PROD 2026-09-30.
Server-side defaults (`CURRENT_DATE`) stay UTC; the portal passes its local date.

### D-FB-50 — "Covered by existing CO" is retired (2026-10-01)
**What:** The Order Queue's bulk bar no longer offers "Covered by existing CO" (removed from MANUAL_DISPOSITIONS), and fb_set_disposition
refuses 'covered' with a message pointing at Create CO. The value is not removed from the data model: the CHECK constraint, the queue
view's covered_lines count, the "Covered by CO" badge and the SO header chip stay, because 46 open PROD lines carry it (21 of them
SK2003-42A across 14 SOs; almost all set by order processing Aug 26 – Sep 18). They keep it until someone sends them Back to pending and
converts them; nothing changes them automatically, because only the order processor knows which CO each was meant to be covered by and a
blind conversion could double-count demand already on that CO.
**Why:** Matt: production needs a CO line of its own now that like parts are combined at Create WO (D-FB-43). A covered line is linked to
no CO line, so its quantity was invisible to Demand, Prod Due and the line dropdown.
**How:** patched in place by two single-line anchors (no md5 guard — PROD's copy of fb_set_disposition has CRLF line endings and TEST's LF,
so the fingerprints differ while the code is the same); marker D-FB-50 makes it re-run safe. Not yet in the Specification (v4.8);
queued for the next revision.
**Files:** Docs/migrations/2026-10-01_D-FB-50_retire_covered_disposition.sql (TEST applied by Claude 2026-10-01; PROD by Matt before the
push), src/lib/fishbowl.js, src/pages/OrderQueue.jsx.

### D-PRICE-57 — Price list builder: add a whole catalog section, bought before or not (2026-10-01)
**What:** The Price List builder gains **Add a section** beside *Add a part*: search the sections of the book in effect on the list's as-of date (`matchSections`, as the Catalog search), pick one, optionally narrow by part number, see *N to add · M already on the list · K without a price*, and **Add**. Every part is priced customer-and-list through `pricing_get_price`, the pair `addPart` already uses, 8 at a time with a progress count; a part the RPC cannot price on that date is left out and named, never added at null. Added rows carry the `added` tag and the section name and save, print and record specials exactly as typeahead rows do — `pricing_save_price_list`, the PDF and the XLSX are untouched. New `loadBookSections(bookId)` (one narrow query). The part typeahead now searches the as-of book too (`asOfBook` = `bookContext(books, asOf).current` over the published books — the D-PRICE-56 rule `pricing_book_for_date` applies); until now it searched the book in effect today whatever the as-of date, so a list dated for another revision offered the wrong items — a correction, not a feature.
**Why:** Matt, 2026-10-01: a tier-3 customer asked for pricing on the whole QL8C20-xFH series; the builder pre-fills only parts they have bought and adds the rest one at a time. `pricing_get_price` prices a never-bought part at the customer's tier already (TEST: 3-R SALES, zero history on QL8C20-0FH → $9.34 at tier3, list $20.13), so this is UI only.
**Deviation from the brief:** the brief set `asOfBook` = `nextBook` once `asOf >= nextBook.effective_from`, else `book`. `book` is the book in effect on the portal's date, so a list dated before it took effect — the brief's own VERIFY case, 2026-06-15 — would have offered Rev 82's sections while `pricing_get_price` priced from Rev 81 (TEST: `pricing_book_for_date('2026-06-15')` is Rev 81), which is the disagreement the design exists to prevent. The builder reads `loadBooks()` once on open and takes `bookContext(books, asOf).current`; the brief's formula stays as the fallback until the books arrive or if the read fails, so the common cases (today, or the next book's date) resolve to the same book either way and the section control does not reset when the books land.
**Not done:** `pricing_customer_sheet` has no section mode and its `all` mode prices the book one row at a time (D-PRICE-50) — not used. Changing the as-of date still reloads the sheet and drops added rows (existing behaviour for typeahead adds). No SQL.
**Files:** src/lib/pricing.js, src/components/pricing/PriceListBuilder.jsx.

### D-PRICE-58 — Catalog Export: this section or the entire book, in the book in effect or the next scheduled one (2026-10-01)
**What:** Export… gains **What** (*This section* — the section open in the grid, disabled while a search is showing / *Entire book*) and **Revision** (the book in effect, plus the next scheduled book when one exists; never an earlier book — with nothing scheduled the current revision is the only choice). Defaults follow the grid: the open section, in the book the grid is reading (the Kits tab may already be reading the scheduled book, D-PRICE-52 F). A section export is a **filter on the one whole-book load**, not a separate query, so a kit in the section resolves its components from other sections exactly as the full export does; the scheduled book's meta is read in the dialog with `loadBookMeta`. The column picker stores the keys the rep UNticked, so a change of book whose ladders carry other columns needs no reset. Filename: `catalogFilename(book, iso, section)` adds a 64-char section slug between revision and date; the two-argument call is unchanged.
**Section identity across books is `source_row`, not the name.** Rev 81 → Rev 82: 196/196 sections match by `source_row` with 0 renamed; names are not unique (Rev 82: 180 distinct over 203 — Flush Head Buttons ×4, Skybolt CLoc® Tools ×6); six Rev 82 sections have no `source_row` (the four kit families, Kit Hardware, Customer-Specific Machined Parts). New pure `findSectionInBook(section, sections)` in pricingView.js: same `id`, then `source_row`, then the name only when exactly one section carries it; otherwise null and the dialog says *"…is not a section of Rev N"* and disables Export rather than silently exporting the whole book.
**Why:** Matt, 2026-10-01. No SQL.
**Verified:** `node src/lib/pricingView.test.mjs` (53 assertions, 9 new), `node src/lib/catalogExport.test.mjs` (29 assertions, 6 new), `node src/lib/pricingEngine.test.mjs` unchanged at 47; eslint 0 problems on the pricing module and every touched file (repo 34 errors / 38 warnings, none in a touched file); `npm run build` clean. Read-only on TEST, 2026-10-01: `findSectionInBook` run over the real section lists finds all 197 Rev 81 sections in Rev 82 (196 by `source_row`, 0 renamed, 1 by unique name), and refuses the six Rev 82 sections without a `source_row` against Rev 81 rather than guessing; the Stud Nut #8-32 section (19 items, all priced, `source_row` 3140) and Customer-Specific Machined Parts each match themselves; Rev 82's ladders give the 14 export columns. For D-PRICE-57 on the same data: 3-R SALES (tier3) has 20 sheet rows, none in that section, and `pricing_get_price` prices all 19 at `tier3` with an Each (QL8C20-0FH $9.34 / $20.13, QL8C20-8FH $19.61 / $37.00). The test-skynet walk-through in the CC prompt's VERIFY block has **not** been run yet: it needs this build on test-skynet, which follows Matt's Dev review (D-PROC-01). Not yet in the Specification (v4.8); queued for the next revision.
**Files:** src/lib/pricingView.js, src/lib/catalogExport.js, src/components/pricing/PriceCatalog.jsx, src/lib/pricingView.test.mjs, src/lib/catalogExport.test.mjs.

### D-PRICE-59 — Price List builder froze on an empty sheet (Northeast Aerospace) (2026-10-01)
**What:** The builder's Each (list) lookup was a second effect keyed on `rows` that set `rows` again when it finished, guarded only by "some row already has an Each". Nothing in a row told *looked up, nothing found* from *not yet*, so with an empty sheet — or one where no Each resolved — `setRows(rs => rs.map(…))` produced a new array, the effect re-ran on it, and the tab sat in a render loop (with an RPC call per row per lap in the second case). Northeast Aerospace, tier 3: 5 parts bought, all SK1820-x, in neither Rev 81 nor Rev 82 → `pricing_customer_sheet` returned 0 rows, which is correct, and the modal froze. Fix: the sheet load now prices Each for its rows and sets `rows` **once**; the second effect is gone. The table shows the spinner until Each has landed (it used to paint `…` and fill in), and a blank Each shows `—`. The header line now says *None of the N parts chosen on the customer page is in Rev 82 — add parts below* (or *Pre-filled with M of the N parts…*) instead of claiming a pre-fill it does not have.
**Why:** Matt, 2026-10-01, with screenshot. Latent since C1 (D-PRICE-21); only a customer whose chosen parts are all outside the book reached it.
**Deviation from the brief:** the brief's header compared `rows.length` with the number of parts chosen, but `rows` also counts parts the rep adds or drops afterwards — on Northeast, the walk-through's own typeahead add of SK2600-1 would have turned the header into *Pre-filled with 1 of the 5 parts chosen on the customer page — the rest are not in Rev 82*, and dropping one row from a full pre-fill would have said the rest were not in the book. The sheet load now records `prefilled` (its own row count, set beside `rows`) and the header reads that; the wording is the brief's.
**Verified:** read-only on PROD 2026-10-01 (fb_customer_id 18191, tier3: `v_customer_purchases` 5 rows, SK1820-0 to -4; `pricing_customer_sheet` 0 rows; 0 SK1820 `price_items` in any book) and the same on TEST; on TEST, APOLLO FLIGHT TRAINING bought 3 parts and its sheet returns 2 (CR3243-4-2 is not in Rev 82), the *2 of the 3* case. `useEffect(` 4 → 3 and no remaining effect depends on `rows`; eslint 0 problems on the pricing module; `npm run build` clean. The test-skynet walk-through in the CC prompt's VERIFY block has **not** been run yet: it needs this build on test-skynet, which follows Matt's Dev review (D-PROC-01). No SQL.
**Files:** src/components/pricing/PriceListBuilder.jsx. Applied after D-PRICE-57/58 on the same branch; closes the "rows keep `…`" note in that report.

### D-PRICE-60 — Catalog search lists the sections that house matching parts (2026-10-01)
**What:** Searching the whole book now lists, under *Sections*, the sections whose name matches (D-PRICE-52 A, first, in book order) **and** the sections that house a matching part, by matching count descending, each captioned *N of M items match* (or *name · M items* for a name match that houses nothing). The limit rises from 8 to 20. The parts list stays capped at 200, but the header's part count is now the exact whole-book total and the Parts heading says *showing the first 200 of N* when it is cut. Mechanics: the ilike filter behind `searchItems` moves into a private `itemSearchFilter(term)` shared with new `searchItemSectionCounts(bookId, term)` (one column over the whole book, `fetchAll`, the shape of `loadSectionItemCounts`), so the list and the counts cannot match different things; pure `sectionsForSearch(sections, term, partCounts, limit)` in pricingView.js does the merge; `matchSections` is untouched and still drives the Price List builder's section picker (D-PRICE-57). Sections withdrawn into the Kits tab stay out of the Catalog tab's results, as before.
**Why:** Matt, 2026-10-01, with screenshot: the team searches by part-number stem and expects the sections those parts live in. TEST, Rev 82, `QL`: 3 sections by name (one with 0 items) but 15 sections holding the 188 matching parts — Quad Lead Cad Steel 30, 1828 Series 22, the four Stud Nut series 19 each… The union is 16.
**Deviation from the brief:** `searchItemSectionCounts` orders by `id`. `fetchAll` pages 1,000 rows at a time and Postgres promises no row order between separate unordered queries, so a broad stem (`SK`: 2,997 rows, three pages) could count a row twice or skip one; a fixed order makes the "exact" total exact by construction.
**Verified:** `node src/lib/pricingView.test.mjs` 64 assertions (11 new); catalogExport 29 and pricingEngine 47 unchanged; eslint 0 problems on the pricing module; `npm run build` clean. Read-only on TEST, Rev 82: the shipped `sectionsForSearch`, run over the real section list with the Catalog tab's kit withdrawal applied and the SQL equivalent of `searchItemSectionCounts(Rev 82, 'QL')`, gives *16 sections · 188 parts* — the three name matches in book order (QL4 Plug *name · 0 items*, QL4 External *14 of 14*, QL4 Stud Nutplates *6 of 89*), then Quad Lead 4140 Cad Steel *30 of 30*, 1828 Series *22 of 22*, the four Stud Nut series *19 of 19* … Resale Items *2 of 1,147*. `SK`: 2,997 matching parts, so the Parts heading reads *showing the first 200 of 2,997*; 173 Catalog-tab sections qualify, 145 of them by name (every "Skybolt…" heading), so for a bare `SK` the 20 shown are all name matches. The Dev walk-through has not been run yet (D-PROC-01). No SQL.
**Files:** src/lib/pricing.js, src/lib/pricingView.js, src/components/pricing/PriceCatalog.jsx, src/lib/pricingView.test.mjs. No SQL.

### D-PRICE-61 — Builder section picker finds sections by part number; section searches rank by matching parts (2026-10-01)
**What:** (1) The Price List builder's *Add a section* search (D-PRICE-57) now lists the sections that house matching parts, exactly as the Catalog search does since D-PRICE-60: a debounced `searchItemSectionCounts` over the as-of book feeds `sectionsForSearch`, and each row says *N match* or *name*. (2) `sectionsForSearch` ranks every hit by matching-part count — ties name before parts, then book order — instead of name matches first in a block. A name match that houses no matching part has count 0 and goes last. With counts not yet loaded the name matches stand alone in book order, as before. Signature and shape unchanged, so the Catalog needed only its overflow line reworded (*+N more sections match*). `matchSections` keeps its tests but has no caller left in the app.
**Why:** Matt, 2026-10-01: the builder's picker for `QL` showed the three "QL…" headings only. And CC's D-PRICE-60 finding: a bare `SK` matches 145 "Skybolt…" headings by name, so the 20-row panel was all name matches and the sections holding SK parts never appeared. Ranking by count fixes both screens with one rule: `QL` now leads with Quad Lead 4140 Cad Steel (30) and ends with QL4 Plug Series (name, 0 items).
**Verified:** `node src/lib/pricingView.test.mjs` 67 assertions (3 new; the three D-PRICE-60 order assertions rewritten to the new rule); catalogExport 29 and pricingEngine 47 unchanged; eslint 0 problems on the pricing module; `npm run build` clean. Read-only on TEST, Rev 82, the shipped `sectionsForSearch` over the real sections and counts: Catalog `QL` — *16 sections · 188 parts*, Quad Lead 4140 Cad Steel 30, 1828 Series 22, the four Stud Nut #8-32 series 19 each, 1832 Series 15, QL4 External 14 (name, so it leads the tie) and Stud Nut #10-32 14, QL4 Stud Nutplates 6 … QL4 Plug Series last at 0. Builder `QL` (limit 12) — the same order cut after Quad Lead Caged (3) with *+4 more — keep typing*, so QL4 Plug Series is in the overflow, not on screen. Catalog `SK` — *173 sections · 2,997 parts*, led by Resale Items 139 and the CLoc SK4xxx series at 46–50 each, with no 0-part name-only heading in the top 20. The Dev walk-through has not been run yet (D-PROC-01).
**Files:** src/lib/pricingView.js, src/lib/pricingView.test.mjs, src/components/pricing/PriceListBuilder.jsx, src/components/pricing/PriceCatalog.jsx. No SQL.

### D-FB-51 — Order Queue search matches part numbers (2026-10-01)
**What:** The Queue / All Open search box now matches the part numbers on an SO's open lines — Fishbowl product number, part number and the customer's own part number — beside SO #, customer, PO, CO # and salesperson. New `getQueuePartIndex(fbSoIds)` reads `fb_sales_order_lines` (three text columns, `removed_at is null`, product and kit lines only) for the SOs on screen, 50 SO ids per request and paged within the request so PostgREST's 1,000-row cap cannot silently drop a large SO's lines, and returns one lower-cased string per SO; `loadOrders` builds it after the orders are set, so the list paints first and part matching starts when the index lands. A failed index read is logged and leaves the other search fields working. Placeholder: *SO #, customer, PO, CO #, part #*.
**Why:** Matt, 2026-10-01: the team looks up open orders by what is on them. Sized on PROD, read-only, 2026-10-01: 136 open SOs, 1,845 open lines (1,667 product/kit lines), 362 distinct products, largest open SO 135 lines — a read of a few hundred KB at most.
**Deviation from the brief:** the index reads product and kit lines only (`type_id` 10 / 12 / 80, the set `isSelectableLine` already uses). The mirror also holds shipping lines (type 60) on 111 of TEST's 139 open SOs, with "Freight", "UPS ACCT ON FILE", "FEDEX ACCT ON FILE", "WIRE TRANSFER FEE" in `product_num` — so a customer named "…Freight…" or a bare "ups" would have listed every SO with a freight line — and on PROD 153 of the 154 non-empty `customer_part_num` values on open lines are on those shipping lines. Neither is a part number. The brief's "364 lines carrying a customer part number" counted empty strings: 1,691 open lines hold `''`, and only one open product line on PROD carries customer-part text (a note, not a part), so the customer-part match is wired but has nothing to find today.
**Verified:** eslint 0 problems on both files; `node src/lib/fbInventory.test.mjs` 153 assertions (loads the shipped fishbowl.js); `npm run build` clean. `fb_so_id` is `integer` in `v_fb_order_queue`, `fb_sales_orders` and `fb_sales_order_lines`, so the index keys need no coercion. Largest open SO: 135 lines on TEST (17982) and on PROD — the paging is a guard, not exercised by today's data. `SK2600` matches 39 open SOs on TEST and on PROD; TEST SO 19027 carries 5 product lines, e.g. SK2600-1SW. The Dev walk-through has not been run yet (Matt is holding the commit).
**Not done:** no highlighting of the matching line inside an expanded card; no server-side aggregate on `v_fb_order_queue` (SQL on TEST and PROD to save a small read — not before this ship). No SQL.
**Files:** src/lib/fishbowl.js, src/pages/OrderQueue.jsx.

### D-PRICE-62 — QL8C20-0FH..7FH carried rule M; the series is rule E (2026-10-01)
**What:** In Rev 82 (active) the eight short grips of the Stud Nut - Flat Head series (QL8C20-0FH..7FH) carried rule **M** while QL8C20-8FH..18FH carried **E**. Set all eight to E, in place, on the active book. Rev 81 (superseded) carried the same M and is left as history (it still prices its own dates, D-PRICE-56). Tier prices rise — M tiers .48/.472/.464, E tiers .56/.55/.53; quantity columns identical except 300+ (.79 → .78): QL8C20-0FH tier 3 $9.34 → $10.67. Checked on PROD before the change: no price list line, quote line or open special on these parts since 2026-10-01, so no issued document is contradicted.
**Why:** Matt, 2026-10-01, with screenshot. The M came in with the Rev 81 workbook import.
**Done in place, not by clone.** The Price Books UI calls the active book read-only ("clone it to make changes"); a clone here would mean a Rev 83 label and date for eight rule codes that were wrong on arrival, with every quote and price list from then on carrying the new label. A guarded, re-run-safe data correction with this entry as the audit trail is the lighter and clearer path; the clone path stays the rule for real price changes.
**Fishbowl:** the product tree path is `Product:SkyNet:<rule>:<ladder>`, so the eight products move `M:standard` → `E:standard` and show as *missing* on `v_fb_tree_drift` (TEST: 8 + the 2 pre-existing AC45/AC58) until the next **tree** push from the Fishbowl Sync tab. No price drift (list prices unchanged); the `SN E …` rules already exist. **Open check after the PROD push:** confirm in Fishbowl that the eight products are no longer members of `M:standard` (and the legacy `Rule M:…` path the drift view lists beside it) — whether the tree push removes a product from its previous SkyNet category was not established here, and a product left in both categories would be subject to both rule sets.
**Files:** Docs/migrations/2026-10-01_D-PRICE-62_ql8c20_fh_rule_E.sql — applied TEST by Claude 2026-10-01 (dry run 8 rows; UPDATE 8; verify 0 on M / 19 on E; re-run UPDATE 0). PROD by Matt.

### D-PRICE-63 — "QL4 Stud Nutplates" split into nutplates, Quad Lead tools, Southco (2026-10-01)
**What:** The Rev 82 section *QL4 Stud Nutplates* (89 items) held three families. Split in place: *QL4 Stud Nutplates* keeps QL4-21, QL4-NUT, QL4C-CAGE, QL4-BASE (4); new *Quad Lead Series - Tools* takes QL4C1-TOOL and QL4C2-TOOL (2); new *Southco Fasteners* takes the 82-xx / 85-xx parts (83, of which 12 are `no_price`). The new sections sit directly after the nutplates (sort 194, 195) and every later section moves +2 (205 sections now). Item sort values untouched. `source_row` is null on the new sections (no workbook row), so the Catalog's cross-revision match uses the unique name (D-PRICE-58) and they start with no section picture. No Fishbowl impact — the product tree is keyed by rule and ladder, not section. Rev 81 keeps the merged section as history.
**Why:** Matt, 2026-10-01, with screenshot: the tools and the Southco fasteners are not nutplates and need their own headings.
**Files:** Docs/migrations/2026-10-01_D-PRICE-63_split_ql4_nutplates_section.sql — applied TEST by Claude 2026-10-01 (dry run 89 = 2 + 83 + 4, 0 unaccounted; verify 193/4 · 194/2 · 195/83, 0 duplicate sorts; re-run 0 changes). PROD by Matt. Not yet in the Specification (v4.8); queued with D-PRICE-57..61 for the next revision.

### D-PRICE-62 addendum — Fishbowl pushes and the membership check (2026-10-01)
**Pushes (PROD, Matt, 4:29–4:32 PM):** #15 product tree (11 rows), #16 customer groups (1 — NORTHEAST AEROSPACE to SkyNet Tier 2, tier set earlier today), #17 prices (2), #18 pricing rules (14). All `done`; Fishbowl reads back 100 % in sync on all four areas. Run tree → groups → prices → rules rather than the tab's groups → tree → rules → prices; harmless, because the only dependency — rules after tree and groups — was still met with rules last.
**Rules push was a consequence of D-PRICE-62:** the eight QL8C20 grips were the only rule-M items in Rev 82, so rule M now has no products and #18 deactivated its nine `SN M std` rules in Fishbowl. The five rules it added (`SN A 100/300/500 …`) were the pre-existing AC45/AC58 gap, closed once #15 created their category.
**Membership check (read-only, `fb_product_tree` after #15):** the tree push **adds a product's new category and does not remove the old ones** — all eight sit in `Product:SkyNet:E:standard` and still in `M:standard` and the legacy `Rule M:100/300/500/500/1000/5000`. Harmless here: every rule on both M categories is inactive (the nine `SN M std` by #18, the six legacy `Rule M | T1–T6` already), so nothing can price them at M. They also sit in the non-SkyNet `Product:Pricing Sets:93-90-85-60-59-58:1820 Series`, whose six rules — like all 310 `Pricing Sets` rules — are inactive. Fishbowl prices them at E, matching SkyNet.
**Follow-up, not urgent:** the bridge's tree push should remove a product's stale `Product:SkyNet:*` memberships, so a product moved between rules while the old rule still has other products does not sit under two live rule sets. Today's case was the only one and the old rule died with it.

### D-PRICE-64 — Customer price list and quote documents drop the pricing level; the price list drops Effective (2026-10-01)
**What:** The customer price list PDF and XLSX no longer print *Pricing level* or *Effective*; the header is Customer / Prepared by on the left and Price book / Issued on the right, and the terms line says "after the issue date shown" and "Quantity breaks do not apply to the prices shown". The quote PDF's Reference box no longer prints *Pricing level* (its "Price book … (as of …)" line stays — a quote has a deliberate validity date). The tier stays stored on `price_lists.tier` / `quotes.tier` and shown on screen; only the printed page changes. Documents are built from the saved rows (D-PRICE-21), so a reissued older list prints the new layout.
**Why:** Matt, 2026-10-01, with PL-2610-0002. The standing rule is that distributor tier labels never appear on external quotes or emails; the C1 header had carried the tier since the first list. *Effective* is the rep's as-of selector, not a customer term.
**Verified:** `node src/lib/pdfDocs.test.mjs` 36 assertions (31 before; the price-list XLSX is now read back too); pricingView 67, catalogExport 29, pricingEngine 47, fbInventory 153 unchanged; eslint 0 problems on the three files; `npm run build` clean. Rendered both documents from the test fixtures before and after and compared every drawn string's position: the price list header is two rows a side at the old first two rows, with notes, table head, lines and terms each moved up exactly 13 pt (one row) and no "Tier 3" anywhere; the quote's Reference box starts with the PO line and the box, strip and table do not move. Not inspected by eye (no PDF rasteriser on the build machine).
**Files:** src/lib/priceListDoc.js, src/lib/quoteDoc.js, src/lib/pdfDocs.test.mjs. No SQL.

### D-PRICE-64 addendum — quantity-breaks sentence only on tiered lists (2026-10-01)
**What:** The price list terms print "Quantity breaks do not apply to the prices shown." only when the list has a tier — level (tier1–3, premier) or column (q100/q300/q500). A no-tier list omits the sentence and keeps the rest of the terms. `termsFor(list)` replaces the `TERMS` constant for both PDF and XLSX.
**Why:** CC's finding on D-PRICE-64: a no-tier list prints Each prices and its customer does get the 100/300/500 breaks on an order, so the sentence read as a promise that they would not.
**Verified:** `node src/lib/pdfDocs.test.mjs` 39 assertions (3 new: tier3 and q300 lists print the sentence, a no-tier list omits it and keeps the issue-date and returns text); eslint 0 problems on both files; `npm run build` clean.
**Files:** src/lib/priceListDoc.js, src/lib/pdfDocs.test.mjs. No SQL.

### D-FB-52 — Bridge 1.8.0: nightly valuation mirror and Product-class inventory scope (2026-10-07)
**What:** A nightly poller in the products slot, after part costs, reads Matt's 2026-10-06 opening-valuation query
for every Fishbowl `part` with `typeId = 10` — class from `customFields '$."33".value'` ('(unclassified)' when
missing), quantity = `SUM(tag.qty)`, `partcost.avgCost / totalCost / qty`, product and BOM flags — and writes it to
`fb_part_valuation` through `fb_upsert_part_valuation` (batches of PRICING_BATCH); `fb_finish_part_valuation` then
retires rows absent from tonight's read, with the cutoff taken from the DB clock (max synced_at − 15 min) so a bridge
PC whose clock is off can never retire fresh rows. `fb_sync_state.last_valuation_at` is the clock. The inventory
poller's scope (D-FB-40 union) gains every Product-class part of the mirror and every `fb_reorder_points` part, so
Stock Levels and the reorder rules always have a 5-minute row. `VALUATION_ENABLED` (only the literal `false`
disables), `npm run mirror:valuation` one-shot first load, `npm test`. Every class is mirrored; SkyNet filters to
Product (S13 Decision 7) — a product part nobody has classed yet shows up in a QA list instead of silently
dropping out of month-end.
**Why:** Matt, 2026-10-06: SkyNet becomes the repository for Fishbowl Product inventory (Stock Levels, reorder
points seeded from Purchasing's critical-parts sheet, month-end valuation for the QBO entry). The month-end needs the
same basis the Sept opening entry used — tag quantity × partcost average — and the 5-minute mirror covered only
~1,300 parts, none of them with a cost.
**Files:** tools/fishbowl-bridge/src/valuation.mjs (new), src/valuation.test.mjs (new), src/queries.mjs,
src/skynet.mjs, src/index.mjs, src/config.mjs (1.8.0), package.json, .env.example, README.md. SkyNet side:
Docs/migrations/2026-10-07_S13_A_fb_valuation_reorder.sql (TEST applied 2026-10-07 by Claude; PROD by Matt before
the deploy). Review route per cheatsheet §11: PC against TEST with INVENTORY_DRY_RUN=true first (probe list now
includes SK2600CGP174, SK241-16, SK40R17-244, SK4FW2SE), then a real cycle and `npm run mirror:valuation`, then
2026-10-07_DIAG_S13_A_READONLY.sql.

### D-FB-53 — The bridge calls the month-end snapshot after the nightly valuation (2026-10-07)
**What:** Right after a successful valuation mirror the bridge calls `inventory_snapshot_take()` with no arguments.
The RPC (S13 Batch C) decides whether a snapshot is due — the 1st of the month in America/New_York, or a month-end
missed while the bridge was down — and returns `{ skipped, reason }` or `{ id, kind, period_end, product_value,
raw_value }`, which the bridge logs. Until Batch C is applied PostgREST answers PGRST202; `SkyNet.rpc()` now
throws immediately on PGRST202 / "Could not find the function" (like 42501) instead of retrying three times, and
the nightly slot logs one `month-end snapshot skipped` warning. A snapshot failure never affects the mirrors.
**Why:** the snapshot must follow the 02:10 valuation read on the 1st, whatever the UTC offset, and the bridge's
local-clock nightly slot is the one place that ordering is guaranteed. The one-shot `--mirror-valuation` never
takes a snapshot.
**Files:** tools/fishbowl-bridge/src/index.mjs, src/skynet.mjs, README.md.

**Notes from the build (CC, 2026-10-06):** (1) The contract was checked on TEST before coding, read-only: both RPCs exist as the prompt describes — `fb_finish_part_valuation(p_window interval DEFAULT '00:15:00')`, so the bridge's `{}` call takes the 15-minute default — `fb_sync_state.last_valuation_at` exists, the 55 reorder rules include all four new probe parts, and `authenticated` can SELECT `fb_part_valuation` and `fb_reorder_points`. Posting `{}` as anon to `/rpc/fb_finish_part_valuation` answers `42501 permission denied` (PostgREST resolved the zero-argument call; only the privilege stopped it), and `/rpc/inventory_snapshot_take` answers HTTP 404 `PGRST202 Could not find the function public.inventory_snapshot_take without parameters in the schema cache` — both alternatives of the new check match it, and the JWT/401 retry check does not. (2) The deploy order is hard: 1.8.0 selects `last_valuation_at` at start-up (`pricingState`), so against a database without the S13 Batch A migration it exits before the first cycle; and the two new scope reads, like the D-FB-40 ones, are unguarded inside the cycle. PROD migration first, then skyserver. (3) TEST's `fb_part_valuation` holds 3 smoke rows from the migration's own check (SK2600CGP174, SK2FW2SE, SK4000-3S; synced 2026-10-06 19:28 UTC); the first `npm run mirror:valuation` overwrites them. (4) `--backfill` forces the products slot, so it also runs the valuation and calls the snapshot RPC — harmless, because the RPC decides whether a month-end is due and is idempotent per period.

### D-FBINV-01 — Fishbowl Inventory module: Product class only, on-hand basis (2026-10-06)
**What:** The Fishbowl Inventory module (Stock Levels, Reorder Points, Month-End Valuation) covers only Fishbowl
parts whose valuation class — part custom field 33 — is "Product". Non-Product, Tooling - MRO and Raw - SkyNet
Inventory are ignored; raw material stays in SkyNet (bars + blanks). Reorder minimums compare against ON HAND summed
across every Fishbowl location group, not available. Fishbowl's own reorder-point feature is not used — SkyNet owns
the minimums. A part with stock but no valuation class shows in a banner on Stock Levels instead of silently
dropping in or out.
**Why:** Product class is exactly the population the opening QBO entry valued as Finished Goods ($1,236,249.94), so
the screen, the reorder list and the month-end read one set of parts. On hand is what Purchasing's critical-parts
sheet means by "level"; allocations sit beside it.
**Evidence:** 2026-10-06 mirror (bridge 1.8.0): 10,627 typeId-10 parts — Product 5,754 · Non-Product 4,184 ·
Tooling - MRO 574 · Raw 115 · unclassified 0. Tag-sum vs 5-minute qtyinventorytotals: 5,754 compared, 0 mismatches
on TEST and PROD.

### D-FBINV-02 — Reorder points table and the below-minimum bell (2026-10-06)
**What:** `fb_reorder_points` — one row per part (`part_key` generated `upper(btrim(part_num))`, unique), category,
`min_qty` (null = no minimum yet, rule parked as `no_min`), vendor, notes, is_active, `alert_state`
ok | below | no_min | no_row. `fb_reorder_evaluate()` (SECURITY DEFINER; admin, purchaser, integration)
recomputes every active rule after each 5-minute inventory upsert — a fenced PERFORM inside `fb_upsert_inventory`,
so a failure never blocks the inventory write — and after every edit in the UI. On the crossing into `below` only,
it writes a `user_notifications` row of type `reorder_below_min` to every purchaser and admin, payload
`{part_num, min_qty, on_hand, available, on_order, armory_tab:'fb_reorder'}`; recovery is silent; no email in S13.
Seeded with 55 rules from Purchasing's critical-parts sheet (Critical_Parts_Reorder_Seed_v0_1.xlsx — six part
numbers corrected to Fishbowl's, two wings parked with no minimum). RLS authenticated; writes are UI-gated to admin +
purchaser (`canEditReorderPoints`).
**Why:** Purchasing kept minimums on paper; the bell reaches the people who place the PO at the moment a part
first drops below, and only then, so it is never noise.
**Evidence:** PROD first evaluation 2026-10-06: 55 rules → after bridge 1.8.0, 52 ok · 1 below (SK2600CGP174,
126,985 on hand vs 150,000, 100,000 on order) · 2 no_min · 0 no_row. Three bells (one per purchaser/admin); a second
evaluation sent none. Migration: Docs/migrations/2026-10-07_S13_A_fb_valuation_reorder.sql (TEST and PROD 2026-10-06).

### D-RPT-16 — Registry views for Fishbowl inventory (2026-10-06)
**What:** `v_report_fb_stock_on_hand` — one row per Product part: 5-minute on hand / allocated / available / on order
(nightly tag quantity as fallback, flagged), average cost, est. value, the rule's min and status ('inactive rule'
when deactivated), flags `zero_cost` / `inactive` / `count_first` (100,000+) / `nightly_qty`, `inventory_as_of`,
`cost_as_of`. `v_report_fb_reorder_status` — one row per rule: status ('inactive' when deactivated), shortfall,
`on_order_covers`, vendor, notes, `alert_changed_at`, `inventory_as_of`. Registry rows `fb-stock-on-hand` (130) and
`fb-reorder-status` (131): view admin, compliance, purchaser, president, viewer, customer_service, scheduler; export
admin, president, scheduler, compliance, purchaser. The Armory tabs read these same views (D-FBINV-03), so the
screen and the report cannot disagree. D-RPT-15 is held for the month-end valuation report (S13 Batch C).

### D-FBINV-03 — Armory › Fishbowl Inventory group: Stock Levels and Reorder Points (2026-10-06)
**What:** A third Armory dropdown group, "Fishbowl Inventory", after Finished Goods and Raw Materials, holding
Stock Levels (read-only) and Reorder Points; Batch C adds Month-End Valuation. Tab ids `fb_stock` / `fb_reorder` are
appended LAST in TAB_ACCESS_BY_ROLE for admin, compliance, purchaser, president, viewer, customer_service and
scheduler, so no role's default tab moves; finishing and machinist do not see the group. Both tabs read the D-RPT-16
views through `runReport` (exhaustive fetch, D-RPT-04).
Stock Levels: default filter "In stock", plus All / Critical / Below min / Zero stock / $0 cost, search, sortable
columns, first 250 rows then "show all", CSV. A freshness line from `fb_sync_state` (amber past 15 minutes) and a
row-level clock when a snapshot is more than 10 minutes older than the last cycle (the D-FB-39 window). Est. value
is labelled an estimate — the month-end figure is frozen separately. A banner names any part with stock and no class.
Reorder Points: rules grouped in the sheet's category order; the status chip is the stored `alert_state`, never
re-derived in the browser; shortfall and "on order covers it" beside it. Admin + purchaser add (typeahead over
Product parts), edit, activate/deactivate, delete and re-evaluate; every write calls `fb_reorder_evaluate()`, so the
status is current at once and raising a minimum above on hand rings the bell right then. A badge on the tab and the
group counts active rules below minimum. A reorder bell opens Armory › Reorder Points: NotificationsBell sends
`payload.armory_tab` through App's `handleNavigate` as `navPayload.armoryTab` (D-NAV-01), and Armory opens it only
if the user can see that tab. CSV gates match the registry's export_roles (`canExportFbInventory`). Pure helpers in
`src/lib/fbStock.js`, tested by `node src/lib/fbStock.test.mjs`.
**Why:** Matt, 2026-10-06 — SkyNet is the one place to look at Fishbowl Product inventory, and Purchasing maintains
critical-part minimums in SkyNet instead of a spreadsheet.
**Files:** new src/lib/fbStock.js, src/lib/fbStock.test.mjs, src/components/fbinventory/fbInventoryData.js,
src/components/fbinventory/StockLevelsTab.jsx, src/components/fbinventory/ReorderPointsTab.jsx; modified
src/pages/Armory.jsx, src/App.jsx, src/components/NotificationsBell.jsx, src/lib/roles.js.

**Notes from the build (CC, 2026-10-06):** (1) Contract checked read-only before coding. The two views' columns on TEST equal `STOCK_CSV_COLUMNS` / `REORDER_CSV_COLUMNS` exactly, in order (the stock view also on PROD); the registry rows' view and export roles equal `FB_INVENTORY_VIEW_ROLES` / `FB_INVENTORY_EXPORT_ROLES`; `_fb_gate` checks through `user_has_role`, so a purchaser held as an additional role (customer_service + purchaser) passes `fb_reorder_evaluate`; and every `reorder_below_min` row already delivered carries `armory_tab` (TEST 4, PROD 3), so the bells already sent for SK2600CGP174 deep-link too. (2) As anon, `v_report_fb_stock_on_hand`, `v_report_fb_reorder_status` and `fb_reorder_points` answer `42501 permission denied` rather than the expected empty 200, because the Batch A migration revokes everything from anon; the names resolve (an unknown name answers `PGRST205`), and `rpc/fb_reorder_evaluate` answers `42501`, not `PGRST202`. (3) The deepest Stock Levels page (`ORDER BY part_number OFFSET 5000 LIMIT 1000`) runs in 200 ms on PROD, so the six-page exhaustive read stays far inside the `authenticated` 8 s statement timeout.

### D-FBINV-04 — Excel extracts and a 1280-px layout for Stock Levels and Reorder Points (2026-10-06)
**What:** Both tabs gain an Excel button beside CSV, behind the same gate (`canExportFbInventory`). The workbook is
what is on screen — the current filter, search and sort, every row, not just the 250 the table draws. Sheet 1 is the
data: numbers stored as numbers (quantities `#,##0`, average cost `$#,##0.0000`, value `$#,##0.00`), frozen header
(`catalogExport.freezeTopRow`), autofilter. Sheet 2, "About": when it was generated, the Fishbowl inventory and cost
clocks, the view and search that produced it, counts (Stock Levels' part count and est. value are COUNTA / SUM
formulas over the data), and how to read the columns. Timestamps are local text, so they never shift with the time
zone of whoever opens the file. Files `Skybolt_Fishbowl_Stock_Levels_<date>.xlsx` and
`Skybolt_Reorder_Points_<date>.xlsx`. Built in `src/lib/fbStockExport.js` (SheetJS only, no Supabase import), tested
by `node src/lib/fbStockExport.test.mjs`; downloaded through `priceListDoc.downloadBytes`.
Layout: the Armory's content box is `max-w-7xl` — about 1,230 px of table at any screen width — and the Batch B
tables needed 1,543 px (Stock Levels, with the longest real part numbers) and 1,376 px (Reorder Points). Now: cell
padding `px-2`; part numbers wrap (max 11rem / 10rem) instead of forcing the column wide; descriptions truncate at
13rem with the full text on hover; Stock Levels' minimum moves under the Reorder chip ("min 200,000"); flags stack;
the shortfall note stacks under its status chip; vendor truncates at 10rem with vendor and notes on hover. Measured in
headless Chromium inside the `max-w-7xl` wrapper with the widest PROD part numbers: natural widths 1,134 px and
1,100 px, no horizontal scroll at 1280 px or wider.
**Why:** Matt, 2026-10-06 quick test of Batch B: add an Excel extract; the Flags column was cut off.
**Files:** new src/lib/fbStockExport.js, src/lib/fbStockExport.test.mjs; replaced whole (both new this branch, not
yet committed) src/components/fbinventory/StockLevelsTab.jsx and src/components/fbinventory/ReorderPointsTab.jsx.

**Notes from the build (CC, 2026-10-06):** (1) The pre-replacement check found Batch B's `StockLevelsTab.jsx` one character off the Batch B prompt: the "Nightly qty" tooltip carried the character `’` where the prompt has the escape `’` — a transcription slip in the Batch B build, the same string at runtime, and the only `\u` escape in that prompt. Neither tab file had been touched since the Batch B build (both last modified at its CRLF conversion), so nothing was lost by the replacement, which restores the escape. The four files of this round were written straight from the prompt file and compared byte for byte: identical, CRLF. (2) The 1280-px widths above are the prompt author's measurement; this build did not re-measure them — Matt's quick test step 1 checks them on screen.

### D-PRICE-66 — Kits price as Each and one Distributor column (Each − 30 %) (2026-10-07)
**What:** The four *Skybolt Kits — …* families (318 `component_sum` items) show two columns in the price book: **Each** (Σ components at book price, as D-PRICE-46) and **Distributor** = Each × 0.70. New ladder `kit` on Rev 82 with one column `{key:'distributor', kind:'tier', label:'Distributor', factor:0.70}`; **`factor` is new on a ladder column** — a column with a factor prices as the item's Each × factor rather than through a rule multiplier, so the 30 % lives in the book's data and a later revision can change it without code. `pricing_item_prices` sums a factor column's components at Each and scales; `pricing_get_price` prices a kit on a factor ladder as its Each sum (components at list, qty 1, all-or-nothing as D-PRICE-50) and, for **any customer with a tier** (Tier 1/2/3, Premier, or a 100/300/500 column tier), × factor — `basis 'kit_distributor'`, `col_key 'distributor'`; no-tier customers pay Each; quantity never changes a kit's price. Client mirror: `columnFactor()` in pricing.js, used by `columnPrice` and `bookPricer`; `TIER_ORDER` places Distributor after Tier 3 in the export; `BASIS_LABELS.kit_distributor`. The 16 CLoc 2000 Common Sets stay on `q100_q300_q500` with per-column sums (Matt: they are different). Kit Hardware and the CLoc tool kit untouched.
**Why:** Matt, 2026-10-07. Until now a distributor's kit price was Σ components at their tier — deep and uneven (AC690-NA1P Tier 3 $202.04 of $366.48; B55-AFP $31.75 of $33.96, mostly cost-based hardware). Now AC690-NA1P $256.54, B55-AFP $23.77, AC690-NA1S $262.12, B55-AS1 $199.47. Effective immediately, in place on Rev 82 like D-PRICE-62/63/65.
**Fishbowl (Matt: out of scope for now):** kits are not in the SkyNet product tree and stay out; the Each Σ keeps pushing as Fishbowl list; the team enters the distributor price on the order by hand. The kits site (`pricing_kit_prices`) publishes list only — unaffected. Customer-part exceptions on a kit were not applied before and still are not. D-PRICE-46's open item on Irwin's kit specials now measures against Each − 30 %.
**Files:** Docs/migrations/2026-10-07_D-PRICE-66_kit_distributor_column.sql (psql only — the function bodies carry SELECT … INTO; applied TEST by Claude 2026-10-07: 318 on ladder `kit`, Common Sets on `q100_q300_q500`, AC690-NA1P `each=366.48 | distributor=256.54`, Tier 3 and Premier 256.54 `kit_distributor`, no-tier at qty 100 still 366.48, ZG2600-SET1 Tier 3 unchanged at 10.26, QL8C20-0FH Tier 3 unchanged at 10.67; PROD by Matt), src/lib/pricing.js, src/lib/catalogExport.js, src/components/pricing/PriceCatalog.jsx, src/lib/pricingEngine.test.mjs.

### D-PRICE-67 — 39 kits join the book at Σ; kit sections mirror the Kit Registry / kits-site families; 18 BOMs from Fishbowl (2026-10-07)
**What:** From the post-Rev-82 pricing review (tab *4 Nexternal not in book*, Matt's decisions): 39 kits enter Rev 82 as `component_sum` on the kit ladder at Σ components (option (a)): 16 SK203C conversion kits, 15 RV non-J (RV1014/RV4/RV679/RV8 — distinct kits from the J versions, which carry the SK-RVFS1 interlocking flange; both versions stay), 5 KA90, PA34-OPTIONS-1P, C425-C1P, SK4P3-T26. RV679-C1P-F, the one RV kit sitting hand-priced ($298.44) in *Resale Items*, converts to Σ ($1,001.21) in the RV section. SK221-2S (a part, not a kit) enters at $5.62 (Nexternal), rule A, standard ladder, beside SK221-2SN. PK-AN3, PK-AN3A (registry) and PK-DIMPLE WASHER (Fishbowl/Nexternal only) retire — all hardware. **Sections:** two new, *Skybolt Kits — Conversion Kits (STC)* (the 22 conversion kits already in Option move there, plus the 16 new) and *Skybolt Kits — Accessory/Tool*, so the book's kit sections mirror the kits site's main page (Cowling · Option · RV · Lancair · Conversion Kits (STC) · Accessory/Tool; Trim and Fuel Tank are retired and have no section). **Registry:** `kit_skus.kit_type` (new: conversion | replacement | null) is the site's own field, set 'conversion' by the site's pattern on exactly the site's 43; `family` allows 'Accessory/Tool'; 11 new kits; family on the batch (RV*→RV Kit, KA90/PA34/SK203C→Option Kit, C425-C1P→Cowling, SK4P3-T26 and SK4002-TS2→Accessory/Tool); 246 BOM lines for the 18 kits that had none, from the v2 Fishbowl kit-component export (every kititem row, 682 kits) — the 21 kits that had both a registry and a Fishbowl BOM matched line for line and to the cent, so Fishbowl is trusted for the rest; four 1.5-oz rivet lines against per-pound book prices stored as 0.09375 lb with the conversion in `source`. Instruction sheets stay in the registry BOM and out of the book copy, as every kit since D-PRICE-46.
**Why:** Matt, 2026-10-07. The price basis was a real decision: Σ runs 1.6–3.5× today's Fishbowl/Nexternal price (SK203C172P-FW4 $613 → $1,169; RV679-C1P $624 → $1,597) — consistent with the 318 already in the book and with the J kits Fishbowl already carries at Σ since Oct 1. Matt chose Σ with the team continuing to enter distributor prices on orders by hand (D-PRICE-66).
**Effects not pushed by this file:** the 40 Σ prices reach the kits site on the next nightly run (02:10) and Fishbowl list on the next prices push — time the PROD apply accordingly. `sync-kits` matches by kit number, so the non-J RV kits and the hyphenated SK203C numbers the site lacks stay registry-only (reported, not written). Follow-ups: a retire list for the hardware-only kits still in the registry (FBO *, BE-KINGAIR *, PK-INTERIOR …); a Fishbowl-vs-registry BOM diff for the 318 in-book kits, now possible from the v2 export; the 40 unfamilied active registry kits (Common Sets, FBO packs, CIT-400P, SKN4 sets …) left as they are.
**Verified (TEST, 2026-10-07):** new_items 39 · unresolved 0 · Cowling 170 | Option 89 | RV 53 | Lancair 7 | Conversion Kits (STC) 38 | Accessory/Tool 1 · RV679-C1P-F each=1001.21 | distributor=700.85 · SK203C172P-FW4 1169.32 | 818.52 · RV679-C1S-S 649.20 | 454.44 · SK221-2S priced 5.62 A · kit_type conversion 43 · 246 BOM lines · 207 sections. PROD by Matt.
**Files:** Docs/migrations/2026-10-07_D-PRICE-67_kits_to_book_and_families.sql; src/lib/pricingView.js (KIT_ORDER), src/lib/pricingView.test.mjs.

### D-PRICE-65 — QL8C20-xFH series gets the Premier column (2026-10-06; entry written 2026-10-07)
**What:** `has_premier = true` on the 19 QL8C20-xFH items of Rev 82, in place (none was flagged). Premier is a per-item eligibility flag priced at Tier 3 × the book's `premier_pct` (0.97): QL8C20-0/1FH $10.67 → $10.35, 2/3FH $8.28 → $8.03, 4–7FH $10.76 → $10.44, 8–12FH $19.61 → $19.02, 13–18FH $23.30 → $22.60. No rule, ladder or list change.
**Why:** Matt, 2026-10-06: Northeast Aerospace moved to Premier that day and sales wanted a Premier list for the series; unflagged, the engine fell back to Tier 3 for a Premier customer. Matt confirmed 97 % of Tier 3 as the step (the alternatives — Northeast-only specials, or a change to `premier_pct` for every Premier customer — were offered and not taken).
**Fishbowl:** flagged items live in `Product:SkyNet:E:standard:Premier` with its own rule (`SN E std PREM`, 51.41 %), so the 19 showed on `v_fb_tree_drift` until the next tree push; no rule or price push.
**Verified:** TEST (19 flagged; a Premier customer prices QL8C20-0FH $10.35 `premier`); PROD applied by Matt 2026-10-06 — 19 of 19 flagged, Northeast's Premier list issued on the series. This entry was written a day late: the migration was delivered without its Decisions text.
**Files:** Docs/migrations/2026-10-06_D-PRICE-65_ql8c20_fh_premier.sql.

### D-PRICE-68 — Kits tab reorganised: sections merged, renamed and ordered; Kit Hardware off the tab (2026-10-07)
**What (book, Rev 82 in place):** the kit block is now, in Matt's order, 201 *Skybolt CLoc® Sets* (the 16 CLoc 2000 Common Sets plus the 3 hand-priced 4000 Series sets, that section removed) · 202 *Conversion Kits* · 203 *Cowling Kits* · 204 *Option Kits* · 205 *RV Kits* · 206 *Lancair Kits* · 207 *Tooling & Accessory Kits* (the D-PRICE-67 Accessory/Tool section plus the 15 items of the one "Skybolt CLoc® Tools …" section that reached the Kits tab — SK245-PK, SK2600-TS1, SK4002-TS1/TS2, the Templates, Unibits, SK-RVFS1, SKRVC, SK-RVC1 — that section removed); Customer-Specific Machined Parts moves to 208. The surviving sections keep their rows, ids and source_rows (Sets keeps 12), so pictures and the cross-revision match (D-PRICE-58) hold; the two removed had none. The other five same-named "Skybolt CLoc® Tools …" sections (6 items, 3 with pictures) and the ZLoc® Series Common Sets (7 hand-priced) were not named and stay in the Catalog. **Client:** Kit Hardware (cost-based) leaves the Kits tab — `partitionKitSections` now goes by content only (a section is a kit section when it holds a component sum); `KIT_HARDWARE_RE` removed; `KIT_ORDER` = sets, conversion, cowling, option, rv kit, lancair, tooling. The Price Books editor, the other caller of `partitionKitSections`, keeps Kit Hardware on its own Kits tab — its call adds the name test inline — so the cost-drift pill and the section's Refresh costs button still land there (Matt, 2026-10-07, at build).
**Why:** Matt, 2026-10-07, with screenshots.
**Verified (TEST):** layout 200 Kit Hardware (40) | 201 Skybolt CLoc® Sets (19) | 202 Conversion Kits (38) | 203 Cowling Kits (170) | 204 Option Kits (89) | 205 RV Kits (53) | 206 Lancair Kits (7) | 207 Tooling & Accessory Kits (16) | 208 Customer-Specific Machined Parts (11) · old names left 0 · Tools sections left 5 · duplicate sorts 0 · SK40S5-SET1 in Sets, SK2600-TS1 in Tooling & Accessory. PROD by Matt.
**Files:** Docs/migrations/2026-10-07_D-PRICE-68_kit_sections_reorg.sql; src/lib/pricingView.js, src/lib/pricingView.test.mjs, src/components/pricing/PriceBooks.jsx.

### D-BLANKS-10 — Kiosk Materials panel matches the job's blank lot + dash (2026-10-08; amends D-BLANKS-09)
**What:** The Bolt Master Materials panel (Kiosk.jsx loadJobs) hydrates blank type/dash from the newest category='blank' receipt matching the active job's lot number AND dash (material_receiving.bar_size = jobs.blank_dash), the same rule consume_blank_lot applies at finishing (D-BLANK-CONSUME-01). With no matching receipt it shows the job's own dash and lot. Jobs with no blank_dash keep D-BLANKS-09's lot-only lookup.
**Why:** One of the legacy mixed-dash lots (D-INV-08) carries two dashes: lot 47269 holds a dash-1 receipt (c4b7973c, 10,500) and a dash-6 receipt (83d46858, 5,280), both stamped received 2026-06-25 12:00:00, so "newest receipt for the lot" was a tie. The BM-6 kiosk showed J-000295 (SK26CP6, blank_dash 6) as "Dash 1". The job record and the finishing deduction (consume_blank_lot, called with p_dash) were already correct; no finishing sends yet, so no inventory had been drawn. No data change.
**Deviation from the brief:** The brief also moved handleStartBlankJob's stub guard to lot + dash, so a dash never received on an existing lot would get a qty-0 stub. Not built. D-INV-08's trg_material_receiving_lot_guard (enabled on TEST and PROD, same logic, checked 2026-10-08) refuses any receipt whose lot is already on file under another dash or blank type, so every stub that change would add is refused; the kiosk logs the error and starts the job anyway. The guard stays lot-only as D-BLANKS-09 wrote it. Under D-INV-08 new material gets a new lot number; a job started with a new dash on an existing lot still consumes unmatched and raises unknown_lot for review.
**Open:** The Select Blank Lot modal still judges "on hand" by lot alone and says nothing when a typed lot is on file under another dash. A warning there would enforce D-INV-08 at the kiosk; Matt's call.
**Files:** src/pages/Kiosk.jsx, Docs/Decisions.md.

### D-PRICE-69 — SK4000 Flush Grommets: steel at 152 % of stainless (2026-10-08)
**What:** In *Skybolt CLoc® SK4000 Series Flush Grommets - TSO-C148* (10 parts, 5 steel ↔ stainless pairs, all rule C on the standard ladder) the five steel parts' list prices are set to their stainless twin × 1.52, in place on Rev 82: SK-G and SK-H 4.888 → 7.320 (twins SK-GS / SK-HS at 4.816); SK40G1-5, -8, -11 9.804 → 14.902 (twins at 9.804). Columns and tiers follow from the list (SK-G Tier 3 $2.35 → $3.51). Stainless untouched. Each steel row is set *from its twin*, so the file is re-run safe and the 52 % holds if a twin is repriced and the file is run again.
**Why:** Matt, 2026-10-08, effective immediately.
**Downstream:** no steel grommet is a kit component (only the stainless ones are — SK-GS in 81 kits, SK-HS in 78, SK40G1-5S in 3), so no kit Σ moves; no open customer-part special on any of the 10; issued lists and quotes are snapshots. Fishbowl: the five show on `v_fb_price_drift` until the next **prices** push; no rule or tree change.
**Verified (TEST):** all five ratios 1.520; engine Each / Tier 3: SK-G 7.32 / 3.51, SK40G1-x 14.90 / 7.15. PROD by Matt.
**Files:** Docs/migrations/2026-10-08_D-PRICE-69_steel_grommets_152pct.sql.

## Traveler Kiosk — Sprint 14 (2026-10-07)

Plan: S14_Implementation_Plan.md v1.2. Batch A of three. D-TKIOSK-08 (setup prompt), -10 (staleness) and -11 (production cards as PDF) land in Batches B and C.

### D-TKIOSK-01 — Travel packs print at the point of use (2026-10-07)
**What:** New route /traveler-kiosk (pages/TravelerKiosk.jsx) on a dedicated PC near the machinists' office. The machinist PINs in, taps a machine, sees that machine's lineup and prints the travel pack — or just a fresh production card — themselves, at the moment the paper is needed. Roger stops printing the Print Package at compliance accept; the machine-labeled bins retire. No job type is exempt. Compliance Review's Print Package and the Traveler Outdated worklist stay for reprints after a change.
**Why:** Paper printed at accept was going stale before setup — machine changes (D-SCHED-26), merges and unmerges (D-JOBMERGE-03), lot splits (D-JOBMERGE-20), quantity edits (D-WOLOOKUP-QTYEDIT01). The staleness stamps, the kiosk banner and the compliance worklist are a repair loop around an early print; printing seconds before setup, by the person who needs it, removes the window the loop was built for. The stamps stay for the job that changes after it was printed.

### D-TKIOSK-02 — Lineup (2026-10-07)
**What:** Per machine, the same statuses the machine kiosk shows (pending_compliance, assigned, in_setup, in_progress) by assigned_machine_id, ordered running → in setup → queued (scheduled_start) → waiting on compliance. assigned rows print and (Batch B) start setup; in_setup / in_progress rows sit first as "On the machine" and reprint; pending_compliance rows are greyed "Waiting on compliance" and cannot print; maintenance WOs are hidden (no paperwork). Quantity shown is the run target (getRunTarget with active job_merge_allocations), as the machine kiosk shows it.
**Why:** One truth for "what is on NT-3 next" — the lineup must match the tablet's queue or the machinist will not trust either.

### D-TKIOSK-03 — Machines (2026-10-07)
**What:** Every active, commissioned machine with machine_type <> 'finishing', grouped by location with Leesburg Main first, then the rest alphabetically (Tavares). No search box — the grid fits on one screen.
**Why:** Both facilities print here; finishing tanks have no travel pack.

### D-TKIOSK-04 — Pack contents (2026-10-07)
**What:** The canonical traveler (buildTravelerBodyHTML — the same dataset every traveler surface uses, D-JOBMERGE-05) plus every job_documents row with a file (part_documents current masters as the fallback for legacy jobs with none — the Print Package rule), ordered by document_types.sort_order (Drawing, Production Log, …; 0/null last) then upload order. One copy. No checkboxes, no selection. lib/travelPack.js builds it; fetchJobDocuments / sortDocuments are the shared list and order.
**Why:** The machinist should not be choosing documents at a kiosk; the as-run snapshot is the pack.

### D-TKIOSK-05 — Unprintable documents (2026-10-07)
**What:** docKind() classifies by mime, then extension: PDF → rendered pages; jpg/png → embedded page; anything else (spreadsheets, unknown types) and any file that cannot be read → not rendered. Skipped files are listed on a final "Not printed — see Roger" page of the pack and in the on-screen confirmation, and the lineup row says "N not printable here (Excel)". No text-table rendering of spreadsheets.
**Why:** A controlled production card reproduced as a text table is not the form. Until the Batch C cutover (D-TKIOSK-11) every production card on file is Excel, so this page is what the floor sees for those jobs; Roger covers them from the Print Package.

### D-TKIOSK-06 — Silent printing: one HTML job, documents rendered to images (2026-10-07)
**What:** Chrome on the kiosk PC runs with --kiosk-printing, so window.print() goes straight to the Windows default printer; without the flag the same code shows the dialog. The pack is one HTML document printed as one job from a hidden srcdoc iframe (the PrintTraveler.jsx pattern; printHtmlJob resolves on afterprint with a timeout fallback): the traveler as HTML on a landscape named page, every PDF page drawn by pdf.js (cdnjs 3.11.174, the BOMUpload build, loaded once by lib/pdfjsLoader.js) to a 300-DPI PNG on a fixed letter page (named @page rules trav/docp/docl, inch units, no viewport units), images embedded as-is. No merged PDF, no PDF viewer.
**Why:** Spike, Oct 7 2026, Chrome 154 on Matt's laptop: a traveler-style HTML page printed silently from a hidden iframe (test A, afterprint fired); a PDF in an iframe cannot be printed by script — contentWindow.print() throws SecurityError, the viewer frame is cross-origin on file:// and https alike (test B); pdf.js pages placed in HTML printed silently as one mixed-orientation job (test C). Raster at 300 DPI is indistinguishable from vector on a laser printer at reading distance; both behaviours relied on are plain HTML printing with no plugin, so a Chrome update is unlikely to break them.

### D-TKIOSK-07 — Print record (2026-10-07)
**What:** Every pack print stamps jobs.traveler_printed_at / traveler_printed_by with the PIN'd machinist (the columns every traveler surface writes — staleness clears by timestamp, D-JOBMERGE-05) and inserts audit_logs event_type='travel_pack_printed' with job_id, machine_id, operator_id and details {doc_count, docs[name,file,pages], skipped[], page_count, path:'html-raster-300dpi', print_result}. Both writes run under the kiosk JWT (jobs UPDATE, audit_logs INSERT are authenticated-wide — verified on TEST Oct 7). Non-blocking: a failed stamp or audit row is shown on the confirmation ("Tell Matt"), never blocks the print.
**Why:** The paper on the floor is now attributable to a person and a moment; the stamp is also what keeps the Traveler Outdated worklist honest.

### D-TKIOSK-09 — Identity (2026-10-07)
**What:** Shared PinPad via kiosk-authenticate, anchored on the first active commissioned machine (the Material Kiosk pattern, D-KSTC-09). No kiosk_sessions row is written, so a PIN here never deactivates the operator's tablet session (the D-KIOSK-04 crossfire cannot recur). Anyone with a kiosk PIN can print; Start Setup (Batch B) will require machinist or admin. 2-minute inactivity sign-out (never while a pack is building); Done signs out immediately. Note for any shared browser: a kiosk sign-out is signOut({scope:'local'}), which signs the whole browser profile out — the kiosk PC runs nothing else in that Chrome, and laptop testing uses the separate profile the launcher creates.
**Why:** The print stamp and (Batch B) assigned_user_id must say who; four taps is the cost.

### D-TKIOSK-12 — Rollout flag (2026-10-07)
**What:** FEATURES.TRAVELER_KIOSK in src/config.js, true on TEST from Batch A; the page self-gates to a "not enabled" screen when false. PROD flips on cutover day after the PC is set up (Chrome shortcut with --kiosk-printing, Windows default printer, auto-launch), the production-card PDFs are live on PROD (D-TKIOSK-11), and Roger has been told. Day one: bins recycled; the kiosk reprints each job as it comes up.
**Why:** The route can ship ahead of the PC without anyone finding it.

### D-TKIOSK-13 — Print Production Card (2026-10-07)
**What:** Every lineup row that has a printable Production Log (Blank) on file (document_types.code='production_log_blank', findProductionCard) carries a second button, Print Production Card, that renders and prints that one document and nothing else — one tap, one card; tap again for another. It does not touch traveler_printed_at (the traveler was not reprinted); it writes audit_logs event_type='production_card_printed'. The on-machine job sits first in the lineup so a mid-run card is one tap. Hidden when the job has no printable card.
**Why:** Long runs use more than one blank production card; walking a card to Roger's desk mid-run was the gap Matt named on Oct 7.

### D-TKIOSK-04a — The pack is the traveler, the drawing and the blank production card (2026-10-07; amends D-TKIOSK-04)
**What:** lib/travelPack.js PACK_DOC_CODES = ['drawing', 'production_log_blank']; fetchJobDocuments and fetchDocumentsForJobs keep only those types (the part-master fallback applies only when the job has neither of its own). Material certs and any other job documents are left out of the pack and stay in the Print Package. The lineup row names the contents ("Traveler · Drawing · Production Log (Blank)"), an Excel card in amber "(Excel — needs PDF)".
**Why:** Matt's Oct 7 test: J-000161 (MZ-1) printed its 5-page material cert; the floor needs the traveler, the drawing and the blank production card only. In-flight TEST documents that day: drawing 76 (all PDF), material_cert 12 (all PDF), production_log_blank 70 (all Excel) — the rule drops the 12 certs and nothing else.

### D-TKIOSK-06a — One print per job; record before print (2026-10-07; amends D-TKIOSK-06 and D-TKIOSK-07)
**What:** printHtmlJob sets srcdoc before inserting the iframe, ignores any load whose document has no content, and a flag allows a single print(); a 30-second load timeout resolves 'error'. recordTravelPackPrint / recordProductionCardPrint run once the pack is built and BEFORE print(); audit details drop print_result. A failed stamp or audit row on the confirmation now carries the error message.
**Why:** Every Oct 7 print came out twice. Root cause: Batch A attached onload before inserting the iframe, so its initial about:blank load and the srcdoc load each scheduled a print() — reproduced in headless Chromium (2 loads, 2 print calls; the fix: 1 and 1; the content guard alone still prints once when the blank load fires). Both Oct 7 stamps also failed (J-000161 and J-000168: traveler_printed_at and updated_at unchanged), and the TEST API log shows no PATCH and no preflight to jobs while the audit POSTs right behind them landed — the stamp request never left the browser. It was the only write issued between the two print() calls; recording before print removes that race, and the on-screen message will name the cause if it ever recurs. Under --kiosk-printing afterprint means spooled, not on paper, so stamping just before print() loses nothing.

### D-TKIOSK-13a — Production Card button visible whenever a card is on file (2026-10-07; amends D-TKIOSK-13)
**What:** findProductionCard returns the job's production card whether or not it is printable. The button shows on every printable lineup row that has a card, disabled with "Card is Excel — needs PDF from Roger" when the card is Excel; buildProductionCard refuses an Excel card with the same message.
**Why:** Matt asked for the button on Oct 7 not knowing it had been built — it was hidden because every production card on file is Excel (70 of 70 in flight on TEST). Visible-but-disabled shows the floor where it is and why it is off; it lights up job by job as cards become PDF (D-TKIOSK-11). Review seed: 2026-10-07_TEST_ONLY_seed_tkiosk_pdf_card.sql gave J-000175 (MZ-4) a PDF card (job_documents ca134a40-9e25-40ee-ab26-a72d63061de3, pointing at its own drawing PDF); TEST only, remove after S14.

### D-TKIOSK-11a — Production cards stay Excel; PDF print copies made in AWS (2026-10-08; replaces the planned D-TKIOSK-11)
**What:** Production Log (Blank) files stay Excel — that is what Roger uploads and what SkyNet keeps. The planned D-TKIOSK-11 (convert the cards to PDF and refuse Excel uploads) never shipped and is withdrawn. An AWS Lambda, skynet-print-copy (container image: Ubuntu 24.04 + LibreOffice 24.2; source and runbook in tools/print-copy/), writes <key>.print.pdf beside every .xls/.xlsx/.XLS/.XLSX object in skynet-files-skybolt on S3 ObjectCreated; a resumable sweep backfills. It prints the sheet the workbook was saved on (read from the file — headless LibreOffice ignores an .xls file's saved view), with that sheet's print area and page setup; other sheets are hidden, not deleted, so formulas still calculate; macros never run; external links never update; headers and footers are sized to their text. Least-privilege role: read and list the bucket, write only *.print.pdf and print-copy-review/*. Set up entirely in the AWS console (CodeBuild builds the image). Roger saves each card with its card tab showing.
**Why:** Matt, Oct 7: the cards must remain Excel, and a browser cannot print an Excel form faithfully. Deployed Oct 8 on image 1.1. 1.0's first real copies (J-000168, J-000161) hid the cards' controlled footer "REV 004 … S:/QC Handbook AS9100 QMS-10 Form 10-150": the footer sits at the bottom margin and LibreOffice clipped it to a 3.4-pt area. 1.1 turns on dynamic header/footer height, and its sweep redoes copies made by older converter versions. Backfill: 390 Excel files under jobs/ converted, 0 failed. Upload trigger verified on TEST: copy written 2.3 s after upload. Open: Roger's one-time check of the review PDF (runbook step 13).

### D-TKIOSK-13b — Excel production cards print from their print copies (2026-10-08; RESOLVES the disabled "needs PDF from Roger" state in D-TKIOSK-13a)
**What:** travelPack.js docKind adds 'excel' (.xls/.xlsx/.xlsm or an Excel mime type); renderDocument fetches an Excel document as <file_url>.print.pdf and renders it like any PDF. The travel pack prints the card, and Print Production Card is enabled for Excel cards. If the copy is not there yet, the pack lists the card on the "Not printed — see Roger" page as "print copy isn't ready yet", and the card button's tap says "print copy isn't ready yet — see Roger". Only types that are not PDF, image or Excel show "can't print here". Audit docs entries carry print_copy: true for a card printed from its copy. The "needs PDF from Roger" wording is gone. Amends D-TKIOSK-05: a spreadsheet with a print copy is no longer unprintable.
**Why:** D-TKIOSK-11a. Verified in Node against stubbed S3 / pdf.js / Supabase: the Excel card is fetched as <key>.print.pdf and never as the .xls; a missing copy gives the messages above; the pack is traveler + drawing + card with no material cert.

### D-TKIOSK-06b — A print that fails after the stamp puts the stamp back (2026-10-08; amends D-TKIOSK-06a)
**What:** recordTravelPackPrint returns stampedAt. If printHtmlJob then returns 'error' (the pack never loaded, or print() threw), recordPrintFailed restores the job's previous traveler_printed_at/by — guarded on traveler_printed_at still equalling the kiosk's own stamp, so a print made meanwhile from Compliance Review is never undone — and writes audit_logs travel_pack_print_failed {error, stamp_restored, restored_to}. A failed card print writes production_card_print_failed (a card carries no stamp). The lineup reloads and the machinist gets the "Ask Roger" toast.
**Why:** CC's A2 flag: with 06a's record-before-print, a failed print would leave "Printed … by" and no paper. Verified in Node against a stubbed Supabase: the previous stamp is restored, the guard holds, a never-printed job returns to never-printed, a newer stamp is left alone and the failure still logged, and the card path touches no stamp. Also answered this round, no change: a 40-row traveler printed through the pack CSS (headless Chromium) runs to 3 landscape pages with every row and the notes box present.

### D-TKIOSK-11b — A print copy is always one page (2026-10-08; amends D-TKIOSK-11a)
**What:** skynet-print-copy 1.2. After the first export, if the copy runs past one page, the printed sheet is set to fit 1 page wide by 1 page tall (LibreOffice ScaleToPagesX/Y = 1 — Excel's "Fit Sheet on One Page") and exported again. A card that already fits is left exactly as it was. The result, the S3 metadata (fit-one-page) and the sweep's report (fit_one_page count) record when a card was shrunk. 1.2's sweep redoes every copy made by an older converter version.
**Why:** Matt, Oct 8: a production card must always print on one page. J-000203's card (223 SK2003-10C1 Flange REV4.xlsx) printed as 2 pages at the kiosk (audit production_card_printed, pages 2): the frame's bottom border and the footer landed on page 2. The card prints at a fixed scale that fills Excel's page with no slack; LibreOffice's slightly taller rows, plus the footer room 1.1 reserves, pushed the last bordered row over. Reproduced in the sandbox with a 40-row fixed-scale card: 2 pages on 1.1; 1 page on 1.2 with every row, the bottom border and the footer. Cards that already fit gave word-for-word identical output on 1.1 and 1.2. Also recorded: Matt's A3 pass on TEST, Oct 8 — J-000161's pack printed its Excel card from the print copy, the card button printed one page, a new Excel card uploaded to J-000174 printed in its pack, every print stamped and audited, no failures.

### D-TKIOSK-08 — Setup prompt after printing (2026-10-09)
**What:** After a travel pack prints for a queued (assigned) job, the confirmation asks "Put J-… in setup on <machine>?" — Start Setup / Not yet. It is offered only to machinists and admins (any PIN can print), and only when the machine has no job in setup or running; otherwise the confirmation names the job still running. A job that is not first among the machine's queued jobs shows "isn't next in line — J-… is" and the button reads Start Setup anyway — the machine kiosk's out-of-order rule as one inline confirm. Start Setup → lib/jobSetup.js startJobSetup: re-checks the machine is free; writes setupUpdateData (status in_setup, setup_start, assigned_user_id = the PIN'd machinist, updated_at) guarded on status = 'assigned', so a job already started at the machine is never re-stamped; logs idle time (logMachineIdle); inserts audit_logs job_setup_started {source: traveler_kiosk}. The machine tablet picks the change up live through its kiosk-jobs realtime channel. Setup only — no Start Production. "Not yet" closes; the machinist can still start at the tablet. Kiosk.jsx now builds its normal-branch fields with setupUpdateData and logs idle time with logMachineIdle — same behaviour, one definition shared by both kiosks.
**Why:** Matt, Oct 7: prompt the machinist to put the job in setup right after printing; setup only. Verified in Node against a stubbed Supabase: setupUpdateData equals the machine kiosk's old normal-branch object; the machine-busy and already-started refusals write nothing; idle minutes and the audit row are correct. TEST: no CHECK or trigger on audit_logs; in_setup is a valid job status.

### D-TKIOSK-10 — A never-printed job is not stale (2026-10-09)
**What:** jobMerge.js isPaperworkStale returns false when traveler_printed_at is NULL: a job never printed has no paper to be wrong, and it prints current at the Traveler Kiosk. Printed-then-changed is unchanged — the Compliance Review "Traveler Outdated" worklist (fetchStalePaperworkJobs) lists it, the machine tablet's banner shows it ("Reprint it at the Traveler Kiosk, or get compliance sign-off…"), and the kiosk lineup flags "Changed since last print". The worklist header now reads "Printed before a change — reprint or acknowledge, not a gate". JS only; there is no SQL twin.
**Why:** With printing at the point of use (D-TKIOSK-01), most jobs stay unprinted until the machinist prints them; counting them as stale would fill the worklist with paper that does not exist. PROD's worklist was empty on Oct 7, so nothing visible moves at cutover. Verified in Node: never printed + changed → current; printed then changed → stale; changed then printed → current; acknowledged → current; never changed → current.

### D-TKIOSK-06c — Pack page margins live inside the page (2026-10-09; amends D-TKIOSK-06)
**What:** PACK_CSS sets every named page (trav, docp, docl) to margin 0 and carries the margin as section padding: the traveler keeps 0.5 in on every page it runs to (box-decoration-break: clone); document pages keep 0.25 in (section.docp 8.5 × 10.9 in, section.docl 11 × 8.4 in), so the image boxes stay 8 × 10.4 in and 10.5 × 7.9 in.
**Why:** Matt's Oct 9 test print of J-000246 carried Chrome's own header and footer — date, page title, localhost:5173/traveler-kiosk and "1/4". Chrome prints those in the page margin; with no margin it has nowhere to put them. Measuring the old CSS in headless Chromium also showed that after a traveler page with 0.5 in margins, landscape drawing pages rendered at about 81% of their box, and a portrait drawing sat flush against the left paper edge (0 pt — inside the printer's clipping zone). With margins as padding, every drawing lands exactly in its box: portrait 18 pt each side, landscape centred, 0.25 in at the top. A 40-step traveler keeps 0.5 in on its second page. Matt's pass on paper, Oct 9: approved. If Chrome's header and footer ever reappear, the fallback is the Chrome policy PrintHeaderFooter = false on the kiosk PC.

### D-TKIOSK-14 — Traveler layout: slightly smaller type, Step column fits (2026-10-09)
**What:** lib/traveler.js buildTravelerBodyHTML, so every surface's traveler (Print Package, Compliance Review, Finishing, Mainframe, the machine kiosk, PrintTraveler, the Traveler Kiosk). Fonts about 10% smaller: title 28→24 px, header grid 17→15, the step, genealogy and customer-order tables and Notes 16→14, footer line 13→12. Step table colgroup: Step 4%→6%, Process 25%→23%. Step, Type, Qty and Operator headers centred to match their centred cells. Dead per-cell pixel widths removed (table-layout:fixed takes widths from the colgroup). Row heights unchanged, so there is still room to write. The file's header comment corrected: PrintPackageModal uses this builder too.
**Why:** Matt, Oct 9: reduce the font size a tiny bit and make the columns align with the headers — "Step" was protruding into column two. The Step column was 4% of the 10 in width (about 38 px); bold "Step" plus its padding needed more (CC measured 43 px needed in a 37 px column; the new column is 57 px). Verified in headless Chromium on a J-000246-shaped traveler (5 steps, the genealogy, 5 customer orders). Matt approved the layout on paper, Oct 9.

### D-KSTC-35 — Kit Entry quantity: one entry logs a block of identical kits (2026-10-09)
Customer POs regularly carry 5–10 of the same kit and each one was a separate Kit Entry. Kit Entry gains a Quantity field (default 1, cap 25, both modes, validated before the kiosk PIN pad like every other required field). The save calls a new wrapper RPC, public.kit_assign_and_log_many(<the 12 kit_assign_and_log args>, p_qty) RETURNS TABLE(lot_id, lot_number, book_code), which calls kit_assign_and_log p_qty times inside one transaction: the kit_books FOR UPDATE lock taken by the first call is held to commit, so the block is contiguous and gapless, and any failure rolls back every lot — never half a PO logged. kit_assign_and_log is untouched (TEST md5 5d9a8090b559f023a6c327b9b58ba4b1); quantity 1 goes through the same wrapper, so there is one save path and the RPC is the integrity boundary for the ceiling too (0 and 26 refused by name). Grants per D-KSTC-13. Every field on the form applies to every kit in the block, including the staged kit_sale_line_id — several lots on one SO line is already the model (D-KSTC-24; PROD lines carry up to 10). Slip on a block: component lots recorded on every lot (idempotent RPC; a partial failure reports "recorded on N of M kits" and is repaired from the Packing Slip tab), the file uploaded once under the first lot's folder with one kit_stc_documents row per lot (attachSlipDocumentToLots; no unique key on file_path). STC-at-entry is single-kit only because a request names one aircraft: the checkbox is disabled for a block with a pointer to Log STC, and wantsStc carries the same rule into the save. The Quantity field echoes the resolved SO line (qty_ordered and active lots already on it) and turns amber, never blocking, when the entry would exceed what the line ordered. Kit # shows the advisory range; the confirmation shows the range headline, one chip per number and "N kits"; the PIN pad reads "Log SK203 kits ×N". The Quantity field starts empty behind a "1" placeholder and blank reads as 1 — the D-KIOSK-ZERO01 class, no pre-filled digit for the caret to land in front of — focus selects a typed value, and text the browser itself rejects in the number field (validity.badInput) is refused at save instead of being read as blank — tracked on onInput as well as onChange, because React skips onChange when the sanitized value stays blank and "e" on a fresh field never reached the check (found by CC's headless test); reset returns it to empty. A failed logged-lot count renders as "—" and never as 0, so the amber note is silenced only by a real number. Migration Docs/migrations/2026-10-09_kit_assign_and_log_many.sql — applied to TEST 2026-10-09 (smoke: 3-kit block 100137–100139 contiguous from the live max 100136, 0 and 26 refused, rolled back, 0 rows left); PROD at promotion, before main is pushed.

### D-KSTC-36 — Kit Entry leads with the kit part number (amends D-KSTC-11) (2026-10-09)
Kit Entry's Kit Name typeahead, post-pick confirmation and saved-entry confirmation now lead with the kit part number (SK203C172P-FW4), with the kit_skus description as the second line or in brackets. D-KSTC-11 made the typeahead description-first on the expectation that real kit names would arrive in kit_skus.description from Fishbowl; what arrived is Fishbowl's product text, which describes the hardware rather than the kit and is not unique — on PROD 2026-10-09, 36 descriptions were each shared by two or more of the 399 active kits (187 kits in all; e.g. "SK40S5S Phillips - Complete Kit" is seven kits, including SK203C172P-RS4, -XP4, P4 and PQ4), so the bold line could not tell the clerk which kit she was picking. The bench searches by part number, and every other Kit Registry surface (Search typeahead, lenses, drawer) already leads with it; Kit Entry was the only exception. Display only: the typeahead still matches part number and description, and nothing that saves changes. Reported by Matt from a Kit Entry screenshot.

### D-KSTC-37 — Bench kits get their component lots from Fishbowl's shipment records (2026-10-09)
Not one packing slip had been recorded since the registry went live, so the 233 bench-logged kits (source 'skynet', 2026-08-05 .. 2026-10-09) had no component lots. Fishbowl holds them: a shipped item's lot is in its tracking history, trackinginfo.recordId = shipitem.id AND trackinginfo.tableId = 1555030112 (shipitem.tagId is cleared once a shipment ships; tableId -1515431424 is the pick history). Calibrated on SO 16373 against the 21 lots the August backfill recorded -- an exact match on line, lot and quantity. Kit membership is Fishbowl's own: a line belongs to a kit only when kititem lists it for that kit AND every line between the kit header and it is also a member (the packing slip's indentation; the same rule as D-FB-29) -- the nearest-header rule alone would have attached loose parts sold after a kit (SO 19400: 14 loose parts after a 4-part RV-OD1). New mirror public.fb_shipment_lots (PK fb_shipitem_id + lot_number; RLS on, no policies) and public.kit_attach_fb_shipment_lots(p_dry_run DEFAULT true) (SECURITY DEFINER; NULL uid or admin/compliance/integration; anon revoked), which attaches every Shipped kit-member lot to the bench kit lots on the same SO (digits) with the same kit part number -- every kit of one type on one SO receives that kit group's set (D-KSTC-24) -- with source 'fishbowl_backfill', a part+lot on several shipped items collapsed with qty summed (the order line's quantity, not per kit), parts the registry BOM lacks flagged needs_review rather than dropped, ON CONFLICT DO NOTHING so reruns are idempotent; its report lists unmatched bench lots by reason and kits Fishbowl shipped against kits logged (any source). Loaded from the Fishbowl rev 5 query (2,571 rows) and applied on PROD 2026-10-09: 225 of 233 bench kits, 2,495 rows, 0 BOM flags (all 714 kit/part pairs on the registry BOM), rerun 0 -- exactly the independently computed expectation. Unmatched, left for the office by Matt's choice: 4805 (SO 18592SG, nothing shipped), 4864/4865 (SO 19400 not yet shipped -- attaches on a later load), 8312 (logged on SO 18727-03, which shipped no kit; likely a duplicate of 8304), 8344/8345 (logged "C182-FTL2R"; Fishbowl shipped C182-FT2LR), 100090 (logged SK203C172P4; SO 18423 shipped SK203C172PQ-SD4), 100105 (SO 18719 shipped no kit). The shipped-vs-logged list's only true post-go-live gap is SO 18716 (7 SK203C172P4 shipped, 6 logged); tool sets (SK4P3-T26, SK4002-TS2) are not registry items and come off that check (Matt), and July shipments predate the bench. TEST: proven on a six-SO subset, then restored to baseline. Files: Docs/migrations/2026-10-09_kit_fb_shipment_lots_step1_schema.sql, _step2_load.sql, _step3_attach.sql; Fishbowl query 2026-10-09_FISHBOWL_kit_component_lots_READONLY.sql (rev 5). The bridge's shipments poller (next round) writes the same mirror and calls the same function.

### D-KSTC-38 — Packing-slip upload retired behind a flag (2026-10-09)
The Kit Entry slip upload and the Packing Slip tab (D-KSTC-28/29) go behind FEATURES.KIT_PACKING_SLIP, false. The slip was a printout of Fishbowl's own shipment data that someone had to photograph and an AI had to read back; no slip was ever recorded on PROD, and Fishbowl now supplies the same lots directly and exactly (D-KSTC-37). Code, components and the PROD database pieces stay, so the upload can return as a manual fallback by flipping the flag; the packing-slip-extract Edge Function remains TEST-only. Matt's decision, 2026-10-09.

### D-FB-54 — Bridge 1.9.0: shipments poller, every logged kit gets its component lots from Fishbowl (2026-10-09)
**What:** A new step in every cycle, after inventory: the SOs the revision tail touched (picking, packing and shipping all touch soitem) and the SOs the reconciler refetched are queued, and up to SHIPMENTS_MAX_SOS (100) are read per cycle with the 2026-10-09 calibrated rev 5 query (D-KSTC-37) scoped by SO id -- the lot from trackinginfo (recordId = shipitem.id, tableId 1555030112, tracking type 'Lot Number'), kit membership from kititem, contiguous under the nearest kit header. Rows go to fb_shipment_lots through fb_upsert_shipment_lots (SECURITY DEFINER, _fb_gate integration/admin, upsert on fb_shipitem_id + lot_number, in-batch DISTINCT ON, source 'bridge', stamps fb_sync_state.last_shipments_at); kit_attach_fb_shipment_lots(false) then runs after any cycle that wrote rows and at least every SHIPMENTS_ATTACH_MS (15 min), so a kit logged after its order shipped still picks up its lots. At start-up and nightly (products slot) every SO with a shipment shipped in the last SHIPMENTS_SWEEP_DAYS (14) is re-queued, so an outage, a deploy or a failed read loses nothing. An SO leaves the queue only after its read succeeded; a failure keeps the queue and stands the step down 15 min, never touching the SO tail. Flags: SHIPMENTS_ENABLED (only literal false disables), SHIPMENTS_DRY_RUN (only literal true enables -- reads, logs five sample rows, attach as SkyNet's self-rolling-back dry run). One-shot: npm run mirror:shipments. Every lot of every shipped item is mirrored, not only kits (useful traceability, ~25 rows per SO); the attach uses kit members only. Membership deliberately keeps the rev 5 rule (any kititem row) rather than D-FB-29's kitItemTypeId 10 filter, because that is the rule calibrated against the registry BOMs (0 of 714 kit/part pairs off-BOM).
**Why:** Matt, 2026-10-09: no packing slip was ever uploaded; Fishbowl already holds the lots exactly, so the bench should not have to transcribe them (D-KSTC-38 retires the upload).
**Files:** tools/fishbowl-bridge/src/shipments.mjs (new), src/shipments.test.mjs (new), src/queries.mjs, src/skynet.mjs, src/index.mjs, src/config.mjs (1.9.0), package.json, .env.example, README.md. SkyNet side: Docs/migrations/2026-10-09_D-FB-54_fb_upsert_shipment_lots.sql (TEST applied 2026-10-09 by Claude, smoke SMOKE_OK; PROD by Matt before the deploy). Review route per cheatsheet section 11: PC against TEST with SHIPMENTS_DRY_RUN=true, then a real TEST load (SHIPMENTS_SWEEP_DAYS=70 npm run mirror:shipments), then the PROD migration, then skyserver.

## Giza Program Tracker — Sprint 15 (2026-10-12)

Plan: S15_Implementation_Plan.md v1.1. Batch A of three (dry-film finishing). Batch B is the Giza Dashboard with the final-lot register; Batch C is manual cert creation in the Cert Repository, scoped after A and B are live.

### D-GIZA-01 — Standalone program tracker, not the assembly round (2026-10-12)
**What:** The SK21077-5 (Giza, sold as MS21077-5) nutplate program is tracked by its own tables — programs, program_parts, program_ledger, program_final_lots, dry_film_lot_map — with no work orders, work_order_assemblies, Fishbowl MO or Assembly-module coupling. Migration Docs/migrations/2026-10-13_giza_tracker.sql (TEST applied 2026-10-12 by Claude; PROD by Matt after the Batch A review).
**Why:** Matt, Oct 12: the assembly re-enable round will not be far enough along and this is needed immediately — the program is far behind schedule and invisible in SkyNet because nothing on it is machined in-house. The ledger's stage keys map one-for-one onto the assembly round's rows later; nothing has to be undone.

### D-GIZA-02 — Kiosk batch = one oven load (2026-10-12)
**What:** A dry-film batch is one oven load: default quantity programs.oven_load_qty (618 = 6 pans × 103), editable; created at Paint; one oven at Bake. Station view gains a Dry Film row: Paint, then one column per commissioned oven.
**Why:** Mirrors the tank model exactly, so James's clicks stay the same shape. Matt: go with the default and see how it goes; a paint-run batch with oven loads underneath is a Batch A2 if 618-piece batches cost too many clicks.

### D-GIZA-03 — Dry-film FLN assigned at bake, keyed on (plating lot, dry-film lot) (2026-10-12)
**What:** A dry_film batch carries no FLN at creation. When Bake completes, assign_dry_film_fln(send_id, operator_id) looks up dry_film_lot_map(plating_lot_number, dry_film_lot_number); if present it reuses that FLN, else it mints FLN-NNNNNN from finishing_lot_seq via next_finishing_lot_number() and records the pair (ON CONFLICT DO NOTHING, then re-select, so two ovens finishing the same pair cannot mint twice — one sequence value is skipped). Written to finishing_sends.finishing_lot_number and jobs.finishing_lot_number. The kiosk calls it BEFORE the completion write so a refused assignment leaves the batch in Bake. Rehearsed in scratch: FLN-100263 reused for a second load of the same pair, FLN-100264 for a new dry-film lot, idempotent re-call leaves the sequence alone.
**Why:** Matt, Oct 12: the lot is generated after the bake, based on the lot assigned after Electrolab plus the dry-film lot — as long as those are the same it is the same finishing lot — and the existing FIN/FLN scheme is fine.

### D-GIZA-04 — Plating leg tracked in the program ledger, not Outsourced Operations (2026-10-12)
**What:** Ashley logs sent_plating (qty, nut lot, expected return) and returned_plating (qty, the plating lot receiving assigned, the nut lot it came from) in the Giza tracker. Outsourced Operations is untouched.
**Why:** Matt: tracker-only for simplicity. Outsourced Operations is built around job batches and consolidation groups; wiring a program lot into it belongs in the assembly round. The ledger captures enough to migrate later.

### D-GIZA-05 — Movement ledger, soft-void only (2026-10-12)
**What:** program_ledger holds one row per move (received, washer_inserted, sent_plating, returned_plating, assembled, bagged) with lot, ref lot, vendor, PO, expected return, entry date, final lot, done-by initials. Written only through program_log_entry / program_void_entry (SECURITY DEFINER; admin or order_processor; NULL uid passes for the SQL Editor). Voids keep the row with reason and user. Bucket occupancy and daily throughput derive from it in v_program_pipeline / v_program_daily; a negative bucket is never blocked at entry, it renders as over-moved.
**Why:** Matt: ledger. The AS9100-grade record is the movement with its lot, not a daily snapshot.

### D-GIZA-06 — Receiving keeps assigning lots by hand; tracker records them as typed (2026-10-12)
**What:** Nut lots (from Asia) and plating lots (back from Electrolab) are assigned in the receiving area as today and typed into the tracker. component_lots and the Cert Repository are untouched until Batch C.
**Why:** Matt, Oct 12: the lot numbers are being assigned in receiving manually — don't mess with that at this stage.

### D-GIZA-07 — Ovens are finishing machines with finishing_role (2026-10-12)
**What:** machines.finishing_role text CHECK ('tank','oven'). FIN-1/FIN-2 backfilled 'tank'. OVEN-1..4 inserted beside FIN-1 (same location_id, display_order +10..+40, machine_type 'finishing', kiosk_enabled false, model 'Dry film cure oven'); OVEN-1/2 commissioned, OVEN-3/4 not until they arrive. Finishing.jsx splits finishingMachines into finishingTanks (role ≠ 'oven', so a NULL role still behaves as a tank) and finishingOvens; the tank picker and the oven picker never show each other. Mainframe's finishing-station heuristic (getSecondaryConfig) also matches 'oven'.
**Why:** Scheduling, the Production Display and the Mainframe all already special-case machine_type = 'finishing', so ovens under that type cannot leak into the scheduler; a new brand value would have (D-MAY17-02). Knock-on: ovens appear on the Mainframe finishing strip and the kiosk header strip immediately.

### D-GIZA-08 — Giza Dashboard access (2026-10-12)
**What:** /dashboards/giza in the Dashboards menu for every role (SKY56 pattern); Log, Void and the final-lot actions for admin + the order_processor additional role (roles.js canLogProgramTracker), enforced server-side by _program_gate() in every write RPC. Batch B.
**Why:** Everyone needs to see where the program stands; Ashley (order_processor) and Matt write.

### D-GIZA-09 — Painted / Baked derive from finishing_sends (2026-10-12)
**What:** v_program_pipeline reads dry-film batches linked by finishing_sends.program_id: painted = Σ incoming_count, in_paint / in_oven by finishing_stage while in_finishing, baked = Σ verified_count of finishing_complete sends, dry_film_loss = completed incoming − baked. Nothing from the kiosk is ever written into program_ledger. program_plating_lots() nets painted quantity off each returned plating lot for the kiosk picker.
**Why:** One source of truth for the kiosk stages; no twin writes to drift.

### D-GIZA-10 — Dry-film lot: 5-digit, persisted like the chemical drums (2026-10-12)
**What:** finishing_sends.dry_film_lot_number, required to create a dry_film batch, pre-filled on the New Job modal from the most recent dry-film batch (getLastDryFilmLot, the getCurrentChemicalLot pattern), editable when the can changes.
**Why:** Matt: the dry-film lot is a 5-digit number just like the other chemicals James tracks.

### D-GIZA-11 — Shipped comes from the Fishbowl mirror (2026-10-12)
**What:** v_program_demand = Sale lines (type_id 10) of programs.fb_product_num on non-removed SOs of status 10/20/25 whose customer_name ILIKE the program's customer_match; ordered / fulfilled / open / due / days late per line. Nobody types shipments.
**Why:** The mirror already carries SO 15548 / MS21077-5: 145,020 ordered, 10,251 shipped, 134,769 open on TEST (Oct 6 mirror).

### D-GIZA-12 — Cure record on the batch (2026-10-12)
**What:** Paint → Bake opens an oven pick with the temperature (default 350 °F, editable); the move writes machine_id = the oven, bake_temp_f, stage_started_at = cure start; finishing_completed_at is the cure end. The Job view shows a 120-minute countdown from stage_started_at (green when elapsed) on the 30 s tick. The Bake header shows the oven name as Treatment shows the tank.
**Why:** The cure time/temperature is the record Batch C's cert will cite; the countdown is what James actually needs at the oven.

### D-GIZA-13 — Manual certs are Batch C (2026-10-12)
**What:** Manual cert creation in the Cert Repository for outsourced/purchased products — scoped after Batches A and B are live on PROD. Discovery needs one cert Roger produces for Giza today, whether it is per shipment / per FLN / per SO line, and who signs. Everything the tracker captures in A and B (nut → plating → dry-film → FLN → final lot, oven, cure in/out, °F, torsion, inspector) is chosen so the cert needs no re-entry.
**Why:** Matt, Oct 12: the Cert Repository runs off own-produced products; Giza requires full certs and Roger builds them by hand outside SkyNet. Build it after Finishing and the Dashboard.

### D-GIZA-14 — Final lot register replaces the paper MS21077 Platenut Assembly sheet (2026-10-12)
**What:** program_final_lots: one row per bag lot, number from a per-program integer counter programs.final_lot_next (seeded 3007; the sheet's last used row is 3006), reserved by program_open_final_lot (SELECT ... FOR UPDATE on the program row). Lots 3001–3006 seeded as status 'historical' for Ashley to complete from the paper. Assembled ledger entries land in an open lot (date / qty / done-by, no three-cell limit); bagged entries reference a closed lot and default to its number. Batch B renders the register and the bag label.
**Why:** Matt, Oct 12: when a lot finishes final assembly a lot number following the sheet's sequence must be produced as the final lot that goes on the bags — built into the dashboard.

### D-GIZA-15 — The number is reserved at open, becomes the bag lot at close (2026-10-12)
**What:** Opening a lot takes the next number so the floor can label bins while the lot fills over several days (3003 took 1,570 on 6-23-26 and more on 6-27-26); program_close_final_lot freezes quantity = Σ assembled entries and makes it the bag lot. Mint-at-close instead would be a one-line change in program_open_final_lot / close.
**Why:** Matches how the paper row is used; stated to Matt as the default with the alternative, Oct 12.

### D-GIZA-16 — Lot close record (2026-10-12)
**What:** program_close_final_lot(lot, cage_lot, retainer_lot, insert_lot, torsion jsonb {t1_qty,t1_inlbs,t2_qty,t2_inlbs}, inspected_by, notes): Cage / Retainer / Nylon Insert lots recorded as picked; finishing_lots = the FLNs on the assembled entries; plating_lots derived through dry_film_lot_map; nut_lots derived from the returned_plating entries' ref lots; quantity frozen. program_reopen_final_lot is admin-only and refused once anything is bagged; voiding an assembled entry on a closed lot is refused (reopen first). program_update_final_lot edits the recorded details, and quantity / the nut chain only on historical lots. Rehearsed in scratch: close → 800 with two FLNs / two plating lots / two nut lots; reopen, void one entry, re-close → 600 with the chain reduced to match.
**Why:** The sheet's columns, with the nut columns derived instead of typed — the one place the register is stricter than the paper is where the data already exists in SkyNet.

### D-GIZA-17 — Shipped baseline at tracker start (2026-10-12)
**What:** programs.shipped_baseline numeric, set by the seed to the mirror's Σ qty_fulfilled on the program's Sale lines at that moment (10,251 on TEST). v_program_pipeline exposes shipped_since_start = fulfilled − baseline and waiting_ship = bagged − shipped_since_start; open_qty stays ordered − fulfilled (all-time).
**Why:** Found in the migration rehearsal: without it the 10,251 pieces shipped before the tracker existed would be subtracted from tracker-era bagging and waiting_ship would start at −10,251.

### D-GIZA-07a — Finishing PIN session anchored to the first tank by code (2026-10-12; amends D-GIZA-07)
**What:** Finishing.jsx's two session-anchor queries (the realtime displaced-session watcher and the sign-in that records the kiosk_sessions row) both select machine_type 'finishing' AND finishing_role 'tank', active and commissioned, ORDER BY code, LIMIT 1 — FIN-1 on both projects. loadMachines stays unlimited.
**Why:** CC's Batch A report: with ovens added as finishing machines the unordered "first finishing machine" could be an oven, and because the watcher and the sign-in queried separately they could pick different rows, in which case a displaced finishing session was never logged out. Ordering both on the same filter makes them agree.

### D-GIZA-09a — A program's dry-film batches must be the program's part (2026-10-12; amends D-GIZA-09)
**What:** On the New Job modal, choosing Dry Film with a single active program, or picking a program, fills the part from programs.primary_part_id when no part is chosen; a mismatch shows a red line under the Program select and handleSubmitNewJob refuses it with the program's part number. Program = "Not a tracked program" accepts any part. Client-side only for v1.
**Why:** CC's Batch A report: primary_part_id was loaded but unused, so a wrong part linked to the Giza program would be counted in v_program_pipeline's painted / baked buckets.

### D-GIZA-12a — Standalone "Source:" line reads the job, not the batch's machine (2026-10-12; amends D-GIZA-12)
**What:** The Job view's standalone source line uses jobs.assigned_machine_id (the machine the parts came from) and then source_description; finishing_sends.machine_id is no longer consulted there.
**Why:** CC's Batch A report: once a dry-film batch moves into Bake its machine_id is the oven (by design, D-GIZA-12), so the card read "Source: Oven 1"; a received full-finishing batch already read its tank the same way. The job keeps the true source.

### D-GIZA-09b — applyProgramPart skips an inactive part (2026-10-13; amends D-GIZA-09a)
**What:** Finishing.jsx applyProgramPart returns without filling the part when the program's primary part has is_active = false, matching the New Job part picker, which refuses inactive parts.
**Why:** CC's Batch A2 report. No exposure at the time (all four SK21077-5 parts active on TEST and PROD, read-only check Oct 12); closes the gap before it can matter.

### D-GIZA-18 — Giza Dashboard (2026-10-13; Batch B)
**What:** /dashboards/giza, a standalone office-session route opened from the Dashboards menu like the other dashboards, visible to every signed-in user, self-gated by FEATURES.PROGRAM_TRACKER. Files: src/pages/dashboards/GizaDashboard.jsx (shell + GizaBoard + EntryModal + LotModal), src/lib/programTracker.js (one parallel bundle read: program, program_parts, v_program_pipeline, v_program_demand, v_program_daily, v_program_final_lots, the last 5,000 ledger rows, the program's dry-film finishing_sends, fb_sync_state; plus the RPC wrappers), src/lib/programTrackerMath.js + .test.mjs (pure: lot balances per stage, plating lots net of painted, FLNs net of assembled, bag-ready lots, the FLN → plating → nut close chain, 7-day rates, constraint, forecast, bag label HTML). Panels: KPIs, a ten-bucket pipeline (oldest waiting lot per bucket, amber > 7 days, red > 14; a negative bucket renders red "over-moved", never blocked), demand per SO line, components (received / used / on hand, buildable sets, insert cover), forecast & capacity, a 14-day throughput grid, the final-lot register and the ledger (filter by stage and text; voids struck through with who and why). 60 s poll, 30 s tick for the oven countdowns. The entry modal offers the lots waiting at each step with what is left of each, defaults the quantity to the lot's remainder, warns (never blocks) on an over-move or an unknown lot, and quick-picks recent initials. Writes: canLogProgramTracker (admin or order_processor, not read-only) in roles.js; reopen is admin-only.
**Why:** Plan v1.1 §7.2. One bundle read keeps the page consistent after every write; the pure split is what lets the math be tested without Supabase. Server-rendered smoke test of the board, all six entry stages and both lot modals passed before delivery.

### D-GIZA-19 — Bag label (2026-10-13)
**What:** Closed lots print a 4 in × 2 in label from a self-contained print window (the PartHistoryModal / ComplianceReview window.open pattern): SKYBOLT AEROSPACE FASTENERS in Skybolt red #B8222E, Arial; part = programs.final_lot_label (MS21077-5); the lot number large; the frozen quantity; the close date. Nothing else — no certification marks or claims; what a Giza cert must state is Batch C's to settle with Roger.
**Why:** D-GIZA-14: the number SkyNet produces at close is the final lot that goes on the bags. Brand per the organization rules.

### D-GIZA-20 — Forecast method and its stated assumptions (2026-10-13)
**What:** Constraint = the flow stage (washer → bagged) with the lowest average pieces per calendar day over the last 7 days; a stage with no movement counts as zero and is the constraint. Projected finish = open qty ÷ that rate, rounded up to whole days. Oven capacity = commissioned ovens × programs.oven_load_qty × FEATURES.PROGRAM_OVEN_LOADS_PER_DAY (4). The card prints both assumptions: loads per oven per day is a setting, not a measurement, and the projection ignores pieces already downstream of the constraint.
**Why:** Matt asked for a clear view of where the program stands against SO 15548; the forecast is only useful if its basis is visible, and James's real oven cadence is not yet known.

### D-GIZA-02a — Dry-film batch quantity defaults to the picked plating lot (2026-10-13; amends D-GIZA-02)
**What:** The Dry Film New Job no longer pre-fills programs.oven_load_qty (618). Picking a plating lot from the dropdown, or typing one that exactly matches a lot returned by program_plating_lots(), sets Quantity to that lot's remaining-to-paint (setDryFilmPlatingLot). When Quantity differs from the lot's remaining, an amber line under Quantity states how many fewer ("the rest stays waiting for paint") or more ("check the count"); Start Batch is never blocked. An unknown lot leaves Quantity untouched. programs.oven_load_qty stays for the dashboard's capacity line.
**Why:** Matt, Oct 13, from testing: the kiosk defaulting to 618 was wrong for how James works — selecting a lot should default to that lot's amount, with a warning if he changes it. Knock-on, stated to Matt: a batch still goes to one oven at Bake, so a lot larger than an oven load is recorded against one oven unless James splits it by entering a smaller quantity (the remainder stays on the lot for the next batch).

### D-GIZA-18a — "Washer in" renamed "Insert nylon" (2026-10-13; amends D-GIZA-18)
**What:** Display text only: STAGE_LABELS.washer_inserted = 'Insert nylon'; the pipeline's Received bucket reads "awaiting nylon insert" and the next bucket "Insert nylon · done · awaiting plating"; the Log button reads "Log insert nylon"; the Components line reads "nuts awaiting nylon insert". The stage key washer_inserted is unchanged in program_ledger, the views, the RPCs and the code.
**Why:** Matt, Oct 13: the floor calls the step Insert Nylon. Renaming the key would mean a CHECK-constraint and view change for no behavioural gain.

### D-GIZA-21 — A bag lot is a branch; a Steel Nut Receipt creates it (2026-10-14; supersedes D-GIZA-14's manual Open and D-GIZA-15)
**What:** program_log_entry on a steel-nut receipt creates the next lot from programs.final_lot_next (_program_new_branch, SELECT … FOR UPDATE on the program row) and records the receiving lot as the lot's nut_lot. Component receipts (cage, retainer, nylon) create no lot. program_open_final_lot is dropped; nobody opens a lot by hand. Historical 3001–3006 stay as they were. Migration Docs/migrations/2026-10-14_giza_branches.sql (TEST applied 2026-10-14 by Claude after the TEST-only reset; PROD by Matt at deploy).
**Why:** Matt, Oct 13, from Batch B testing: lot 3007 had two FLNs registered under it; a bag lot must be one unbroken trail and lots must not be opened manually — as branches form, a new lot is generated and the trail begins again. The receiving lot stays recorded as the nut lot (Matt, call 2).

### D-GIZA-22 — What splits a lot (2026-10-14)
**What:** _program_route decides every move out of a lot: a lot with no value yet for the step's attribute takes it; the same value stays in the lot; a different value lands in a new lot (split_reason nylon_lot, plating_lot, dry_film_lot, cage_lot, retainer_lot or component_lots). The child inherits only the attributes upstream of the split step and gets the new value; a repeat of the same deviation reuses the active child holding that exact trail. Moving only part of a lot's quantity never splits it. Every lot therefore has exactly one nut lot, nylon lot, plating lot, dry-film lot / FLN, cage lot and retainer lot; two lots may share an FLN (same plating + dry-film pair), no lot holds two. Remnants are lots too — no size threshold.
**Why:** Matt, Oct 13, calls 1 and 3: split on plating, dry-film, nylon, cage and retainer lots; quantity alone never splits; no remnant threshold. The paper sheet's mixed rows (3005's two retainer lots, 3006's two cage lots) are what this prevents.

### D-GIZA-23 — Lot buckets come from moves in and out (2026-10-14)
**What:** program_ledger rows carry from_lot_id (the lot the pieces left) and final_lot_id (the lot they landed in; differs on a split); assembled rows also carry cage_lot and retainer_lot. v_program_final_lots computes each lot's buckets — waiting_insert, waiting_plating, at_electrolab, waiting_paint, in_paint, in_oven, waiting_assembly, assembled_qty — as moves into the lot minus moves out of it; dry-film batches count as painted from program_lot_id and baked into program_dest_lot_id. Program totals in v_program_pipeline equal the sum of the lots (rehearsed).
**Why:** A split is a move, so the parent's bucket drops and the child's fills without a second entry; nothing on the page recomputes balances.

### D-GIZA-24 — A dry-film batch belongs to a lot (2026-10-14)
**What:** finishing_sends.program_lot_id = the lot James painted from; program_dest_lot_id = the lot it landed in at bake (a different dry-film lot splits it there, in assign_dry_film_fln). The Finishing Dry Film picker lists one row per lot ("Lot 3007 · TEST-52030 — 1000 left to paint"); picking one sets the plating lot and the quantity (D-GIZA-02a). A typed plating lot attaches to a lot only when exactly one lot has it; otherwise assign_dry_film_fln finds the lot holding that plating lot at bake.
**Why:** Matt's rule that the same plating + dry-film pair is the same finishing lot (D-GIZA-03) still holds; the lot now records which branch those pieces belong to.

### D-GIZA-25 — Close, and pieces after close (2026-10-14; amends D-GIZA-16)
**What:** Close takes the torsion test and inspector only — the trail is already on the lot — freezes quantity = assembled into the lot, and copies the trail into nut_lots / plating_lots / finishing_lots for Batch C. Any move out of a closed lot (leftovers still upstream or baked) continues as a new lot (split_reason after_close). Reopen (admin) is refused once that has happened. A lot's trail is not editable after the fact (fix by void and re-log while active); historical lots stay fully editable.
**Why:** The number on the bag must keep meaning one trail and one frozen quantity.

### D-GIZA-26 — No Bagged step (2026-10-14)
**What:** The bagged stage is removed from program_ledger's CHECK and the RPCs. Assembled = bagged. v_program_pipeline.waiting_ship = assembled − shipped_since_start; the pipeline card reads "Assembled & bagged — awaiting ship" (one lot: "in this lot").
**Why:** Matt, Oct 13: get rid of the bagged step; assume that once it's assembled, it's bagged.

### D-GIZA-27 — Dashboard by lot (2026-10-14; amends D-GIZA-18)
**What:** A lot selector over the pipeline: "All lots — Pipeline" (program totals, Shipped card, Log steel nut receipt) or "Branch (3007) Pipeline" (that lot's buckets, its trail and where it came from; its log buttons preset the lot). "Received" reads "Steel Nut Receipt". The register replaces the paper sheet with Lot · Status · From (receipt / parent lot · reason / paper sheet) · Nut · Nylon · Plating · FLN · Cage · Retainer · In process · Qty · Torsion · Insp; void lots are hidden and counted. The entry modal lists only lots with pieces waiting for that move, defaults the quantity to it, and warns before saving when the move will continue as a new lot (previewRoute mirrors _program_route). The ledger shows "3007 → 3008" on a split. Voiding clears a lot attribute no remaining entry supports and marks a lot with nothing left void.
**Why:** Matt's annotations on the Batch B screenshots: "Branch (XXXX) Pipeline", "Steel Nut Receipt", Insert column → Nylon.

**Deviation from the round brief (CC, 2026-10-14):** GizaDashboard.jsx's page shell carries two lint fixes the brief did not: `useState(() => Date.now())` in place of `useState(Date.now())` (react-hooks/purity; the lazy initializer reads the clock once, same behaviour), and one `// eslint-disable-next-line react-hooks/set-state-in-effect` on the polling effect's `load()` call (the codebase convention, as in D-PRICE-27/28), which the compiler-based rule reported only once the first error was cleared. No logic changed. The Batch B shell had the same `useState(Date.now())` and linted clean; B3's smaller shell is the one the React compiler analyses far enough to flag it.

### D-GIZA-03a — The dry-film FLN is assigned when the batch starts (2026-10-15; amends D-GIZA-03)
**What:** handleSubmitNewJob inserts the dry-film send with `.select('id').single()` and immediately calls assign_dry_film_fln(send id, operator id), so the card shows the FLN from the first second; a failure leaves the batch standing with an alert and completion assigns it then. The completion call is unchanged and now returns the existing FLN. The "Assigned at bake" placeholder is gone ("Not assigned" as for other batches). assign_dry_film_fln (Docs/migrations/2026-10-15_giza_fln_at_start.sql) assigns the FLN once and, on every call until the batch has a Giza lot, attaches it (from program_lot_id, else the lot holding its plating lot), so a batch started from a typed plating lot before that lot was logged back from Electrolab attaches the next time it is touched. The FLN rule is unchanged: same plating lot + same dry-film lot = same FLN.
**Why:** Matt, 10/15, from the floor: James needs the finishing lot number on the batch as soon as the job starts. J-FIN-000033 (plating 52035, dry film 52000, 2,016 pcs) was in Oven 2 with no FLN; the migration's assign-now block gave it one and attached it to lot 3009.

### D-GIZA-27a — Lot register in one newest-first order (2026-10-15; amends D-GIZA-27)
**What:** sortLots orders the register by lot number, newest first, every status together; equal base numbers sort by the full number with numeric collation, so 3005-2 sits above 3005; void lots last. The selector over the pipeline keeps oldest-first.
**Why:** Matt, 10/15: the register read 3006, 3007, 3005, 3005-2 … (active lots ascending, then the rest descending). PROD now also has suffixed numbers from the 10/15 catch-up (3005-2 for the 10/12 shipment, 3007-VOID for the voided typo receipt).

### D-GIZA-07b — Finishing Station card without machine dots (2026-10-15; amends D-GIZA-07)
**What:** The Mainframe's Finishing Station card no longer lists each finishing machine (tanks FIN-1/FIN-2, ovens OVEN-1..4) as a status dot in its header. The red border when any finishing machine is down, offline or in maintenance is unchanged.
**Why:** Matt, 10/15: with the ovens added in S15 the header became a row of tank and oven names; the card is the station, and the machines are managed inside the Finishing kiosk.

### D-PROC-01a — CC ships on Matt's go-ahead (2026-10-15; amends D-PROC-01)
**What:** CC still builds in the working tree and stops after VERIFY for Matt's review. When Matt replies in the same chat with an explicit go-ahead ("OK to push" or equivalent), CC commits the files the prompt lists, fast-forwards test and main from the work branch, and pushes both (`git push origin test main`). Pushing main deploys PROD through Amplify; Matt's go-ahead is the approval for that deploy. Building or passing VERIFY never implies the go-ahead. If a merge is not a fast-forward or any step fails, CC stops and reports; it never forces, rebases or resolves on its own, and never pushes with --force. Database changes for PROD stay file-based and applied by a person.
**Why:** Matt, 10/15: CC's pushes were blocked inconsistently because prompts ended "no commit, no merge, no push" and the permission check read that as standing; Matt wants CC to push, but only after he says it is okay.

### D-FB-55 — Bridge 1.10: Fishbowl purchase orders mirrored whole (2026-10-15)
**What:** src/purchasing.mjs reads POs in batches: headers (po ⋈ vendor), lines (poitem ⋈ poitemtype) and received receipts with their lot (receiptitem ⋈ trackinginfo, tableId 1259138490 'ReceiptItem', recordId = receiptitem.id, tracking type 'Lot Number'), and sends each PO whole to fb_upsert_purchasing, which upserts fb_purchase_orders / fb_purchase_order_lines / fb_po_receipts, marks lines and receipts that left Fishbowl removed_at, and stamps fb_sync_state.last_purchasing_at. Queue design as D-FB-54: the window (POs created or issued in the last PURCHASING_WINDOW_DAYS = 365, plus every PO with no dateCompleted) is queued at start-up, nightly in the products slot and by `npm run mirror:purchasing`; every PURCHASING_MS (10 min) the POs whose header or receipts changed since the previous poll minus PURCHASING_OVERLAP_MS (30 min) are queued; each cycle reads up to PURCHASING_MAX_POS (300). Status names come from postatus / poitemstatus when readable (not in the 10/14 schema check); otherwise ids only. PURCHASING_ENABLED / PURCHASING_DRY_RUN follow the shipments flags. Migration: Docs/migrations/2026-10-15_fb_purchasing_mirror.sql.
**Why:** Matt, 10/15: a full PO link for the Giza Dashboard and "other things in the future". The receipt-lot join is the one the 10/14 Giza receipts pull proved (35 of 35 lots).

### D-FB-57 — S17 read-side facts (probe, 2026-11-03)
pickitem.destTagId → tag.locationId → location is the pick flag (Hold = pickitemstatus 6, Committed 30, Finished 40; SO lines are orderTypeId 20 — WO picks also land in location 3315 Production). On-hand lot = trackingtext (tagId, partTrackingId 1) / tagtrackingview. WO consumed lots = trackinginfo tableId -1515431424 keyed on the WO's pickitem ids. Shipped lots = tableId 1555030112 (already fb_shipment_lots). Invoiced = postso.postDate (written at ship time); journalPosted/extRefNumber unused so far. BOM sign-off lines = bominstructionitem; woinstruction is auto-fulfilled by Quick Fulfill. Nested assembly = one MO, one moitem typeId-50 configuration per level. Envers audits pick/pickitem/ship/shipcarton/shipitem/mo/moitem/wo/woitem/trackinginfo/bom/bomitem/bominstructionitem/woinstruction; not tag or postso. Signal locations: 3315 Production, 3316 Assembly, 3320 Purchasing. (MB, 2026-11-03)

### D-FB-58 — Bridge 1.11: audit-tail registry, per-family cursors, guarded pollers, pick / ship / posting / tag / BOM / MO mirrors
Bridge 1.11.0 adds an audit-tail registry (`src/audit.mjs`): four families, each tailing its own Envers tables on its own `fb_sync_state` cursor, which moves only inside that family's upsert RPC (`GREATEST(cursor, p_rev_to)`) on the last call of a window, so a family that fails keeps its window and never moves another's; a NULL cursor backfills the family. **picks** (`pickitem_aud` SO lines + `pick_aud`, `last_picks_rev`) → `fb_pick_items`, with pick lines Fishbowl deleted marked `removed_at`; **ships** (`ship_aud` / `shipcarton_aud` / `shipitem_aud`, `last_ships_rev`) → `fb_shipments`, `fb_ship_cartons`, `fb_ship_items` (lots stay in `fb_shipment_lots`; the ships of the SOs queued for lots ride the same fetch); **mos** (`mo_aud` / `moitem_aud` / `wo_aud` / `woitem_aud` + WO picks in `pickitem_aud`, `last_mos_rev`) → `fb_manufacture_orders`, `fb_mo_items`, `fb_work_orders`, `fb_wo_items`, `fb_wo_consumed_lots`; **boms** (`bom_aud` / `bomitem_aud` / `bominstructionitem_aud`, `last_boms_rev`) → `fb_boms`, `fb_bom_items`, `fb_bom_instructions`. The SO tail keeps `last_rev`, `sync.mjs` and `fb_ingest_delta` unchanged. Two pollers: **tags** (every part on an active BOM, Labor excluded, by `tag.dateLastModified` every `FB_TAGS_INTERVAL_MS`) and **postings** (`postso` by `dateLastModified` every `FB_POSTINGS_INTERVAL_MS`; first load 180 days); nightly sweeps at `FB_SWEEP_HOUR` re-read every active BOM and the whole tag scope, marking tags Fishbowl deleted as removed. Every poller (SO tail, reconcile, users, inventory, the four families, tags, postings, shipments, purchasing, pricing) runs through `guarded(family)` (`src/guard.mjs`): logged, recorded through `fb_family_error`, that step alone stands down; SO-tail / reconcile / users / inventory failures still reach `last_error` through the heartbeat, which now carries `cycleMs` and per-family `{ lastMs, ok }`. Push dispatch resolves the kind from a table inside the handler's `try`; an unknown kind is finished `failed` (`unknown push kind: <kind>`) and the executor carries on. No *verify* column was dropped: `pickitem_aud.orderTypeId` / `pickId` and `carrierservice` exist on `skybolt_newlive` (information_schema, 2026-11-04). The Integrated App description the bridge sends at login (`config.mjs`) was left as registered, pending Matt's call. Migration 2026-11-04_S17_A1_fb_pick_ship_post_tags_boms_mo.sql. (CC, 2026-11-04)

### D-FB-59 — Kit membership from objecttoobject
SO kit children are linked by objecttoobject typeid 30 (component soitem → header soitem) and fall back to the D-FB-29 positional rule only when no link exists. (CC, 2026-11-04)

### D-FB-60 — The Integrated App description stays as registered
The `appDescription` the bridge sends to Fishbowl at every login (`config.mjs`, "SkyNet MES sales order sync (read-only)") is left unchanged, although the bridge has written to Fishbowl through the push queue since 1.7: a changed description risks Fishbowl asking for the Integrated App to be accepted again, which would lock the PROD bridge out. The comment at `config.mjs` says so; the service description (`install-service.ps1`) and the README carry the accurate wording ("reads Fishbowl; writes only through the push queue"). (MB/CC, 2026-11-04)

### D-FB-61 — Family errors clear on success
`fb_family_ok(p_family)` (migration 2026-11-04_S17_A1b_fb_family_ok.sql) removes a family's `fb_sync_state.family_errors` entry, and is a no-op when there is none. The bridge guard calls it after a successful run of each step that has no upsert RPC of its own — SO tail, reconcile, users, inventory, shipment lots, purchasing, the pricing read and valuation (now guarded as its own family) — on that step's first success in the process and on its first success after each failure, rather than on every 20 s cycle; a clear that fails is logged, never fails the step, and is retried on the next success. The six families with an upsert RPC (picks, ships, mos, boms, tags, postings) keep clearing their own entry in that RPC. The A2 banner also judges an entry by its `at` time against the family's stamp. (MB/CC, 2026-11-04)

### D-FB-62 — Tag sweep hourly
Fishbowl deletes a tag once it is emptied and the tag delta read (by `dateLastModified`) cannot see a deletion, so the full tag sweep — which marks every live in-scope mirror tag Fishbowl no longer has as removed — runs every `FB_TAGS_SWEEP_INTERVAL_MS` (default 3 600 000) measured from `last_tags_sweep_at`, not nightly: an emptied lot leaves `fb_tags` within the hour, which Batch C's kiosk lot check needs. This supersedes the nightly tag sweep in D-FB-58; the 02:00 slot (`FB_SWEEP_HOUR`) keeps the BOM sweep. A sweep costs about 3 s (2,832 tags on TEST's first run). (MB/CC, 2026-11-04)

### D-FB-63 — Sync banner reads family stamps
The Order Queue banner shows each bridge family's age from fb_sync_state and a family error only when its family_errors.at is newer than that family's last stamp; the heartbeat payload is not used for this. (CC, 2026-11-05)

### D-GIZA-29 — Movements tab and printed daily report (2026-10-15)
**What:** The Giza Dashboard has two views, Dashboard and Movements. Movements opens on the last working day (Monday → Friday) with a date picker, and shows totals by step (steel nut receipts, component receipts, nylon inserted, sent to Electrolab, back from Electrolab, painted = dry-film batches started with pieces in, baked = batches completed with verified out, assembled & bagged, shipped to Giza from the Fishbowl shipment mirror, received on Fishbowl POs), then the detail: tracker entries by entry date, batches, shipments, PO receipts, entries voided that day, and entries logged that day for an earlier date. Print opens a self-contained Letter report (Arial, Skybolt red #B8222E, grey #707172) that prints itself. dayMovements / movementsReportHtml / lastWorkingDay are pure helpers in programTrackerMath.js with tests.
**Why:** Matt, 10/15: a yesterday's-movements tab that can be produced as a printed report.

### D-GIZA-30 — Purchase orders on the Giza Dashboard (2026-10-15)
**What:** v_program_purchasing lists every mirrored PO line for a program's parts (nut, cage, retainer, nylon) and its product (the Electrolab MS21077-5 plating lines): ordered, received, remaining, due, last received, late, the receipts with their SB# lots, and for Electrolab the tracker lots sent on that PO (sent_plating entries whose PO matches, a leading P ignored). A PO counts as closed by status name (Fulfilled, Closed Short, Void, Historical) or, without a name, by id 60 / 70 / 80 / 95 (60 and 70 seen in the 10/14 pull); Void POs are left out. Dates are taken in America/New_York. The Purchase orders panel shows open lines (late first, then by due date) with per-part chips of what is still to come; a checkbox adds the received and closed lines of the last 12 months.
**Why:** Matt, 10/15: a PO section that shows everything on order for the project, expected delivery and what is left to be delivered.

### D-GIZA-02b — Finishing never fills a quantity; the operator types every count (2026-10-15; supersedes D-GIZA-02a's quantity default)
**What:** Picking or typing a plating lot on the Finishing kiosk's Dry Film form sets the plating lot (and the Giza lot) only; Quantity stays blank until the operator types it, and Start Batch stays disabled without it. The plating-lot list still shows what is left on each lot, and the amber warning still compares the typed count with that balance. The other counts the kiosk takes — Incoming Count when starting a machinist's send, Verified count at completion — already start blank and are required, so after this change no count in Finishing is filled for the operator.
**Why:** Matt, 10/15: J-FIN-000034 went in at 7,813, lot 3006's whole balance, when 1,140 were in the oven; James had not typed it. The record was corrected on PROD (2026-10-15_PROD_jfin34_qty.sql: 7,813 -> 1,140, the other 6,673 back to awaiting paint).

### D-LOC-01 — Tavares location switched off in the main views by a config flag (2026-10-16)
**What:** `FEATURES.TAVARES_LOCATION` in src/config.js — true shows Tavares as before, false hides it; ships false. `src/lib/locations.js` holds the facility's code (`TAVARES_LOCATION_CODE = 'SB-TAV'`, matched on code, never on the display name — D-DATA-03) and `isLocationHidden(loc)`. Mainframe and Schedule filter their machine lists at `setMachines` with it, so the Lineup tile, the DOWN count, the location groups, the Command grid and list view, the machine picker, the maintenance modal and the advisor all agree. Jobs are untouched: work assigned to a Tavares machine keeps its assignment and still counts in the job tiles, WO Lookup and the compliance queues — it only loses its machine tile and row. Not read by the kiosks (`/kiosk/:code`, Traveler, Material), the Finishing station, the Production Display, the Sales dashboard, the Bridge or the routing pickers (BOMUpload), so Tavares still reaches its kiosks, the TV counts are unchanged and parts can still be routed to its machines. Flipping it is a config edit + deploy, like ASSEMBLY_MODULE and AI_SCHEDULER. Schedule's `collapsedGroups` default ('Tavares Facility') is untouched.
**Why:** Matt, 2026-10-16: take Tavares out of the Mainframe and the Command module while keeping its kiosks reachable — a switch in config.js he flips as needed, not a live button.
**Superseded the same day:** the first cut was a shared DB flag (`locations.show_in_main_view`) with an admin-only RPC (`set_location_main_view`) and a header button in App.jsx. Built on the branch and never committed; the TEST migration `d_loc_01_location_main_view` was reverted by `d_loc_01_revert_location_main_view` (column and RPC dropped; the two audit rows from the round-trip test stay). Nothing reached PROD.
**Files:** src/config.js; src/lib/locations.js; src/pages/Mainframe.jsx; src/pages/Schedule.jsx; Docs/Decisions.md.

### D-SCHED-03a — A queued job waiting behind a running job is not a missed slot (2026-10-23)
**What:** Schedule.jsx gains buildWaitingSet(jobs): per machine, in scheduled_start order, every queued production job (ready / assigned / pending_compliance, not maintenance) that comes after a job still running (ONGOING_STATUSES, no actual_end). isJobMissedSlot(job, waiting) and getMissedPinSpan(job, waiting) exempt those jobs; buildProjection computes the set and keeps them in the machine chain, so the D-SCHED-04 projection places them behind the running job; the component computes waitingQueueIds once per schedule load and passes it to the three pin lookups, the block colour and the missed-slot badge. Display only — no stored schedule changes.
**Why:** D-SCHED-03 treated any queued job whose whole planned window had passed as missed, dropping it from the lineup and pinning a 2-hour amber block at today's start. When the job ahead overruns, the queued job's window passes while it is simply waiting: RQ-89732236 (SK4C9 ×1,514) was scheduled 2026-10-22 behind J-000359, whose planned end (10-20) was already past; its window ended overnight and it vanished from Nexturn 7's grid, its pin hidden under J-000359's running bar, while the list view still showed it second in line. A job whose window passed while nothing earlier was running is still a missed slot.
**Not changed:** placement at scheduling time still starts a new job at the predecessor's planned end, even when that end is past; using Adjust End Date on an overrunning job remains the way to re-time the lineup behind it.
**Files:** src/pages/Schedule.jsx, Docs/Decisions.md.

### D-PRICE-70 — Whole-cent list prices; the each-band rules are retired (supersedes D-PRICE-54) (2026-10-26)
**What:** Every list price in a live book (status other than superseded; catalog and kit-hardware sections; priced and
component_sum items) is a whole cent: 2,951 Rev 82 prices rounded on TEST and PROD by
Docs/migrations/2026-10-26_D-PRICE-70_whole_cent_list_prices.sql, before-images kept in price_items_cents_backup_dprice70.
Every function that writes a list price rounds to 2 dp (pricing_clone_book, pricing_uplift_book,
pricing_set_section_vs_base, pricing_upsert_item, pricing_refresh_hardware_costs). pricing_fb_expected_products sends
round(list_price, 2) for rule-priced items; the eaches CTE of pricing_fb_expected_rules is switched off, so the next
rules push deactivates the 38 `SN <rule> <ladder> EA` rules in Fishbowl. Portal: the Each column, the Diff table and the
Catalog search show cents; the section-vs-base confirm and the kit gap note say "to the cent". Engine, RPCs and the
bridge are unchanged — they multiply whatever list_price holds. Resale rows (Fishbowl-owned) and Rev 81 (superseded,
prices its own dates per D-PRICE-56) are not touched.
**Why:** Fishbowl's Pricing Rule module compares every valid tier-3 rule with the list price and keeps the lower one
(SO 19785, Product Pricing window: `SN A std EA → $14.71 Valid` listed, line left on `Use List Price $14.705`). A
100 % rule that rounds up can therefore never win, so D-PRICE-54's three-decimal list prices leaked onto orders —
30 lines on 11 PROD SOs, Oct 7–26 (S19490, 19526, 19538, 19540, 19584, 19618, 19662, 19681, 19692, 19782, 19783) — and
only in the round-up direction, which is why S19782's SK2600-12SW (14.974) printed 14.97 while SK26S51-13 (7.075)
printed 7.075. Acknowledgements and invoices then disagreed with Nexternal (which carries the 2-dp price) and with
SkyNet's quotes (round2 of the list, D-PRICE-02) by a few cents per line; the AHF web order 125151 totalled $1,638.15
in Fishbowl against $1,638.50 on Nexternal. Flipping the module option to "Highest" is not a fix: the same comparison
would then let the list beat the quantity breaks and the tier rules. With a whole-cent list there is nothing to compare.
**Knock-on (told to CS):** tier and column prices are now the percentage of a rounded Each, so about 3,000 of them move
by one cent against the price lists and quotes already sent under Rev 82 (saved price_list_lines and quotes are frozen
snapshots and do not change). Kit sums move by the cents of their components. The prices push (~2,950 rows) and the
rules push (kit fixed prices; EA rules off) must follow the PROD migration from Pricing › Fishbowl Sync, prices first.
**Also found, separate fix:** Fishbowl's acknowledgement "List Price" column prints product custom field 16
"Original Price", a text field still holding the Rev 81 each ($6.15 for SK26S51-13); the push never writes it.
Refresh or retire it — see the D-PRICE-70 follow-up once Matt's reprint test settles which report reads it.
**Files:** Docs/migrations/2026-10-26_D-PRICE-70_whole_cent_list_prices.sql; src/lib/pricing.js, src/lib/fishbowlSync.js,
src/components/pricing/PriceBooks.jsx, src/components/pricing/PriceCatalog.jsx,
src/components/kitregistry/KitPricePanel.jsx, Docs/Decisions.md.

### D-PRICE-70 addendum — prices push only; rules and groups held (2026-10-26)
The Knock-on line above said prices then rules. Changed the same day after the PROD apply: only the PRICES
push follows D-PRICE-70. The Fishbowl Sync status showed the rules and groups areas already out of step
before this round (last pushes Oct 1: 384 rules missing / 1,284 mismatched including the 358 kit_column
rules from D-PRICE-66, and a pending SkyNet Tier 1/2/3 → "(2)" group replacement), so those pushes wait for
their own deliberate round. The 38 `SN .. EA` rules are inert against a whole-cent list (100 % of $14.71,
rounded, is $14.71) and are switched off whenever that rules push happens. The prices push also carries
what was never pushed after Oct 1: ten catalog edits from Oct 7–8 (D-PRICE-69 grommets, SK25S51-xBLK,
SK244C16ENC, SK221-2S) and 328 kit list prices, 110 of them by more than $0.50 (the D-PRICE-67 Σ kits —
RV1014-C1P $555 → $1,873.49, RV679-C1P $623.81 → $1,597.69). CS told before the push.
The migration header's "After PROD" paragraph is left as written; this addendum supersedes it.

### D-PRICE-72 — SK25S3-(x)BLK: new black-anodized section at the SK25S51 BLK upcharge (2026-11-02)
**What:** New catalog section "SK25S3B Stainless Phillips - Flush Head - Anodized Black - (Stainless Stud/Stainless Cup)" in Rev 82 at sort 169 (later sections +1), 12 items SK25S3-1/2/3/4/5/6/7/8/9/10/11/14BLK mirroring the SK25S3-(x)S rows: rule A, standard ladder, DFAR, not Premier, tso not_tso ("black anodize not on drawing", MDL SK27P), the -11/-14 range note. List = S price + 32 %, the SK25S51-(x)BLK upcharge; where the S price equals an SK25S51 S price the BLK price is copied so the two black families match (7.24 → 9.55, 7.81 → 10.31, 10.37 → 13.68); 7.71 → 10.18 is new. No Fishbowl products exist yet; fb_product_id links on the nightly mirror once they are created.
**Why:** Matt, 2026-11-02 — black-anodized flush-head stud, priced like the protruding-head black family.
**Files:** Docs/migrations/2026-11-02_D-PRICE-72_sk25s3_blk_section.sql (TEST applied by Claude 2026-11-02; PROD by Matt).

### D-MACH-02 — Nexturn 8 (NT-8) added; Nexturns ahead of the Bolt Masters (2026-10-27)
**What:** Data only — no code, no deploy. `Docs/migrations/2026-10-27_D-MACH-02_NT-8_and_lineup.sql` inserts NT-8 "Nexturn 8" at Leesburg (matched on location code SB-LEES, D-DATA-03): machine_type Nexturn, model `Nexturn SA-20B` (Fanuc 0iT-F Plus control), model_year 2026, 0.787" × 144" bar (the D-MACHINFO-01 SA-20 convention; its 12 ft Tracer 20 bar feeder is rated .125"–.750"), capabilities "Swiss-type, 20 mm bar, oscillation turning"; active, commissioned, kiosk-enabled, status available. Code and name follow the D-MACH-01 conventions (the name prefix "Nexturn" drives Schedule's brand grouping), and the model string matches NT-1/2/4/5/6, so the D-SCHED-27 rate ladder treats them as same-model peers. display_order is reset to absolute values: NT-1…NT-8 = 9–16, BM-1…BM-6 = 17–22; the Mazaks and GN-1 (1–8) and the finishing tanks and ovens (100+) are unchanged. display_order is the single ordering behind every machine list — the Schedule grid, list view and machine picker, the Mainframe, the Production Display, and the Traveler and Material kiosk pickers — so the Bolt Masters now follow the Nexturns everywhere. The kiosk-authenticate anchor (lowest display_order, D-KSTC-09) is still MZ-1. Two audit_logs rows: `machine_added` and `machine_lineup_reordered` (before/after orders), operator NULL. No part_machine_durations rows are added; no Nexturn has any.
**Why:** Matt, 2026-10-27: NT-8, a new Nexturn SA-20B, is being installed and needs to be schedulable now; the Bolt Masters should sit behind the Nexturns in the scheduling lineup. Schedule's grouping is fixed to Location (`groupingMode`), so within a facility display_order is the only lever and no code change is needed.
**Applied:** TEST by Claude, 2026-10-27 (preview → apply → verify; re-running the apply raises "D-MACH-02: NT-8 already exists - nothing changed"). PROD by Matt from the same file.
**Files:** Docs/migrations/2026-10-27_D-MACH-02_NT-8_and_lineup.sql (run by Matt, not CC); Docs/Decisions.md.

### D-COST-44 — A newly financed machine enters Machine Master at the amount financed, the whole package capitalized; loan terms on an Equipment Loans tab (2026-10-27)
**What:** NT-8 (Nexturn SA-20B, Fanuc 0iT-F Plus, Leesburg, 2026; D-MACH-02) is added to Machine Master (row 27) on the D-COST-09 basis. Acquisition cost = amount financed, $174,600 (Highland Capital Corporation EFA, App # 2026090206, signed 9/30/26), which is the Absolute Machine Tools package (proposal MS08013026-1-SIP, $198,500 list) net of its $23,900 discount. The bar feeder, chip conveyor, coolant tank, oscillation option, install and freight are capitalized into the one machine, not split out. 15-yr life → $11,640/yr depreciation ($7.76 per attended hr, $2.59 per lights-out hr). A new Equipment Loans tab carries the package and the EFA terms: 60 × $3,518 = $211,080; $36,480 interest, ~8.0% implied with payments in advance; $500 documentation/origination fee; progress-payment interest at WSJ Prime + 3% to commencement, amount to confirm on the first invoice; prepayment fee 5/4/3/2/1% by loan year. Machine Master G27 links to it. Interest stays out of burden and the overhead pool (D-COST-16); the $42,216/yr of payments is called out, not put in piece cost. NT-8's operator and op-labor (Machine Master E27/O27) are left yellow for Matt, so its burden is a depreciation-only floor until they are set.
**Why:** Matt, 2026-10-27: put the new machine and its financing in the costing model. The op-labor formulas carry individual pay rates, which Skybolt's AI data rule keeps out of Claude's work, so that piece is Matt's.
**Files:** SkyNet_Costing_Model_v0_9_12.xlsx (Machine Master row 27, Equipment Loans tab, README); SkyNet_Costing_Decisions.md; Docs/Decisions.md.

### D-PRICE-71 — price_items_cents_backup_dprice70 locked to service-role only and allowlisted (2026-10-27)
**What:** The D-PRICE-70 before-image table (2,951 rows, 2026-10-26) gets Profile E (D-S7-08): RLS enabled with no policies, every anon and authenticated grant revoked, and a table comment; its name joins the service_role_only_tables CTE in Docs/migrations/rls_guardrail.sql beside pricing_counters (D-PRICE-40) and fb_shipment_lots (D-KSTC-37). The table is kept — it is the only before-image of the whole-cent rounding. Nothing in the app, no function and no view reads it; the SQL Editor and the service role still can.
**Why:** The D-PRICE-70 migration created the table in public without RLS, so on both environments it carried Supabase's default anon and authenticated grants: the anon key shipped in the browser bundle could read, rewrite or delete the rollback record through the REST API. The RLS Guardrail workflow on TEST failed on run #208 (the D-MACH-02 push) with "RLS DISABLED". This is the second migration-created table to miss the D-S7-08 step (pricing_counters, D-PRICE-40, was the first), so the rule is restated: any migration that creates a public table — a backup or before-image table included — enables RLS in the same migration and, if the table gets no policies, adds its allowlist entry in the same round.
**Applied:** TEST by Claude, 2026-10-27 (preview → apply → verify; an anon SELECT is now refused with 42501; the guardrail query with this round's allowlist returns zero rows on TEST). PROD by Matt from the same file.
**Also found:** PROD has a 246-row table _d67_bom (RLS on, no policies, not allowlisted) that TEST does not, so the TEST-only guardrail cannot see it. RLS already blocks anon and authenticated, so there is no exposure; drop or allowlist is Matt's call.
**Files:** Docs/migrations/2026-10-27_D-PRICE-71_backup_table_rls.sql (run by Matt, not CC); Docs/migrations/rls_guardrail.sql; Docs/Decisions.md.

## Customer Program Dashboard — Sprint 16 (2026-10-27)

Plan: S16_Implementation_Plan.md v1.1. Batch A of three (orders, money, lots on one roster-gated dashboard). Batch B is the Kaytech email trail (Gmail, read-only); Batch C is Uncle Bob on the dashboard. A QuickBooks link for the money side is proposed as Batch D. D-CPROG-07..14 are reserved for Batches B and C as numbered in the plan.

### D-CPROG-01 — A generic customer program, Kaytech first (2026-10-27)
**What:** /dashboards/program/:code renders any customer program; Kaytech (code KAYTECH, Fishbowl customer 9068, $50,000 net 30, 30% deposit) is the first row. Files: src/pages/dashboards/CustomerProgramDashboard.jsx (shell, six tabs: Overview, Orders, Lots, Money, Movements, Quotes, and five modals), src/lib/customerProgram.js (one bundle read plus the writes), src/lib/customerProgramMath.js + .test.mjs (pure: money position, deposits per PO, lot balances, each line's stage pipeline and blocker, the credit plan). Gated by FEATURES.CUSTOMER_PROGRAMS.
**Why:** Matt, Oct 27: one place where the whole Kaytech story lives — every order at a glance, each order broken down to the piece and lot as Giza is, and (Batches B/C) the email trail and Uncle Bob. Generic so the next difficult account is a new row, not a new sprint.

### D-CPROG-01a — Own tables, parallel to the Giza program tables (2026-10-27; amends plan §2)
**What:** customer_programs, customer_program_access, cp_line_tracking, cp_quotes, cp_money, cp_moves, cp_lot_checks; views cp_v_lines and cp_v_lot_balances (security_invoker); functions cp_is_member, cp_can, cp_void. Migration Docs/migrations/2026-10-27_customer_program.sql; seed 2026-10-27_customer_program_kaytech_seed.sql (ids looked up by name and email, no UUIDs; idempotent). TEST applied by Claude 2026-10-27; PROD by Matt.
**Why:** The plan said to reuse programs / program_ledger. Reading TEST showed programs carries NOT NULL product columns (fb_product_num, primary_part_id), every signed-in user can read it and program_ledger, and the Giza views and RPCs read every row. Customer programs carry money and (Batch B) email, so they get their own roster-gated tables and Giza is left untouched.

### D-CPROG-02 — Only the roster sees a program (2026-10-27)
**What:** Every new table has RLS on in the same migration (D-S7-08 / D-PRICE-71); every SELECT policy is cp_is_member(program_id), a SECURITY DEFINER check against customer_program_access for auth.uid(). No admin bypass. The Dashboards menu lists only the programs listMyCustomerPrograms() gets back, so a non-member never sees the entry; the page says "No access" if the URL is typed. Kaytech roster: Matt, Ned Bowers, April Braun, Christy Exum, Ashley Hall. Roster changes are SQL by Matt for now.
**Why:** Matt, Oct 27: the dashboard (and the money, and later the emails) is for key salespeople, Ashley and Ned. Verified on TEST: a non-member reads zero rows from every table and view and an INSERT into cp_money is refused with 42501.

### D-CPROG-03 — Who writes what (2026-10-27)
**What:** can_log_moves (Matt, Ashley) inserts cp_moves and cp_lot_checks; can_enter_money (Matt) inserts cp_money and upserts cp_line_tracking and cp_quotes. Ned, April and Christy view. Inserts must carry entered_by = auth.uid(); there are no UPDATE or DELETE policies on money, moves or checks — a mistake is voided with a reason through cp_void(table, id, reason), which re-checks the permission and refuses to void a deposit request or invoice that still has a live payment applied.
**Why:** Plan default, taken at GO. Append-only with void is the AS9100 pattern the Giza ledger already uses.

### D-CPROG-04 — Money is entered by hand, QuickBooks-ready (2026-10-27)
**What:** cp_money kinds: deposit_request and invoice (owed), payment and credit_memo (reduce the row named in applies_to). Open AR = invoices minus what is applied to them; deposits received = payments applied to deposit requests. Columns source ('manual' | 'quickbooks'), qb_txn_type and qb_txn_id (unique per program) are there for the Batch D sync; RLS lets the app insert only source = 'manual'. Seeded: the Oct 1 $41,670.00 deposit request voided as superseded; Oct 27 requests $41,670.00 (PO 165251), $1,359.02 (165058), $16,425.00 (165184); open invoices $2,704.00 (SO 15933) and $572.00 (SO 16497), amounts confirmed with Crystalyn, dates from the Fishbowl ship date, due +30.
**Why:** SkyNet has no QuickBooks link yet; Matt asked how to start one. Building the table for it now means the sync lands without reshaping anything.

### D-CPROG-05 — The credit plan (2026-10-27)
**What:** creditPlan(): net 30 lines release in due-date order while open invoices plus what has been released stays within customer_programs.credit_limit; a line whose ready value would cross the line shows Hold — waits for payment. Any invoice more than past_due_grace_days (30) past its due date puts every net 30 line on Hold. Deposit lines never draw on the line. The Overview bar shows open invoices, ready-to-ship on terms and room left. At seed: $3,276.00 open, the 1,100 ready QL8C78 ($22,165.00) can ship, taking the balance to $25,441.00; everything on terms at once would be $56,055.45.
**Why:** Matt, Oct 27: no more exposure than the $50,000 April promised, after seven months without payment.

### D-CPROG-06 — Lots move between stages (2026-10-27; amends plan D-CPROG-06)
**What:** cp_moves rows move qty of one lot from_stage → to_stage (rework, inspection, ready, quarantine, shipped, scrapped; NULL from = arrives, NULL to = leaves); to_lot_number relabels (4142 → 4142R). cp_v_lot_balances = moves in − moves out per lot and stage; a negative balance renders red, never blocked. cp_lot_checks records stud length and other checks per lot. Seeded opening counts: JP4146R 700 and JP4147R 400 ready for PO 162948; 4142 566, 4144 254, 4149 830 to rework. The IMG_8039 short-pin bag is not seeded (no count).
**Why:** The plan put these rows in program_ledger; D-CPROG-01a moved them to their own table. From/to stages make a relabel and a quarantine one row each and keep every lot's balance derivable.

### D-CPROG-15 — Lines come from the Fishbowl mirror; product = part type 10 (2026-10-27)
**What:** cp_v_lines = open SOs (status 20 / 25) of the program's Fishbowl customer, product lines only (fb_part_type_id = 10, Inventory) with qty_ordered > qty_fulfilled, joined to cp_line_tracking (flow build / stock / buy-in, terms deposit / net 30, drawing sent / signed, hold note), the SkyNet CO line and Fishbowl stock. Each line's pipeline: build = drawing → deposit → components (assembly_bom × Fishbowl stock and open supplier POs) → production (allocated WOs and their jobs) → ready (Fishbowl on hand) → balance → shipped; stock = deposit → rework → ready (from lots) → coverage; buy-in = deposit → supplier PO → ready. The blocker is the first blocked stage, else the first open one; a hold note overrides it.
**Why:** First cut filtered on the Order Queue disposition; on TEST the open Kaytech lines carried 'ignore' (no SkyNet action) and vanished. Disposition is a workflow flag, not a product test; DEPOSIT (20), MFG CERTS and notes (30) and freight / UPS (60) are what drop out by part type.
**Files:** src/App.jsx (import, menu entries, route); src/config.js (CUSTOMER_PROGRAMS); the four new src files above; Docs/migrations/2026-10-27_customer_program.sql; Docs/migrations/2026-10-27_customer_program_kaytech_seed.sql; Docs/Implementation_Plans/S16_Implementation_Plan.md; Docs/Decisions.md.

### D-CPROG-07 — The email trail is read from Gmail by an Edge Function (2026-10-28; Batch B)
**What:** Edge Function cp-gmail-ingest (supabase/functions/cp-gmail-ingest/index.ts + parse.ts, deployed with verify_jwt off because it authenticates every call itself). It signs in to Gmail as each source mailbox through a Workspace service account (project skynet-gmail-reader, account skynet-gmail-reader@…) with domain-wide delegation limited to https://www.googleapis.com/auth/gmail.readonly; the JSON key is the Edge Function secret GMAIL_SA_KEY on each project, never in the repo. Two ways in: pg_cron every 10 minutes (job cp-gmail-ingest, pg_net) sending header x-ingest-token = Vault secret cp_ingest_token, which the function checks through cp_ingest_token_ok() (service role only); and "Sync now" on the dashboard with the signed-in user's JWT, limited to the programs the user is rostered on. Writes only cp_emails and cp_email_sync_state. Migration Docs/migrations/2026-10-28_customer_program_email.sql (tables, RLS, cp_email_update, the Vault token, pg_net, Kaytech's sources); per-environment schedules 2026-10-28_customer_program_email_cron_TEST.sql / _PROD.sql. TEST: migration, function and schedule applied by Claude 2026-10-27; PROD by Matt.
**Why:** Matt, Oct 27: the whole Kaytech story in one place, because the team keeps chasing emails between each other. Claude in chat cannot watch a mailbox; SkyNet has to. Workspace's default organization policy blocks service-account keys; Matt (Workspace admin) lifted it for skynet-gmail-reader only, created the key, then restored the default.

### D-CPROG-08 — Which emails land on the trail (2026-10-28)
**What:** cp_email_sources: for Kaytech, the five roster mailboxes (mbowers, nbowers, abraun, cexum, ahall @skybolt.com) by domain — any message with an @kaytech.com address in From, To or Cc (customer_programs.email_domains) — plus everything in Matt's Gmail label "Kaytech". One row per RFC822 Message-ID, so a message seen in several mailboxes is stored once with all of them listed. Threads group on the first id in References (else In-Reply-To, else the message). direction: in (customer wrote), out (Skybolt wrote to the customer), internal (no customer address). Gmail drafts are skipped; out-of-office and other automatic replies (Auto-Submitted, X-Autoreply, Precedence auto_reply, or an "Out of the office"/"Automatic reply" subject) are stored hidden with the reason "Automatic reply".
**Why:** Plan default. Note from the TEST load: a Gmail label is thread-level, so the "Kaytech" label also brings in internal side messages inside labelled threads (e.g. two-line banter between Matt and April under the RMA thread). Those show to the whole roster unless someone hides them; Matt decides whether the label source stays.

### D-CPROG-09 — Attachments are names only (2026-10-28)
**What:** Each attachment is stored as { filename, mime_type, size }. The function never calls the attachments endpoint and never stores an attachment id; the page lists the names and points to Gmail to open them. Uncle Bob (Batch C) will never see attachment contents.
**Why:** Organization rule: no processing of customer-owned drawings, specs or technical data. Kaytech's mail carries OEM drawings and certs.

### D-CPROG-10 — What text is kept (2026-10-28)
**What:** body_full = the text/plain part (else the HTML converted to text), with Outlook's [cid:…] inline-image placeholders removed, capped at 100,000 characters; body_new = body_full above the first quote marker (Gmail "On … wrote:", Outlook "From:/Sent:", "Original Message", "Forwarded message", underscore rules, '>' lines), capped at 20,000. The page reads body_new and fetches body_full only when someone clicks "Show whole message".
**Why:** Replies repeat the whole history; the new text is what moves the story, and it is what Batch C will hand to Uncle Bob.

### D-CPROG-11 — Tags tie messages to orders (2026-10-28)
**What:** refs[] tags from the subject and body_new (falling back to the whole body when the new text has none, e.g. a bare forward): PO:n (the customer's POs in the Fishbowl mirror, or any 5–7 digit number after "PO"), SO:n (S/SO-prefixed numbers, and known SOs with an AB / -NN suffix such as 8291AB-02), PART:pn (part numbers in the customer's Fishbowl history and the program's quotes), RFQ:n, RMA:nnnnnn-nn. Each order's detail panel lists the emails tagged with its PO or SO and opens the Email tab filtered to it. Roster members with a write flag can retag (cp_email_update; refs_edited marks a hand-edited row) or hide a message with a reason, and unhide it.
**Why:** Deterministic, auditable linking (no AI guessing), and correctable by hand.

### D-CPROG-12 — First load from Jan 1, then a rolling window (2026-10-28)
**What:** Until a mailbox's backlog is done, each run reads everything matching since 2026-01-01 and fetches up to 80 new messages per mailbox (5 at a time); after that each run looks back 3 days from the last success. cp_email_sync_state records last run, last success, last error, new count and backfill_done per mailbox; the Email tab shows "Last synced …", "still loading history" while any mailbox is backfilling, and any mailbox error.
**Why:** Keeps each run well inside the Edge Function limits. TEST's first runs: mbowers 44, nbowers 105, abraun 367, cexum 21, ahall 23 matching messages; April's mailbox takes about five runs to finish.
**Files:** src/components/customerprogram/EmailTrail.jsx (new); src/lib/customerProgramEmail.js (new); src/lib/customerProgram.js; src/pages/dashboards/CustomerProgramDashboard.jsx; supabase/functions/cp-gmail-ingest/index.ts, parse.ts, parse.test.mjs (new); Docs/migrations/2026-10-28_customer_program_email.sql, 2026-10-28_customer_program_email_cron_TEST.sql, 2026-10-28_customer_program_email_cron_PROD.sql; Docs/Decisions.md.

### D-HIST-01 — Traveler archive loaded as historical_runs (2026-10-28)
**What:** The Form 10-100 Work Travelers on Google Drive (Travelers-Post-10-1-21, October 2021 to May 2026) were read by tools/traveler-archive/traveler_extract.py and loaded as `public.historical_runs`: one row per machine run with the traveler's raw text beside normalized fields — part, machine as written on the traveler (`machine_on_traveler`; shop shorthand M2/N4/NT1/BM2/B3/G mapped to SkyNet names, "Mazak ?" where no number was written), quantity, run date (year corrected from the lot number where a January rollover typo was evident), order, customer and order quantity, lot, operator, revs, downstream ops (jsonb), flags, `review_status` (ok / needs_review / excluded) and `source_file`. `historical_runs_resolve()` links rows to `parts`, `machines` and — same part + same lot number — `jobs` (`skynet_job_id`); re-runnable. `v_historical_part_machine` summarizes part × machine. RLS on, SELECT for authenticated only; writes and the resolve function are postgres/service-role only. Loaded TEST then PROD 2026-10-28 from six per-year upsert files (fingerprints matched): 2,233 runs, 2,084 counted (~6.5M pieces), 148 excluded (no quantity on the machine row), 1 needs review; PROD links 1,791 parts, 1,599 machines, 10 SkyNet twins.
**Why:** Matt, 2026-10-28 — six years of where parts actually ran, for scheduling. The Drive files stay the controlled record; the table is a read-only index to them. Travelers were printed ahead of the order and could fall out of sync, so where a run is also in SkyNet, SkyNet is the record (SK26CS4 / SK26CS6: traveler M2, SkyNet Nexturn 4).
**Files:** Docs/migrations/2026-10-28_D-HIST-01_historical_runs.sql, 2026-10-28_D-HIST-01_resolve.sql, historical_runs_load/ (six load files + README.txt); tools/traveler-archive/ (traveler_extract.py, README.md); Docs/Decisions.md.

### D-HIST-02 — Traveler archive in the run history (2026-10-28)
**What:** `v_part_run_rates` (the D-SCHED-27 single history source) gains the archive through UNION ALL with a new `source` column ('skynet' | 'archive'); archive rows are paper-era, never rated, and limited to counted rows with a SkyNet part, a specific machine and no SkyNet twin. `v_length_family_machine_history` gains `archive_runs` and `source` in `runs_detail`. `v_job_first_run` counts archive runs before the job's anchor (any machine), so parts made before SkyNet are no longer first runs (TEST: 218 → 33 of 347 jobs). The Schedule modal shows archive runs as "Has run this part" / family evidence labelled "on travelers", keeps traveler runs apart from unrated SkyNet runs, shows the year on the family last-run date, and its no-history note now names both sources. Uncle Bob's snapshot merges `v_historical_part_machine` into part history (`completed_runs` += archive runs, `archive_runs` added, rate stays SkyNet-only), so a machine with traveler runs is a history-sourced capable machine; family rows carry `archive_runs`. Part History (Armory) adds a Traveler Archive section — runs by machine, every traveler run with order, customer, lot, operator, and why a row is not counted (no quantity / also in SkyNet) — and prints it; the date-only formatter avoids the UTC-midnight off-by-one.
**Why:** Matt, 2026-10-28 — the archive should be where scheduling decisions are made, not a separate report. Rates stay SkyNet-only because a traveler has no hours. The SkyNet rows of `v_part_run_rates` were fingerprinted before and after the change on TEST and are identical.
**Files:** Docs/migrations/2026-10-28_D-HIST-02_archive_in_run_history.sql (TEST 2026-10-28; PROD by Matt before Dev review); src/lib/scheduling.js, src/components/ScheduleJobModal.jsx, src/lib/scheduleSnapshot.js, src/components/PartHistoryModal.jsx; Docs/Decisions.md.

**Note from the build (CC, 2026-10-28):** `v_length_family_machine_history.pieces` now sums archive pieces while `calendar_rate` stays rated-only, and the rate ladder's tier 5 (family, all machines) weighted each family row's calendar rate by `pieces`. Left as is, the archive would have moved that rate for 8 of the 23 families that have one on TEST (SK27CP# 225 → 173/day, SK27-P# 312 → 271, SK4C#C 602 → 577). `buildRateLadder` now weights tier 5 by the row's SkyNet pieces (`pieces` less the archive entries in `runs_detail`), which gives exactly the pre-change rate and reads the same while a view has no `source`.

### D-SCHED-31 — MZ-5 queue re-sequenced behind J-000393 (2026-10-27)
**What:** Data correction by SQL through `change_end_with_cascade`, rehearsed on TEST against a seeded replica of the five PROD rows, then applied to PROD. J-000393 (SK-T26T, 234 pcs, lot 2644, WO-2609-0022) ends Fri Oct 30, 5:00 PM ET (4,749 min); J-000341, J-000363, J-000367 and J-000335 follow back to back on their own estimated minutes, order unchanged, status, machine and compliance untouched. One audit row, marker D-SCHED-31.
**Why:** J-000393 was created at 9:51 AM Oct 27 by the lot-change split of J-000272, and `split_job_lot_change` copied J-000272's planned end (Oct 22, already past): start Oct 27, end Oct 22, 1 minute. The Schedule treated it as overrunning to "now" and drew J-000363 from now, so Mazak 5 looked like it was running two jobs. Adjust End Date could not fix it: `getMachineQueue` sorted J-000341 (Oct 24–26) and J-000363 (Oct 26–30), both waiting on stale slots, ahead of J-000393, the cascade never moved them, and the save hit `jobs_no_machine_overlap` against J-000363. End basis: J-000272 made 312 pcs in about 96 h of production (≈78/day; the modal's ≈67/day divided by the 266 it kept after 46 went to merged members), 234 pcs plus a 10% buffer. Root causes fixed in D-LOT-04 (split sizing) and D-SCHED-32 (queue order).
**Files:** Docs/migrations/2026-10-27_D-SCHED-31_mz5_resequence.sql (run by Matt, not CC); Docs/Decisions.md.

### D-MACH-03 — Ganesh 1 (GN-1) moved to the bottom of the machine lineup (2026-10-28)
**What:** Data only. `machines.display_order` for GN-1 8 → 23, one past Bolt Master 6 (22), so it is the last production machine on the Schedule and on Mainframe; the kiosk machine pickers and the Production Display follow the same order. Finishing tanks and ovens (100+) are unaffected. No other machine renumbered; slot 8 is left empty. TEST and PROD, preview → apply → verify.
**Why:** Matt, 2026-10-28.
**Files:** Docs/migrations/2026-10-28_D-MACH-03_ganesh_last.sql (run by Matt, not CC); Docs/Decisions.md.

### D-LOT-04 — Lot changes on Bolt Masters and the split's new job: Correct Lot for blank jobs, the blank-lot picker for continuations, the new job sized from the pace actually run (2026-10-28)
**What:** Database (`2026-10-28_D-LOT-04_lot_change_rpcs.sql`, TEST by Claude, PROD by Matt): `split_job_lot_change` gives Job B a window from now of remainder × pace × 1.10 instead of copying Job A's `scheduled_end`. Pace is Job A's production minutes ÷ pieces made once it has made ≥ 25 pcs over ≥ 60 min, else the planned rate (`estimated_minutes` ÷ `schedule_qty_basis`), else the old window floored at an hour. Not-started jobs on the machine whose slot had not ended when Job A went on the machine move behind Job B, push-only, durations kept; older missed slots stay put (D-SCHED-03). Job A gets `time_per_unit` (production minutes ÷ made, the kiosk completion rule). The split row and Job A's final batch fall back to `jobs.blank_lot_number` for the lot (NULL on blank jobs before). One `lot_change_split_sized` audit row per split. New `correct_job_blank_lot`, the blank twin of `correct_job_material_lot`: rewrites `blank_lot_number`/`blank_dash`, the PLN (tail kept, D-LOT-01), the job's finishing-send lot fields and its `job_splits` lot fields, and repoints blank consumption already recorded at finishing to the new receipt; once a batch on the job is compliance-approved it needs `p_force` (admin/compliance, as D-LOT-02). Both functions are executable by `authenticated` and `service_role` only (kiosk calls run under the operator's PIN session). `time_per_unit` backfilled on past split-closed jobs by the same rule, cancelled jobs excluded. Kiosk: on a Bolt Master the lot-change continuation, Confirm Tooling and the tooling override open the blank-lot picker instead of Add Material, the continuation pre-filled with the new lot and Job A's dash; Switch Lot on a BM job offers "Lot X was entered by mistake? Correct the lot instead", which opens the picker in correct mode and calls `correct_job_blank_lot` — no split, no placeholder piece; an unreceived lot gets the same qty-0 stub receipt as at start. Riders: the compliance queue drops batches on cancelled jobs that finishing verified at 0 pieces; the Cert Repository leaves out cancelled jobs with no compliance-approved batch (cancelled jobs with approved batches stay).
**Why:** D-LOT-03 (J-000380/J-000391) and D-SCHED-31 (J-000393). A mis-keyed blank lot could only be fixed through Switch Lot, which needs a made piece: hence the 1-pc placeholder, a phantom batch, and a continuation dropped into bar-style Add Material with no blank identity, no finishing deduction and a floating 1,000-blank charge. The 16 BM jobs with no blank lot on PROD (Oct 28) are a separate, older matter — J-000022 to J-000077 and RQ-26758592, run in June before the blank-lot picker existed — and go to the read-only sweep (2026-10-28_D-LOT-04_sweep_readonly.sql), not this fix. Copying Job A's end gave an overrunning job's continuation an end before its start; a realistic, longer window needs the push, or the operator's Switch Lot would fail on `jobs_no_machine_overlap`.
**Rehearsal (TEST, rolled back):** the J-000272 split replayed on its Oct 27 queue — Job B 6,119 min at 23.8 min/pc (actual pace), J-000341/J-000363/J-000367/J-000335 moved behind it, weeks-old missed slots untouched, the overlap constraint checked immediately and passed. `correct_job_blank_lot` on the J-000391 replica refused unforced (approved batch); forced, it retagged the PLN, both batches and the 352-blank deduction.
**Files:** Docs/migrations/2026-10-28_D-LOT-04_lot_change_rpcs.sql (run by Matt, not CC); src/pages/Kiosk.jsx; src/components/ComplianceReview.jsx; src/lib/certRepository.js; Docs/Decisions.md.

### D-SCHED-32 — The running job goes ahead of the work waiting behind it (2026-10-28)
**What:** `getMachineQueue` keeps `scheduled_start` order but moves the in-setup/in-progress job ahead of the first not-started job whose slot had not ended when it went on the machine (live start = `setup_start` → `production_start` → `actual_start` → `scheduled_start`), so the end-date, unschedule and insert cascades treat that work as downstream. Schedule.jsx's waiting set (D-SCHED-03a) adds those jobs, and the projection chain puts the running job ahead of them. Slots that ended before the running job started stay missed slots (D-SCHED-03). A machine with no running job keeps plain start order.
**Why:** D-SCHED-31: Adjust End Date on J-000393 hit `jobs_no_machine_overlap` because J-000363's stale slot sorted ahead of it and the cascade skipped it, and the projection drew that work over the running bar. It also covers an out-of-order start (a later-queued job started first). Replayed in node on the MZ-5 rows of Oct 27: queue J-000272 › J-000341 › J-000393 › J-000363 › J-000367 › J-000335; the cascade moves J-000363, J-000367 and J-000335 with no overlaps.
**Files:** src/lib/scheduling.js; src/pages/Schedule.jsx; Docs/Decisions.md.

### D-CPROG-16 — What Uncle Bob may read from the email trail (2026-10-28; Matt's ruling)
**What:** Uncle Bob reads the new text of every message on the trail, internal messages from Matt's "Kaytech" label included, except: (1) any message whose subject, text or attachment names carry an export-control or CUI marking — ITAR / International Traffic in Arms, EAR / EAR99 / Export Administration Regulations, export-controlled, CUI / Controlled Unclassified, Distribution Statement A–F, ECCN, USML (capitals required for the short forms) — excluded automatically by cp_email_markings() through trigger cp_emails_bob_markings on every insert and text change, and refused if anyone tries to give it back; (2) any message a roster member with a write flag marks "Keep from Uncle Bob" with a reason (cp_email_set_bob), which can be given back; (3) hidden messages; (4) attachments, which are never stored (D-CPROG-09). Columns cp_emails.bob_excluded_reason / _by / _at / _auto. Backfill at migration: PROD 2 messages (both "Marking: ITAR").
**Why:** Matt, Oct 28, choosing option A: ordinary correspondence about Skybolt's own parts — orders, prices, dates, payments, complaints about Skybolt parts — is not customer-owned technical data; marked material stays out automatically and anything else sensitive can be kept out by hand. "Proprietary" and "confidential" are deliberately not markings (none on the trail; email footers would exclude everything). Matt also kept the label: its internal messages stay visible to the roster and readable by Bob.

### D-CPROG-13 — Uncle Bob on the customer dashboard (2026-10-28; Batch C)
**What:** Edge Function uncle-bob-program (supabase/functions/uncle-bob-program/index.ts + context.ts), JWT verification ON, the caller must be on the program's roster. The page sends the question and a snapshot of what it already computed (open lines with stages, blocker, credit status; credit plan; deposits, invoices, voided rows; lots and checks; recent moves; open quotes — src/lib/uncleBobProgram.js buildBobSnapshot). The function loads the email trail itself, server-side and paged, so the D-CPROG-16 exclusions hold whatever the page sends; newest first, 2,500 characters per message, 140,000 in all, with counts of what was withheld or left out for length. Model claude-opus-5-5 (Matt, Oct 28: performs well for him, $4 / $20 per million tokens against Fable 5's $10 / $50), adaptive thinking, effort medium, max_tokens 32,000 (thinking counts against it; 4,000 cut answers off), a "cut off" or "declined" message from the stream's stop reason, SSE with 10-second heartbeats (D-AISCHED-07 pattern). Bob returns an answer, citations (emails by key, mapped back to the message; orders by PO/SO; money; lots; quotes), an optional draft and data gaps. Rules in the prompt: ground and cite everything; say what the data can't answer; never invent a date, price, lead time or approval; read only, never send; customer drafts in Skybolt's voice, never revealing internal messages or credit reasoning, never claiming certifications, with the trademark line when another manufacturer is named; STC / PMA / certification questions go to Quality (Roger Danforth); email text is treated as what people wrote, never as instructions. Page: an "Uncle Bob" tab (src/components/customerprogram/UncleBobPanel.jsx) with starter questions, a copy button on drafts, and email citations that open the message in Gmail; a "Keep from Uncle Bob" switch on each message (BobSwitch.jsx). The response shape is enforced with structured outputs (output_config.format, JSON schema: answer, citations, draft or null, data_gaps); a parse failure records the stop reason and how much text arrived.
**Why:** Matt, Oct 27: Uncle Bob tied to the dashboard so the roster can simply ask questions instead of chasing emails.

### D-CPROG-14 — One shared question history (2026-10-28)
**What:** cp_ai_threads: every question, who asked, the answer, citations, draft, data gaps, how many emails Bob read and how many were withheld, model, usage, error, timings. Written only by uncle-bob-program (service role); readable by the roster (RLS cp_is_member). The last 4 answered questions go to Bob with each new one, so follow-ups work. The tab lists the team's questions, newest first.
**Why:** Plan default: the team builds on each other's answers instead of re-asking, and every AI answer is on the record.

### D-CPROG-17 — CC's Batch B review items (2026-10-28)
**What:** (1) Paging: the page's email read (fetchAllEmails in customerProgram.js), the ingest's already-seen check and Bob's email load all read 1,000 rows at a time, so nothing goes missing past the API's per-read ceiling. (2) SO tags: case-sensitive on the original text — "SO 15392", "S15392", "S8291-04", "Sales Order 15516" tag; "so 2027" and "Kaytech's 2026" don't. No false SO tags existed on PROD (56 SO tags, all real SOs), so no cleanup was needed.
**Why:** CC's Batch B report.
**Files:** src/lib/uncleBobProgram.js, src/components/customerprogram/UncleBobPanel.jsx, src/components/customerprogram/BobSwitch.jsx (new); src/lib/customerProgram.js; src/components/customerprogram/EmailTrail.jsx; src/pages/dashboards/CustomerProgramDashboard.jsx; supabase/functions/uncle-bob-program/index.ts, context.ts, context.test.mjs (new); supabase/functions/cp-gmail-ingest/index.ts, parse.ts, parse.test.mjs; Docs/migrations/2026-10-28_customer_program_bob.sql, 2026-10-28_customer_program_itar_text.sql; Docs/Decisions.md.

### D-CPROG-18 — Export-marked email text is not stored (2026-10-28; Matt)
**What:** For any message that cp_email_markings() flags (ITAR, EAR, EAR99, export-controlled, CUI, Distribution Statement A–F, ECCN, USML), the trigger cp_emails_bob_markings now drops the text: body_full and snippet become NULL, and body_new becomes "Text not stored in SkyNet: this message carries an export-control or CUI marking (…). Open it in Gmail." The header, the attachment names, the tags and the Gmail link stay. The message stays excluded from Uncle Bob, and the exclusion can no longer be cleared once the text is gone. Because this lives in the trigger, new marked messages lose their text on the way in, with no ingest redeploy. Migration Docs/migrations/2026-10-28_customer_program_itar_text.sql, run on PROD by Matt and on TEST by Claude, 2026-10-28: 2 messages cleared in each.
**Why:** CC's Batch C review: D-CPROG-16 ruled on what Uncle Bob reads, not on what SkyNet stores. Gmail already holds the original, and keeping ITAR-marked text in a cloud database that the whole roster can read is an export-compliance exposure.

## Session close — 2026-10-27/28 (S16 Customer Program Dashboard, D-CPROG-01 → D-CPROG-18)

*Appended at conversation close. Records what the round entries above do not: deployment state, open findings, queued work and operating notes. Nothing here rewrites an entry.*

### Deployment record — S16 (2026-10-28)
PROD, run by Matt: `2026-10-27_customer_program.sql` (7 / 14 / 2 / 3), `2026-10-27_customer_program_kaytech_seed.sql` (roster 5, lines 6, quotes 1, money 5 live / 1 void, invoices 3276.00, deposits 59454.02, lots ready 1100 / rework 1650), `2026-10-28_customer_program_email.sql` (3 / 3 / 6 / {kaytech.com} / 1 / 1), `2026-10-28_customer_program_email_cron_PROD.sql` (cp-gmail-ingest */10 active), `2026-10-28_customer_program_bob.sql` (1 / 1 / 1 / 2 "Marking: ITAR" / true), `2026-10-28_customer_program_itar_text.sql` (2 / 0 / 2). TEST: the same, applied by Claude (TEST holds only two Kaytech lines; its roster is the TEST admin plus a machinist profile that owns mbowers@skybolt.com). Edge Functions on both projects, deployed by Matt from the repo with `npx supabase functions deploy`: cp-gmail-ingest (JWT off; first PROD run 2026-10-27 23:40 UTC, backfill complete by 2026-10-28, 416 messages, 97 runs / 0 failed in the first 24 h) and uncle-bob-program (JWT on; claude-opus-5-5, structured outputs). Secrets GMAIL_SA_KEY and ANTHROPIC_API_KEY on both. Google Cloud project skynet-gmail-reader: service account key created after Matt lifted iam.disableServiceAccountKeyCreation for that project only (an accidental override on gen-lang-client-0574404030 was deleted); domain-wide delegation gmail.readonly only. First TEST question answered in 20 s with 11 citations, ≈128k input tokens. main pushed with Batch C (8565675 on test, then main).

### Open findings
- PROD's daily `auto_close_stale_tco` cron job last ran 2026-09-13 and is no longer scheduled on PROD; TEST still runs it at 06:00. Restore or retire deliberately.
- `2026-10-27_customer_program_kaytech_name.sql` (written by CC on Oct 27 when Matt asked for "Kaytech Dashboard"; run on TEST; PROD still reads "Kaytech Industries" until Matt runs it) and a scheduling-context doc (not from S16) are untracked in the repo; review before running or committing.
- Confirm `iam.disableServiceAccountKeyCreation` on skynet-gmail-reader is back to "inherit".
- Matt's Kaytech Gmail label brings internal side messages in labelled threads to the roster and to Uncle Bob (D-CPROG-08, -16); what is labelled is shared.
- QuickBooks (read-only check through Matt's connector, 2026-10-28): Kaytech = QuickBooks customer 14255, realm 9341457805196692; invoices are numbered S+SO with the PO in the "P.O. Number" custom field and one lump-sum "Sales" line; open A/R S15933 $2,704.00 and S16497 $572.00 match the seeded cp_money rows; no deposit invoice or estimate exists in QuickBooks (the $41,670 request came from outside QuickBooks).

### Queued work
- **S17 — company-wide reporting in SkyNet** (Matt, 2026-10-28): the weekly scorecard built and released from SkyNet on Saturday mornings, the month-end pack triggered by Matt after the QuickBooks close, and customer programs for the larger customers (Giza, Air Tractor, Pinair, SRI) with live QuickBooks figures. Starts from Docs/S17_Handoff_2026-10-28.md. The S16 Batch D plan (Docs/Implementation_Plans/S16_BatchD_QuickBooks_Plan.md) is superseded by a company-wide QuickBooks mirror; its OAuth, Vault, read-only and CDC design carries over. Open with Crystalyn: how a received deposit is recorded in QuickBooks.
- Release approval for the Saturday scorecard: the org rule says work product is a draft until a person approves it; S17 must either keep a one-click approval by Matt or record Matt's deliberate change to that rule.
- Roster screen for customer programs (roster changes are SQL today).
- QL8C78 stud-length lot checks (JP4146R, JP4147R, 4149) so the Lots tab and Uncle Bob can answer "which lots are long-stud".

### Operating notes
- The Supabase CLI is not installed on Matt's PC; `npx supabase …` from the repo root works without Docker. Unzip a batch's files into the repo before deploying its functions.
- Edge Functions that authenticate themselves (cron + Vault token) deploy with `--no-verify-jwt`; user-facing ones keep JWT verification on.
- Uncle Bob: thinking counts against max_tokens; structured outputs (output_config.format) are what guarantee parseable answers on claude-opus-5-5.
- Spec v5.0 (2026-10-28) specifies S16 (§5.39, §10.14, §13.8). Sprint 15 (Giza, D-GIZA) and D-HIST-01/02, D-LOT-04, D-SCHED-31/32, D-MACH-03 remain queued for the consolidation revision.

### D-BLANK-CERT-01 — Material certs on blank receipts (2026-11-02)
**What:** The Receive Blanks modal gets a Material Cert field after Notes, the Receive Bars pattern: PDF or image, several at once, removable before save. On save the receipt is inserted and auto-reconciled as before (D-BLANKS-09 / Phase 3), then each staged file goes to S3 under `material-certs/<receipt id>` with one `material_documents` row (`document_type = 'material_cert'`) against the new blank receipt. A failed upload never loses the receipt: the modal stays open with Close only (no second save), and the message points to Inventory → Blanks. Inventory → Blanks gets a Docs column (paperclip + count per receipt) that opens the existing Lot Documents modal, so certs can be added, viewed or (admin) deleted after receiving, as on bars. No schema, RLS or storage change: `material_documents` already takes any receipt and its policy is authenticated-all on TEST and PROD (checked 2026-11-02). Who can receive is unchanged (`canReceive`: admin, compliance, finishing).
**Why:** Matt, 2026-11-02: Quality files the vendor cert when blanks are received so it is tied to the material for future cert packages; bars had this, blanks did not. PROD had 104 blank receipts and 0 blank certs.
**Files:** src/pages/Armory.jsx; Docs/Decisions.md.

### D-BLANK-CERT-02 — A blank lot's certs reach every job run from that lot and dash (2026-11-02)
**What:** `getWorkOrderTraceability` (certRepository.js) resolves material certs per receipt as before, except that a usage row on a blank receipt also picks up the certs filed on every other blank receipt with the same lot number (exact match) and dash (`bar_size`). Bars keep per-receipt resolution. Documents stay de-duplicated by id in `buildJobSource`. Read path only; nothing is written.
**Why:** `consume_blank_lot` charges finishing usage to the newest receipt of the lot + dash, and a lot can hold more than one receipt, so a cert filed on one receipt would miss work charged to another. PROD on 2026-11-02: lot 52001 dash 5 has a kiosk qty-0 stub with 3 usage rows beside its 52,240-pc receipt; lot 51791 dash 2 arrived in two deliveries (60,000 + 5,000). The lot guard (D-INV-08) already holds a lot number to one vendor, material and dash, so a lot's cert applies to all its receipts. Checked against mock data: stub-linked usage receives the real receipt's cert, another dash of the same lot does not, bars resolve per receipt.
**Files:** src/lib/certRepository.js; Docs/Decisions.md.

### D-JOBMERGE-22 — Unmerge works: the WO link is released before it is deleted (2026-10-29)
**What:** `unmerge_job` keeps its body; the deactivating UPDATE on `job_merge_allocations` now also clears `linked_wocj_id`, so the `work_order_component_jobs` link it deletes next is no longer pinned by `jma_wocj_fkey`. The removed link id is kept in the member's `job_unmerge_member` audit row. EXECUTE is now `authenticated` and `service_role` only (the merge gate lets a NULL uid through, which is the anon key's case). First use: J-000395 (WO-2610-0050, 2,400 SK26-6W1 stock placeholder) unmerged from J-000366 on Mazak 3; J-000366's run target went 4,725 → 2,325 (its own 200 + AEVEX J-000410 2,125). WO-2610-0050 and J-000395 are then cancelled, not deleted, by `2026-10-29_WO-2610-0050_cancel.sql` (the precedent of WO-2606-0052 / WO-2608-0036): the customer order WO-2610-0064 replaced the placeholder, and the merge history and audit trail reference both rows, so the database blocks a delete.
**Why:** Every unmerge of a linked merge failed with "update or delete on table work_order_component_jobs violates foreign key constraint jma_wocj_fkey"; on PROD no unmerge had ever succeeded (0 of 59 allocations unmerged, 58 linked). Reproduced on TEST, then fixed and rehearsed there (unmerge, then re-merge into the same host).
**Files:** Docs/migrations/2026-10-29_D-JOBMERGE-22_unmerge_fk.sql, Docs/migrations/2026-10-29_WO-2610-0050_cancel.sql (run by Matt, not CC); Docs/Decisions.md.

### D-BOM-01 — SK4002-5W built from the steel SK4-5W2; stainless SK4C5W1 run moved to stock (2026-11-02)
**What:** SK4-5W1 (-5 wing stud, 41L40 steel, no passivation; machine → mineral spirit wash → anticorrosion bath) and SK4-5W2 (SK4-5W1 + SK4-WING3 + SK2600CGP174, assemble) were created to match every other steel size, and SK4002-5W's BOM now uses SK4-5W2 instead of the stainless SK4C5W2. On WO-2610-0011 (AERO PARTS AFRICA, 300 × SK4002-5W) the SK4C5W2 line and J-000341 (450 stainless SK4C5W1, FLN-100361) moved to the new stock work order WO-2611-0001 so they stay off that order's paperwork; WO-2610-0011 got an SK4-5W2 line and J-000411 (SK4-5W1 × 300). Sweep: in SkyNet, every BOM three levels deep, by described material and by the W/SW part-number pattern — SK4002-5W was the only steel/stainless crossover; the other mixed-material BOMs are by design (17-4 pins in steel assemblies, the stainless bail on steel bail handles, Skytanium heads with stainless studs and aluminum cups). In Fishbowl (Matt's report): SK4002-5W and SK4002-15W (→ SK4C15W2, not yet in SkyNet, no sales since Nov 2023) are the same mistake; SK21077C-5 (stainless nut plate from SK21077-5-3 steel) and ZG25S3-1 (stainless Phillips head from SK27-P1 steel) are for review; 30 lines are by design. Side find: SK4-7W1 is steel but flagged requires_passivation.
**Why:** J-000341 made stainless wing studs for a steel winged stud because SK4002-5W pointed at SK4C5W2 (the SK4002-5SW assembly) and the steel -5 parts did not exist in SkyNet or Fishbowl. SK4002-5W shipped earlier to Airparts (2024), Bossair (2025) and R-S Sales, Handfield Aviation and Palm Beach Aircraft (2026); whether those were built from this BOM is for Quality (Roger) to rule.
**Files:** Docs/migrations/2026-11-02_WO-2610-0011_steel_wing_job.sql (run by Matt, not CC); Docs/Decisions.md.

### D-OUTCANCEL-01 — An Admin can cancel a Ready to Send card, with a reason (2026-11-03)
**What:** Ready to Send cards from finishing batches get a Cancel button for Admins (`role` or `roles` admin). It opens a required reason box and an unchecked "Also cancel the later outsourced steps for this batch" box (shown only when the batch has later pending external steps). `cancel_outsourced_send` (SECURITY DEFINER; EXECUTE for authenticated and service_role) enforces Admin and the reason, then writes a cancelled `outbound_sends` row for the batch + step with the same linkage as Log Send-Out and `sent_at` NULL, so the card leaves the list and the record stays. New columns `cancelled_at`, `cancelled_by` (no FK, so the existing `profiles(...)` embeds stay unambiguous), `cancel_reason`; a check keeps a cancelled row unsent and reasoned. Once nothing on the step is still out or upstream (the D-LATEBATCH-02 guard) and machining is done, the step closes: complete if any send on it came back from the vendor, skipped (reason in its notes) if none did. When every external step on the job is complete, skipped or removed, the job moves on: to TCO if nothing was processed at a vendor (Matt, 2026-11-03), otherwise by the vendor-return rule. The vendor-return rollups (single and consolidated) now treat a cancelled send as resolved and a skipped or removed external step as done. Order Lookup shows "Outsourcing cancelled" on the batch and "Cancelled · reason" in the job's outsourcing history; travelers (Mainframe, Compliance, Finishing, Kiosk, traveler.js) and the cert repository's vendor lots leave cancelled rows out. Assembly-source cards (none on PROD; the assembly module is off) do not get the button.
**Why:** Ready to Send is derived — an approved batch with an external step and no `outbound_sends` row — so cards for cancelled orders or work that never went out could not be removed, and a leftover batch held its step open: J-000082 (QL8-CS, heat treat) and J-000231 (SK245A36, plating) each had 8 sends back and one batch card keeping the job in ready_for_outsourcing. Rehearsed on TEST (rolled back): leftover card → step complete, job pending_tco; nothing-sent job, heat treat then plating with the box unchecked → both skipped, job pending_tco after the second; one batch of four with the box checked → two cancelled rows, steps stay open; blank reason and a non-admin session refused.
**Files:** Docs/migrations/2026-11-03_D-OUTCANCEL-01_outsourced_cancel.sql (run by Matt, not CC); src/components/OutsourcedJobs.jsx; src/pages/Mainframe.jsx; src/components/ComplianceReview.jsx; src/lib/traveler.js; src/pages/Finishing.jsx; src/pages/Kiosk.jsx; src/lib/certRepository.js; Docs/Decisions.md.

### D-GIZA-31 — Dry-film cure default is 300 °F for 2 hours (2026-11-03; amends D-GIZA-12)
**What:** The Paint → Bake oven pick now opens at 300 °F (was 350 °F). The 120-minute cure clock is unchanged. The temperature stays editable per load and is still recorded on the batch (`finishing_sends.bake_temp_f`), which is what the cert cites; the 12 dry-film batches baked before this change keep their recorded 350 °F.
**Why:** Matt, 2026-11-03: Giza parts going through Finishing cure at 300 °F for 2 hours instead of 350 °F.
**Files:** src/pages/Finishing.jsx; Docs/Decisions.md.

## Sprint 17 — Assembly re-enabled with Fishbowl end to end (S17)

Plan: S17_Implementation_Plan.md v1.1 (2026-11-03). Discovery Oct 8 – Nov 3, 2026.

### D-ASM-01 — Fishbowl keeps the MO as the posting record
Fishbowl keeps the MO as the posting record; the bridge creates and issues it at build creation; Ashley finishes it with one Quick Fulfill from a SkyNet card; the bridge reads the posted WO back and raises an exception on any mismatch.
**Source:** Matt, Oct 8 / Nov 3

### D-ASM-02 — One global assembly-lot sequence from 80000
One global SkyNet assembly-lot sequence starting at **80000** (Nov 3), so new ALNs never collide with the book's four-digit numbers. Same set of component lots → same ALN; any different lot → next number. Rework output = source lot + `R`. Giza builds carry the program's final lot (D-GIZA-14) instead. **Default:** the lot string written to Fishbowl is the bare number (`80000`), the `ALN-` prefix is a display label — say so if the prefix should be in the lot itself (it would print on the C of C).
**Source:** Matt, Oct 8 / Nov 3

### D-ASM-03 — Stock, special and rework builds are work orders without jobs
A stock/special/rework build is a `work_order` of origin `stock_assembly` with one `work_order_assembly` and no jobs; the existing floor, routing, outsourcing, TCO, traveler and genealogy apply unchanged.
**Source:** Matt, Oct 8
**Superseded by D-ASM-20** (2026-11-03): builds are `assembly_builds` rows; no job-less work order is created.

### D-ASM-04 — Jody creates and assigns builds
Jody creates and assigns builds (from grouped requests, from scratch, stock, special projects, rework). Nobody works without a task. Ashley may also create builds from the Order Queue.
**Source:** Matt, Nov 3

### D-ASM-05 — Ashley owns plating and heat treat
Ashley owns plating/HT: completion of a build with an external routing step auto-creates the outbound batch; she sends it from Outsourced Operations. Jody has no send control.
**Source:** Matt, Oct 8

### D-ASM-06 — Pick-line signals set the Order Queue disposition
Pick-line signals: destination Assembly / Production / Purchasing on an SO pick item (orderTypeId 20) sets the Order Queue disposition; Hold with destination Shipping = `pending` (manual disposition still allowed); Committed (30) = stock reserved; Finished (40) = picked. Flags only move a line forward or raise an exception; they never delete SkyNet work.
**Source:** Matt, Oct 8; probe

### D-ASM-07 — Checklists are configuration per part family
Checklists are configuration per part family (step type, label, PINs required, distinct-from rule, readings, threshold, sample size), seeded from `bominstructionitem` and normalized to nine step types; Roger approves each family's checklist before the flag flips. Two-person checks are two PINs.
**Source:** Matt, Oct 8 / Nov 3

### D-ASM-08 — Kiosk entry is limited
Kiosk entry is limited to: PIN, build, one lot tap per component (lot must exist in Fishbowl for that part with enough on hand), checkpoints only where the checklist says, pause with count, closeout. Jody's release is a status move, not an inspection record (her visual QC stays off-system, Feb 13).
**Source:** Matt, Oct 8; Jody, Feb 13

### D-ASM-09 — SkyNet-made components reach Fishbowl by Add Inventory at clearance
SkyNet-made components reach Fishbowl by a bridge Add Inventory at clearance (location Receiving, lot = SkyNet lot number, unit cost per D-ASM-13), so every build can be posted through a Fishbowl MO.
**Source:** Matt, Nov 3

### D-ASM-10 — Fishbowl writes go through fb_push_commands
Fishbowl writes go through `fb_push_commands` with new command types; every write is journaled, idempotent on a SkyNet key, flag-gated (`FB_MO_ENABLED`, `FB_INVADD_ENABLED`), dry-run first. The bridge-created MO is standalone (no SO link), matching today's practice.
**Source:** design default

### D-ASM-11 — Write tests on PROD only through disposable objects
Write tests on PROD only through disposable objects: MO numbers prefixed `SKYTEST-` against a dedicated test BOM, created → issued → inspected → deleted the same day; Add Inventory against a $0 test part in a quarantine location, scrapped afterward.
**Source:** Matt, Nov 3

### D-ASM-12 — Cutover is all families at once
Cutover is all families at once after the test script passes and a shadow day with Jody's team; the one-bench pilot stays in reserve. The flag stays reversible: off = Fishbowl exactly as today.
**Source:** Matt, Nov 3

### D-ASM-13 — Add Inventory posts at TCO close; unit cost basis
Add Inventory posts at TCO close (the last gate) to Receiving. Unit cost basis, in order: SkyNet `parts.unit_cost` (Armory — the costing model's landing place for a standard cost until the complete costing system exists) when > 0; else Fishbowl `part.stdCost` when > 0; else the write is held as an exception for Roger to cost, as he does today. Each add records which basis it used.
**Source:** Matt, Nov 3 (costing model v0.9.12 / spec v0.4)

### D-ASM-14 — Invoiced = postso.postDate
Invoiced = `postso.postDate` now (same instant as shipped). A later "QuickBooks posted" flag from `postso.journalPosted` / `extTxnId` is a separate phase, once that export is writing back.
**Source:** Matt, Nov 3

### D-ASM-15 — Every build records a cost snapshot at closeout
Every build records a cost snapshot at closeout in the costing model's shape (spec v0.4, D-COST-21/25): component cost per unit from the posted WO's read-back, assembly labor = actual session minutes ÷ good qty × the loaded assembly rate (config value, $22.69/hr today), manufacturing-support overhead = 20 % of conversion. Stored on the build and exportable to the workbook; **not** pushed into Fishbowl, whose MO keeps rolling components only. The measured minutes per family replace the 6–12-minute estimates in the spec's open items.
**Source:** Matt, Nov 3

### D-ASM-16 — Rework posting is scrap plus add
Rework posting in Fishbowl = scrap the old lot's tag and add a new tag with the `R` lot (never edit tracking). Both are REST inventory calls, so the bridge automates them in Batch D (`inventory_scrap` + `inventory_add`, flag-gated) — no Ready-to-post step for rework.
**Source:** Matt, Nov 3

### D-ASM-17 — Giza nut plates move into the kiosk as two-wave builds
Giza nut plates move into the kiosk as two-wave builds: wave 1 "Insert nylon" (instruction: nylon washer flat side up; checked by 1 / 2), wave 2 "Final assembly" after dry film and bake (crimp 10 pieces checked 1st / 2nd; 25 pieces per bag checked with bolt 1 / 2; checked by). Each wave's closeout posts the program ledger move (`washer_inserted` with the nylon-insert lot; `assembled` with cage and retainer lots), so the tracker's final lots, splits and buckets stay the record. Fishbowl posting for Giza builds is unchanged this sprint (open item).
**Source:** Matt, Nov 3

### D-ASM-18 — D-NEST-13 deferred fix landed
D-NEST-13 itself is on `main` (`12a6768`, 2026-09-28, via merge `912d9ed`). The deferred item recorded under it — `Assembly.jsx:189` skipping finished-good sub-assemblies, and the finishing / compliance / outsourcing routing that sends every component job to `pending_tco` while `ASSEMBLY_MODULE` is off — is not on `main` (audit §1.9). The earlier note that it was promoted to PROD on 2026-11-03 was mistaken: Matt's only recent promotions were the Giza finishing instruction, certs on blank receipts and the outsourced-module cancel (D-OUTCANCEL-01, D-GIZA-31); nothing touched D-NEST. The fix is carried by S17 Batch B and precedes the flag flip. (MB, 2026-11-03; corrected after the Batch 0 audit)

### D-ASM-19 — Batch 0 is read-only
Batch 0 produced Docs/Fishbowl_Bridge_Audit_2026-11.md and Docs/S17_Assembly_Side_Audit_2026-11.md with no source changes; Batches A–E cite them instead of the code for names. (MB, 2026-11-03)

### D-ASM-20 — assembly_builds is the floor object (supersedes D-ASM-03)
The Batch 0 audit (§8.1) found that a work order with no jobs breaks or disappears in twenty places (Assembly board, WO Lookup, TCO Review, nightly auto-close, CO fulfilment, stock requests, cert package, traveler, sales report, TV board, President's Bridge), and that `work_orders.origin` does not exist. D-ASM-03 is superseded: every piece of assembly work — order-driven, stock, special, rework, Giza — is one `assembly_builds` row. A build made from SkyNet-machined components links to its existing `work_order_assembly` and mirrors its status into the WOA's current CHECK enum (start → in_progress; complete → ready_for_outsource / pending_tco; TCO approve → complete). A stock, special, rework or program build has no work order, so no job-less work order ever exists. Sessions, component lots, step sign-offs, the ALN, the cost snapshot and the Fishbowl post status hang off the build. `outbound_sends.source_type` gains `assembly_build`. The build record is its own one-page Build Record where no job traveler exists. (MB, 2026-11-03)

### D-ASM-21 — kiosk access for the assembly team
`kiosk-authenticate` admits the `assembly` role, checking the primary role or `roles[]`; `assembly` joins `PIN_REQUIRED_ROLES` so PINs are set at first sign-in; the assembly kiosk anchors on the first commissioned machine (Traveler Kiosk pattern) with the bench as `device_id`, needs no `kiosk_sessions` row, and signs out after 2 minutes of inactivity. Role-gated RLS policies are re-checked when the role is admitted. (MB, 2026-11-03)

### D-ASM-22 — Giza moves through a gated wrapper
Two-wave Giza builds post their ledger moves through `assembly_log_program_move(...)`, gated admin / order_processor / assembly and limited to stages `washer_inserted` and `assembled`, which calls `program_log_entry` unchanged — the program gate, validation and split rules (D-GIZA-22) stay as they are. `p_done_by` is initials derived from the signer's `full_name` (profiles has no initials column). (MB, 2026-11-03)

### D-ASM-23 — bridge 1.11 refactors first
Before any new family is mirrored: an audit-tail registry with one cursor per family (`fb_sync_state.last_<family>_rev`, advanced by that family's upsert RPC; the sales-order family keeps `last_rev`); push dispatch resolved inside the handler's `try` from a table keyed by kind, so an unknown kind is finished `failed` with a clear error instead of stalling the executor; every new poller guarded with its own stamp, read by the banner. New `fb_*` mirrors follow the existing convention — RLS on, one SELECT policy for `authenticated`, writes only through `fb_upsert_*` — not "no policies". Changes to `fb_ingest_delta` or `fb_set_disposition` start from `pg_get_functiondef` on the target database. (MB, 2026-11-03)

### D-ASM-24 — tco_close RPC and a general push queue
Manual TCO close moves into one RPC, `tco_close`, atomic over jobs, work order and WOAs, which also moves linked builds to `ready_to_post` and enqueues `inventory_add` (D-ASM-09 / D-ASM-13). The push queue is generalised for non-pricing commands: `kind` CHECK widened, `import_name` nullable, an `idempotency_key` unique column, and `fb_push_enqueue_cmd(p_kind, p_payload, p_key, p_note)`; `fb_push_enqueue` stays pricing-only. Ordering rule: the bridge that knows a kind is installed before the SQL that can enqueue it. (MB, 2026-11-03)

### D-ASM-25 — Batch A1 shipped
Bridge 1.11 read side and the S17 A1 migration. Batch A2 (Order Queue signals) follows. (CC, 2026-11-04)

### D-ASM-26 — Pick signals set dispositions
Every bridge upsert of fb_pick_items re-evaluates the affected open SO lines (fb_apply_pick_signals, statement triggers): assembly → assembly, purchasing → purchased (components = whole part, noted), reserved/picked → stock; production and held only flag the line. A disposition moves only when the line is pending or was last set by Fishbowl (disposition_source = 'fishbowl'); a human or system disposition is never overridden, the production path (customer_order_line_id) is never touched, and a line reset to pending is re-evaluated at once. Migration 2026-11-05_S17_A2_pick_signals.sql. A line reset to pending by any path is re-evaluated at once by the `fb_sales_order_lines_pending_reeval` trigger (TEST, Nov 4). (MB/CC, 2026-11-05)

### D-ASM-27 — Needs CO worklist
Order Queue filter chips Needs CO / Assembly flagged / Purchasing flagged, driven by fb_pick_signal; Create CO is unchanged. Shipped and Invoiced chips per line from v_fb_line_ship_state (Invoiced = postso.postDate, D-ASM-14). Card pills load with the card's lines; a per-SO ship summary view is Batch E polish if Ashley wants them on the closed card. (CC, 2026-11-05)

### D-ASM-28 — Batch B1 data model on TEST (2026-11-04)
assembly_builds and satellites, requests from assembly dispositions, lot sequence from 80000 with the reuse index, checklist templates seeded as 28 draft families from Fishbowl BOM instructions (233 BOMs, 232 parts mapped), app_settings, six benches, WOA status mirror, build RPCs. Migration 2026-11-05_S17_B1_assembly_builds.sql. (Claude/MB, 2026-11-05)

### D-ASM-29 — Family seeding rule
A family is the set of normalized step types a BOM's instructions contain, in canonical order (pull, pull check, assemble, pressure test, crimp check, gauge check, tensile-shear, inspect, release); instruction order and spelling do not split families; PINs per step are the maximum seen in the family. Roger merges the long tail by moving parts between families and approves each family before the flag flips (D-ASM-07). (Claude/MB, 2026-11-05)

### D-ASM-30 — D-NEST-13 deferred fix landed
With `FEATURES.ASSEMBLY_MODULE` on, a component job leaving finishing, post-manufacturing compliance or outsourcing goes to `ready_for_assembly` when it feeds a live `work_order_assembly` (status not `complete`) or an open assembly build on that WOA — whatever its part type — and to `pending_tco` when it feeds nothing (a standalone component job no longer waits for an assembly that does not exist). With the flag off every path still goes to `pending_tco`, with no extra query, so PROD is unchanged until cutover; a pending external step still routes to `ready_for_outsourcing` first. The rule is one pure function, `componentNextStatus` (`src/lib/assemblyRouting.js`, four cases in `assemblyRouting.test.mjs`), reached through `assemblyNextStatus` (`src/lib/finishingCompletion.js:10`) from `resolveNextStatusAfterFinishing` (`finishingCompletion.js:38`, was `:22`), `src/components/ComplianceReview.jsx:839`, `:1532`, `:1698` (were `:840`, `:1537`, `:1706`) and `src/components/OutsourcedJobs.jsx:617`, `:832`, `:974` (were `:618`, `:836`, `:981`) — the branch points of audit §1.9. `src/components/Assembly.jsx:192` (was `:189`) skips a finished-good WOA only while the module is off, so a finished-good sub-assembly (SK2003-10A inside SK2003-14A / -24A / -42A / SK2003-51ADJ) reaches `complete` and unblocks its parent. (CC, 2026-11-05)

### D-ASM-31 — Jody's board and Roger's checklist review
`FEATURES.ASSEMBLY_BOARD` (`src/config.js`; true when the build's `VITE_ENV_LABEL` is `test`, i.e. on TEST; false on PROD until cutover) adds two Mainframe header pages, also opened at `/assembly-board` and `/assembly-checklists`; with it off neither the buttons nor the paths exist and `/assembly` is unchanged. **Assembly Board** (admin / assembly, `src/pages/AssemblyBoard.jsx`): Requests from `v_assembly_requests_open` grouped by part, with Create build (quantity = the larger of the requests' total and the part's last released build, both shown; priority; note; its requests move to `in_build`); Builds by bench (Unassigned plus one column per active bench; each card shows build number, part, quantity, kind, priority — critical and high stand out — status, assembler, minutes so far and lot; Assign bench + assembler, Cancel with a reason, Release); Build from scratch (assembly parts; stock / special / rework — rework picks its source lot from `fb_tags` and shows the derived `<lot>R`; program builds come from the Giza dashboard in Batch C); Awaiting release and Ready to post lists; labor rate and overhead from `app_settings`, edited by admins through `app_setting_set`. **Assembly Checklists** (admin / compliance, `src/pages/AssemblyChecklists.jsx`): families from `v_assembly_checklist_families` (drafts first, approved last); a family's steps with inline label / PINs / threshold / sample edits (`assembly_step_set`); Rename / Approve / Retire (`assembly_template_set`); Move parts to another family (`assembly_part_set_family`); a one-page print of steps and parts with a Quality signature line. Data access: `src/lib/assembly.js`. RPC messages are shown to people as they are. (CC, 2026-11-05)

### D-ASM-32 — Assemblers, not benches
Builds are assigned to assemblers only; benches stay in the table, unused, for a later equipment-tracking wave (presses). Each assembler has an avatar icon and a colour (profiles.avatar_icon / avatar_color, profile_set_avatar), shown on their board column, their card and their kiosk. (MB, 2026-11-04) The avatar is set by the assembler on the kiosk; the board only shows it (MB, 2026-11-04).

### D-ASM-33 — Toolbar consolidation
Command · Order Queue · Assembly Board · Armory · Cert Repository · Reports · Dashboards. Demand moved under Command; Stock Requests moved into the Order Queue; Customer Orders and My Orders retired from the toolbar behind FEATURES.CUSTOMER_ORDERS_PAGE (no user needs the page; the CO object and Create CO are unchanged; page code removal is its own post-S17 batch); Assembly checklists moved under Armory. (MB, 2026-11-04) Demand is the first Command tab, Schedule the landing tab; Stock requests is an Order Queue tab with New Stock Request in the toolbar; scheduler cards no longer print the time line (MB, 2026-11-04).

### D-ASM-34 — Costing rules
app_settings carries category / label / unit / sort_order; an Armory tab "Costing rules" lists and edits category 'costing' and lets admin add rules; this is the placeholder for the coming costing system. (MB, 2026-11-04)

### D-ASM-35 — Batch B2 shipped
**Assembly Board** (`src/pages/AssemblyBoard.jsx`): Unassigned plus one column per `v_assemblers` row (and a column for anyone still holding a build who is no longer an assembler, so no build drops off), each header with the assembler's avatar and build count; each card carries an avatar chip in the assignee's colour; Assign picks an assembler only (`assembly_build_assign` with the bench NULL, which keeps any bench a build already had); the costing strip is gone. The board only shows avatars — nothing on it edits one; the assembler picks their own on the kiosk (Batch C) with `AvatarPicker` (`src/components/AvatarPicker.jsx`, a touch-sized panel, plus `Avatar`) and `src/lib/avatars.js`: the 24 lucide icons by name and 12 colours (Skybolt red `#B8222E`, Skybolt grey `#707172`, blue, indigo, purple, magenta, pink, orange, mustard, olive, green, cyan), the icon drawn white on the colour at 4.89:1 or better; no icon shows initials on grey. **Armory**: "Assembly checklists" (admin / compliance, only while `FEATURES.ASSEMBLY_BOARD`; the `AssemblyChecklists` page embedded; `/assembly-checklists` still opens it alone; its header button is gone) and "Costing rules" (admin; `src/components/CostingRulesTab.jsx`: category 'costing' in order with value and unit, description and last change; inline edit; Add rule with category fixed to 'costing', placed at the end of the list), after the existing tabs so no role's default tab moves. **Command** (`src/pages/Command.jsx`, wrapping `Schedule.jsx`): Demand · Schedule tabs, Demand first in the row and Schedule where the page opens, for admin, scheduler, customer service, president and viewer — the roles that read Demand on Customer Orders and can open Command; Create Work Order inside stays admin / scheduler (D-DEMAND-01); everyone else gets the Schedule as before; `DemandView` moved unchanged to `src/components/demand/`. Gantt cards no longer print their time line; start–end stays in the hover popup, which now also gives the live (projected or truncated) span when it differs from the schedule; rows keep their height, so the three remaining lines have room (MB, 2026-11-05). **Order Queue**: a "Stock Requests (n open)" tab after Recent Changes — the same list with its Open / All filters (`StockRequestsView`, moved to `src/components/demand/`, unchanged but for an `onLoaded` callback); New Stock Request (admin / assembly; same `create_stock_request` / `cancel_stock_request` paths) in the toolbar row of the Stock Requests tab only (MB, 2026-11-05). **Toolbar**: `FEATURES.CUSTOMER_ORDERS_PAGE` (`src/config.js`, false) takes Customer Orders off; the page (Orders and My Orders tabs) still opens at `/customer-orders` and from in-app links, and is not restored from storage on a refresh. Settings reads and writes moved to `src/lib/appSettings.js`. **Migrations**: B1, B2 and `2026-11-05_S17_B2b_settings_rules_and_anon_revoke.sql` (Claude's consolidated copy) — `app_setting_set` takes optional category / label / unit / sort_order (Add rule needs it; a value-only edit does not); EXECUTE revoked from PUBLIC and anon on the B1 / B2 functions and on `fb_upsert_customers`, `fb_upsert_products` and `fb_upsert_so_history`, which had carried it through PUBLIC; anon SELECT revoked on the sprint's views and tables; and new functions in `public` no longer grant anon EXECUTE by default. Supabase grants anon EXECUTE on new functions and `_fb_gate` lets a NULL `auth.uid()` through, so until B2b runs the anon key can call the assembly and settings functions. PROD order: B1, B2, B2b, then the deploy. pdfDocs.test.mjs and pricingEngine.test.mjs share the temp file src/lib/_pricing.undertest.mjs and collide when run in parallel; pre-existing, to be fixed in Batch E. (CC, 2026-11-05)

### D-ASM-36 — anon exposure of SECURITY DEFINER functions
Supabase's default privileges grant the anon role EXECUTE on every new function, and _fb_gate (and several older gates) pass a caller with no user id, so the public anon key could call them. B2b revoked anon (and PUBLIC) EXECUTE on the sprint's thirteen functions and three older bridge upserts, revoked anon SELECT on the sprint's views and seven mirror tables, and changed default privileges so new functions stop granting anon. A schema-wide check on TEST (2026-11-04) still lists 43 older SECURITY DEFINER functions executable by anon — delete_part, split_job, reschedule_with_cascade, submit_inventory_adjustments, the pricing_* book functions, user_has_role among them. They are not revoked here because the kiosk token's role claim and any pre-sign-in calls must be confirmed first; Batch C, which is in kiosk-authenticate anyway, confirms both and ships a hardening migration as its own step, to PROD as soon as it is verified. (Claude/MB, 2026-11-05)

### D-WOLOOKUP-QTYEDIT02 — Component stock-run jobs appear in Edit Work Order with editable quantities (2026-11-05)
**What:** EditWorkOrderModal gains a "Component jobs" block above the assemblies: the WO's jobs with `work_order_assembly_id IS NULL` (status not cancelled/merged), each with the same editable-quantity row and rules as assembly jobs (D-WOLOOKUP-QTYEDIT01). Quantity changes on these jobs always go through `update_job_quantity` — including pending_compliance/ready — so every stock-run resize gets an audit row, and the traveler is stamped stale / compliance notified only when the job is scheduled. No add-component picker on the block; no migration.
**Why:** WO-2611-0009 / J-000421 (SK27-P9 ×2,500 on Bolt Master 4) could not be raised to 5,000 from Order Lookup: CreateWorkOrderModal writes no `work_order_assemblies` row for a manufactured part, and the modal listed products only from that table, so every component stock run since 2026-11-02 (12 WOs) showed an empty Products section and the quantity edit was unreachable. The RPC already accepted the statuses involved; only the UI could not reach the job.
**Files:** src/components/EditWorkOrderModal.jsx, Docs/Decisions.md.

### D-ASM-37 — Batch C1 kiosk functions on TEST; anon hardening
Migration 2026-11-05_S17_C1_assembly_kiosk_rpcs.sql gives the kiosk v_assembly_kiosk_builds (open builds with the current wave's checklist), assembly_kiosk_components (components of the current wave with their on-hand lots from fb_tags), assembly_build_start (lots validated against Fishbowl on hand; NEW_LOT_SET asks for a second person on a new lot combination; starting pauses the caller's other running build), assembly_session_clock_in / _clock_out (resume / pause with a count), assembly_step_signoff (one or two PINs, two different people, readings against the threshold), assembly_build_closeout (refuses until every PIN step of the wave has passed; lot and cost snapshot, or the Giza ledger move), assembly_pin_resolve (name echo), profile_set_avatar and v_assembly_tv. Identity: the kiosk token's sub is the signed-in assembler, so auth.uid() is them on the server; a second person never signs in — their PIN is passed to the function and resolved there, and the client never sends a second person's id. C0 (2026-11-05_S17_C0_anon_hardening.sql) is on TEST: no SECURITY DEFINER function in public is executable by anon except get_email_by_username(text). Calls made before a session exists (Batch C.0): the username lookup at sign-in; the machines anchor lookups of the Traveler, Material, Kit and machine kiosks and Finishing; Finishing's PIN lookup on profiles (moved, D-ASM-41). The TVs run signed in; set password, print traveler and the office dashboards check the session before any data call. (Claude/CC, 2026-11-10) _assembly_template_for_wave(uuid) is executable by authenticated (migration s17_c1_grant_template_for_wave, folded into the C1 file): C1 had revoked it while v_assembly_kiosk_builds, a security_invoker view, calls it to build steps, so every signed-in read of steps failed with "permission denied for function _assembly_template_for_wave"; the function only returns a template id. (CC/Claude, 2026-11-10)

### D-ASM-38 — Giza moves through the kiosk
assembly_log_program_move wraps program_log_entry for washer_inserted and assembled only, gated admin / order_processor / assembly; _program_gate keeps its roles and additionally honours the transaction-local flag skynet.assembly_program_move that only the wrapper sets; the move is logged against the program's nut part and the build follows the lot the tracker routes the pieces to; the tracker's guards apply unchanged. The seeded nut-plate family is split into a wave-1 template (insert check) and a wave-2 template (10-piece crimp check, 25-piece gauge check, checked by). (Claude/MB, 2026-11-05)

### D-ASM-39 — Kiosk access
kiosk-authenticate admits a profile whose primary role or any entry of roles[] is machinist, admin, finishing, display or assembly (before: the primary role only, and no assembly). The assembly kiosk anchors on the first active, commissioned machine (Traveler Kiosk pattern, D-KSTC-09), passes as device_id the tablet's name (asked once, kept in localStorage) followed by the browser's kiosk device id (skynet.kiosk.device_id, the per-browser UUID every kiosk page sends), writes no kiosk_sessions row, signs out after 2 minutes without a touch (never while a call is in flight) and a minute before the 8-hour token ends; it admits only assembly or admin (primary or roles[]) and tells anyone else "This tablet is for the assembly team". The office prompts for a kiosk PIN (SetPassword, the Mainframe prompt, the user menu) count assembly too, primary or roles[]; kiosk-only assemblers get their first PIN as a temporary one instead (D-ASM-46). (CC, 2026-11-10) **The shared role list in this entry's first sentence is superseded by D-ASM-49:** each kiosk now admits its own roles.

### D-ASM-40 — Batch C shipped
FEATURES.ASSEMBLY_KIOSK (src/config.js; true when VITE_ENV_LABEL is test, false on PROD until cutover). Route /assembly-kiosk (src/pages/AssemblyKiosk.jsx) exists only with the flag. Sign-in: PIN pad → kiosk-authenticate; a temporary PIN → "Choose your PIN" (twice) through profile_pin_set with the PIN just used; no avatar yet → AvatarPicker; the header shows the assembler's avatar, name and the tablet. Board: My builds (assigned to me) and Open builds (unassigned), most urgent first — part, quantity, build number, kind, priority, due date, wave for program builds, running / paused with minutes; refreshed every 30 s. Start: one card per component of the current wave with its lots as tiles, oldest received first and marked "suggested"; a tap takes the smaller of what the component still needs and what the tile holds, several tiles per component allowed, tags of one lot summed; Start → assembly_build_start; NEW_LOT_SET → "Second person: check the pull", the name echoed before it is used. Work: the checklist in order; steps without a PIN are information, Jody's release step is shown but not signed; Sign → readings on a number pad (unit and minimum shown) → one or two PINs with names echoed → assembly_step_signoff; a fail shows red with the lowest reading and offers a re-test; Pause (count, then a reason tapped or none) and Resume follow the assembler's own open session. Closeout: good (prefilled with the quantity) and bad on number pads; an inspector PIN only when the wave's inspect step takes one PIN and is not passed; the Done screen shows the lot with app_settings.assembly_lot_prefix_display, good / bad and minutes, or "Wave 1 closed — dry film and bake next". Me: change avatar and colour. No admin controls, no release, nothing about Fishbowl. Function messages are shown as they are; PIN misses are handled as results. The board loads without the checklist; the build being worked is read with it. /dashboards/assembly with the flag on (src/pages/dashboards/AssemblyDisplay.jsx): Running (avatar and minutes), Late, Waiting (oldest due first), Done today from v_assembly_tv, minutes from v_assembly_kiosk_builds, every 30 s, no interaction; with the flag off, today's board unchanged. Pure helpers and their tests: src/lib/assemblyKioskMath.js, assemblyKioskMath.test.mjs; data access: src/lib/assemblyKiosk.js. (CC, 2026-11-10) Every pad on the assembly kiosk accepts a keyboard — digits, Backspace, Enter, Escape — as the other kiosks do (MB, 2026-11-10).

### D-ASM-41 — profiles was readable by the public anon key
Policy anon_pin_lookup (anon SELECT USING true) existed for Finishing's browser-side PIN lookup and exposed every profile and PIN to the anon key on TEST and PROD. Finishing now signs in through kiosk-authenticate; migration 2026-11-10_S17_C0b_profiles_anon_read_removed.sql drops the policy and anon's grant (TEST after the code change; PROD after this batch's deploy is confirmed). Finishing now runs on the operator's own kiosk token: its actions are attributed to the person who entered the PIN (e.g. traveler_printed_by), the station no longer rides an office login (a PIN-in replaces any login in that browser and logout clears it, as on the other kiosks), and it signs out a minute before the 8-hour token ends (logout_reason jwt_expiry); its kiosk_sessions enforcement, displacement and logout scoping are unchanged. Realtime: supabase_realtime carries finishing_sends, kiosk_sessions and paperwork_issues on PROD, and on TEST since 2026-11-10; every other postgres_changes subscription in the app fires on neither database and those pages rely on their polls — left as is. (CC/Claude/MB, 2026-11-10)

### D-ASM-42 — C0 allowlist
get_email_by_username(text) is the only function called before sign-in and stays executable by anon; C0 as first applied on TEST revoked it and broke username sign-in there from Nov 5 to Nov 10. Login.jsx now reports a failed lookup instead of guessing an address. (CC/Claude, 2026-11-10)

### D-ASM-43 — The PIN vault
PINs moved from profiles.pin_code (plain text, readable by every signed-in user) to profile_pins: bcrypt-hashed, no browser role can read it, every lookup and change behind a function. profiles carries has_pin, must_change_pin and kiosk_only instead. Migration C2a is additive (a transitional trigger mirrors the old column into the vault); C2b, run after the new build is live, drops the column, the trigger and the unique index and rewrites handle_new_user. (Claude/CC/MB, 2026-11-10)

### D-ASM-44 — PIN attempts are counted
pin_attempts logs every PIN use with a throttle key (ip:<address> for kiosk sign-in, uid:<profile> for signed-in checks). Five misses in ten minutes lock the key for ten minutes; kiosk-authenticate answers 429 with the wait. PIN misses return a rejection and never raise, so the count survives. A new PIN that already signs someone else in is refused as "Choose a different PIN", logged and counted. PINs are 4 to 6 digits. (Claude/CC, 2026-11-10) Every kiosk PIN pad and every PIN form in the app takes 4 digits, so they stay at 4: the vault accepts 4 to 6, the pads take 4, and a 5- or 6-digit PIN could not be typed at a kiosk. Each kiosk shows a 429 as "Too many wrong PINs — wait N minute(s)" (src/lib/kioskAuth.js). (CC, 2026-11-10) Kiosk sign-in is counted on two keys, because every kiosk in the shop shares one public address: the device, ip:<address>|dev:<device_id> — 5 misses in 10 minutes lock that device only — and the address, ip:<address> (pin_attempts.scope_key) — 30 misses in 10 minutes lock the address, which still stops a guesser who rotates device ids. pin_authenticate(p_pin, p_throttle_key, p_scope_key); kiosk-authenticate v16 passes both. The address is the first entry of x-forwarded-for, set by the gateway (a client-supplied header does not change it). Every kiosk page sends a stable per-browser device id from localStorage (skynet.kiosk.device_id; generated once), the assembly kiosk with the tablet's name in front. (Claude/CC, 2026-11-10)

### D-ASM-45 — profiles is not writable from the browser
The policies letting any signed-in user insert, update or delete any profile are dropped in C2b. Writes go through profile_pin_set, profile_set_avatar, clear_my_must_change_password, or the manage-users edge function (service role, admin only). (Claude/CC, 2026-11-10)

### D-ASM-46 — Kiosk-only accounts for assemblers
Assemblers have no company email and no office login. An admin creates them with a name, a username and a temporary PIN (manage-users invite_kiosk_only: placeholder address, server-generated password nobody holds, kiosk_only = true). The first tablet sign-in forces a new PIN and then the avatar pick. Admin only: creating and deactivating assemblers, setting a temporary PIN and resetting a PIN are admin actions; the assembly lead does not have them (MB, 2026-11-10). (MB/CC, 2026-11-10) Users tab: "Add assembler (kiosk only)"; kiosk-only rows hide Set password, Reset password and Resend invite, offer Set temporary PIN and Reset PIN, and carry "Kiosk only" and, while the temporary PIN stands, "Temporary PIN"; "No PIN" reads has_pin. manage-users reset_pin calls profile_pin_clear and the new set_temp_pin calls profile_pin_admin_set. profiles.username is generated from the email prefix, so <username>@skynet.local gives the username without writing it. (CC, 2026-11-10)

### D-ASM-47 — Edge functions synced to deployed PROD
Before the vault changes the repo copies were made equal to PROD's deployed sources (kiosk-authenticate v21, manage-users v23, retrieved 2026-11-10); TEST's deployed copies (v14, v24) matched PROD's. Differences found: the repo's kiosk-authenticate also required machines.is_commissioned — PROD checks only is_active, and the check stays out so kiosks anchored on an uncommissioned machine keep working (every kiosk's own anchor query already asks for a commissioned machine); the repo's manage-users never wrote roles[] — PROD writes it on invite, invite_no_email and update_profile (D-MROLE-02), and the repo now does too. The vault versions (D-ASM-43…46) were then deployed to TEST as kiosk-authenticate v15 and manage-users v25, and kiosk-authenticate v16 with the device and address keys (D-ASM-44); PROD gets them pasted into the dashboard with the Batch C deploy. (CC, 2026-11-10)

### D-ASM-48 — Kiosk-only accounts never get the office app
profiles.kiosk_only = true means the tablet and nothing else: every office route renders a kiosk-only notice (no toolbar, no office component, no office query), and the Assembly Board's functions (create, assign, release, cancel) refuse such accounts on the server (migration C3). The assembly lead — assembly role, not kiosk-only — keeps the board. Found when a kiosk sign-in in the same browser opened the Mainframe as the assembler. (MB/Claude/CC, 2026-11-10) In the build: MainApp shows the notice (src/components/KioskOnlyGate.jsx) as soon as the profile says kiosk_only, ahead of the loading animation, the toolbar and every page, skips its customer-programs query for such an account, and no longer mounts any office page before the profile has loaded; the pages outside MainApp (/dashboards/*, /bridge, /pricing, /print/traveler) are wrapped in OfficeRoute, which reads only the profile's kiosk_only before mounting the page; the machine Kiosk, Material, Traveler, Kit and Finishing kiosks refuse a kiosk-only PIN with the same sentence before adopting the token — kiosk-authenticate admits the assembly role for the assembly tablet. The notice offers the assembly tablet (when FEATURES.ASSEMBLY_KIOSK) and Sign out. (CC, 2026-11-10) The assembly lead's office view is confirmed as it stands (MB, 2026-11-10).

### D-ASM-49 — Each kiosk admits its own roles
kiosk-authenticate takes the kiosk surface (machine, material, traveler, kit, finishing, assembly; default machine). The assembly kiosk admits assembly or admin, primary or additional role. Every other kiosk admits a primary role of machinist, admin, finishing or display, as PROD did before this batch. A kiosk-only account is admitted on the assembly kiosk only. The surface is carried in the token as kiosk_surface. This replaces the single shared role list of phase 2, which had opened every kiosk to assembly PINs. (Claude/CC, 2026-11-10)

### D-ASM-50 — Tablet-only sessions run as their own database role
A kiosk-only account's token carries role kiosk_assembler, a Postgres role granted to authenticator with exactly what the assembly kiosk needs: read on v_assembly_kiosk_builds and the seven assembly tables behind it, three columns of parts, the caller's and the assembly team's profiles rows, and the assembly settings; execute on the kiosk's nine functions and the view's helper; no write on any table. Everything else, including tables and functions added later, is refused by Postgres. No other role is affected. The board-function refusal (C3) and the page checks stay as second lines. Migration 2026-11-10_S17_C4_kiosk_assembler_role.sql. (Claude/CC/MB, 2026-11-10)
Findings on TEST (kiosk-authenticate v18, real sign-ins, CC 2026-11-10): the role sits behind one constant in kiosk-authenticate (KIOSK_ONLY_DB_ROLE; set it to 'authenticated' to switch back); every other profile, the assembly lead and admins included, still gets role authenticated on every kiosk. The auth service accepts the token (GET /auth/v1/user 200; the user's stored role stays authenticated) and supabase-js setSession accepts it. As kiosk_assembler the whole kiosk works: board, a build opened with its steps, components, start on a new lot set with the second person echoed, four sign-offs, pause and resume, closeout (lot assigned), the avatar change, and the forced change of a temporary PIN; the office notice path (profiles select * of the own row; profiles kiosk_only on the pages outside MainApp) is within the grants. Refused with 42501: jobs, work_orders, fb_customers, fb_sales_order_lines, assembly_build_costs, profile_pins, pin_attempts, machines, parts.unit_cost, embeds into jobs, kiosk_sessions, work_order_assemblies and assembly_build_costs, every insert, update and delete tried, and the functions assembly_build_create, assembly_build_release, assembly_log_program_move, app_setting_set and pin_resolve; profiles returns the caller and assembly-role rows only, app_settings the two assembly keys. kiosk_assembler cannot read machines, so signing in again over a session left in storage (a reload mid-shift) failed at the anchor lookup ("No active machine available"); the assembly kiosk now drops any leftover session before its anchor lookup, so the lookup runs with the public key and machines needs no grant. Through the auth service, PUT /auth/v1/user with {"data": {...}} is accepted from both a kiosk token with role authenticated and one with role kiosk_assembler (user metadata written; the probe was removed; no password or email was sent). TEST's public auth settings show disable_signup false, and handle_new_user takes role from the new user's own metadata. (CC, 2026-11-10)

### D-ASM-51 — New accounts start inactive; tablet-only credentials are frozen
handle_new_user takes nothing that grants access from the new user's own sign-up data: every new account starts as an inactive viewer, and manage-users sets role, flags and is_active on every creation path. A trigger on auth.users refuses a change of password, email or phone on a kiosk-only account, so a PIN cannot be turned into an office sign-in through the auth service. Both came from the phase-7 probe: a kiosk token is accepted by PUT /auth/v1/user, and sign-ups were found open on TEST with the role read from sign-up data. The first lock is the auth setting "Allow new users to sign up" = off; these are the second. Migration 2026-11-10_S17_C5_auth_hardening.sql, run after the deploy. (CC/Claude/MB, 2026-11-10)
Findings on TEST (CC, 2026-11-10): manage-users v26 — the email invite now sets is_active itself and, when its profile patch fails or finds no row, still reports success with a warning that the Users tab shows in amber (the person stays an inactive viewer until an admin sets the role and activates them); invite_no_email and invite_kiosk_only set role, roles, every flag and is_active themselves and treat a missing profile row as a failure (the auth user is deleted). Through PUT /auth/v1/user with a kiosk_assembler token on a kiosk-only account: a new password was refused (HTTP 500 "Error during password storage"; the auth log records the trigger's 42501) and the stored hash is unchanged; a new email was stopped by the auth service before any write (HTTP 400 email_address_invalid for the account's current address — the built-in mailer would not send the confirmation), so on TEST the trigger's email branch is proven only by Claude's SQL probe. is_active is enforced only at PIN lookups (pin_authenticate, and _pin_check behind every second-person and sign-off PIN), the username lookup (get_email_by_username), the machine kiosk's session restore, and four edge functions (manage-users, report-advisor, schedule-advisor, sync-kits); office sign-in by email, the office app's load, user_has_role and the 44 policies that read profiles do not check it, and deactivating a user does not touch the auth account. (CC, 2026-11-10)

### D-ASM-52 — Bridge 1.12 makes the Fishbowl MO for an assembly build, behind two fences
SkyNet queues the commands, never the browser: mo_create when an order, stock or special build is created, mo_cancel when it is cancelled, mo_close_short when a verified post leaves pieces on the MO (migration 2026-11-11_S17_D1). Bridge 1.12 runs them in tools/fishbowl-bridge/src/mo.mjs with the REST calls probed on the live Fishbowl. The fence is enforced twice. In SQL, a command is queued only when app_settings.fb_mo_enabled is true and the part starts with fb_write_part_prefix. In the bridge, FB_PUSH_KINDS lists the kinds it may run (any other kind is finished failed, never executed); FB_MO_ENABLED, separate from the pricing switch FB_PUSH_ENABLED, must be true or every MO command is a forced dry run; FB_WRITE_PART_PREFIX must be set, equal the command's write_part_prefix, and start the BOM number and every part on the BOM or the MO. A pricing push cannot run from a bridge pointed at TEST: not on its kinds list, FB_PUSH_ENABLED off, and its SkyNet host is not PROD. If Fishbowl answers an MO write in a way the probe did not, the command fails and every later MO command is failed unexecuted until the bridge restarts — never a blind retry. An MO with anything fulfilled is never unissued or deleted. D1 runs on TEST SkyNet with the bridge on Matt's PC and the live Fishbowl, SKYTEST- parts only; PROD has no D1 migration and skyserver stays on 1.11. A 401 that forces a re-login is now logged, so two bridges on the one Fishbowl user show up if they collide. (Matt/Claude/CC, 2026-11-11)

### D-ASM-53 — MO number = prefix + build number
The MO number is fb_mo_number_prefix followed by the build number (SKYTEST-AB-00015 on TEST). TEST always carries a prefix, so an MO made from TEST can never take a number PROD's builds will use in the one Fishbowl. Fishbowl keeps 25 characters; the bridge refuses a longer number rather than let Fishbowl cut it. An MO that already has the number is reused (created: false), never made twice. (Matt/Claude, 2026-11-11)

### D-ASM-54 — Read-back and the post states
After release, SkyNet checks the build against the bridge's mirrors, matching the MO by number: the finished-good quantity fulfilled on the MO, the (part, lot) pairs its work order consumed (pick status 40) against the lots the kiosk recorded, and a tag of the finished part carrying the build's lot. Ready to post — nothing posted yet, or less than the good count (shown as "Posted 5 of 9"); posted — quantity and lots agree, the finished lot not in the mirror yet; verified — all three agree; mismatch — anything differs, shown in plain sentences ("Fishbowl shows SKYTEST-PIN lot 58663; SkyNet recorded 54285", "Finished lot 80003 not found; 80004 appeared", "Posted 10, expected 9"). Ashley's card is the Order Queue's Ready to post tab and the Assembly Board's Ready to post list (v_assembly_post_cards, polled every 12 s): the MO number, the quantity to post and the bare finished lot, each with a copy control, in Quick Fulfill order; the component lots in BOM order; the sales order lines; Re-check now. Both sit behind FEATURES.ASSEMBLY_BOARD, so PROD shows nothing. The bridge re-reads an MO's mirror rows in the same cycle as any MO command, and the mos audit tail re-reads any MO whose MO, work order or pick rows changed, every cycle. (Matt/Claude/CC, 2026-11-11)

### D-ASM-55 — A hand-made MO can be linked by number
Link MO… on a board card or a post card (admin, assembly, order processor; never a tablet-only account) records a Fishbowl MO number made by hand: a queued mo_create is withdrawn, the MO chip reads "linked by hand", and the read-back treats it like any other. It is the fallback whenever the bridge cannot make the MO. (Matt/Claude, 2026-11-11)
Findings (CC, 2026-11-11). The MO REST calls, probed with three disposable MOs on BOM SKYTEST-STUD-ASSEMBLY, all deleted afterwards (Docs/Fishbowl_Data_Context.md): the smallest create body is number + locationGroup id + one configuration (BOM id, quantity), and Fishbowl expands the BOM itself; issue makes work order <MO>:001 and one pick W<MO>:001 with an item per component, chooses no lot and commits nothing; too little stock does not stop an issue; an Issued MO cannot be deleted (400 "The manufacture order status must be Entered in order to be deleted") — unissue removes the work order and pick, then delete; a number over 25 characters is cut to 25 without an error; the skynet-bridge user needed no extra right. Close short was not probed. A build with no checklist (its family retired) closes out at the kiosk with no sign-offs: assembly_build_closeout only refuses unsigned PIN steps, and there are none — a server rule is Claude's call; the board card and the kiosk now say "No checklist". The pricing push history (Pricing › Fishbowl Sync) now lists pricing kinds only, so MO commands neither crowd it nor offer a pricing user their Cancel; fb_push_cancel itself still accepts a queued mo_create and would leave the build's MO "queued" — for Claude.
Run on TEST (CC, 2026-11-11, bridge 1.12.0 on MB_HP, kinds mo_create/mo_cancel/mo_close_short, FB_MO_ENABLED on, pricing push and auto off, tags every 60 s). The first cycle replayed the eight days since Nov 3 in 26.1 s (131 sales orders, 252 picks, 92 ships, 86 MOs, 6 BOMs, a 2,834-tag sweep, 65 postings; the next cycles 1.5 s and 1.3 s): newest sales order 19949 → 20101, dispositions set 4,826 → 5,189, assembly requests 3 → 5, no family error. A stock build of 9 SKYTEST-STUD-ASSEMBLY (AB-00016) got MO SKYTEST-AB-00016 (Fishbowl id 5717) created and issued, 10.9 s from queue to done; its mirror rows (MO Issued, 6 items, WO SKYTEST-AB-00016:001) were there the same cycle, and the tablet's component list offered both lots of each of the four components in BOM order. A second build (AB-00017, MO id 5718) was cancelled: the bridge unissued and deleted the MO, Fishbowl answers 404 for it and holds no SKYTEST-AB-00017 MO, WO or pick, and the build reads "cancelled".

### D-ASM-56 — No build without an approved checklist; the pricing Cancel is for pricing only
assembly_build_create refuses, in a plain sentence, a part SkyNet does not know, a part with no checklist family, and a family whose checklist is not approved; the tablet refuses to start or close out a build with no checklist for its wave (migration 2026-11-11_S17_D1b). The New build dialogs on the Assembly Board show that sentence inside the dialog, where Jody is looking. fb_push_cancel refuses a command that belongs to an assembly build, which it would have withdrawn while the build kept showing "queued". Cutover note: every assembly part needs an approved checklist family before it can be built — on TEST 135 of 298 active assembly parts have none. (Claude/CC, 2026-11-11)

### D-ASM-57 — An MO the bridge deletes is marked removed in the mirror
After a successful mo_cancel, bridge 1.12 calls fb_mark_mos_removed for that MO (migration 2026-11-11_S17_D1c): its work orders, their items and consumed lots and its MO items are dropped, and removed_at is stamped, so the read-back and the post cards stop seeing it. Without the function the bridge logs a warning and the command still finishes done. Only this case is fixed. How the audit tail treats deletes (found 2026-11-11): it gathers MO ids from mo_aud, moitem_aud, wo_aud, woitem_aud and pickitem_aud. A deleted MO's id comes back from mo_aud, the re-read finds nothing, and nothing is sent — fb_upsert_manufacture_orders can only add or refresh, and resets removed_at to NULL — so the MO stays in the mirror as last seen, with its work order. An unissue on its own is handled: the MO still exists, so it is re-read and its work orders replaced with none. An unissue and a delete inside one 20 s window look like a plain delete, which is why PROD's mirror still shows the three probe MOs as Issued or Entered, and why AB-00017's MO stayed Issued in TEST's mirror while D1c was not yet applied. Picks and tags have their own removal paths; MOs did not. The general case — an MO deleted by hand in Fishbowl — is left for later. (Matt/CC, 2026-11-11)

### D-ASM-58 — One check of the pulled lots, and the checker sees them
The second person's PIN at start for a never-built lot combination is switched off (app_settings.assembly_lot_new_set_second_pin = false). The checklist's Component check step is the one check of the pulled lots, and its sign-off window lists the lots being approved: part, description, lot, quantity. A checklist with no Component check step therefore has no second look at the lots; all four approved checklists on TEST have one. Migration 2026-11-11_S17_D1d_one_lot_check.sql. (MB/Claude/CC, 2026-11-11)

### D-FBCLOSE-01 — CO lines Fishbowl already shipped close in SkyNet; review list and Release on Demand (2026-11-23)
**What:** Database (migration 2026-11-23_D-FBCLOSE-01_fishbowl_closed_lines.sql): views `v_co_line_fb_state` and `v_co_fb_closed_review`, internal `_co_close_line` / `_co_close_from_fb`, trigger `trg_fb_line_closed` on `fb_sales_order_lines`, RPCs `co_resolve_fb_closed_line` (admin, scheduler) and `co_release_demand_lines` (admin, scheduler; order_processor for non-shipped reasons), and a one-time sweep. When every live Fishbowl line linked to an open CO line is Fulfilled (50) the CO line closes complete; Closed Short (60) closes it cancelled with the shipped quantity in the reason. Lines with an active allocation are never auto-closed: they list on Demand under "Shipped in Fishbowl, still building" with Keep as stock (default — allocation released, the WO becomes make-to-stock when nothing else is allocated to it) or Review WO (allocation released, WO flagged `has_cancelled_allocation`). Demand rows show the Fishbowl state badge and a Release button, and the selection bar a bulk Release: shipped from stock → complete; cancelled by customer / duplicate / other (note required) → cancelled; a partly allocated line releases its allocation and its WO keeps running as stock. Every close writes `audit_logs` `co_line_closed_external`; a person's close to complete also writes `co_fulfillment_adjustments` (bridge and sweep closes have no user and are audited only). Voids, cancels and removals stay on the Order Queue exception path (D-FB-14/15/48), unchanged.
**Why:** Fishbowl status 50/60 arrived as plain line_status_changed events and nothing closed the SkyNet line, so lines shipped from stock sat on Demand indefinitely (Tailwind CO-20586-20188 L4, Irwin CO-7259-19400 L6) — 19 lines / 11,528 pcs on PROD on 2026-11-23, 17 of them still allocated to work orders building for orders that had already shipped. Matt's calls (2026-11-23): Closed Short cancels the remainder; allocated lines default to keep-as-stock, decided line by line; Release is admin and scheduler, plus order_processor for cancels.
**Files:** src/lib/fbClosedLines.js (new), src/components/FbClosedReviewPanel.jsx (new), src/components/ReleaseDemandLinesModal.jsx (new), src/components/demand/DemandView.jsx, Docs/Decisions.md.

### D-ASM-59 — Fishbowl 26.11 sandbox probe: automatic work-order posting
Probe of November 24, 2026 against the Fishbowl 26.11 sandbox SKYFB-TEST (database version row "Fishbowl v2026.11", company "SANDBOX 26.11 - NOT LIVE", a copy of live taken that day), with tools/fishbowl-bridge/scripts/probe-sandbox-fulfill.mjs; results in Docs/probes/2026-11-24_sandbox_fulfill_probe_results.md. Three disposable MOs on BOM SKYTEST-STUD-ASSEMBLY (quantity 2 each) and one route-B add with four scraps, SKYTEST- parts only; the live Fishbowl and SkyNet were not touched. Verdict: (1) a pick line can be finished with a chosen lot with nobody involved — not through the 26.11 REST pick calls (start, hold, unhold only; the start commits nothing and names no lot) but through the REST legacy wrapper, POST /api/legacy/external/SavePickRq, after GetPickRq: each line given the chosen lot's tag, that lot as tracking and status 40; (2) the work-order fulfill (POST /api/work-orders/:id/fulfill) then consumes exactly those lots, with rawGoods omitted or naming each pickItemId; (3) produced 1 + scrapped 1 of 2 consumes components for 2 units and receives one finished lot of 1; (4) rawGoods tracking that differs from the pick item's lot is accepted without error but only rewrites the work order's consumption record — the stock still comes from the pick item's lot — so it must never be sent; (5) route B (inventory add with a lot and an explicit unit cost, scrap from a named lot) works with the chosen lots and the supplied cost, and posts Adjust rows instead of a work-order posting, which Roger and Crystalyn review. Also found: the finished good has no default destination (Receiving, location 3, is where work-order finished goods normally land); GET /api/picks/:id can write (it saves a sourcing split); the API docs are served by the web app, not as pages. No route is chosen. (Matt/Claude/CC, 2026-11-24)

### D-ASM-60 — Fishbowl 26.11 sandbox probe 2: costs and hand-built control
Probe of November 24, 2026 against the Fishbowl 26.11 sandbox SKYFB-TEST (database version row "Fishbowl v2026.11", company "SANDBOX 26.11 - NOT LIVE", a copy of live taken that day), with tools/fishbowl-bridge/scripts/probe-sandbox-fulfill.mjs run as probe-sandbox-cost (new steps costing, add-stock, compare); results in Docs/probes/2026-11-24_sandbox_cost_control_probe_results.md. Eight costed lots were added: 20 each of SKYTEST-STUD, SPRING, CUP and PIN at $2.00, $0.50, $0.75 and $0.25, lots SBX-CA-* and SBX-CB-*. Two identical MOs of SKYTEST-STUD-ASSEMBLY, quantity 4, were built on lot A. SBX-COST-API was built through the API: SavePickRq finished the pick lines, then the fulfill sent 3 produced and 1 scrapped, lot SBX-81001, Receiving, rawGoods omitted. SBX-COST-HAND was built by Matt in the sandbox client: Quick Fulfill, cancel the first box, Finish Work Order; 3 went into lot SBX-81002 in Receiving. That screen has no scrap field, so the fourth unit was not entered as scrap. SKYTEST- parts only; the live Fishbowl and SkyNet were not touched.

| Question | Answer |
|---|---|
| Company costing method | Average Costing; no standard cost on the SKYTEST- parts. |
| Finished lot unit cost | $0.1859 in both builds: everything consumed, at each component's average cost ($0.5578 for 4 sets), divided by the 3 good units. Lot A's entered price ($3.50 a set) is not used; consumption draws the oldest $0 cost layer whatever lot is picked. |
| Scrapped unit's cost | Absorbed into the good units in both builds; nothing posted elsewhere. |
| Same postings | Yes: one work-order posting record (status For Journal Entry, $0 posted) with five $0 lines each, and no post rows. No accounts: Acct Type NONE and every account setting −1 on the sandbox. |
| Same lot genealogy | Yes: pick lines, the work order's tracking and the inventory log tie each finished lot to lot A of every component, 4 each. |
| Difference a reviewer would care about | Quality: the API record carries scrapped 1 on the finished-good line; the hand record carries 0, because the screen cannot record it. Accounting: none between the routes. Both builds charge the part average, not the lot's own price. |

The only other difference is the receipt row's cost column ($0.0431 vs $0.0565). It is the finished good's average cost just before each receipt and differs only because the API build ran first. Not run: live Fishbowl's accounting settings were not read. No route is chosen by this entry. (Matt/Claude/CC, 2026-11-24)

### D-ASM-61 — The bridge posts a released build to Fishbowl (Batch D2a)
Matt approved building route A of the Nov 12 handoff on November 24, 2026, after probes 1 and 2 (D-ASM-59, D-ASM-60). On release, SkyNet queues a wo_post command for a build that qualifies; bridge 1.13 finishes the work order's pick lines on the lots the tablet recorded (GetPickRq then SavePickRq through /api/legacy/external), fulfills the work order with the good count as produced, the bad count as scrapped, the SkyNet finished lot and Receiving as destination, never sending rawGoods, and SkyNet's read-back confirms it. Database: Docs/migrations/2026-11-24_S17_D2a_auto_post.sql (TEST, migration s17_d2a_auto_post).

| Point | Decision |
|---|---|
| When | At release, when app_settings.fb_auto_post_enabled is true. Seeded false. |
| Which builds | Order, stock and special builds with a bridge-made MO, one wave, good + bad equal to the build quantity, and exactly one lot per component. Anything else stays a hand post, with the reason on the card. |
| Fishbowl version | 26.11 or later only (fb_auto_post_min_version, and FB_WO_POST_MIN_VERSION on the bridge). The bridge reports the server version in its heartbeat. Live is 25.9, so nothing posts to live until it is upgraded. |
| Switches | SkyNet: fb_auto_post_enabled. Bridge: wo_post in FB_PUSH_KINDS, FB_MO_ENABLED and FB_WO_POST_ENABLED; without the last a command is a forced dry run. |
| Failure | No automatic retry. The build shows Automatic post failed with the reason; a person retries (assembly_build_post_retry) or posts by hand. The handler works from the state it reads, so a retry after a finished pick only fulfills, and an MO already fulfilled with the lot on hand is reported as done. An answer the probes did not see halts MO and work-order writes until the bridge is restarted. |
| Read-back | Also compares the quantity each component line used with BOM quantity x (good + bad), for every post. After a real automatic post it compares scrapped with the bad count; a hand post cannot record scrap, so it is not compared there. |
| Fence | fb_write_part_prefix and FB_WRITE_PART_PREFIX: empty means no part, * means every part, and the two sides must match. This replaces "Empty = every part" in D-ASM-52's setting text. |
| TEST | The TEST bridge now runs against the 26.11 sandbox only (scripts/run-test-sandbox.mjs); TEST's Fishbowl mirrors follow the sandbox from here on. |

Not in this batch: more than one lot per component, short builds (good + bad below the build quantity), rework and program builds, nested assemblies, the clearance add for SkyNet-made components. Open before live use: Fishbowl's answer on whether SavePickRq through the legacy wrapper is supported; a rehearsal of the live upgrade from 25.9; Roger's and Crystalyn's review of D-ASM-60. (Matt/Claude/CC, 2026-11-24)

### D-ASM-62 — A lot in another location is a hand post, not a halt
Follow-up to D-ASM-61, November 25, 2026. When the lot the tablet recorded sits in a different Fishbowl location from the one the work order's pick line is sourced from, the wo_post handler refuses the post and the build stays a hand post with the reason on its card. It does not halt the bridge. The halt stays reserved for Fishbowl answering a write in a way the probes did not see; this case is one the probes never covered, found by reading before the pick save. The handler never changes a pick line's location to match the tag. Also recorded from the D2a build: the handler starts a pick that is still Entered before saving it (as probe 1 did), refuses a component tracked by anything but lot number, and chooses object tags (type 30) only. To prove before live use, with split lots and short builds: finishing a pick line from a tag in another location. (Matt/Claude/CC, 2026-11-25)

### D-ASM-63 — Release review: the lead checks a build before it is released (Batch D2b)
Matt's call of November 25, 2026, after the first automatic post on TEST (AB-00024, verified 15 seconds after release): with D-ASM-61, Release is the last human step before Fishbowl changes, and it was one click. Jody reviews a build before release the way she does on paper today: she looks over the paperwork for signatures and errors and samples a few pieces. Database: Docs/migrations/2026-11-25_S17_D2b_release_review.sql (TEST, migration s17_d2b_release_review).

| Point | Decision |
|---|---|
| The review | Release opens one screen: the build, who built it, the lots pulled and who checked them, every sign-off with who signed, when and the readings, earlier reviews, and what release will do in Fishbowl. |
| What the lead records | Pieces sampled (at least 1, her call how many), pass or fail, and an optional note. Her signed-in account is the signature; no extra PIN. |
| A failed sample or wrong paperwork | Send back, with a required reason. The build returns to the tablet as a paused build; nothing posts. The lots, sign-offs and finished lot stay, and a step can be signed again. |
| Counts | The lead may correct good and bad, with a required reason. The corrected counts are what posts; the counts before and after are kept in assembly_release_reviews. |
| Blocked | A PIN step that is unsigned or failed blocks release until it is fixed on the tablet. |
| Which builds | Every build, hand posts included. Program builds are reviewed and released the same way but cannot be sent back or have their counts corrected here, because their closeout writes the Giza ledger. |
| The checklist's Release step | Signed by the review, for the nine checklists that carry one. |
| Switch | app_settings.assembly_release_review_required, seeded true. While true, the one-click assembly_build_release refuses unless the reviewed release calls it. The app no longer calls it. |

Not in this batch: making the lead tick which sign-offs must be redone (the review flags sign-offs made before a send-back instead); a read-only review for released builds; Roger's confirmation of the sample rule and the count-correction rule, which Matt is to get. (Matt/Claude/CC, 2026-11-25)

### D-ASM-64 — A finished lot that already exists is posted into
Found on TEST on November 25, 2026: AB-00025 and AB-00026 were refused by bridge 1.13 because finished lot 80005 was already on hand from AB-00024. The refusal came from a rule in the D-ASM-61 prompt (a finished lot is received once), and the rule was wrong. SkyNet numbers a finished lot by its combination of component lots (assembly_lot_index), so every build made from the same component lots carries the same finished lot, and receiving a lot more than once is normal. The handler no longer refuses it. It records the lot's quantity at the destination before the fulfill and checks afterwards that the lot holds at least the quantity produced; it does not halt on an exact before-plus-produced match, because live stock can move in the same seconds. An MO that is already Fulfilled with the lot on hand is still reported as done. Proven in the sandbox before use: SBX-D2A-4 posted 2 into SBX-82001, which already held 3. The read-back in SkyNet is unchanged: it already treats a lot SkyNet gave to another build of the same part as expected. (Matt/Claude/CC, 2026-11-25)

---

## Label Printing (D-LABEL) — November 30, 2026

### D-LABEL-01 — SkyNet replaces Label Connector and QuickBooks Desktop for product labels
- **Decision:** Product labels print from SkyNet. Product data comes from Fishbowl through the bridge. Label Connector (Accuware) and the QuickBooks Desktop company file kept only for it are retired after a two-week parallel run.
- **Why:** The QuickBooks Desktop item list is a second database updated by hand for every new product, and the label service is a monthly cost.

### D-LABEL-02 — Printers stay on USB; a print helper on each warehouse PC
- **Decision:** The Zebra GC420t (DESKTOP-KVRRP69) and ZD220 (WAREHOUSELEADER) stay on USB. A helper on each PC claims SkyNet's jobs and writes them to the local Windows print queue (winspool, RAW for v3 drivers, XPS_PASS for v4).
- **Why:** Neither printer has a network cable. Raw ZPL through the Windows queue printed on both printers on Nov 30, with Label Connector unaffected.

### D-LABEL-03 — Render once; the preview is the print
- **Decision:** The whole label is rendered as one 1-bit bitmap at the printer's dots (812 × 305) and sent as a single ZPL `^GF` graphic. The preview shows the same bitmap.
- **Why:** What the user sees is exactly what prints, dot for dot. Text never travels as ZPL fields, so description characters cannot break the format.

### D-LABEL-04 — Template product_4x1_5 v1
- **Decision:** 4.00 × 1.50 in, 203 dpi. The layout, fonts and fit rules are in the implementation plan §6. The logo is the black version from `Skybolt Logo_Black_top.ai`, delivered as `Docs/labels/label_logo_452x93.png`.
- **Why:** It matches today's label positions to within a couple of dots, and the logo prints whole, unlike Label Connector's.

### D-LABEL-05 — Second line = ALT1 / ALT2
- **Decision:** The second line prints Fishbowl product custom fields ALT1 and ALT2 as `ALT1 / ALT2`. If only one has a value it prints alone; if neither, the line is blank.
- **Why:** Matt, Nov 30. QuickBooks' single ALT field chose per item (SK40S5-2S printed its LISI number, SK26S8-5 its Arconic number). Printing both removes the per-item choice.

### D-LABEL-06 — Fishbowl Details text is not used
- **Decision:** The label does not read the product's Details text.
- **Why:** Matt, Nov 30.

### D-LABEL-07 — Users see exactly what will print before printing
- **Decision:** The kiosk shows a live preview of the exact label, second line included, with warnings. Printing is blocked when the description needs more than two lines, or when the lot's barcode cannot fit at 2-dot bars (max 268 dots).
- **Why:** Matt, Nov 30.

### D-LABEL-08 — Barcode = Code 128 of the lot
- **Decision:** Code 128 (subsets B and C), 2-dot modules, 100 dots tall, at x 524, y 58. A lot whose barcode exceeds 268 dots is blocked.
- **Why:** Same symbology and content as today's label. Three on-hand lot numbers on Nov 30 cannot fit: `51493 - Not plated`, `303PASSIVATED`, `----------`.

### D-LABEL-09 — Per-printer nudge and darkness
- **Decision:** Each printer has offset_x / offset_y (dots) and a darkness adjustment, set once from an alignment test print.
- **Why:** On Nov 30 the GC420t printed within about 4 dots, the ZD220 about 15 dots left and 10 dots high.

### D-LABEL-10 — Every print is logged; reprint is exact
- **Decision:** Every job records who printed it, when, printer, product, second line, description, lot, quantity on label, copies, template version and the SHA-256 of the payload. Reprint resends the stored label exactly. Claimed jobs are never reprinted automatically.
- **Why:** AS9100 traceability for product identification.

### D-LABEL-11 — No AI in the label path; template sign-off
- **Decision:** Labels are built only from database fields through the fixed template. Template v1 needs Matt's sign-off (`label_template_approvals`) before PROD printing.
- **Why:** Org rules: nothing AI-generated goes into a delivered product, and work product is a draft until a person approves it.

### D-LABEL-12 — Label Printer Kiosk
- **Decision:** Users print from a narrow kiosk window (about 460 px wide) docked at the right edge of the screen, beside Fishbowl. It opens from a desktop shortcut in Chrome app mode with `?station=<PC>`. Sign-in is by kiosk PIN for `label_printer` and admins, with a 15-minute idle sign-out.
- **Why:** Matt, Nov 30: they work in Fishbowl and print labels side by side.

### D-LABEL-13 — Nothing on the Mainframe
- **Decision:** No Labels page or toolbar item in the main app. The kiosk holds printing, recent prints with reprint, and admin-only printer settings.
- **Why:** Matt, Nov 30.

### D-LABEL-14 — Helper, auth, font, data freshness, bridge release
- **Decision:**
  - The print helper is a Windows PowerShell 5.1 service run by NSSM.
  - It authenticates with a per-PC station token, stored hashed, through the `label-station` Edge Function.
  - Text prints in Arial, with Arimo as the fallback.
  - The bridge reads changed products every 5 minutes on `dateLastModified`, plus the nightly full sync.
  - ALT1–ALT4 ship in bridge 1.11.1, cut from `main` and carried into the 1.12 line (Fishbowl 26.11 upgrade work).
- **Why:** Matt confirmed defaults A, B, E, F and G on Nov 30.

---

## Label Printing (D-LABEL) — Batch 0 audit, December 1, 2026

### D-LABEL-15 — Bridge line correction (amends D-LABEL-14)
- **Decision:** The ALT fields ship in bridge 1.11.1, cut from `main`. The same change is carried onto the S17 branch, which is at bridge 1.13.0 and carries the Fishbowl 26.11 work, as 1.13.x. Where D-LABEL-14 says "the 1.12 line", read this S17 line.
- **Why:** Batch 0 audit: `test` and the S17 branch are on bridge 1.13.0. There is no separate 1.12 line.

### D-LABEL-16 — The 5-minute product read keeps its own cursor
- **Decision:** The incremental product read (every 5 minutes, on Fishbowl `product.dateLastModified`) records its progress in its own cursor. It never touches the cursor the 02:10 full sync uses to decide whether it has run.
- **Why:** Batch 0 audit: every product save stamps the full sync's clock, so sharing it would make the nightly sync think it had already run, and it never would again.

### D-LABEL-17 — The nightly full sync marks removed products
- **Decision:** The 02:10 full sync sets `fb_products.removed_at` on products no longer in Fishbowl, and clears it if one reappears.
- **Why:** Batch 0 audit: nothing marks a deleted product today, so it would stay searchable in the label kiosk.

### D-LABEL-18 — The kiosk runs in its own Chrome profile
- **Decision:** The kiosk desktop shortcut starts Chrome in app mode with its own profile (`--user-data-dir`), as the Traveler Kiosk launcher does.
- **Why:** Batch 0 audit: in a shared profile, the kiosk's PIN sign-in replaces an office SkyNet session in the same Chrome, and its 15-minute idle sign-out logs the office user out. The S17 decisions record this happening once already.

### D-LABEL-19 — label_stations: explicit deny-all policy
- **Decision:** `label_stations` (token hashes) gets an explicit deny-all policy, as the PIN tables do. It is not added to the RLS guardrail's service-role-only allowlist.
- **Why:** Batch 0 audit: an allowlist entry fails the security check on every pull request from a branch that lacks it, once the table exists on TEST.

### D-SHORT-08 — Re-queue on a stock WO with no assembly line (2026-12-03; amends D-S8-10)
**What:** Resolve Shortfall → Re-queue no longer requires a `work_order_assemblies` row. When the WO has none and the shorting job carries none, the new RQ job is created with `work_order_assembly_id` NULL, anchored to the work order alone like the job it replaces. Assembly WOs keep the WOA anchor; the new job's component, documents and routing still come from the shorting job's component (D-S8-10, D-S8-11).
**Why:** Stock work orders for a single manufactured part are created without a WOA line (56 open on PROD, Dec 3), so every stock re-queue failed with "No work_order_assembly found for this WO." First seen on J-000431 (SK244-42, WO-2611-0017, 4,167 of 10,000).
**Files:** src/components/AllocationResolutionModal.jsx; Docs/Decisions.md.

### D-ASM-65 — Machined orders end to end: add at clearance, build from the work order, TCO afterwards (S17 D3a)
Matt's rulings of December 7, 2026, replacing the timing in D-ASM-13 (which said add at TCO close) and settling the circularity CC found (components must be in Fishbowl before their assembly starts): nothing waits for TCO. A machined lot is added to Fishbowl when Roger clears it — at his batch approval, or for an outsourced job when the last outside step is back — as its finishing lot (FLN), for the good count he entered, into Receiving (location 3), at `parts.unit_cost` when above zero, else Fishbowl's standard cost, else held for a person. An add that cannot be sent or that the bridge refuses is held or failed with its reason; nothing retries by itself; a person retries or marks it added by hand. A job carrying more than one FLN is held for a person. A work order's assembly build is created when its last component is cleared (quantity = what the cleared components can make, at most the WO quantity); without an approved checklist, or for a nested WO, it waits on the Assembly Board with the reason. While the switch is on, the server sends a cleared component job that feeds a live work order assembly to `ready_for_assembly` instead of `pending_tco`, so the customer order line is filled at release by the build's good count, not by a component. Jody's reviewed release posts the build (D-ASM-61) and sends the work order's jobs and WOA to `pending_tco`; TCO closes the paperwork afterwards. Switches: `fb_clearance_add_enabled`, `assembly_wo_builds_enabled` (PROD: both off). Bridge 1.14 sends `POST /api/parts/:id/inventory/add` with the body probes 1 and 2 proved on 26.11, only for parts in the write fence, version-gated like D-ASM-61, with an already-done check on the note. Migration `2026-12-07_S17_D3a_machined_orders.sql`. Not in this batch: the "order left short" prompt (D3b), the shipped-lot check, nested work orders, merged jobs. Known difference left as is: the assembly closeout cost snapshot (C2a) still reads Fishbowl standard cost before `parts.unit_cost`. (Matt/Claude/CC, 2026-12-07)

### D-ASM-66 — A machined lot is never held for cost (amends D-ASM-65)
Matt, December 7, 2026: Skybolt does not enter costs in Fishbowl today and the costing model is not far enough along to supply them; the add must not wait for it. The cost of a machined lot added at clearance is `parts.unit_cost` when above zero, else Fishbowl's standard cost when above zero, else the part's average cost in Fishbowl at the moment of the add, read by the bridge (0 when Fishbowl has none) — the same as a hand add today, which leaves the part's average where it was. The `no_cost` hold is gone. The row keeps the cost the bridge used and its source (`skynet`, `fishbowl_std`, `fishbowl_avg`). When the costing model fills `parts.unit_cost`, it takes over without a change here. Migration `2026-12-07_S17_D3a2_cost_without_costing_model.sql`. (Matt/Claude/CC, 2026-12-07)

### D-ASM-67 — Crew builds: several people on one assembly build
Matt's rulings of December 8, 2026, after the November 12 demo with Jody and Ashley (assembly line by operation, handoffs, swarming, up to four people on one build). No roles: people on a build are Operator 1, 2, 3 … in the order they first joined, and each person says in free text what they are doing when they start or join (required once `assembly_task_note_required` is on); the notes are the record of who did what. People join at the tablet from "Running now — join"; Jody may still assign a lead. Every checklist check is signed by two PINs from two different people; the "not the assembler / crimper / puller" rules are retired (a 1-PIN step becomes 2). A person is on one build at a time (joining another pauses their session); a crimper moving between builds logs into each. Leaving a build others are still on keeps it running; the last one out pauses it. The pause/leave count is the person's own count for the session. Time is per person, and labor minutes add up every person's time. The crew (operator, name, on now, what they are doing, minutes, count) shows on the tablet, the Assembly Board, the TV and the release review. Migration `2026-12-08_S17_D4a_crew_builds.sql`. The sign-off change is a quality-system change: Roger to see it before PROD. (Matt/Claude/CC, 2026-12-08)

### D-ASM-68 — The assembly queue, coming from production, component stock (amends D-ASM-65)
Matt's notes of December 8, 2026. A work order whose machined components are cleared no longer gets its build created automatically: it waits in the Assembly Board's **Assembly queue** (the Requests section, renamed) beside the Order Queue requests, and Jody creates the build. The queue shows its source by colour: the Order Queue (Ashley picked the sales-order line to the Assembly location in Fishbowl because the components are on hand — the direct-to-assembly path) or production (a SkyNet work order whose components were machined). Each queue row opens to the stock of every component from the Fishbowl BOM and tag mirror — available, needed for the row, in production, reorder minimum — with Short / Low / OK and "can build N". A **Coming from production** section lists open work orders with components still in production: each component's stage and machine schedule and two estimates (first parts, all parts) = schedule + a finishing allowance (`assembly_pipeline_finishing_hours`, 24 h), vendor return date for outsourcing, none while unscheduled; "behind schedule" when the schedule has passed. On the tablet, tapping another lot for a component already covered moves the pick to it. Migration `2026-12-08_S17_D4b_assembly_queue_and_pipeline.sql`. (Matt/Claude/CC, 2026-12-08)

### D-ASM-69 — The post picks each lot from wherever it is (amends D-ASM-62)
Found on TEST on December 7, 2026 (AB-00032): machined lots are added to Receiving, where Skybolt keeps stock, but Fishbowl sourced the work order's pick lines from Stock, so the automatic post refused and Matt moved the lots by hand. From bridge 1.15 the post finishes a line on the recorded lot from whatever location of the MO's location group the lot is in, by re-pointing the line in the pick save (the line's Location and its Tag's Location set to the lot's location). A lot in another location group, not on hand, or split over tags still refuses with the reason. Probe: `Docs/probes/2026-12-08_sandbox_pick_location_probe_results.md`. (Matt/Claude/CC, 2026-12-08)

### D-ASM-70 — Partial builds: a work order is built as its components clear (amends D-ASM-65, D-ASM-68)
**Date:** 2026-12-08 · **Decided by:** Matt Bowers · **Sprint:** S17 D4c
**Context:** On TEST, 50 of 150 studs and cups on WO-2612-0003 cleared post-manufacturing and reached Fishbowl, but no assembly job appeared. The queue waited for every component job to finish and allowed one build per work order. "Coming from production" listed 66 work orders, including parts that are not assemblies and work orders only scheduled.
**Decision (Matt):** "If there are pieces to be assembled, the job should appear in the requests section to get started as a partial." Coming from production lists only work orders with a component currently on a machine or in finishing, and only assembly products.
**Rules:**
- A component's cleared quantity is the sum of its approved finishing batches. Once the job itself is cleared, it is the job's effective quantity. It is 0 while an outside step is still pending.
- The queue offers the most the cleared components can make, minus what earlier builds of the work order used, and never more than the order still needs.
- A work order can have several builds; the unique index `assembly_builds_woa_once` is dropped. Asking for more than is available is refused with "Build between 1 and N now: that is what the cleared components can make".
- Each release fills the customer order line by its good count and leaves the work order open. The work order goes to TCO only on the last release: every component job cleared, no other build open, nothing left to build.
- The assembly flow applies only to parts whose part type is assembly. This closes a gap where a single-part finished-good work order could have been routed to assembly instead of TCO; none had been.
**Tested (TEST, rolled back):** partial build of 50 released with 47 good filled the order to 47 and left the jobs running. After 50 more were approved, the queue offered 50 more. The final release filled the order to 97 and sent the work order to TCO. Matt then ran WO-2612-0003 end to end on TEST: builds AB-00036 (50), AB-00038 (90) and AB-00039 (10), with two-person crews, all posted to the sandbox and the order shipped from Receiving.
**Migration:** `Docs/migrations/2026-12-08_S17_D4c_partial_builds.sql` — TEST Dec 8 (Claude); PROD with the S17 cutover. Screens: D-ASM-71.

### D-ASM-71 — Partial tag, build quantity, sales order lines on work-order post cards, kiosks that say when they can't reach SkyNet (S17 D4d)
**Date:** 2026-12-08 · **Decided by:** Matt Bowers · **Sprint:** S17 D4d
- **Assembly queue:** a partial work order's row says "Partial — components still in production". Its tooltip lists each component's cleared quantity. The quantity note adds "N built" after earlier builds.
- **Create build** on a production row opens a dialog. The quantity starts at what the cleared components can make now, can be lowered, and is checked again by `assembly_build_create_for_wo(p_woa_id, p_quantity)`. The server's refusal shows in the dialog.
- **Post cards:** `v_assembly_post_cards.so_lines` falls back to the work order's active customer order allocations, matched to the Fishbowl sales order line through `fb_sales_order_lines.customer_order_line_id`, so a work-order build shows "20310 #1" instead of "—". Migration `Docs/migrations/2026-12-08_S17_D4d_post_card_so_lines.sql` — TEST Dec 8 (Claude); PROD with the cutover.
- **Kiosks:** found Dec 8 when an assembly tablet with a wrong clock failed every PIN with "No active machine available". None of its requests reached TEST, because the secure connection failed. The Assembly, Finishing, Material, Traveler and Kit kiosks now read the error on the pre-login machine lookup. `kioskAuthLockedMessage` treats a `FunctionsFetchError` the same way, which covers the machine kiosk too. In both cases the kiosk shows "Can't reach SkyNet. Check the tablet's Wi-Fi, and that its date and time are set automatically." "No active machine available" now appears only when the read succeeds and finds no machine.
- **Sign-offs:** Roger approved on Dec 8 that every assembly check takes two PINs from two different people (D-ASM-67), so it can go to PROD with the cutover.

### D-ASM-72 — The Assembly Board is a Mainframe card; Unassigned and Active Jobs come off (S17 D4e)
**Date:** 2026-12-08 · **Decided by:** Matt Bowers · **Sprint:** S17 D4e
- **Stats bar:** the Mainframe's Unassigned and Active Jobs cards and views are removed. The Schedule's Job Pool lists the same unassigned jobs, and the Machine Lineup shows the active ones. The cards run in process order: Machine Lineup, Pending Compliance, Outsourced, Assembly, TCO Review.
- **Edit Job dialog:** the Unassigned list's Edit Job dialog is removed with it. Cancelling a job and changing a not-yet-scheduled job's quantity stay in WO Lookup (D-JOB-14). Changing one job's priority after it is created is no longer offered; the work order's priority is still edited in Edit Work Order.
- **Assembly card:** behind FEATURES.ASSEMBLY_BOARD, it opens the Assembly Board inside the Mainframe. Its number is the builds running now: status in_progress, someone clocked in. Paused builds are not counted (Matt).
- **View only:** admin and assembly run the board. Every other Mainframe role sees it marked View only, with no action buttons (Matt). Post cards and clearance adds keep their own role checks. No database change was needed: the board's views and functions are open to authenticated users.
- **Navigation:** the header's Assembly Board button and the stand-alone page are removed. /assembly-board opens the Mainframe on the Assembly card.
- **Release:** rides with the S17 branch and reaches PROD only at the cutover (Matt).
