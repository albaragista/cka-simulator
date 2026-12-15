# cka-simulator
# Deployment boundary note

Production and Preview runner envelopes are cryptographically audience-bound (`cka-runner:<environment>` and `cka-callback:<environment>`), and Preview must explicitly opt into its isolated mock runner with `CKA_ENVIRONMENT=preview` and `CKA_PREVIEW_MOCK_RUNNER=true`. Preview uses separate signing credentials, in-memory jobs, and ticket-gated WebSockets; it never enables the production adapter or production credentials/endpoints.

The true Neon adapter and durable production persistence remain a separate blocker. They require an approved provider contract and integration access; this repository intentionally does not invent a Neon schema, transaction implementation, migration, or deployment.

