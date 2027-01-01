# Production Deployment & Auth Setup Guide

This guide captures the manual provisioning steps and real-world gotchas for deploying `agent-kanban` to Firebase with WorkOS AuthKit and GitHub Actions (Step M0.8).

> **Public Repo Safety:** Never commit `.env` files, `.firebaserc`, `.secret.local` (any directory), service account JSON keys, real project IDs, WorkOS client IDs, or personal emails/names. Keep all deployment values in GitHub Actions Secrets, Google Secret Manager, or gitignored local files. `pnpm hygiene:check` fails if a `.secret.local` file is tracked.

---

## 1. Local Privacy Guardrails & GitHub Security

1. **Local denylist (optional, gitignored):** Create `.hygiene-denylist.local` in the repository root with one personal term per line (family names, personal emails, home city, Firebase project ID). Blank lines and `#` comments are ignored.
   - `scripts/check-hygiene.mjs` performs a **case-insensitive substring match** across all git-tracked files. Avoid very short words or generic test fixtures (such as `UTC` or `America/New_York`) that legitimately appear in unit tests.
   - Run `pnpm hygiene:check` after editing to verify there are no false positives.
2. **GitHub Security:** Under **Settings → Advanced Security / Code security**, ensure both **Secret scanning** and **Push protection** are enabled.

---

## 2. Firebase & GCP Provisioning

1. Create a private Firebase project and upgrade to the **Blaze** plan.
2. Create a GCP Billing **Budget Alert** at **$5/month** scoped to the project. *(In Firebase Console → Usage / Functions, you can also set a native **$5 service-level spend cap** on Cloud Run Functions so the service pauses automatically at 100%.)*
3. In Firebase Console, initialize:
   - **Firestore Database:** Standard (Native mode) in `us-central1` (Start in production mode; deploy overwrites rules with deny-all `firebase/firestore.rules`).
   - **Storage:** Default bucket in `us-central1` (Start in production mode).
   - **Hosting:** Click through Get Started to initialize `https://<FIREBASE_PROJECT_ID>.web.app` (do **not** run `firebase init` in the repo).
   - **Functions:** Click Get Started.
4. In Google Cloud Console (**APIs & Services**), enable:
   - `Cloud Functions API`
   - `Cloud Build API`
   - `Cloud Run Admin API`
   - `Artifact Registry API`
   - `Eventarc API`
   - `Secret Manager API`
   - `Cloud Scheduler API`
   - `Cloud Pub/Sub API`
   - `Identity and Access Management (IAM) API` (`iam.googleapis.com`)
   - `IAM Service Account Credentials API` (`iamcredentials.googleapis.com`)
   - `Security Token Service API` (`sts.googleapis.com`)
5. Create a deploy service account (e.g., `github-actions-deploy`) with these IAM roles:
   - `Firebase Admin` (`roles/firebase.admin`)
   - `Service Account User` (`roles/iam.serviceAccountUser`)
   - `Cloud Functions Admin` (`roles/cloudfunctions.admin`)
   - `Cloud Run Admin` (`roles/run.admin`)
   - `Artifact Registry Administrator` (`roles/artifactregistry.admin`)
   - `Cloud Build Editor` (`roles/cloudbuild.builds.editor`)
   - `Service Usage Consumer` (`roles/serviceusage.serviceUsageConsumer`)
   - `Secret Manager Admin` (`roles/secretmanager.admin`) *(allows CI `firebase deploy` to grant functions access to `WEBHOOK_ENCRYPTION_KEY`, `VAPID_PRIVATE_KEY`, `SHIP24_API_KEY`, and `SHIP24_WEBHOOK_SECRET`)*
   - `Cloud Scheduler Admin` (`roles/cloudscheduler.admin`) *(required to create/update scheduled v2 functions: `scanDueCards` and `dailyMaintenance`)*
   - `Security Reviewer` (`roles/iam.securityReviewer`) *(recommended — allows CI `firebase deploy` to verify project IAM bindings without granting IAM write access)*
