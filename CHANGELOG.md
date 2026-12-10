# Changelog

## Unreleased

- The hosted chat booking tool observes the accepted operation for up to 60
  seconds, including compiled chat tools saved with the former 20-second wait.
  When confirmation is missing, it checks the selected visit for the customer
  linked to the conversation. A unique verified appointment is reported in
  `bookingReconciliation` alongside the original operation outcome.
- Adds the **Decision Request** API resource: Create and Cancel as durable
  operations with stable idempotency keys, and Get for a request this
  integration created. Create validates the same closed body as the API before
  any request and can attach input binary files inline.
- The Events trigger accepts `decision_request.resolved`, whose `resource_id`
  is the `drq_` request id and whose `status` is the resolution.
- Requires `decisions:write` / `decisions:read`; existing keys keep their
  permissions. Saved node and credential identities retain version 1.
- On n8n engines with durable poll cursors that let a poll declare itself
  bounded (n8n 3.x), the Events trigger does so, so a batch whose run the
  engine refuses is fetched and emitted again on the next poll instead of being
  skipped. Engines without that call, including n8n 2.43 and 2.49, behave as
  before.
- Hosted assistants no longer need to copy long opaque ids. A lead update,
  archive or note that leaves its lead empty uses the lead the same execution
  registered with Create or Resolve, and otherwise answers
  `lead_not_registered` without a request. A lead update may name its
  destination stage exactly (case and spacing ignored); the node resolves it
  against the lead's current stages and routing destinations and answers
  `stage_not_found`, without changing anything, when none or two match. A
  Library send may omit `expected_revision`: the sealed reference keeps its own.
  Integration-key requests are unchanged.

## 1.0.0 — API v1

- The API action and Events polling trigger share one reusable API-key credential
  and the same maintained public API implementation used internally.
- Includes current-source CRM, messaging, calendar, Library, Catalog, knowledge
  and lifecycle events with explicit content grants and bounded operation
  observation. Write receipts do not imply completed provider effects.
- Sends explicit empty JSON request bodies unchanged for actions whose public
  contract requires `{}`.
- Public TypeScript source snapshots are available at
  `https://github.com/totem-studio/n8n-nodes-totem-studio`; the standalone build
  and provenance workflow include no private Git history.
- Saved node and credential identities retain version 1. npm publication,
  production deployment and n8n Cloud listing are separate release outcomes.

## 1.0.0-rc.1 — unpublished candidate

- The API action and Events polling trigger share one reusable API-key credential
  and the same maintained implementation used internally.
- Adds the expanded API operations, explicit bounded operation observation and
  closed write receipts without implicitly repeating business effects.
- Adds a standalone public TypeScript source export and a reproducible public
  repository build and provenance workflow. The public repository and npm
  trusted publisher have not been created or configured by this change.
- Stable 1.0, production cutover and verified n8n Cloud approval remain pending
  their actual acceptance checks. Saved node and credential identities retain
  version 1.
