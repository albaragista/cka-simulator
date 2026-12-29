# PRD: Persistent Terminal Workspace via Google Drive App Data

## Goal

Make learner-created files under `/workspace` survive terminal-session destruction by synchronizing them to the authenticated learner's private Google Drive `appDataFolder`.

The workspace is logically persistent, not a live Google Drive mount:

- Google Drive stores the account-scoped workspace snapshot.
- Each new terminal session restores the selected lab's files into its fresh sandbox.
- Kubernetes resources remain ephemeral and are recreated by lab setup.
- Terminal launch is blocked unless Google authentication and the Drive app-data scope are available.

## Product decisions

- Persist files only; do not persist Kubernetes cluster state.
- Scope storage to the authenticated account and lab.
- Restore from Drive before terminal readiness.
- Require Google authentication and the Drive app-data scope for terminal launch.
- Use automatic checkpoints while the terminal is active, plus mandatory sync on pause and session end.
- Use visible conflict review for same-path changes; never silently overwrite newer content.
- Reuse the existing 10 MB Drive snapshot limit for the initial workspace quota.

## User stories

### Must have

1. As a learner, I want files created in a lab terminal to remain available after ending the session so I can continue my work later.
2. As a learner, I want my workspace restored automatically when I enter a lab terminal so I do not need to manually download or recreate files.
3. As a learner, I want workspace data isolated to my Google account and lab so another account cannot access it.
4. As a learner, I want a clear conflict review when two devices changed the same file so my work is never silently lost.
5. As a learner, I want terminal launch blocked when Drive persistence cannot be guaranteed so I am not misled into using a disposable workspace.

### Should have

6. As a learner, I want sync status and retry actions visible in the terminal UI.
7. As a learner, I want workspace checkpoints taken during terminal use so a browser crash does not lose all recent work.
8. As a learner, I want the same persistence behavior on desktop and mobile layouts.

### Could have

9. As a learner, I want workspace size and file-count summaries before sync.

## Functional requirements

### Workspace capture and restore

- Capture only regular files beneath `/workspace`.
- Reject absolute paths, traversal, symlinks, sockets, devices, and files outside `/workspace`.
- Store each file with its relative path, content, SHA-256 hash, normalized mode, and modification timestamp.
- Restore files atomically before terminal readiness.
- Kubernetes resources, kubeconfig mounts, terminal policy files, and container metadata are not persisted.
- Reuse the existing 10 MB snapshot limit. If the workspace exceeds the limit, keep the active local workspace and show a retryable size-limit error.

### Google Drive storage

- Extend the existing Drive snapshot contract with optional account-scoped, lab-scoped workspace data.
- Continue using the existing `https://www.googleapis.com/auth/drive.appdata` scope and private `appDataFolder`.
- Preserve compatibility with existing progress snapshots that contain no workspace data.
- Keep access tokens, OAuth state, host paths, cluster names, and terminal logs out of the workspace snapshot.

### Lifecycle

- Before opening the terminal, require an authenticated account with Drive app-data scope and restore the selected lab workspace.
- If authentication or scope is missing, return a structured `WORKSPACE_SYNC_REQUIRED` response and do not create a temporary terminal workspace.
- While active, checkpoint workspace changes using a bounded debounce/interval policy.
- On pause, capture and sync before stopping the sandbox.
- On session end, capture and sync before destroying the sandbox. A failed final sync must not silently discard the workspace.
- If Drive is unavailable, keep the local session available for retry where technically possible; do not report persistence as successful.

### Conflict handling

- Track the last restored workspace revision per account and lab.
- Detect same-path changes using file hashes and revision metadata.
- Present conflicts with relative path, local hash/timestamp, and Drive hash/timestamp.
- Allow the learner to keep local, keep Drive, or skip each conflicting file.
- Apply a resolution atomically and never partially overwrite a workspace.

## API contract draft

### Workspace snapshot shape

```ts
type WorkspaceFileRecord = {
  labNumber: number;
  path: string;
  contentBase64: string;
  sha256: string;
  mode: number;
  modifiedAt: string;
};

type WorkspaceSnapshot = {
  revision: string;
  updatedAt: string;
  files: WorkspaceFileRecord[];
};
```

The existing Drive snapshot envelope remains the transport envelope. Workspace data is optional so existing v1/v2 snapshots continue to restore learner progress.

### Terminal preflight and restore

`POST /api/sessions/:id/workspace/preflight`

Request:

```json
{
  "exerciseNumber": 12
}
```

The preflight is the mandatory gate before the terminal becomes interactive. It
authenticates the Google account, verifies the Drive app-data scope, loads the
account/lab snapshot, and returns the remote revision and file/byte counts. It
does not mutate the sandbox or Drive.

`POST /api/sessions/:id/workspace/restore`

Request:

```json
{
  "exerciseNumber": 12,
  "resolution": "restore_drive"
}
```

