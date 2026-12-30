# Stitch Loop Context Sync

The weekly Stitch Context Sync workflow (`.github/workflows/stitch-context-sync.yml`) collects production telemetry and static-analysis snapshots and pushes them into Stitch Loop via `@google/stitch`.

It targets the Stitch Loop workspace configured via `STITCH_WORKSPACE_ID` and refreshes two rolling context streams in place (14-day rolling `expireTime` TTL):

1. **`production-logs` (`dataSource: gcp-cloud-logging`)** — Queries GCP Cloud Logging over the lookback window (default 7 days, up to 20 pages / 20,000 entries per query with explicit `requestLogsTruncated` / `errorLogsTruncated` flags): `api` Cloud Function (`us-central1`) request volume, exact HTTP `statusCodeCounts` (overall and per endpoint), total and actionable 4xx rates (separating expected stateless MCP `405` responses on `GET`/`HEAD`/`DELETE /mcp` and OAuth discovery `401` challenges on `POST /mcp`), 5xx error rates, per-endpoint p50/p95/p99 latency outliers, MCP tool failure rates, grouped `severity>=ERROR` logs and per-function error counts across all four exported Cloud Functions (`api`, `onEventCreated`, `scanDueCards`, `dailyMaintenance`), and a cross-reference against statically discovered Express routes in `apps/api/src/` to highlight zero-traffic / potentially unused endpoints.
2. **`firestore-telemetry` (`dataSource: gcp-firestore-telemetry`)** — Queries GCP Cloud Monitoring for Firestore document read/write/delete/TTL-deletion counts and analyzes `firebase/firestore.indexes.json` against Firestore query patterns in `apps/api/src/` to flag potentially missing composite indexes, potentially unused declared indexes, and unbounded collection scans.

---

## GitHub Secrets & Variables

Configure the following in **Settings → Secrets and variables → Actions**. On public repositories, store `STITCH_WORKSPACE_ID`, `GCP_WORKLOAD_IDENTITY_PROVIDER`, and `GCP_SERVICE_ACCOUNT` as **Secrets** (rather than Variables) so workspace IDs, project IDs, and project numbers remain masked in public Actions logs.

| Name | Kind | Required | Description |
| :--- | :--- | :--- | :--- |
| `STITCH_API_KEY` | Secret | Yes (live runs) | Headless API key for `@google/stitch`. Not needed when `dry_run=true`. |
| `STITCH_WORKSPACE_ID` | Secret (or Variable) | Yes (live runs) | Target Stitch Loop workspace ID. Not needed when `dry_run=true`. |
| `GCP_PROJECT_ID` | Secret (or Variable) | Optional if `FIREBASE_PROJECT_ID` is set | GCP / Firebase project ID to query. Falls back to existing `FIREBASE_PROJECT_ID` secret if already set. |
| `GCP_WORKLOAD_IDENTITY_PROVIDER` | Secret (or Variable) | Recommended (WIF) | Full Workload Identity Provider resource name (`projects/<PROJECT_NUMBER>/locations/global/workloadIdentityPools/<POOL>/providers/<PROVIDER>`). |
| `GCP_SERVICE_ACCOUNT` | Secret (or Variable) | Recommended (WIF) | Dedicated read-only GCP service account email (`<SA_NAME>@<GCP_PROJECT_ID>.iam.gserviceaccount.com`). |
| `GCP_SERVICE_ACCOUNT_KEY` | Secret | Optional fallback | JSON key for the read-only service account if not using Workload Identity Federation. Falls back to `FIREBASE_SERVICE_ACCOUNT` if neither WIF nor `GCP_SERVICE_ACCOUNT_KEY` is set. |

---

## Minimal GCP IAM Setup

Create a dedicated least-privilege read-only service account with only:

- `roles/logging.viewer` (read Cloud Logging entries for `api`, `onEventCreated`, `scanDueCards`, and `dailyMaintenance`)
- `roles/monitoring.viewer` (read Cloud Monitoring Firestore document count time series)

### Option A: Workload Identity Federation (Recommended, Keyless)

