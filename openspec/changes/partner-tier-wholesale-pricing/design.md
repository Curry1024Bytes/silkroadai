# Design

## Context

Partner quotes resolve in `model-pricing.ts`, while new-api group access is synchronized per tenant with `price_revision` and `partner_price_sync_pending`. Partner retail and owner rates share some rows with legacy tenant-specific wholesale data. Purchase markup refresh and image-price publication also touch those rows directly.

## Goals / Non-Goals

**Goals:**

- Make the assigned A/B template authoritative for all wholesale quote and synchronization paths.
- Keep retail, retail markup, owner rates, request snapshots, and history tenant-specific.
- Make template edits atomic across all assigned partners before remote synchronization begins.
- Reuse per-tenant pending markers and retry reconciliation for partial remote failures.

**Non-Goals:**

- Choose or change any wholesale price on the production system as part of implementation.
- Publish or deploy the change as part of implementation.
- Change the partner's authority to set customer retail prices.

## Decisions

- Store `partner_wholesale_tier` on each partner tenant with database default A. Store A/B model prices and group defaults in separate tier-keyed tables so retail/owner writes cannot mutate shared templates.
- Read template wholesale and purchase-markup data in the common pricing resolver. Ignore retained legacy tenant wholesale values at runtime. Keep retail and owner resolution tenant-scoped.
- Backfill tier A from existing non-null wholesale and purchase-markup configuration only when each shared key has one unambiguous active value. If conflicting values exist for the same template key or an integrity problem is found, fail the migration with the affected key and tenant identifiers before completing the schema change. Preserve source retail/owner fields and historical ledgers.
- On template edit, lock every partner in that tier in stable tenant-id order, advance revisions, mark synchronization pending, check request guards, and validate every partner's effective customer prices against the proposed wholesale values in one database transaction. Commit shared template values only when all partners pass.
- Perform remote new-api reconciliation after the transaction, per partner. Clear pending only through the existing revision compare-and-set. Partial failures remain pending for scheduler retry.
- On tier reassignment, update the tenant tier under its own revision guard and synchronize that partner using the same flow.
- Keep the existing admin price editor, but make its wholesale context explicit as a shared tier template and provide a separate per-partner tier selector. Preserve per-partner owner price controls where currently supported.
- Move purchase markup refresh and image price publication staging to tier templates, while admission-gating every partner affected by the new shared wholesale values.

## Risks / Trade-offs

- A shared price change affects every partner in that tier. Validation and all-tenant admission gates make the update atomic at the database boundary, while per-tenant remote synchronization can complete at different times. Pending partners cannot admit requests until retry succeeds.
- Existing explicit customer prices may fall below a proposed wholesale value. Rejecting the whole tier edit preserves partner margin and avoids silently changing customer prices.
- Historical tenant wholesale columns remain in old rows for audit compatibility. All runtime paths must consistently take effective wholesale only from the assigned template.
- A source-data conflict can prevent migration. The migration must report exact conflicting keys and tenant IDs so a later data cleanup can make the migration deterministic.

## Migration Plan

1. Add the A/B tier enum, default-A tenant column, and template tables.
2. Preflight existing wholesale and purchase-markup rows for conflicting values. Seed A from unambiguous configured values and leave B ready for operator configuration.
3. Preserve existing tenant retail, retail markup, owner, request, and history data.
4. Release code that reads and writes tier templates, applies revision guards, and reconciles all affected partners.
5. Verify both templates, partner assignments, synchronization state, and customer price invariants before any later production rollout.

Rollback requires restoring the previous application code and retaining the new tables and tier column. Since old code ignores the additive template tables and the migration leaves tenant price rows intact, the prior per-tenant pricing path can continue to operate during rollback.