Success returns the restored file count, revision, byte count, and sync status.
Missing auth/scope, unavailable Drive configuration, or an unavailable durable
workspace returns `428 WORKSPACE_SYNC_REQUIRED`; the terminal remains blocked
and no interactive session is exposed. Restore is atomic and only runs after a
successful preflight. A conflict returns `409 WORKSPACE_CONFLICT` with per-path
local/Drive SHA-256 and modification timestamps; neither version is silently
overwritten.

### Workspace checkpoint

`POST /api/sessions/:id/workspace/sync`

Request:

```json
{
  "exerciseNumber": 12,
  "baseRevision": "sha256-or-revision",
  "resolutions": [
    { "path": "manifests/pod.yaml", "action": "keep_local" }
  ]
}
```

Success returns the new revision, file count, byte count, and Drive sync timestamp.
The endpoint is account-owned, CSRF-protected, and session-owned. Conflict
responses include `conflicts[]` entries shaped as `{ path, local, drive }`, where
`local` and `drive` are either `{ sha256, modifiedAt }` or `null`. The client
must present explicit `keep_local`, `keep_drive`, or `skip` choices, then retry
with those resolutions; resolved files are applied to the active sandbox before
the merged snapshot is uploaded.

## Security and privacy

- Enforce authenticated account ownership on every workspace operation.
- Never accept workspace paths from the client without server-side normalization and confinement.
- Do not persist symlinks or special files.
- Do not log file contents, access tokens, OAuth credentials, or local host paths.
- Keep the existing terminal command allowlist and sandbox restrictions unchanged.
- Treat workspace files as private user data and include them in Drive sync/reset privacy messaging.

## Acceptance criteria

### Restore

Given an authenticated account with Drive app-data scope, when the learner creates `/workspace/lab-12.txt`, ends the session, and opens Lab 12 again, then the file is restored before terminal readiness.

### Required authentication

Given a user without Google authentication or Drive scope, when they open a terminal, then no temporary terminal workspace is presented and the UI requires Google Drive connection.

### Final sync safety

Given Drive is unavailable during session end, when the learner attempts to end the session, then the product shows a retryable sync failure and does not silently destroy the only local copy.

### Conflict safety

Given two devices changed the same path, when the second device opens or syncs the lab, then the product shows a conflict review and does not overwrite either version silently.

### Account isolation

Given two different accounts use the same lab, when either account restores its workspace, then it can access only its own files.

### Malicious input

Given a snapshot contains traversal, absolute, symlink, device, or special-file entries, when it is restored, then the restore is rejected atomically.

### Backward compatibility

Given an existing v1/v2 Drive progress snapshot, when it is restored, then learner progress remains available and the terminal workspace starts empty.

### Quota

Given the workspace snapshot exceeds 10 MB, when sync runs, then the active local workspace remains intact and the UI shows a clear size-limit error.

### Ephemeral cluster behavior

Given a lab cluster is destroyed, when the learner opens the same lab later, then Kubernetes resources are recreated by lab setup while the account's workspace files are restored from Drive.

## Non-functional requirements

- Restore and preflight must complete within 5 seconds for a workspace up to 10 MB under normal Drive latency.
- Workspace sync must be account-scoped, CSRF-protected, and session-owned.
- No file content or credential may appear in application logs or telemetry.
- Desktop and 390x844 browser flows must have equivalent behavior.
- Existing learner progress sync, terminal sandbox policy, grading, and Admin Console behavior must remain unchanged.

## Test plan

- Snapshot unit tests for workspace serialization, checksum validation, size limits, backward compatibility, path traversal, symlink, special-file, and dangerous-key rejection.
- Backend integration tests for authenticated restore before terminal readiness, checkpoint sync, pause/end sync, Drive outage behavior, conflict resolution, account isolation, and atomic restore failure.
- Frontend tests for sync states, authorization blocking, conflict review, retry behavior, and mobile layout.
- Real Chrome regression: create a file in Lab 12, end the session, reopen Lab 12, verify the file exists and the status is Synced, on desktop and 390x844.
- Run the full backend tests, web tests, typecheck, build, and existing Admin Console browser regressions.

## Rollout and observability

- Enable the feature automatically only for authenticated accounts with the Drive app-data scope.
- Record redacted metrics for restore, checkpoint, final-sync, conflict, quota, and Drive-outage outcomes; never record paths or contents.
- Keep the existing local reset and Drive-delete controls explicit about whether workspace files are included.

## Assumptions

- Google Drive `appDataFolder` remains the storage target; no broader Drive scope is added.
- The existing 10 MB snapshot cap is the initial workspace quota.
- Only regular files are persisted; Kubernetes cluster state is intentionally excluded.
- Automatic checkpointing runs during active terminal use in addition to mandatory restore-on-entry and sync-on-pause/end.
- This feature is implemented in the same PR and PRD, with no separate storage service or deployment.
