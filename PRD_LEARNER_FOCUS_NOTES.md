# PRD: Learner Focus Navigation, Collapsible Runbook, Resizable Task Pane, Durable Lab Notes, and Session Recycling

## Goal

Improve the learner workspace in the existing PR135 branch so learners can focus on one part of a lab at a time, give more space to the terminal, and reliably retain important notes across sessions.

Target worktree:

`/Users/abay/orca/workspaces/cka-simulator/pr135-admin-verify-gate`

This feature remains in the same PR branch. No merge, deployment, or production data mutation is included.

## Admin Console access boundary

- The Admin Console navigation item is visible only to an authenticated user whose role is exactly `CKA_ADMIN` or whose email is exactly `agista.albar1@gmail.com` (case-insensitive email comparison).
- Direct navigation to the Admin Console by any other user renders a blurred, non-interactive placeholder with the compact centered message `UNAUTHORIZED, sorry :p`.
- The Admin Console authorization check is independent from learner-session access and must not expose admin data to unauthorized accounts.

## MoSCoW priorities

### Must

- Move the exercise sequence from the instruction panel into the existing right-side navigator.
- Show actual lab numbers in Exercise mode and mock-exam question numbers in Exam mode.
- Make What tripped me up, Task instructions, Actionable checks, and Verification evidence independently collapsible.
- Make the desktop instruction panel horizontally resizable by dragging its divider with the terminal.
- Improve primary instruction typography for readability and eye comfort.
- Persist notes by authenticated account and lab number across sessions.
- Provide a convenient Saved Notes view for reviewing notes and jumping to their labs.
- Show a clear resource-retention warning for every learner container session.
- Recycle stopped/paused learner resources on a bounded schedule: 2 days for path sessions and 24 hours for standalone sessions.

### Should

- Remember disclosure state per lab in the current browser.
- Show Saving, Saved, and Save failed status for notes.
- Mark labs that contain saved notes in the navigator.
- Support keyboard resizing of the instruction/terminal divider.
- Include account-scoped notes in the existing Google Drive app-data sync and restore flow.
- Display the exact deletion deadline in Jakarta time (GMT+7 / `WIB`) in the affected container/session resource panel.

### Could

- Search or filter Saved Notes.
- Filter the navigator to labs with saved notes.
- Show a compact note preview on navigator hover or focus.

### Won’t

- Mix lab numbers and mock-exam questions into one continuous sequence.
- Store notes in public URLs, browser cookies, or unscoped global storage.
- Add a new storage provider or infrastructure dependency.

## User stories and acceptance criteria

### US-1: Adaptive right-side navigation — Must

As a learner, I want the existing right-side navigation to contain the lab or exam numbers so I can move between exercises without losing terminal visibility.

#### Acceptance criteria

- Given Exercise mode is open, when the learner views the workspace, then the right navigator displays every runnable lab using its actual lab number.
- Given the learner selects Lab 12, when the selection succeeds, then Lab 12 becomes active and the terminal receives the Lab 12 context.
- Given Exercise mode is open, then the old duplicate sequence rail is not rendered inside the instruction panel.
- Given Exam mode is open, then the existing question navigator remains functional and displays mock-exam question numbers.
- Each navigation item exposes an accessible label containing its number, title, and completion state.
- The active item has a visible current/focus state and completed labs remain visibly distinct.

### US-2: Focused runbook sections — Must

As a learner, I want to hide sections I am not using so the active instructions remain easy to focus on.

#### Acceptance criteria

- What tripped me up, Task instructions, Actionable checks, and Verification evidence each have an independent disclosure control.
- Task instructions are expanded by default.
- The other three sections are collapsed by default on first use.
- A section with no authored content is omitted rather than rendered empty.
- Switching labs restores the selected disclosure state for the destination lab.
- Disclosure controls expose `aria-expanded` and stable section relationships.
- Disclosure transitions respect `prefers-reduced-motion`.

