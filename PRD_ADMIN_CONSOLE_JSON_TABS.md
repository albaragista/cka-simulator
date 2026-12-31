# PRD: PR135 Admin Console JSON Editor and Tabbed Lab Override UX

## Goal

Make Lab Override editing compact and reliable by replacing the large Verification and Actionable Checks form sections with schema-aware JSON editing, while reorganizing Lab-related Admin Console content into clean navigation tabs.

This is a same-PR UX enhancement. It must preserve existing authorization, Verify-to-Save gating, canonical content normalization, learner grading parity, evidence-only semantics, arbitrary reference preservation, and kubectl command security.

## Problem

The current Lab Override editor presents too many individual input boxes. Editing verification evidence and actionable checks requires excessive scrolling and makes it difficult to see the complete structured payload. Lab-related Admin Console sections are also vertically dense instead of being separated into clear categories.

## MoSCoW scope

### Must

- Replace box-heavy Verification and Actionable Checks editing with JSON editors.
- Load all existing verification and actionable data automatically; there is no Import or Copy workflow.
- Provide compact `+` and `−` controls beside each JSON array:
  - `+` appends a new Verification or Actionable Check object with the correct schema defaults.
  - `−` removes the selected/last item object without requiring manual JSON editing.
  - Controls must preserve valid JSON and update Save/Verify state immediately.
- Preserve stable IDs, provenance, expected output, pattern, flags, exit status, gradeable state, and evidence-only state.
- Provide JSON syntax validation, formatting, readable errors, and reset-to-server-content.
- Split the Lab Override editor into tabs:
  - Overview
  - Tasks
  - Verification & grading
  - References
  - Setup & cleanup
- Preserve Verify-to-Save gating and learner grading parity.
- Preserve arbitrary reference text without URL-scheme validation.
- Preserve admin authorization, CSRF protection, ownership checks, and kubectl allowlisting.

### Should

- Support fullscreen JSON editing.
- Match the application light/dark theme.
- Show per-tab counts, for example `Verification 3`, `Actionable 12`, and `References 2`.
- Warn before leaving with unsaved JSON changes.
- Work at 390x844 without horizontal overflow.
- Preserve the selected tab in the URL hash where practical.

### Could

- Add a diff against the last saved server version.
- Add schema-aware autocomplete and field documentation.
- Add a read-only effective-content preview.

### Won't

- Add arbitrary shell execution.
- Bypass server-side validation.
- Reintroduce Import/Copy actions.
- Change learner grading rules or production deployment behavior.
- Require a database migration unless implementation proves it necessary.

## User stories

1. As an admin, I can edit verification and actionable content in readable JSON instead of manipulating many individual fields.
2. As an admin, I can switch between Lab categories without scrolling through unrelated content.
3. As an admin, I can see JSON errors immediately and understand why Save is disabled.
4. As an admin, I can edit match patterns, expected output, flags, exit codes, and evidence-only status without losing fields during round-trip persistence.
5. As a learner, I receive the same derived checks and grading results that the Admin editor displays.

## Acceptance criteria

### JSON editor

- Given an existing Lab 1 or Lab 10 override, when the editor opens, then Verification and Actionable JSON are fully populated from effective server content.
- Given the Verification or Actionable Checks editor, when the admin activates `+`, then one correctly shaped item is appended with a new stable client identity, `expectedExitCode: 0`, and the appropriate default gradeable/provenance state.
- Given a Verification or Actionable Checks list with items, when the admin activates `−`, then the selected item is removed; if no item is selected, the final item is removed after the control's accessible label makes the target explicit.
- Given the final remaining item, when the admin activates `−`, then the list becomes an empty valid array and the editor shows the schema-required empty-state guidance rather than invalid JSON.
- Given an add or remove operation, when the document changes, then JSON validation, Verify-to-Save gating, and per-tab counts update immediately.
- Given an add or remove control, then it has an accessible name identifying the array and item action, supports keyboard activation, and does not rely on color alone.
- Given valid JSON, when the admin formats or edits it, then normalized content is displayed without dropping fields.
- Given invalid JSON, when Save is attempted, then Save is disabled and a precise parse error is shown.
- Given a blank actionable row, when the document is validated, then it is filtered or rejected according to the existing blank-row contract.
- Given an evidence-only verification row, when it is saved, then it remains visible but contributes zero grading points.
- Match rows expose `pattern` and `flags`.
- Equals/contains rows expose `expectedOutput`.
- Exit-only rows expose `expectedExitCode`, defaulting to `0` when omitted.
- Arbitrary references such as `notaurl` save and reload unchanged without HTTP/HTTPS validation.

