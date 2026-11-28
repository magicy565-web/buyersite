# Private OEM catalog registry

A trusted local companion in the independent collection package. It registers
two complete uploaded brochure originals with distinct roles (factory catalog
and customer-brand catalog). A human statement establishes the catalog-level
OEM customer relationship, never a blanket claim about manufacture of all
products in either catalog.

Use the same private SQLite database and existing enterprise/actor environment
variables as the knowledge unit. This is an operator CLI and programmatic
module; do not expose it to an untrusted MCP or HTTP caller.

## Commands

```sh
node collection/oem/cli.mjs register /private/pair.json
node collection/oem/cli.mjs inspect /private/inspect.json
node collection/oem/cli.mjs review /private/review.json
```

Registration JSON contains `factory` and `customer` objects with
`label`, original `sha256` and original `pages`, plus a human confirmation
`basis`. It accepts only current local-upload original provenance from the
existing core's `ki_sources`, and requires complete original page coverage.
A repeated identical registration returns the original record; changed
metadata is rejected. The pair ID is returned by registration.

Inspection JSON contains `pair_id`. It returns coverage, latest reviews and
whether their exact original-page references remain current. At most 1,000
reviews are returned, with explicit truncation. Unreviewed SKUs are unknown,
never approved; catalog completeness is not manufacturing-scope completeness.

Review JSON contains `pair_id`, exact `customer_sku`, `status` (one of
`confirmed_oem`, `excluded`, `unknown`), `expected_version` (0 for first
review), `basis` and `customer_evidence` with exact `source_id`, `revision`,
original PDF `page`. An optional `factory_model` on a confirmed review
requires an equivalent `factory_evidence` object from the factory original.
Each review appends an immutable version; a stale expected version is rejected.
Page references validate identity and provenance, not the semantic truth of a
SKU. The trusted human reviewer is responsible for the assertion and exact
model scope. No similarity matching or automatic confirmation is performed.

The registry creates only its own two SQLite tables. It does not alter
core entities, facts, bindings, classification queues or jobs. It is tenant
scoped; the local operator must supply the correct trusted tenant and actor
context. Only local-upload brochures are supported. An unavailable or retired
source invalidates its effective review. Publication is always disallowed.
Changing the catalog-level relationship, connecting this registry to the
workbench, enforcing scope in the existing assignment/export APIs, automatic
SKU extraction, aliases, and multi-catalog relationship migration are future
integration work. Do not treat this module as a replacement for core review
or a publication authorization boundary.

## Verification

`node --test collection/oem/registry.test.mjs` passed 3/3 on Node 22.16.0
with real SQLite and synthetic source metadata. A separate private run against
a restored real brochure database verified complete coverage, persisted the
human-confirmed catalog-level relationship, left all original tables logically
unchanged, and confirmed no SKU or core fact automatically. Private data,
names, quotations, digests and backups are not committed. Full Node 24
regression, Docker and remote CI were not rerun locally in this increment.
