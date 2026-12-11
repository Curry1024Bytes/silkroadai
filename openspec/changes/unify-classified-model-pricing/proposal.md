# Proposal

## Why

Platform procurement, platform customer prices, partner wholesale and partner retail currently use fragmented editors. Wan 3.0 has no procurement input, and partner retail exposes multipliers for several scalar media tariffs. Operators want consistent pricing by actual billing unit.

## What Changes

- Unify the platform pricing entry with categories for text, video token, video second, image, per request and multi-component token tariffs.
- Reuse group rules, procurement markup, fixed scalar amounts and specification precedence in each pricing layer.
- Store verified route-specific media procurement independently, keep existing price histories and preserve partner retail ownership.
- Guard changes with existing publication, request reservation and partner synchronization controls.

## Capabilities

### New Capabilities

- `classified-model-pricing`: Shared category, amount and inheritance semantics across platform and partner pricing.

### Modified Capabilities

- None.

## Impact

Admin and partner pricing UI, pricing APIs, two additive Portal migrations, native price publication, partner synchronization and regression tests.