### Tabs

- Selecting a tab displays only that category's content.
- Tab controls expose correct `role`, `aria-controls`, and `aria-selected` state.
- Keyboard users can focus and move through tabs and reach the active panel.
- Desktop and 390x844 layouts have no horizontal overflow.
- Save, Cancel, Close, and Verify remain reachable from every tab state.

### Authorization and security

- Unauthenticated users receive `401`.
- Authenticated non-admin users receive `403`.
- Existing CSRF, ownership, and admin checks remain enforced.
- JSON cannot introduce shell metacharacters or bypass kubectl allowlisting.
- Server validation remains authoritative if client validation is bypassed.

### Grading parity

- Lab 1 and Lab 10 Admin API, Admin UI, `/api/exercises`, and learner grading expose equivalent verification/actionable semantics.
- Save followed by reload returns the same normalized content and stable IDs.
- Evidence-only rows are excluded from scoring.
- Gradeable rows retain expected output, pattern, flags, and exit status.

## Proposed JSON contract

```json
{
  "verification": [
    {
      "id": "stable-id",
      "title": "Pod should be Running",
      "command": "kubectl get pod web -n exercise-01",
      "expectedOutput": "Running",
      "pattern": "",
      "flags": "",
      "expectedExitCode": 0,
      "gradeable": true,
      "provenance": "verify-block"
    }
  ],
  "actionableChecks": [
    {
      "checkId": "stable-check-id",
      "title": "Pod is running",
      "command": "kubectl get pod web -n exercise-01",
      "expectedOutput": "Running",
      "pattern": "",
      "flags": "",
      "expectedExitCode": 0,
      "gradeable": true,
      "provenance": "derived-verify"
    }
  ]
}
```

References remain free-form values:

```json
[
  {
    "label": "Pod skeleton",
    "value": "relative-or-arbitrary-reference"
  }
]
```

The implementation should adapt the existing Admin Lab GET/PATCH and Verify endpoints rather than create a parallel persistence model. The existing effective-content response and save semantics remain authoritative.

## Non-functional requirements

- Initial editor render: under 2 seconds on localhost after the API response.
- JSON validation feedback: under 100 ms for normal Lab payloads.
- No secrets, OAuth cookies, or tokens in logs.
- Browser coverage at desktop and 390x844.
- Required checks: focused backend/API tests, focused web tests, full Admin Console browser suite, authenticated real-API Chrome pass, Lab 1/Lab 10 round-trip, and learner grading parity.
- No push, merge, or deployment until owner approval.

## Implementation assumptions

- `Monaco.JSON-1.0.2_O11.oap` is a reference asset and is not assumed to be directly compatible with React/Vite.
- Reuse Monaco Editor or an equivalent maintained JSON editor only after compatibility and license review.
- Existing server normalization and security rules remain authoritative.
- The tab set may be adjusted after UI inspection, but Verification & grading must remain a distinct category.

## Team handoff

- **Backend:** define schema, normalization, persistence, and server-side validation while preserving grading parity and command security.
- **Frontend:** build the JSON editor and tabbed Lab Override UI with accessibility, responsive behavior, populated defaults, and no Import/Copy workflow.
- **QA:** add desktop and 390x844 browser coverage for Lab 1/Lab 10, invalid JSON, save gating, references, and tab navigation.
- **Security:** review JSON handling, authorization, CSRF, command allowlisting, and injection boundaries.
- **SRE:** confirm no new infrastructure is required and review asset loading, bundle impact, logs, and preview observability.