```bash
export GCP_PROJECT_ID="<YOUR_GCP_PROJECT_ID>"
export GITHUB_REPO="mhusk/agent-kanban"
export SA_NAME="stitch-context-sync"
export SA_EMAIL="${SA_NAME}@${GCP_PROJECT_ID}.iam.gserviceaccount.com"

# 1. Enable APIs required for WIF token exchange and telemetry queries
gcloud services enable \
  iam.googleapis.com \
  iamcredentials.googleapis.com \
  sts.googleapis.com \
  logging.googleapis.com \
  monitoring.googleapis.com \
  --project="$GCP_PROJECT_ID"

export GCP_PROJECT_NUMBER="$(gcloud projects describe "$GCP_PROJECT_ID" --format='value(projectNumber)')"

# 2. Create dedicated read-only service account
gcloud iam service-accounts create "$SA_NAME" \
  --project="$GCP_PROJECT_ID" \
  --display-name="Stitch Context Sync (Read-Only)"

# 3. Grant minimal read-only roles
gcloud projects add-iam-policy-binding "$GCP_PROJECT_ID" \
  --member="serviceAccount:${SA_EMAIL}" \
  --role="roles/logging.viewer"

gcloud projects add-iam-policy-binding "$GCP_PROJECT_ID" \
  --member="serviceAccount:${SA_EMAIL}" \
  --role="roles/monitoring.viewer"

# 4. Create Workload Identity Pool & GitHub OIDC Provider (skip if already created)
gcloud iam workload-identity-pools create "github-actions" \
  --project="$GCP_PROJECT_ID" \
  --location="global" \
  --display-name="GitHub Actions"

gcloud iam workload-identity-pools providers create-oidc "github-oidc" \
  --project="$GCP_PROJECT_ID" \
  --location="global" \
  --workload-identity-pool="github-actions" \
  --display-name="GitHub OIDC" \
  --issuer-uri="https://token.actions.githubusercontent.com" \
  --attribute-mapping="google.subject=assertion.sub,attribute.repository=assertion.repository" \
  --attribute-condition="assertion.repository=='${GITHUB_REPO}'"

# 5. Allow this repository's GitHub Actions workflows to impersonate the service account
gcloud iam service-accounts add-iam-policy-binding "$SA_EMAIL" \
  --project="$GCP_PROJECT_ID" \
  --role="roles/iam.workloadIdentityUser" \
  --member="principalSet://iam.googleapis.com/projects/${GCP_PROJECT_NUMBER}/locations/global/workloadIdentityPools/github-actions/attribute.repository/${GITHUB_REPO}"

# 6. Print values to save as GitHub Actions Secrets (so they stay masked in public logs)
echo "GCP_SERVICE_ACCOUNT=${SA_EMAIL}"
echo "GCP_WORKLOAD_IDENTITY_PROVIDER=projects/${GCP_PROJECT_NUMBER}/locations/global/workloadIdentityPools/github-actions/providers/github-oidc"
```

### Option B: Service Account Key Fallback

If you prefer a JSON key instead of WIF, create the service account and grant `roles/logging.viewer` + `roles/monitoring.viewer` as above, then generate a key and store its contents in the `GCP_SERVICE_ACCOUNT_KEY` GitHub Secret (delete the local file afterward):

```bash
gcloud iam service-accounts keys create /tmp/stitch-sync-key.json \
  --iam-account="${SA_NAME}@${GCP_PROJECT_ID}.iam.gserviceaccount.com"
```

---

## Running Locally (`--dry-run`)

You can run static route/index analysis, construct both context payloads, and validate them against the `@google/stitch` schema locally without `STITCH_API_KEY` or GCP credentials:

```bash
node scripts/stitch-context-sync.mjs --dry-run
```

Useful optional flags:

- `--skip-gcp` — Skip Cloud Logging / Cloud Monitoring queries even if local GCP ADC credentials exist.
- `--error-functions api,onEventCreated,scanDueCards,dailyMaintenance` — Override the comma-separated list of Cloud Functions queried for `severity>=ERROR` logs (env: `CLOUD_ERROR_FUNCTIONS`; default: `api,onEventCreated,scanDueCards,dailyMaintenance`). Request logs (`jsonPayload.message="request"`) remain scoped to `api` (`CLOUD_FUNCTION_NAME`).
- `--max-logging-pages 20` — Override the maximum number of Cloud Logging pages (1,000 entries per page) fetched per query (env: `STITCH_MAX_LOGGING_PAGES`; default: `20`, covering up to 20,000 entries). When `nextPageToken` remains after the final page, `summary.requestLogsTruncated` or `summary.errorLogsTruncated` is set to `true` and a truncation warning is appended to the snapshot description.
- `--days 14` — Override the telemetry lookback window (default: `7`).
- `--ttl-days 21` — Override the rolling `expireTime` window (default: `14`).
- `--output /tmp/stitch-sync-preview.json` — Write the full generated payloads and validation summary to a local JSON file for inspection.

---

## Triggering Manually in GitHub Actions

1. Open **Actions → Stitch Context Sync** in GitHub.
2. Click **Run workflow**.
3. Optionally check **dry_run** (`true`) to verify workflow configuration and payload schemas without writing to Stitch Loop, or leave it unchecked (`false`) for a live sync.
