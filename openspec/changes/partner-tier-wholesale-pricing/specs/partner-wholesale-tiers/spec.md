# Spec Delta

## Purpose

Defines how platform-managed A/B wholesale price templates are assigned to partner tenants and applied to partner purchases while leaving each partner in control of customer retail prices.

## ADDED Requirements

### Requirement: Partners have a default wholesale tier

The system SHALL assign every partner tenant to wholesale tier A unless an operator assigns tier B.

#### Scenario: Existing partners receive the default tier

- **WHEN** the tier feature is migrated for an existing partner without an explicit tier
- **THEN** that partner resolves wholesale prices from tier A

#### Scenario: New partner receives the default tier

- **WHEN** a partner tenant is activated without an explicit tier selection
- **THEN** that partner resolves wholesale prices from tier A

### Requirement: Wholesale prices resolve from a shared tier template

The system SHALL use the assigned tier's wholesale model and group prices as the authoritative wholesale prices for every partner in that tier.

#### Scenario: Partner joins a populated tier

- **WHEN** a partner is assigned to a tier with configured prices
- **THEN** quotes and customer-price synchronization use that tier's prices without per-partner wholesale setup

#### Scenario: Operator updates a tier template

- **WHEN** a superadmin changes wholesale prices in a tier template
- **THEN** every partner assigned to that tier receives the updated wholesale price after successful synchronization

#### Scenario: Other tier remains isolated

- **WHEN** a superadmin changes one tier's template
- **THEN** partners assigned to the other tier retain their existing wholesale prices

### Requirement: Retail prices remain partner-controlled

The system SHALL preserve per-partner customer retail prices and retail markup settings independently of shared wholesale templates.

#### Scenario: Template update leaves explicit retail price intact

- **WHEN** a tier wholesale price changes for a partner with an explicit retail price
- **THEN** the partner's explicit retail price remains unchanged

#### Scenario: Retail price would fall below wholesale

- **WHEN** a tier template update would make a partner's effective retail price lower than wholesale
- **THEN** the system rejects the change before applying it to any partner in that tier

### Requirement: Tier changes preserve pricing consistency

The system SHALL apply a partner tier change through the existing price revision and synchronization protections.

#### Scenario: Tier assignment changes

- **WHEN** a superadmin changes a partner's assigned tier
- **THEN** the partner's price revision advances, customer price synchronization is marked pending, and requests cannot reserve against a partially synchronized price set

#### Scenario: Remote synchronization partially fails

- **WHEN** a template update cannot be synchronized for one or more partners
- **THEN** failed partners remain marked pending and can be retried without changing other partners' template assignments

#### Scenario: Request is already reserved

- **WHEN** a template or tier changes after a request has reserved its price snapshot
- **THEN** the reserved request settles using its original wholesale and retail snapshot

### Requirement: Ambiguous wholesale migration fails safely

The system SHALL migrate existing wholesale configuration into tier A only when its effective active values are consistent and unambiguous.

#### Scenario: Existing wholesale data agrees

- **WHEN** all configured partners have the same effective wholesale prices and no conflicting configured absence
- **THEN** the system seeds tier A from those prices while preserving partner-specific retail, owner, and historical pricing data

#### Scenario: Existing wholesale data conflicts

- **WHEN** active partner wholesale values cannot be reduced to one unambiguous tier A template
- **THEN** migration reports the conflicting partners and values and does not silently select a template

### Requirement: Wholesale editors use the model billing unit

The system SHALL allow text and multi-component token tariffs to be managed by group and allow scalar media tariffs to be entered as a fixed yuan amount in the actual billing unit.

#### Scenario: Group procurement markup

- **WHEN** the operator configures a markup percentage for an eligible group
- **THEN** each verified underlying purchase tariff inherits that percentage and explicit model or specification prices take precedence

#### Scenario: Text model pricing

- **WHEN** the operator edits a text group's wholesale rule
- **THEN** all text models without legacy overrides use the group rule, and new individual text wholesale overrides are rejected

#### Scenario: Explicit scalar price

- **WHEN** the operator sets a video token, video second, per-request or per-image model amount in its supported unit
- **THEN** the fixed amount is stored independently of the native formula coefficient and the most specific configured amount determines the effective wholesale tariff

#### Scenario: Clearing an override

- **WHEN** a model or specification override is cleared
- **THEN** the applicable broader model or group rule determines its price

#### Scenario: Formula changes or stale unit

- **WHEN** the verified native formula changes without changing the selected billing unit
- **THEN** the saved fixed amount is preserved, and if the selected unit becomes incompatible the affected wholesale quote cannot be admitted until corrected
