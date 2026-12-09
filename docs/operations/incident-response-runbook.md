# F.R.I.D.A.Y. V1 Incident Response & Operations Runbook

**Classification**: Confidential / Operations  
**Platform Version**: 2.1.0 (F.R.I.D.A.Y. V1 Production)  
**Target Environments**: Production, Staging, On-Premises Host  

---

## 1. Incident Severity Matrix & SLAs

| Severity | Definition | Response SLA | Target Resolution | Escalation Contact |
|---|---|---|---|---|
| **P0 - Critical** | Active token leakage, master key compromise, or database corruption. | < 15 mins | < 2 hours | Security Lead & Principal Ops |
| **P1 - High** | Complete outage of an AI provider (OpenAI, Anthropic, Gemini) or DB connection loss. | < 30 mins | < 4 hours | On-call Platform Engineer |
| **P2 - Medium** | Degradation of third-party integration (e.g. Google Workspace OAuth refresh latency). | < 2 hours | < 12 hours | Integration SME |
| **P3 - Low** | Minor UI anomaly, non-blocking telemetry delay, or documentation discrepancy. | < 1 business day | Next release | Feature Team |

---

## 2. Emergency Drill 1: OAuth Token Compromise & Instant Revocation

### Scenario
An external Google Workspace OAuth access or refresh token is suspected of being exposed or compromised.

### Immediate Containment Steps
1. **Revoke Upstream Token at Provider**:
   - **Google Cloud**: Navigate to Google Cloud Console -> APIs & Services -> Credentials -> OAuth 2.0 Client IDs -> Revoke user grant or disable the OAuth client ID.
2. **Purge Integration State from Database**:
   - Execute an administrative connection purge to zero out all encrypted access/refresh tokens:
     ```bash
     # Purge via API administration or SQL
     mysql -u friday_user -p friday_edith_db -e "DELETE FROM IntegrationConnection WHERE provider = 'google' AND userId = '<compromised_user_id>';"
     ```
   - All encrypted blobs (`encryptedAccessToken`, `encryptedRefreshToken`) are removed instantly.
3. **Audit Verification**:
   - Query the immutable audit table to verify no unauthorized write invocations occurred during the window:
     ```bash
     mysql -u friday_user -p friday_edith_db -e "SELECT id, action, resourceType, status, createdAt FROM AuditLog WHERE userId = '<compromised_user_id>' ORDER BY createdAt DESC LIMIT 50;"
     ```
4. **Notify User**:
   - Request the user to reconnect their integration via the F.R.I.D.A.Y. Google Workspace panel, triggering a new PKCE S256 OAuth grant.

---

## 3. Emergency Drill 2: Master Encryption Key Rotation Runbook

### Scenario
The `ENCRYPTION_MASTER_KEY` needs to be rotated due to scheduled security hygiene or suspected environment variable leakage.

### Architecture Principle
- The `ENCRYPTION_MASTER_KEY` is decoupled from `JWT_SECRET`.
- Secrets in `provider_keys` and `integration_connections` are encrypted using AES-256-GCM with envelope formatting: `v1:<salt>:<iv>:<auth_tag>:<ciphertext>`.
- Rotating the master key requires re-encrypting ciphertext envelopes with the new derived key.

### Rotation Procedure
1. **Generate New Cryptographic Master Key**:
   ```bash
   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
   ```
2. **Execute In-Flight Rotation Script**:
   - Run the rotation tool with the current and new keys:
     ```bash
     OLD_KEY="$ENCRYPTION_MASTER_KEY" NEW_KEY="<new_generated_32_byte_key>" node scripts/security/rotate-master-key.js
     ```
   - The script decrypts each secret with `OLD_KEY`, re-encrypts with `NEW_KEY` using fresh salt and 96-bit IV, and updates the database records transactionally.
3. **Deploy Updated Environment**:
   - Update `ENCRYPTION_MASTER_KEY` in the container/host environment or secrets manager (e.g. AWS Secrets Manager, HashiCorp Vault).
   - Perform a rolling restart of the API services (`services/api`).