6. Configure **Workload Identity Federation (OIDC, recommended)** so `.github/workflows/deploy.yml` authenticates to GCP with short-lived tokens instead of a static JSON key. Scope the OIDC provider attribute condition to `mhusk/agent-kanban` and the `production` environment claim, and bind `roles/iam.workloadIdentityUser` to the `production` environment subject:
   ```bash
   export GCP_PROJECT_ID="<FIREBASE_PROJECT_ID>"
   export GITHUB_REPO="mhusk/agent-kanban"
   export SA_NAME="github-actions-deploy"
   export SA_EMAIL="${SA_NAME}@${GCP_PROJECT_ID}.iam.gserviceaccount.com"

   gcloud services enable \
     iam.googleapis.com \
     iamcredentials.googleapis.com \
     sts.googleapis.com \
     --project="$GCP_PROJECT_ID"

   export GCP_PROJECT_NUMBER="$(gcloud projects describe "$GCP_PROJECT_ID" --format='value(projectNumber)')"

   # Create the Workload Identity Pool (skip if already created, e.g., for stitch-context-sync)
   gcloud iam workload-identity-pools create "github-actions" \
     --project="$GCP_PROJECT_ID" \
     --location="global" \
     --display-name="GitHub Actions"

   # Create a production-scoped GitHub OIDC provider (separate from any non-environment provider)
   gcloud iam workload-identity-pools providers create-oidc "github-deploy-oidc" \
     --project="$GCP_PROJECT_ID" \
     --location="global" \
     --workload-identity-pool="github-actions" \
     --display-name="GitHub Actions Production Deploy OIDC" \
     --issuer-uri="https://token.actions.githubusercontent.com" \
     --attribute-mapping="google.subject=assertion.sub,attribute.repository=assertion.repository,attribute.environment=assertion.environment" \
     --attribute-condition="assertion.repository=='${GITHUB_REPO}' && assertion.environment=='production'"

   # Allow only jobs running in the GitHub `production` environment of this repo to impersonate the deploy SA
   gcloud iam service-accounts add-iam-policy-binding "$SA_EMAIL" \
     --project="$GCP_PROJECT_ID" \
     --role="roles/iam.workloadIdentityUser" \
     --member="principal://iam.googleapis.com/projects/${GCP_PROJECT_NUMBER}/locations/global/workloadIdentityPools/github-actions/subject/repo:${GITHUB_REPO}:environment:production"

   # Print values to store as `production` environment secrets in GitHub
   echo "GCP_DEPLOY_SERVICE_ACCOUNT=${SA_EMAIL}"
   echo "GCP_DEPLOY_WORKLOAD_IDENTITY_PROVIDER=projects/${GCP_PROJECT_NUMBER}/locations/global/workloadIdentityPools/github-actions/providers/github-deploy-oidc"
   ```
   *(Deploy uses `GCP_DEPLOY_WORKLOAD_IDENTITY_PROVIDER` and `GCP_DEPLOY_SERVICE_ACCOUNT`—distinct from `stitch-context-sync.yml`'s repo-level `GCP_WORKLOAD_IDENTITY_PROVIDER` and `GCP_SERVICE_ACCOUNT`—so production deploys never inherit the read-only telemetry service account. Migration fallback: `.github/workflows/deploy.yml` continues to accept a legacy `FIREBASE_SERVICE_ACCOUNT` JSON key when `GCP_DEPLOY_WORKLOAD_IDENTITY_PROVIDER` and `GCP_DEPLOY_SERVICE_ACCOUNT` are unset. Once a live OIDC deploy succeeds, delete the static key in both GitHub and GCP IAM as described in [Section 6](#6-deploy--verify). For local one-off scripts like `scripts/bootstrap-user.ts`, prefer `gcloud auth application-default login` or delete any temporary local key file immediately after use.)*
7. Grant the Cloud Functions v2 runtime identity (your project's default Compute Engine service account) these roles in IAM:
   - `Service Account Token Creator` (`roles/iam.serviceAccountTokenCreator`) — required for `getSignedUrl()` to sign GCS upload/download URLs on attachment endpoints.
   - `Secret Manager Secret Accessor` (`roles/secretmanager.secretAccessor`) on `WEBHOOK_ENCRYPTION_KEY`, `VAPID_PRIVATE_KEY`, `SHIP24_API_KEY`, and `SHIP24_WEBHOOK_SECRET`. `POST /webhooks/ship24` is served by `api` (via the Firebase Hosting rewrite); Ship24 authenticates with the webhook secret.
   - `Eventarc Event Receiver` (`roles/eventarc.eventReceiver`) — required for the Firestore trigger `onEventCreated`.
   - `Cloud Run Invoker` (`roles/run.invoker`) — required for Eventarc and Cloud Scheduler to invoke 2nd Gen functions.
8. Verify Google-managed service agents (check **Include Google-provided role grants** at the top of **IAM & Admin → IAM**, or click **Grant access**):
   - **Pub/Sub Service Agent** (`service-<PROJECT_NUMBER>` on `gcp-sa-pubsub.iam.gserviceaccount.com`): `Service Account Token Creator` (`roles/iam.serviceAccountTokenCreator`).
   - **Eventarc Service Agent** (`service-<PROJECT_NUMBER>` on `gcp-sa-eventarc.iam.gserviceaccount.com`): `Eventarc Service Agent` (`roles/eventarc.serviceAgent`).
9. Configure CORS on your Firebase Cloud Storage bucket so browser uploads (`PUT`) from the PWA succeed:
   ```bash
   cat > /tmp/cors.json <<'EOF'
   [
     {
       "origin": [
         "https://<FIREBASE_PROJECT_ID>.web.app",
         "https://<FIREBASE_PROJECT_ID>.firebaseapp.com"
       ],
       "method": ["GET", "PUT", "HEAD", "OPTIONS"],
       "responseHeader": ["Content-Type"],
       "maxAgeSeconds": 3600
     }
   ]
   EOF
   gcloud storage buckets update gs://<FIREBASE_PROJECT_ID>.firebasestorage.app --cors-file=/tmp/cors.json
   rm /tmp/cors.json
   ```
   *(Check your exact Storage bucket URI in Firebase Console → Storage — older projects use `<FIREBASE_PROJECT_ID>.appspot.com` while newer projects use `<FIREBASE_PROJECT_ID>.firebasestorage.app`. Do **not** apply CORS to internal Cloud Functions source/upload buckets such as `gs://gcf-v2-uploads-...`, or browser uploads from the PWA will still fail CORS.)*

### Cost & Cleanup Hygiene

- **Artifact Registry (`gcf-artifacts`):** Set an active (non-Dry Run) 1-day cleanup policy so old Cloud Functions container images do not accumulate past the 0.5 GB free tier:
  ```bash
  firebase functions:artifacts:setpolicy --project <FIREBASE_PROJECT_ID> --location us-central1 --days 1 --force
  ```
  In Google Cloud Console → **Artifact Registry → Repositories → `gcf-artifacts` → Edit**, verify the cleanup policy is set to **Delete artifacts** (not **Dry run**) and that **Vulnerability scanning** is **Disabled**.
- **Secret Manager:** Free tier covers **6 active secret versions** per billing account. After rotating or replacing any secret value (`WEBHOOK_ENCRYPTION_KEY`, `VAPID_PRIVATE_KEY`, `SHIP24_API_KEY`, `SHIP24_WEBHOOK_SECRET`), disable or destroy superseded versions.
- **Backup bucket lifecycle (`BACKUP_BUCKET`):** If `BACKUP_BUCKET` is configured, add a 14–30 day object deletion lifecycle policy on the GCS bucket so daily Firestore exports do not grow indefinitely.
- **Cloud Scheduler:** Keeping scheduled work in two functions (`scanDueCards` and `dailyMaintenance`) stays within Cloud Scheduler's 3 free jobs per billing account.

### Cloud Functions v2 First-Deploy Gotchas

- **"We failed to modify the IAM policy for the project":** Because `github-actions-deploy` runs with least privilege (without `Project IAM Admin`), the first deploy that introduces Firestore triggers (`onEventCreated`) or Cloud Scheduler jobs cannot auto-add missing IAM bindings. Pre-grant the runtime and service-agent roles in Steps 7–8 once as project owner before deploying.
- **Eventarc Service Agent propagation delay:** On the very first deploy introducing a Firestore trigger, Firebase generates the Eventarc service identity and Cloud Functions creation may transiently fail with `400 Permission denied while using the Eventarc Service Agent`. Confirm the binding in Step 8, wait 2–3 minutes for IAM propagation, and re-run the deploy job.
- **`cloudscheduler.jobs.update` 403 error:** Deploying `onSchedule(...)` functions requires `Cloud Scheduler Admin` (`roles/cloudscheduler.admin`) on the deploy service account, not just `Cloud Functions Admin`.
- **Non-fatal `firebaseextensions.googleapis.com` warning:** `firebase deploy` may log an informational failure while checking for Firebase Extensions if that API is not enabled. Unless you install Firebase Extensions, it skips cleanly and is safe to ignore.
- **Deploy at infrastructure boundaries:** Emulators do not exercise GCP IAM, Secret Manager bindings, Eventarc service identities, Cloud Scheduler permissions, or GCS bucket CORS. Treat a live deploy + smoke check as a required checkpoint immediately after each step that introduces a new cloud primitive rather than batching several new triggers, secrets, and storage services before deploying.

---

## 3. WorkOS AuthKit Setup & Gotchas

### Application, Redirects & CORS
1. Under **Applications**, either use your environment's Default application or click **Create application** to give `agent-kanban` isolated redirects and sessions while sharing the same user pool.
2. Under **Applications → `<app>` → Redirects**, configure:
   - **Redirect URIs:** `https://<FIREBASE_PROJECT_ID>.web.app/callback` *(and optionally `http://localhost:5173/callback` for local Vite testing)*.
   - **Sign-out URIs:** `https://<FIREBASE_PROJECT_ID>.web.app`
3. Under **Applications → `<app>` → Sessions → Cross-Origin Resource Sharing (CORS)**, add `https://<FIREBASE_PROJECT_ID>.web.app` so `@workos-inc/authkit-react` can perform browser token exchange and session refresh.
4. **No WorkOS API key is required:** The PWA uses PKCE (client ID only) and the API verifies JWTs statelessly via JWKS. Leaving **API keys** empty on the application is intentional.

### Gotcha 1: Configure the JWT Template (Required!)
By default, WorkOS AuthKit access tokens do **not** include `email` or `email_verified`. Because `apps/api/src/middleware/auth.ts` matches allowlisted users by verified email on first login, you must configure the JWT template under **Authentication → Features → JWT Template**:

```json
{
  "email": {{ user.email }},
  "email_verified": {{ user.email_verified }}
}
```

- **Template syntax:** Leave `{{ user.email }}` **unquoted**—WorkOS serializes it as a JSON string automatically (verify in the Preview pane that `"email"` renders as a string and `"email_verified"` renders as a boolean).
- **Verification:** The API treats the address as verified only when `email_verified` is the boolean `true`. A missing claim is not verified, so first-time email matching needs this template.
- **Shared WorkOS environments:** Adding `email` and `email_verified` is strictly additive and backwards-compatible with other apps in the same environment.

### Gotcha 2: Multi-Application `iss` and JWKS Use the Default Client ID
If you created a separate `agent-kanban` Application inside an existing WorkOS environment:
- The access token's `client_id` claim is the **`agent-kanban` application's Client ID**, **but**
- The access token's `iss` claim still references the **environment's Default Application Client ID** (`https://api.workos.com/user_management/<DEFAULT_APP_CLIENT_ID>`).

Configure your secrets accordingly:
- `VITE_WORKOS_CLIENT_ID` → the **`agent-kanban` application's** Client ID.
- `WORKOS_ISSUER` → `https://api.workos.com/user_management/<DEFAULT_APP_CLIENT_ID>` (must match the JWT `iss` claim exactly, or `/api/me` returns `401 INVALID_TOKEN` and the UI auto-signs out).
- `WORKOS_JWKS_URL` → `https://api.workos.com/sso/jwks/<DEFAULT_APP_CLIENT_ID>` (open in a browser to confirm it returns `{"keys":[...]}`).

WorkOS mode requires `WORKOS_ISSUER` and `WORKOS_CLIENT_ID`. The API checks `iss` against `WORKOS_ISSUER` and the access token `client_id` claim against `WORKOS_CLIENT_ID` (the same application client ID as `VITE_WORKOS_CLIENT_ID`).

*(If you only have a single Default application in your WorkOS environment, all three values use that same Client ID.)*

### Gotcha 3: PKCE `Invalid code verifier`
If you see `400 Bad Request` (`{"error":"invalid_grant","error_description":"Invalid code verifier."}`) on `POST /user_management/authenticate`, the one-time PKCE `code_verifier` in `sessionStorage` did not match the callback `code` (caused by reloading `/callback?code=...`, hitting Back mid-login, or finishing an email verification link in a different tab). Fix by navigating cleanly to `https://<FIREBASE_PROJECT_ID>.web.app/` in a single tab and signing in fresh.

### Gotcha 4: Sign-in Lost on Page Reload (Session Persistence)
In production AuthKit keeps the refresh token in memory only, so a reload shows the sign-in screen (WorkOS's own cookie means no password is re-entered). Fix with one of the options in [Section 4](#4-secrets-configuration). The localStorage option is the simple default; the custom-domain upgrade below is the more secure long-term setup.

#### Future upgrade: WorkOS custom auth domain (HttpOnly first-party cookie)
Moves session storage from `localStorage` to an HttpOnly cookie, so an XSS bug can no longer read the refresh token. No code changes are needed; the app already reads `VITE_WORKOS_API_HOSTNAME`.

**Prerequisites:**
- A domain you own. The `*.web.app` / `*.firebaseapp.com` defaults are Google-owned and cannot be used.
- A WorkOS **Production** environment (custom domains are not available on Staging).
- The app and auth domain must share a parent domain, e.g. `kanban.example.com` (app) and `auth.example.com` (WorkOS).

**Steps:**
1. **App domain:** Firebase Console → Hosting → **Add custom domain** → `kanban.<yourdomain>`; add the DNS records shown and wait for SSL provisioning.
2. **Auth domain:** WorkOS Dashboard → Authentication → Custom domain → add `auth.<yourdomain>`; add the CNAME and wait until verified.
3. **Redirects:** add `https://kanban.<yourdomain>/callback` as a Redirect URI; set the app homepage and sign-out redirect to `https://kanban.<yourdomain>`. Update Firebase Auth/CORS allowlists if you restricted origins.
4. **GitHub:** add Actions **secret** `VITE_WORKOS_API_HOSTNAME=auth.<yourdomain>` (it takes precedence over `VITE_WORKOS_PERSIST_SESSION`; you can then delete that variable).
5. **Re-check JWT claims:** the custom domain may change the access token `iss` and JWKS URL. Decode a fresh token (e.g., jwt.io), then update the `WORKOS_ISSUER` and `WORKOS_JWKS_URL` secrets to match exactly, or `/api/me` returns `401 INVALID_TOKEN`.
6. **Deploy and verify:** push to `main`, sign in, reload, and confirm you stay signed in and `/api/me` returns `200`. Existing users sign in once more after the switch.

### Gotcha 5: MCP OAuth via WorkOS Connect vs. Static API Keys
Configure `WORKOS_AUTHKIT_DOMAIN` (e.g., `https://<subdomain>.authkit.app` or a custom AuthKit domain), enable **Client ID Metadata Document (CIMD)** and **Dynamic Client Registration (DCR)** under **Connect → Configuration**, and add `https://<FIREBASE_PROJECT_ID>.web.app/mcp` as the default **Resource Indicator** in WorkOS. `GET /.well-known/oauth-protected-resource` points `authorization_servers` at `WORKOS_AUTHKIT_DOMAIN`, and `GET /.well-known/oauth-authorization-server` proxies AuthKit metadata for older MCP clients.

WorkOS Connect tokens are accepted **only** on `/mcp` and immediately stamped `actorType: "agent"`, auto-onboarding a personal OAuth row in **Settings → Agent Connections** so comments/activity attribute each harness cleanly. Web REST (`/api/*`) continues to verify web-app WorkOS JWTs (`iss === WORKOS_ISSUER`, `client_id === WORKOS_CLIENT_ID`). Headless scripts, cron jobs, and webhook-woken bots can continue using personal `ak_` API keys (`Authorization: Bearer <API_KEY>`). Setup details: [`docs/features/workos-mcp-oauth.md`](features/workos-mcp-oauth.md).

---

## 4. Secrets Configuration

1. **Google Secret Manager:**
   - Generate a 32-byte key: `openssl rand -base64 32`
   - Create secret `WEBHOOK_ENCRYPTION_KEY` in GCP Secret Manager with that value.
   - *(Optional — required for Home Screen web push)* Generate a VAPID key pair (`npx web-push generate-vapid-keys`) and create secret `VAPID_PRIVATE_KEY` in GCP Secret Manager with the private key.
   - Create secrets `SHIP24_API_KEY` and `SHIP24_WEBHOOK_SECRET` before deploying shipment sync. After deploy, set the Ship24 webhook URL to `https://<FIREBASE_PROJECT_ID>.web.app/webhooks/ship24`.
2. **GitHub `production` Environment & Branch Rules** (**Settings → Environments → New environment → `production`**):
   - Under **Deployment branches and tags**, choose **Selected branches and tags** and add a rule allowing only **`main`**. This blocks pull requests and non-production branches from reading production secrets or minting OIDC tokens with `environment: production`.
   - **Verify the live environment policy** via the GitHub Environments API after saving (confirm `deployment_branch_policy.custom_branch_policies` is `true`—not `null`—and that `main` is the only branch policy):
     ```bash
     gh api repos/mhusk/agent-kanban/environments/production \
       --jq '{deployment_branch_policy, protection_rules}'
     gh api repos/mhusk/agent-kanban/environments/production/deployment-branch-policies \
       --jq '.branch_policies | map({name, type})'
     ```
   - *(Optional defense in depth — GCP OIDC ref tightening)* If you want GCP itself to reject OIDC tokens from any non-`main` ref even if GitHub environment settings drift, tighten the `github-deploy-oidc` provider's `--attribute-condition` to also require `assertion.ref == 'refs/heads/main'` (see [Section 6](#6-deploy--verify)).
   - Store all production deploy secrets below as **Environment secrets** inside `production` rather than repository-level secrets. On this public repository, keep `GCP_DEPLOY_WORKLOAD_IDENTITY_PROVIDER` and `GCP_DEPLOY_SERVICE_ACCOUNT` as **Secrets** (not Variables) so your GCP project number and service account email stay masked in Actions logs; they are named separately from `stitch-context-sync.yml`'s repo-level `GCP_WORKLOAD_IDENTITY_PROVIDER` and `GCP_SERVICE_ACCOUNT` so deploys never inherit the read-only telemetry service account.

| Secret Name | Purpose |
| :--- | :--- |
| `FIREBASE_PROJECT_ID` | Target Firebase/GCP project ID |
| `GCP_DEPLOY_WORKLOAD_IDENTITY_PROVIDER` *(recommended, WIF)* | Full Workload Identity Provider resource name (`projects/<PROJECT_NUMBER>/locations/global/workloadIdentityPools/github-actions/providers/github-deploy-oidc`) |
| `GCP_DEPLOY_SERVICE_ACCOUNT` *(recommended, WIF)* | Deploy service account email (`github-actions-deploy@<FIREBASE_PROJECT_ID>.iam.gserviceaccount.com`) |
| `FIREBASE_SERVICE_ACCOUNT` *(legacy fallback — remove after OIDC verification)* | Full JSON contents of the deploy service account key; used only when WIF secrets are unset |
| `VITE_WORKOS_CLIENT_ID` | `agent-kanban` WorkOS application Client ID (also passed as `WORKOS_CLIENT_ID` to the API) |
| `VITE_WORKOS_API_HOSTNAME` *(optional, recommended)* | WorkOS custom auth domain (e.g., `auth.example.com`); first-party HttpOnly cookie so sign-in persists across reloads |
| `WORKOS_JWKS_URL` | `https://api.workos.com/sso/jwks/<DEFAULT_APP_CLIENT_ID>` |
| `WORKOS_ISSUER` | Exact JWT `iss` claim (`https://api.workos.com/user_management/<DEFAULT_APP_CLIENT_ID>`) |
| `WORKOS_AUTHKIT_DOMAIN` *(required for MCP OAuth)* | AuthKit / Connect domain (e.g., `https://<subdomain>.authkit.app` or custom auth domain) |
| `WORKOS_API_KEY` *(optional)* | Enables upstream WorkOS authorization revocation on Disconnect and official Connect app name lookup |
| `HOUSEHOLD_TIMEZONE` | Valid IANA timezone (e.g., `America/New_York`, `UTC`) |
| `AUTO_ARCHIVE_DAYS` *(optional)* | Days before completed non-recurring cards auto-archive (defaults to `30`) |
| `BACKUP_BUCKET` *(optional)* | GCS bucket URI (`gs://...`) for scheduled Firestore backups (used in M3.4) |
| `VAPID_PUBLIC_KEY` *(optional — required for Home Screen push)* | URL-safe base64 VAPID public key matching `VAPID_PRIVATE_KEY` |
| `VAPID_SUBJECT` *(optional — required for Home Screen push)* | Non-localhost `mailto:` or `https:` contact URI (e.g., `mailto:push@example.test`) |
| `PUBLIC_APP_ORIGIN` *(optional — required for Home Screen push)* | Absolute HTTPS origin with no trailing slash matching the installed Home Screen app URL (e.g., `https://<FIREBASE_PROJECT_ID>.web.app`) |
| `SMOKE_API_KEY` *(optional)* | Personal `ak_` API key used by the post-deploy smoke check (`scripts/smoke-prod.ts`) to also verify authenticated `GET /api/workspace/snapshot` |

**Session persistence (choose one, otherwise sign-in is lost on every reload in production):**
- *Recommended:* custom WorkOS auth domain + `VITE_WORKOS_API_HOSTNAME` secret in the `production` environment (needs a domain you own for both the app and `auth.` subdomain).
- *Simpler:* set the **`production` environment variable** (Settings → Environments → `production` → Environment variables) `VITE_WORKOS_PERSIST_SESSION=localstorage`. The refresh token is stored in `localStorage`, readable by any XSS bug. Acceptable for a small private household deployment; the hostname option takes precedence if both are set.

---

## 5. Bootstrapping Household Users

Run `scripts/bootstrap-user.ts` locally against production Firestore (make sure `FIRESTORE_EMULATOR_HOST` is **unset**):

```bash
GOOGLE_APPLICATION_CREDENTIALS=/path/to/service-account.json \
pnpm exec tsx scripts/bootstrap-user.ts \
  --project <FIREBASE_PROJECT_ID> \
  --email alex@example.test \
  --display-name "Alex Rivera" \
  --handle alex \
  --role admin
```

### Gotchas
- **Avoid curly/smart quotes:** Copy-pasting commands through macOS Notes or rich-text editors can convert straight `"..."` quotes into typographic `“...”` quotes, which the shell passes literally into `displayName`. Always use straight ASCII quotes (pass `--upsert` to fix an existing user).
- **No manual WorkOS user creation required:** When WorkOS **Sign-up** is enabled, household members can register with their allowlisted email on first visit, and the API automatically links their `workosUserId` on first `/api/me` request.

---

## 6. Deploy & Verify

1. **Verify the live GitHub `production` environment branch policy** before running production deploys so non-`main` branches cannot enter `environment: production` or read production secrets:
   ```bash
   gh api repos/mhusk/agent-kanban/environments/production \
     --jq '{deployment_branch_policy, protection_rules}'
   gh api repos/mhusk/agent-kanban/environments/production/deployment-branch-policies \
     --jq '.branch_policies | map({name, type})'
   ```
   Confirm `deployment_branch_policy` is non-null (`{"protected_branches": false, "custom_branch_policies": true}`) and the branch policy list contains only `{"name": "main", "type": "branch"}`.
   - *(Optional — GCP OIDC provider `ref` tightening)* To enforce `refs/heads/main` at the GCP Workload Identity Provider layer as well, update `github-deploy-oidc` to require `assertion.ref == 'refs/heads/main'`:
     ```bash
     gcloud iam workload-identity-pools providers update-oidc "github-deploy-oidc" \
       --project="<FIREBASE_PROJECT_ID>" \
       --location="global" \
       --workload-identity-pool="github-actions" \
       --attribute-mapping="google.subject=assertion.sub,attribute.repository=assertion.repository,attribute.environment=assertion.environment,attribute.ref=assertion.ref" \
       --attribute-condition="assertion.repository=='mhusk/agent-kanban' && assertion.environment=='production' && assertion.ref=='refs/heads/main'"
     ```
2. Trigger **Actions → Deploy → Run workflow** on `main` and confirm `Enforce main branch guard`, `Verify before deploy`, and `Deploy to Firebase` all pass:
   - Confirm `Deploy to Firebase` runs inside the **`production`** GitHub environment (recorded under **Deployments**).
   - Confirm `Check deployment secrets` reports `Deploy auth mode: wif` and `Authenticate to Google Cloud (Workload Identity Federation)` succeeds.
   - Whenever `functions` or `hosting` targets deploy, `Deploy to Firebase` automatically runs `scripts/smoke-prod.ts` against `PUBLIC_APP_ORIGIN` (or `https://<FIREBASE_PROJECT_ID>.web.app`) to verify `/api/health`, `/.well-known/oauth-protected-resource`, and—when `SMOKE_API_KEY` is configured—`/api/workspace/snapshot`.
3. Open `https://<FIREBASE_PROJECT_ID>.web.app`, sign in with an allowlisted household email, and confirm your profile loads from `/api/me`.
4. *(Recommended)* Verify an unallowlisted email receives `403` and sees the **"Household access required"** screen.
5. **Retire the static service account key** once a live OIDC deploy on `main` has succeeded:
   - Delete `FIREBASE_SERVICE_ACCOUNT` from GitHub (**Settings → Environments → `production`**, and from repository-level **Settings → Secrets and variables → Actions** if previously stored there).
   - Remove any migrated repository-level production secrets that now live exclusively in the `production` environment.
   - List and delete the user-managed static JSON key in GCP IAM:
     ```bash
     gcloud iam service-accounts keys list \
       --iam-account="github-actions-deploy@<FIREBASE_PROJECT_ID>.iam.gserviceaccount.com" \
       --managed-by=user

     gcloud iam service-accounts keys delete "<KEY_ID>" \
       --iam-account="github-actions-deploy@<FIREBASE_PROJECT_ID>.iam.gserviceaccount.com"
     ```
   - Re-run **Actions → Deploy → Run workflow** on `main` to confirm production deploys succeed keyless without `FIREBASE_SERVICE_ACCOUNT`.

### Home Screen Push Verification (iPhone)

1. Confirm `GET /api/push/config` (signed in) returns `{ configured: true, publicKey: "..." }`.
2. On an iPhone over `PUBLIC_APP_ORIGIN` (`https://<FIREBASE_PROJECT_ID>.web.app`): **Share → Add to Home Screen** (leave **Open as Web App** on), open the app from the Home Screen icon, sign in, and go to **Settings → Notifications → Enable notifications**.
3. Close the Home Screen app and **lock the iPhone**, then trigger **Send test notification** from another signed-in device (or force an `@mention`)—leaving the Home Screen app open immediately fires `POST /api/push/ack` on focus and clears `unreadCount` to `0`. Confirm the lock-screen notification arrives and the Home Screen icon badge displays `1`. *(Note: creating an overdue card waits up to 15 minutes for the `scanDueCards` schedule rather than alerting immediately.)*
4. Reopen the Home Screen app and confirm the icon badge clears (`POST /api/push/ack`). Close and lock again, trigger another test push or `@mention`, and confirm the badge returns to `1`.
5. Turn off notifications for the Home Screen web app in **iOS Settings**, reopen the app, and confirm the Settings section updates to **Blocked** and deletes the stale server subscription.

**Push troubleshooting:**
- `Delivered to X device(s), but Y device(s) failed.` in Settings: at least one subscribed browser succeeded while another (typically APNs or an expired endpoint) rejected delivery; inspect `firebase functions:log --only api,onEventCreated` for `status`, `apns-id`, and `reason`.
- `BadJwtToken` from APNs: confirm `VAPID_SUBJECT` is a non-localhost `mailto:` or `https:` URL.
- `BadWebPushTopic` from APNs: APNs requires RFC 8030 `Topic` values to be valid URL-safe base64 (`length % 4 !== 1`, max 32 chars); `formatPushTopic` hashes logical tags into a 24-char `base64url` token so collapse headers never fail validation.
- `400 NO_PUSH_SUBSCRIPTION` or **Turn off** appearing stuck: `Notification.permission === 'granted'` persists independently of local `PushSubscription` and server `subscriptionCount`; Settings requires all three plus a per-device opt-out flag before showing **Notifications on** or auto-resyncing on launch.
- Unread count resets to `0` immediately or overdue cards don't alert right away: any visible granted client calls `POST /api/push/ack` (clearing the shared `unreadCount` across devices), and `scanDueCards` checks due/overdue/unsnooze/follow-up cards on its 15-minute schedule (once per due cycle). Desktop Chrome/macOS also ignores `app_badge` and respects macOS Focus settings.
- `201` accepted by APNs with nothing shown on iPhone: ensure the Home Screen copy was added with **Open as Web App** on from the exact `PUBLIC_APP_ORIGIN`, or attach Safari's **Develop** Web Inspector from macOS to inspect the Home Screen web app.
- Rotating `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` invalidates existing subscriptions (`VapidPkHashMismatch`); signed-in devices resync on launch or via **Turn off** → **Enable notifications**.
- See [`docs/features/completed/ios-home-screen-push.md`](features/completed/ios-home-screen-push.md) for the full list of iOS and multi-device implementation gotchas.

---

## 7. Firestore indexes and v1.1 rollout

`firebase deploy --only firestore:rules,firestore:indexes,storage,functions,hosting` publishes `firebase/firestore.indexes.json` with the rest of the app. `.github/workflows/deploy.yml` uses that same `--only` list, including `firestore:indexes`. The committed composites are:

| Collection | Fields |
| :--- | :--- |
| `cards` | `visibleToUserIds` CONTAINS, `archived` ASC, `status` ASC, `priorityScore` DESC, `due` ASC, `createdAt` ASC |
| `cards` | `visibleToUserIds` CONTAINS, `archived` ASC, `updatedAt` DESC |
| `cards` | `status` ASC, `archived` ASC, `enteredStatusAt` ASC |
| `cards` | `archived` ASC, `due` ASC |
| `cards` | `archived` ASC, `deferUntil` ASC |
| `cards` | `archived` ASC, `status` ASC, `followUpAt` ASC |
| `cards` | `archived` ASC, `checkBackAt` ASC |
| `cards` | `visibleToUserIds` CONTAINS, `updatedAt` DESC |
| `notes` | `visibleToUserIds` CONTAINS, `archived` ASC, `updatedAt` DESC |
| `notes` | `visibleToUserIds` CONTAINS, `updatedAt` DESC |
| `activity` | `visibleToUserIds` CONTAINS, `createdAt` DESC |
| `activity` | `cardId` ASC, `createdAt` DESC |
| `events` | `visibleToUserIds` CONTAINS, `createdAt` ASC |
| `events` | `visibleToUserIds` CONTAINS, `type` ASC, `createdAt` ASC |
| `subscriptions` | `ownerUserId` ASC, `active` ASC |
| `webhookDeliveries` | `status` ASC, `nextAttemptAt` ASC |

`scanDueCards` runs every 15 minutes and sweeps webhook retries alongside due-card checks. It queries
`webhookDeliveries` where `status == pending` and `nextAttemptAt <= now`, which is the composite above.
Consolidating the sweep does not add a Firestore index, a secret, or an IAM role. Backoff stays 1, 5, 15,
and 60 minutes (max 5 attempts). A due delivery waits for the next sweep, at most 15 minutes after
`nextAttemptAt`, so the first retry can run up to about 16 minutes after the failed attempt. Cloud Scheduler
picks up the consolidated schedule on the next Functions deploy (`cloudscheduler.jobs.update`; the Scheduler
Admin role is already listed above).

v1.1 uses the `deferUntil` index. `scanDueCards` queries non-archived cards whose `deferUntil` has elapsed, clears it, and emits `card.unsnoozed`. Until that index shows **Enabled** in Firebase Console → Firestore → Indexes, the query fails with `FAILED_PRECONDITION`.

`scanDueCards` also queries non-archived blocked cards on `archived` ASC, `status` ASC, `followUpAt` ASC. That composite is in `firebase/firestore.indexes.json`. Production follow-up release is live: the index is **Enabled** and `scanDueCards` runs without `FAILED_PRECONDITION`. A separate index build duration was not recorded.

Current `main` also ships the rest of v1.1 in the same Functions and Hosting deploy: shared tags (`GET /api/tags`, `POST /api/tags/rename`), Schedule (`GET /api/cards/recurring`), pin and rescore (`POST /api/cards/:id/rescore`), bulk complete (`POST /api/cards/bulk/complete`), and the desktop board. No separate production index build time is recorded in this guide. After deploy, confirm the `deferUntil` index is **Enabled** and that a `scanDueCards` log has no missing-index or IAM error before treating wake-up as live.
