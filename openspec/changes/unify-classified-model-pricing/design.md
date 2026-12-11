# Design

Classifications follow the verified model billing formula. Text and multi-component token tariffs are managed by group. Scalar media tariffs use yuan/actual unit, with separate specification inputs where the billing expression contains conditions. The existing portal catalog and new-api readback remain authoritative for routing and actual customer charges. Existing legacy multipliers and procurement records remain readable.

The platform editor stores new procurement amounts with exact model, tier, channel, upstream name, condition and unit. Platform media markup rules are opt-in by group and billing unit. Fixed sale amount overrides take precedence. Group and fixed amount clearance returns to the applicable remaining rule or existing live rate. Publish via verified native pricing operations, validating shared model formula dependencies before editing. The current implementation refuses ambiguous publication across multiple groups.

A/B wholesale uses existing shared wholesale tables. Partner retail stores an optional fixed amount and unit independent of the legacy multiplier. Every scalar quote derives the equivalent coefficient from the verified current formula. Unit mismatches suspend the affected price, and settlement snapshots remain immutable.

Before platform media changes, serialize pricing writers and commit admission gates for affected partners. Refresh procurement markups and reconcile them against verified live prices before clearing the gates. Existing below-cost controls remain effective. The migration adds only nullable fields and new empty tables; no production price values are seeded.