### US-3: Resizable instruction panel — Must

As a learner, I want to drag the instruction panel boundary so I can maximize the terminal area while working.

#### Acceptance criteria

- On desktop, the instruction/terminal divider can be dragged horizontally.
- The default instruction width is 30rem.
- The minimum instruction width is 22rem.
- The maximum instruction width is 55vw.
- The terminal remains usable and the page does not gain horizontal overflow.
- The divider exposes `role="separator"`, vertical orientation, value bounds, and keyboard focus.
- Arrow keys adjust the width by a predictable increment; Home and End move to minimum and maximum.
- The last valid width is restored after a browser reload.
- On mobile, the existing Task/Terminal tab layout remains unchanged and no drag interaction is required.

### US-4: Comfortable instructions — Must

As a learner, I want the primary instructions to be readable during a long lab session.

#### Acceptance criteria

- Primary instruction prose is at least 14px on desktop.
- Mobile form controls remain at least 16px to avoid browser zoom behavior.
- Primary prose uses approximately 1.6 line height and a readable maximum line length of roughly 72–80 characters.
- Metadata can remain smaller, but primary instructions are not rendered as condensed 11–13px text.
- Existing low-glare colors, contrast, visible focus states, and dark terminal styling remain intact.
- Decorative motion is not added; only user-triggered disclosure changes may animate.

### US-5: Durable per-lab notes — Must

As a learner, I want notes to remain available for a lab after switching labs, ending a session, or opening a later session.

#### Acceptance criteria

- A note is stored by authenticated account and exercise number, independent of a single session ID.
- Notes are restored when the learner switches away from and back to a lab.
- Notes are restored in a new session for the same account.
- Notes save on debounce and blur, and flush on lab switch, pause, and session end.
- The existing trimming and 4,000-character limit remains enforced.
- The UI reports Saving, Saved, and Save failed states.
- A failed remote save does not discard the local note value.
- Two accounts using the same lab number cannot read or modify each other’s notes.

### US-6: Saved Notes peek — Should

As a learner, I want to quickly review notes from other labs and jump to the relevant lab.

#### Acceptance criteria

- The right navigation exposes a Saved Notes action.
- Saved Notes lists lab number, lab title, updated time, and a short note preview.
- Selecting a note switches to that lab and focuses the lab note field.
- Labs with notes have a visible note indicator in the navigator.
- An empty Saved Notes view explains that notes can be added from the active lab.

### US-7: Bounded learner resource retention — Must

As a learner, I want to know when a paused or stopped lab container will be recycled so I can save important work and avoid surprises, while the platform limits idle resource cost and server pressure.

#### Policy defaults

- A guided Path session (a session with a plan/path) retains its stopped or paused container for **2 days** after the last activity.
- A standalone session (single lab, blank cluster, or mock session without a Path) retains its stopped or paused container for **24 hours** after the last activity.
- The retention deadline is calculated by the backend from the last activity timestamp and returned as an ISO timestamp. The UI renders it in the `Asia/Jakarta` timezone and labels it `GMT+7 (WIB)`.
- Recycle is a server-owned lifecycle action. The browser warning is informational and must not be the only enforcement mechanism.
- Active/running sessions are not deleted by this policy. When a session is paused or stopped, the deadline is refreshed from that transition; resuming a retained session cancels the pending recycle deadline.
- When the deadline passes, the container and its transient runtime resources may be deleted. Durable account notes and Drive app-data snapshots are not deleted by container recycling.

#### Acceptance criteria

