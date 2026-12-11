# Proposal

## Why

Platform operators currently maintain wholesale pricing separately for each partner, which makes onboarding and consistent tier pricing labor-intensive. Shared A/B wholesale templates let every partner receive the correct procurement price automatically while each partner retains control of customer-facing retail prices.

## What Changes

- Add A and B wholesale pricing templates with A as the default for existing and newly activated partners.
- Allow superadmins to edit a tier's shared wholesale prices and assign a partner to a tier.
- Resolve wholesale prices from the assigned tier throughout quotes, customer pricing synchronization, and settlement.
- Set text and multi-component token tariffs by group. Support group procurement markup for scalar media and direct yuan-per-unit model or specification prices.
- Keep partner-owned retail pricing and markup settings per partner, and preserve already-reserved request settlement snapshots.
- Migrate existing wholesale configuration to a template only when its active values are unambiguous. Preserve tenant-specific historical rows and retail values.

## Capabilities

### New Capabilities

- `partner-wholesale-tiers`: Shared tier templates, default assignment, and partner wholesale price resolution.

### Modified Capabilities

- None.

## Impact

- Prisma tenant and partner pricing schema, additive migration, and migration data validation.
- Partner pricing quote/save services, new-api synchronization and retry, image price publication, and partner activation defaults.
- Superadmin partner pricing controls and APIs.
- Tests for shared-tier propagation, independent retail pricing, migration safety, and request settlement snapshots.