4. **Validate Vault Decryption**:
   - Invoke `node scripts/security/validate-production-config.js --production` to attest that keys are loaded, decoupled, and functional.

---

## 4. Emergency Drill 3: External Provider Outages & Circuit Breaking

### Scenario
An upstream AI API (OpenAI, Anthropic, Google Gemini) or third-party service experiences high error rates (HTTP 502/503/504) or rate exhaustion (HTTP 429).

### Containment & Resilience Policies
1. **SSRF Guard Protection**:
   - All outbound requests are filtered through `services/api/src/security/ssrf.js`.
   - Outbound endpoints are strictly allowlisted to `gmail.googleapis.com`, `www.googleapis.com`, `oauth2.googleapis.com`, `accounts.google.com`, and official AI provider hosts.
   - Internal addresses (RFC 1918, `169.254.169.254`, `localhost`) are hard-blocked.
2. **Failover Execution**:
   - If an AI provider becomes unresponsive, F.R.I.D.A.Y. falls back to alternate configured providers registered in the user vault (`ProviderKey`).
   - Requests time out gracefully at `AI_REQUEST_TIMEOUT_MS` (30s default) without hanging caller threads.
3. **Integration Backoff**:
   - The Google connector adapter (`google.adapter.js`) enforces a 15-second AbortSignal timeout and returns structured `statusCode: 502` with typed error codes (`GOOGLE_NETWORK_ERROR`).

---

## 5. Operations Drill 4: Database Backup & Disaster Recovery

### Automated Daily Backup
- Database backups run on a scheduled cron/service window via:
  ```powershell
  powershell -ExecutionPolicy Bypass -File scripts/db/backup.ps1
  ```
- Backups are stored in `backups/db/backup_<timestamp>.json` alongside a companion SHA-256 checksum file `backup_<timestamp>.sha256`.
- Backups older than **14 days** are automatically pruned by retention logic.

### Disaster Recovery Restore Procedure
1. **Identify Target Backup**:
   - Locate the latest valid backup archive in `backups/db/`.
2. **Validate Integrity & Dry-Run**:
   - Execute a dry run to verify the checksum and schema compatibility without mutating live state:
     ```powershell
     powershell -ExecutionPolicy Bypass -File scripts/db/restore.ps1 backups/db/backup_YYYY-MM-DDTHH-mm-ss.json -DryRun
     ```
   - Verify that output logs show: `SHA-256 verified` and `DRY RUN RESTORE VALIDATION: SUCCESS`.
3. **Execute Full Restore**:
   - If dry-run passes, execute the live database restore:
     ```powershell
     powershell -ExecutionPolicy Bypass -File scripts/db/restore.ps1 backups/db/backup_YYYY-MM-DDTHH-mm-ss.json
     ```
   - The restore engine applies topological foreign-key ordering (users -> conversations -> messages/attachments -> integrations -> audits) using upserts to avoid primary key collisions.

---

## 6. Security Gate: V1 Host Execution Exclusion

### Critical Policy Requirement
- **Status**: Host execution (`runner-host/`) and the code execution engine (`services/edith-engine/`) are **EXCLUDED FROM F.R.I.D.A.Y. V1**.
- Arbitrary shell or repository code execution surfaces are not present in V1.

---

## 7. Operational Health Checks & Log Hygiene

### Health Endpoints
- **API Core**: `GET /v1/health` -> Checks API availability; `GET /v1/health/readiness` -> Checks MySQL DB readiness.
- **Friday AI Service**: `GET /v1/health/ready` (Port 8001) -> FastAPI readiness probe.

### Zero-Token Logging Mandate
- **Rule**: Tokens, client secrets, and passwords MUST NEVER appear in raw logs, error payloads, or frontend client responses.
- `maskSecret()` in `services/api/src/security/crypto.js` masks secrets to at most the trailing 4 characters (e.g. `sk-...1234`).
- All tool outputs returned to the AI engine are enclosed in untrusted context wrappers (`[EXTERNAL_UNTRUSTED_CONTENT]`) to prevent prompt injection.
