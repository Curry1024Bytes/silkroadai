# Tasks

## 1. Tier data and migration

- [x] 1.1 Add the partner tier field and A/B wholesale template tables, and add a migration that preflights conflicting legacy wholesale values before seeding A; verify with Prisma validation and migration tests.
- [x] 1.2 Add shared template and tier-change service tests covering default A, preservation of retail/owner/history data, and conflict-safe migration behavior.

## 2. Shared pricing resolution and writes

- [x] 2.1 Resolve effective wholesale and purchase markup from the assigned tier across partner quotes and list APIs while keeping retail and owner values tenant-scoped; verify with model-pricing tests.
- [x] 2.2 Save template wholesale edits atomically across the tier, validate all affected partner retail prices, and retain revision/pending guards; verify A fanout, B isolation, and rejection of below-cost retail.
- [x] 2.3 Route purchase-markup refresh and image-price publication through tier templates and all affected partner gates; verify refresh, image publication, and retry tests.

## 3. Administration and synchronization

- [x] 3.1 Add superadmin APIs and controls to edit A/B templates and assign a partner tier; verify endpoint validation, authorization, default display, and successful tier changes.
- [x] 3.2 Synchronize all affected partners after template edits and tier changes, preserving pending status on partial failure; verify retry and reserved-request snapshot tests.

## 4. Integration verification

- [x] 4.1 Run Prisma validation, typecheck, focused partner pricing tests, CI tests, lint, and production build; record results and resolve regressions attributable to this change.

### Verification (2026-12-10)

- Prisma validation, TypeScript typecheck, production build, and OpenSpec validation passed.
- Focused partner pricing and synchronization tests: 96 passed.
- CI: 489 test files, 7,490 passed, 1 skipped. ESLint: 0 errors, 100 warnings.
- Isolated PostgreSQL 16 activation and operating-ledger smoke tests: 7 and 9 passed, respectively, with the production quota conversion and the existing activation indexes.
- Manual isolated PostgreSQL 16 migration checks passed, including 127 preceding migrations with isolated seed fixtures, conflicting effective prices and below-cost retail rejection before DDL, empty and consistent snapshots, default A inheritance, preserved legacy values and settlement history, and empty B templates.

## 5. Fixed-unit wholesale prices (2026-12-11)

- [x] 5.1 Store fixed CNY amounts and units independently of formula coefficients. Preserve legacy ratio rows and decimal request snapshots.
- [x] 5.2 Validate group-only text prices, scalar amount units, specification precedence, clearing and retail margin protection in the tier template API.
- [x] 5.3 Implement billing-unit-aware inputs, group markup preview and inheritance in the administrator editor.
- [x] 5.4 Verify full CI, isolated PostgreSQL migration and settlement, publish and verify production without changing configured prices.

Verification: 7,549 non-smoke tests passed, one skipped; CI, production build, schema and format checks passed. A fresh production backup was restored in isolated PostgreSQL, all 52 existing business records were preserved, and all 10 isolated ledger tests passed. Production 3ef34e8f deployed at 12:06 CST; 131 migrations applied, no pending partner sync, no configured prices changed. See the operations runbook for release evidence.