- Given a Path session is paused or stopped, when the learner views its resource/session panel, then a warning banner states that the container will be deleted after 2 days and shows the exact Jakarta/GMT+7 deadline.
- Given a standalone session is paused or stopped, when the learner views its resource/session panel, then a warning banner states that the container will be deleted after 24 hours and shows the exact Jakarta/GMT+7 deadline.
- Given a session is active, then the panel does not falsely present it as already scheduled for deletion; it may show the policy and the current retention state.
- Given the deadline passes, when the backend runs its recycle check, then the learner container is removed or marked irrecoverable and the session reports an explicit recycled/expired state.
- Given a learner resumes a retained paused session before the deadline, then the pending recycle deadline is cleared or marked inactive and the container remains usable.
- Given a container is recycled, then account-scoped notes, lab progress, and Drive app-data snapshots remain available for a later session.
- The banner is keyboard-readable, visually prominent, and present in desktop and 390x844 layouts without obscuring terminal controls.
- The warning uses an exact absolute timestamp and does not rely only on a vague countdown such as “soon”.

#### API contract

Session/resource responses should expose:

```json
{
  "resourceRetention": {
    "sessionKind": "path",
    "retentionHours": 48,
    "status": "scheduled",
    "lastActivityAt": "2026-12-30T10:15:00.000Z",
    "deletesAt": "2027-01-01T10:15:00.000Z",
    "displayTimeZone": "Asia/Jakarta"
  }
}
```

`sessionKind` is `path` for guided Path sessions and `standalone` otherwise. `status` is one of `active`, `scheduled`, `recycled`, or `unknown` when the server cannot determine the lifecycle state. The backend remains authoritative for deadline calculation and ownership checks.

## API and data contract

Reuse the existing progress route for compatibility while separating timer and note persistence semantics.

### Existing route

`GET /api/sessions/:sessionId/labs/:exerciseNumber/progress`

Response:

```json
{
  "note": "Remember the -n namespace flag",
  "elapsedMs": 420000,
  "noteUpdatedAt": "2026-12-30T10:15:00.000Z"
}
```

`PUT /api/sessions/:sessionId/labs/:exerciseNumber/progress`

Request:

```json
{
  "note": "Remember the -n namespace flag",
  "elapsedMs": 420000
}
```

Rules:

- `elapsedMs` remains session-scoped.
- `note` becomes account-scoped by exercise number.
- The session must belong to the authenticated account.
- A note update must not overwrite the elapsed timer, and a timer heartbeat must not overwrite the note.
- Existing callers remain backward compatible.

### Saved Notes route

`GET /api/sessions/:sessionId/lab-notes`

Response:

```json
{
  "notes": [
    {
      "exerciseNumber": 1,
      "note": "Remember the -n namespace flag",
      "updatedAt": "2026-12-30T10:15:00.000Z"
    }
  ]
}
```

The endpoint returns only notes belonging to the authenticated account and authorizes access through the session’s account ownership.

### Learner-state storage

Account-scoped note key:

```text
account:<accountId>:lab-note:<exerciseNumber>
```

Value:

```json
{
  "note": "Remember the -n namespace flag",
  "updatedAt": "2026-12-30T10:15:00.000Z"
}
```

Existing session-scoped notes should be lazily promoted to the account-scoped key on read or write without deleting historical attempt data.

## Google Drive sync requirements

- Account-scoped lab notes must be included in the existing Google Drive app-data snapshot and restore allowlist.
- Drive synchronization must use the already approved app-data access model; no broader Drive scope is required for this feature.
- Drive failures must not erase locally persisted notes.
- Sync conflicts use the existing learner-state conflict policy and note timestamps; the UI reports degraded sync without hiding the saved local note.
- Note content must not be written to public URLs, cookies, logs, or telemetry.

## Non-functional requirements

- No cross-account note access.
- New navigation and disclosure interactions should update within one animation frame under normal local conditions.
- Note writes are idempotent.
- All new controls are keyboard accessible and screen-reader labeled.
- The desktop layout must remain usable at common widths down to 1024px.
- The mobile layout must remain usable at 390x844.
- No new database provider, storage service, or infrastructure component is introduced.
- Recycle checks are bounded and observable; they must not run a database query on every health request.
- Resource lifecycle warnings must not leak another account’s session ID, path, note, or deletion deadline.

