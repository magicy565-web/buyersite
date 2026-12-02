# Buyer Site MCP (v0.1.0)

An independently installed MCP adapter for the existing Buyersite system, not
the procurement/RFQ `buyermcp` repository and not another authoring engine.
It has no Astro dependency, model API key, database or separate data store.
Two **separate local stdio processes** have disjoint capability sets:

| Process | Source of truth | Capability |
| --- | --- | --- |
| `buyer-site-public` | Published `/buyer-data.json` | Read evidence and prepare an unsent enquiry draft |
| `buyer-site-operator` | Existing localhost private build Worker | Inspect or optionally queue server-owned Studio build jobs |

Neither process can publish a site, submit an enquiry, contact a supplier,
generate a quote or alter the enterprise library. The Worker and native
OpenMausBot remain responsible for source authorization, build and review.
Do not run the operator process in a visitor-facing agent or expose it over HTTP.

## Install independently

Node 24 is recommended to match the website; the adapter requires Node 22.12+.
Run from the repository root:

```sh
npm install --prefix buyersite-mcp --ignore-scripts --no-audit --no-fund
npm --prefix buyersite-mcp test
```

Direct dependencies are pinned to MCP SDK v1 and Zod. Generate and review the
transitive npm lockfile before production packaging. The stdio transport is
local; there is no listening MCP HTTP endpoint. Stdout is reserved for JSON-RPC.

## Public MCP connection

Set the origin and edition ID in the trusted client's configuration. The current
repository publication configuration is used as an example below; this is not
a live deployment verification. Replace the absolute script path for your machine.

```json
{
  "mcpServers": {
    "buyer-site-public": {
      "command": "node",
      "args": ["/absolute/checkout/buyersite-mcp/public.mjs"],
      "env": {
        "BUYERSITE_ORIGIN": "https://buyersite.magicy565.chatgpt.site",
        "BUYERSITE_EDITION_ID": "material-notes"
      }
    }
  }
}
```

| Tool | Purpose |
| --- | --- |
| `get_site_profile` | Publication identity, scope and knowledge revision |
| `list_buyer_readings` | Paginated published articles and product summaries |
| `search_public_evidence` | Bounded exact-word lookup with original-source and article URLs |
| `get_buyer_brief` | Article-specific facts, unknown conditions and questions |
| `prepare_enquiry_draft` | Selected questions, optional requirements and review/form link |

The origin is operator-configured, never a tool argument. Fetches use a bounded
response, timeout and no redirects. Every call requires the expected public
edition, canonical origin and `buyer-knowledge-v1` schema. Unknown references
and private-preview exports fail closed. The adapter returns a field projection,
not raw source snapshots or internal product identifiers. A knowledge revision
is the upstream export's revision identifier, not an independent signature.
English exact-word matching is deterministic; it does not translate questions
or infer facts. Supplier-stated information, valid-until dates and unconfirmed
conditions remain distinct. A draft is not a receipt; its review URL preselects
the article, not every draft field. The buyer must transfer/review requirements
and consent in the existing site form.

## Private operator MCP connection

Start the existing Worker in a dedicated buyersite checkout according to
[the builder contract](../site-builder/README.md). Launch the MCP with trusted
environment values, not values supplied by an AI caller:

```text
BUYERSITE_WORKER_URL=http://127.0.0.1:4319/
BUYERSITE_ENTERPRISE_ID=<server-resolved enterprise ID>
BUYERSITE_BRIDGE_TOKEN=<same private Worker bridge secret>
BUYERSITE_TRUSTED_JOB_DIR=<absolute protected host-owned directory, optional>
```

Configure a local MCP host with `node /absolute/checkout/buyersite-mcp/operator.mjs`.
Inject secrets from its secret store/environment; never commit them to client JSON.
One process belongs to one preauthorized enterprise. This trusted operator
bridge does not authenticate individual buyers or replace native Studio access
control. Restrict access to the process, bridge secret and private directory.
Do not let an untrusted model write to the directory.

| Tool | Purpose |
| --- | --- |
| `list_site_jobs` | List the bound enterprise's private build jobs |
| `get_site_job` | State, artifact hash and private preview path |
| `get_site_visual_review` | Read an artifact-bound private review report |
| `queue_private_site_build` | Optional: explicitly queue/retry a trusted existing Studio job |

Queue is not registered without a trusted directory. When enabled, an authorized
host exports the existing Studio job plus original frozen source bytes into a
file named `<job-uuid>.json` with the exact Worker POST body:
`{ "job": <server-owned Studio job>, "sourceBytesBase64": "<canonical base64>" }`.
Use a private host-controlled directory and restrictive permissions. The MCP
accepts only the UUID and `confirm_private_build: true`; it validates tenant,
output kind, frozen SHA-256 and canonical base64 and rejects symlinks. Queue
requires a platform supporting O_NOFOLLOW (use Linux for this entry point).
The Worker independently validates the native job input and authorization
contract. This is not a native job creation or persistence API.

The Worker remains loopback-only. Its token and enterprise binding cannot be
set by tool arguments. A READY result means a private preview, with
`publication: BLOCKED`. A preview path requires the existing authenticated host
bridge; the MCP never returns a public preview URL or serves screenshots.

## Validation and next milestone

```sh
npm --prefix buyersite-mcp run test:unit
npm --prefix buyersite-mcp test
```

Unit tests use synthetic knowledge, a mocked Worker, and a real protected
temporary directory. Protocol tests start both stdio entrypoints through the
official SDK client and verify capability separation. These do not exercise a
live website, real enterprise credentials, actual build, deployment or release.

Next: pin the resolved dependency lockfile, run an authorized native Studio
job against the real Worker, persist its source binding and artifact revision
on that same native job, then independently review deployment and buyer consent.
Remote MCP, owner-only aggregate feedback, and consented submission require
separate security/release design. No public or operator publishing capability
is included in this version.
