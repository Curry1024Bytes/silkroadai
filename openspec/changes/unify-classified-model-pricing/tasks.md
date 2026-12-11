# Tasks

- [x] Implement shared categories and classified platform editor with existing pricing operations retained in the same workspace.
- [x] Persist route-bound platform procurement, fixed sale values and group markup rules; verify all supported units and price publication.
- [x] Apply fixed-unit retail prices in the partner quote, save, inheritance and billing paths.
- [x] Preserve old price records, handle interrupted publications and synchronize dependent partner rules safely.
- [x] Verify migration, UI interactions, PostgreSQL save transactions, full CI and build; release only after checks pass.

Verification: 7,575 non-smoke tests passed, 1 skipped. Real PostgreSQL integration, backup restore, application build and GitHub CI passed. Production deployed at 16:36 CST, 133 applied migrations and 48 successful origin samples. The authenticated live classified GET verified all six Wan model cost inputs and sale prices. No pricing values were seeded.