## Test plan

### Frontend unit/component tests

- Adaptive navigator maps actual lab numbers and preserves exam question behavior.
- The old duplicate `PathRail` is absent from the Exercise panel.
- Disclosure defaults, per-lab state persistence, and empty-section omission.
- `aria-expanded`, section IDs, and keyboard focus behavior.
- Resize bounds, keyboard controls, persistence, and mobile bypass.
- Note debounce, blur flush, lab-switch flush, save status, and failed-save retention.

### Backend tests

- Account-scoped note reads and writes.
- Session ownership enforcement.
- Cross-account isolation.
- Lazy migration from existing session-scoped note keys.
- Timer and note updates do not clobber one another.
- Drive snapshot inclusion and restore of account-scoped notes.

### Browser tests

- Desktop lab navigation through the right rail.
- Mock-exam navigator regression.
- Collapse/expand behavior for all four runbook sections.
- Drag and keyboard resizing with bounds verification.
- Lab 1 note creation, Lab 2 switch, return to Lab 1, and new-session reopen.
- Saved Notes drawer listing and jump-to-lab behavior.
- Path and standalone retention-banner rendering with exact Jakarta/GMT+7 deadline.
- Pause/stop → scheduled recycle, resume-before-deadline, and expired/recycled state transitions.
- Recycled container does not remove account notes or Drive app-data snapshots.
- Desktop and 390x844 responsive checks with no console or network errors.

Run the focused suites, typecheck, production build, and existing PR135 regression tests before handoff.

## Neon Auth signup and Resend approval email

This PR135 increment completes the Neon Auth Google signup and owner-approval flow.

### Product behavior

- Google signup uses Neon Auth when `VITE_NEON_AUTH_URL` is present; it must not silently fall back to legacy Google OAuth.
- Google’s verified-email claim is sufficient verification for Google OAuth users.
- Email/password signup may use Neon’s custom SMTP provider with `Verify at Sign-up` enabled and `Verification link` selected.
- A newly verified learner remains `pending` and can browse the curriculum in read-only mode, but cannot create a lab session, cluster, terminal, Drive workspace, or resource reservation.
- Only `agista.albar1@gmail.com` or an account carrying the exact `CKA_ADMIN` authority can access and manage Admin Console user approval.
- “Not approved” means the account remains pending/read-only. Ban is a separate moderation action.
- Approval sets the authoritative Neon Auth role to `lab_approved`; the local `auth_accounts` row is updated only after Neon succeeds.
- After successful approval, the backend sends an approval email to the learner through Resend. Email delivery failure must be visible and retryable without revoking the already-completed approval.

### Environment contract

Local `.env` must contain these non-secret/build and server values:

```env
VITE_NEON_AUTH_URL=${NEON_AUTH_BASE_URL}
RESEND_API_KEY=<sending-only Resend key>
RESEND_FROM_EMAIL=CKA Simulator <auth@verified-domain.example>
```

Production SSM parameters under `/cka-simulator/production/*`:

| Parameter | Type | Purpose |
|---|---|---|
| `RESEND_API_KEY` | `SecureString` | Server-side Resend API/SMTP credential; never exposed to the browser; required for Production startup |
| `RESEND_FROM_EMAIL` | `String` | Verified sender address/name |

`VITE_NEON_AUTH_URL` is a build-time frontend value and must be supplied through Jenkins’ `PROD_NEON_AUTH_URL`/`VITE_NEON_AUTH_URL` build environment, not treated as a runtime secret. The SSM renderer must preserve the two Resend parameters and classify only `RESEND_API_KEY` as sensitive.

Neon Auth’s Custom SMTP provider uses the verified Resend domain with `smtp.resend.com`, port `465`, username `resend`, and the Resend API key as the password. Neon’s built-in verification/system email delivery remains separate from the application approval notification.

### API contract

