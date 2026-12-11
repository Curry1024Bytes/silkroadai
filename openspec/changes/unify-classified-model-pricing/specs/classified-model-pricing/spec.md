## ADDED Requirements

### Requirement: Pricing editors classify models by billing unit

The system SHALL provide one platform pricing entry and equivalent category selectors in partner price editors, with verified billing units and group/model/specification rows.

#### Scenario: Operator selects video by second

- **WHEN** the operator selects video by second
- **THEN** the system displays SD and Wan models with yuan per second and their editable procurement and main sale amounts

#### Scenario: Text tariff is edited

- **WHEN** a text or component-token tariff is selected
- **THEN** the operator manages group pricing and may clear an existing legacy model override

### Requirement: Scalar pricing follows fixed amount and group precedence

The system SHALL store fixed amounts in the verified unit, apply specification before whole model and group rules, and allow clearing a fixed amount to restore the applicable inherited rule.

#### Scenario: Group procurement markup changes

- **WHEN** a group markup is explicitly set
- **THEN** eligible models without fixed overrides receive the marked-up verified procurement amount, with existing explicit overrides preserved

#### Scenario: Partner retail amount is entered

- **WHEN** a partner enters a scalar retail unit amount
- **THEN** their customer price uses the stored amount through quote, publication and settlement while retaining the platform wholesale price

#### Scenario: Price changes while a request is reserved

- **WHEN** a pricing publication changes a verified model formula
- **THEN** existing request snapshots retain their settlement contract and new partner admissions wait until price synchronization completes

#### Scenario: Verified route or billing unit changes

- **WHEN** a stored price no longer matches the current route or billing unit
- **THEN** the stale setting is identified and the system does not silently publish an unsupported price