`POST /api/auth/neon/session` returns a successful authenticated pending response:

```json
{
  "authenticated": true,
  "labAccessApproved": false,
  "labAccessReason": "pending_approval",
  "user": { "email": "learner@example.com", "emailVerified": true }
}
```

`GET /api/admin/users` includes `emailVerified` and an explicit `accessStatus` of `pending`, `approved`, or `banned`.

`PATCH /api/admin/users/:id` accepts the approval mutation:

```json
{ "role": "lab_approved", "banned": false }
```

The response includes `notificationStatus: "sent" | "failed"`, a safe user-facing error code when delivery fails, and no credential or token data.

The approval mutation must be CSRF-protected, rate-limited, audited, idempotent, and ordered as follows:

1. Revalidate the acting Admin Console account.
2. Verify the target is a Neon Auth account with a verified email.
3. Update the Neon Auth role.
4. Update the local projection and audit log.
5. Send the approval email with an idempotency key derived from target subject and approval version.

### Acceptance criteria

```gherkin
Given VITE_NEON_AUTH_URL equals the configured Neon Auth base URL
When an unauthenticated learner opens the auth gate
Then Sign in with Google and Sign up with Google point to Neon Auth
And legacy Google OAuth is not selected as the active Neon flow

Given a verified Google learner signs up
When the Neon callback is exchanged by the backend
Then the learner is authenticated but remains pending
And the learner can browse read-only curriculum only
And no lab, cluster, terminal, Drive workspace, or resource reservation is created

Given the owner opens Admin Console
When the owner approves a pending verified learner
Then Neon Auth role lab_approved is written first
And the local account projection is updated
And exactly one approval email is requested from Resend

Given Resend returns a delivery error
When the approval request completes
Then the learner remains approved
And the Admin Console shows notification failure
And retrying the notification does not duplicate a successful email

Given a non-admin account calls the approval endpoint
When the request is processed
Then it returns 403 without changing Neon, the local projection, or sending email
```

### Test and rollout requirements

- Add backend tests for Neon role authority, pending access denial, owner-only Admin Console access, Resend success/failure, idempotency, retry, and CSRF.
- Add frontend tests proving `VITE_NEON_AUTH_URL` selects Neon signup and pending users receive read-only messaging.
- Add authenticated browser E2E coverage for signup callback, pending state, owner approval, and post-approval lab creation.
- Add SSM renderer tests for required `RESEND_API_KEY`/`RESEND_FROM_EMAIL` handling and redaction.
- Verify the Resend sender domain before production testing; never commit or log the API key.
- Run native `./run.sh` with `/Users/abay/Documents/dotwarp/cka-simulator/simulator.db` and run Jenkins through existing approval gates.

## Security and operations handoff

@backend — implement account-scoped lab-note persistence, migration, authorization, and Drive snapshot compatibility.

@frontend — implement adaptive navigation, disclosures, resizable task pane, readable instruction tokens, and Saved Notes UI.

@backend — expose authoritative resource-retention metadata and enforce Path/standalone recycle deadlines without deleting durable learner notes.

@frontend — show the per-session retention warning banner in the container/resource panel with the exact Jakarta/GMT+7 deletion deadline.

@qa — add desktop/mobile acceptance coverage for the two retention windows and pause/resume/recycle transitions.

@security — verify account isolation and ensure recycle metadata cannot expose another learner’s resource or session details.

@sre — define bounded recycle scheduling, metrics, alerting, and cleanup failure handling for learner containers.

@qa — add desktop/mobile browser coverage for navigation, resizing, disclosure state, and cross-session note restoration.

@security — threat-model account-scoped notes, Drive app-data synchronization, authorization, and cross-account isolation.

@sre — confirm no new infrastructure is required and define monitoring for note-save failures and Drive-sync degradation.

```json
{"from_agent":"PM","to_agent":"owner","status":"prd-file-created","blocking_issues":[]}
```
