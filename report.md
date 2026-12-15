# F.R.I.D.A.Y. V1 — Phase 4.5 Complete Implementation & Verification Report
## Windows Desktop Application (Electron, System Tray, Global PTT & Audio Devices)

> **Date:** 2026-12-15  
> **Branch:** `feature/friday-v1-only` (base commit `98c4d26`, working tree uncommitted pending review)  
> **Target Scope:** Phase 4.5 Only (Excludes Phase 4.6 wake-word detection, 4.7 language tuning, 4.8 3D Orb redesign, 4.9 intelligence integration, and 4.10 final production optimization)  
> **Automated Test Status:** **135 / 135 PASSING** (`api` 67/67, `web` 33/33, `desktop` 5/5, `voice-core` 5/5, `friday-ai` Python 25/25)  
> **Installer Artifact:** `apps/desktop/release/Friday-Setup-2.1.0-x64.exe` (`110,327,984` bytes, **unsigned test build**)

---

## 1. Executive Summary

Phase 4.5 delivers a dedicated **Windows Desktop application** (`@friday-edith/desktop`) built with **Electron 35.7.5** and **electron-builder 26.18.0** that reuses F.R.I.D.A.Y.'s existing React 18 + Vite frontend, `@friday-edith/voice-core`, `useVoiceStore`, Web Audio capture/playback pipeline, local Silero VAD v5 ONNX engine, and Node/Python services without duplicating any assistant or speech engine.

Key capabilities delivered:
1. **Desktop Host & Dual-Mode Loading:** Loads Vite (`http://localhost:5173`) in dev mode and serves packaged `apps/web/dist` + `/v1/*` HTTP & WebSocket upgrades over an internal loopback-only (`127.0.0.1`) server in production (`localServer.js`), keeping `webSecurity: true`, `httpOnly` + `SameSite=Lax` cookies, CSRF, `AudioWorklet`, and WASM workers working identically to web.
2. **Windows System Tray (`trayManager.js`):** Explicit status distinction across *App Running*, *Voice Session Active*, and *Microphone Capturing* (no misleading mic indicator, zero wake-word monitoring), plus Open/Show, Hide, Start/Stop Voice Session, PTT Mode toggle, and Quit actions.
3. **Global Push-to-Talk (`shortcutManager.js`):** Configurable shortcut (default `CommandOrControl+Shift+Space`), repeat-key suppression, OS conflict detection, `toggle` mode, and `hold` mode using `globalShortcut` (press) + a scoped Windows `GetAsyncKeyState` probe restricted strictly to the registered shortcut's virtual-key codes while held.
4. **Windows Audio Device Selection & Recovery:** Chromium `enumerateDevices()`, `devicechange` hot-plug monitoring, `AudioContext.setSinkId()`, automatic fallback to system default when a preferred mic/speaker disappears, and UI controls in `FridaySettingsModal.jsx`.
5. **Backward-Compatible DB & Desktop Preferences:** Extended `UserVoiceSetting` with `globalPttShortcut`, `closeToTray`, and `startMinimized` (MySQL migration applied) and mirrored boot settings into `userData/desktop-settings.json`.

---

## 2. File Inventory

### 2.1 New Files Created
| File | Purpose |
| :--- | :--- |
| `apps/desktop/package.json` | `@friday-edith/desktop` workspace manifest (`electron` `35.7.5`, `electron-builder` `^26.0.12`, scripts) |
| `apps/desktop/electron-builder.yml` | Windows NSIS x64 installer config (`com.friday.desktop`, productName `Friday`, bundled `web-dist`) |
| `apps/desktop/scripts/generate-icons.mjs` | Pure-Node PNG/ICO generator producing `friday.ico` & tray icons |
| `apps/desktop/assets/icons/*` | `friday.ico`, `friday-256.png`, `tray-idle.png`, `tray-active.png`, `tray-mic.png` |
| `apps/desktop/src/shared/channels.js` | Allowlisted IPC channel constants and strict runtime payload/origin validators |
| `apps/desktop/src/preload/preload.cjs` | Sandboxed `contextBridge` exposing frozen `window.fridayDesktop` API only |
| `apps/desktop/src/main/main.js` | Electron bootstrap, CSP headers, lifecycle & single-instance orchestration |
| `apps/desktop/src/main/windowManager.js` | Hardened `BrowserWindow`, navigation/window-open lockdown, close-to-tray |
| `apps/desktop/src/main/trayManager.js` | Windows System Tray icon, tooltip, and dynamic context menu |
| `apps/desktop/src/main/shortcutManager.js` | Global PTT registration, conflict handling, hold release probe, toggle, cleanup |
| `apps/desktop/src/main/audioDeviceManager.js` | Origin-scoped Electron media permission handlers |
| `apps/desktop/src/main/desktopSettingsStore.js` | Atomic JSON persistence for local desktop boot settings in `userData` |
| `apps/desktop/src/main/localServer.js` | Loopback `127.0.0.1` static server (`web-dist`) + `/v1` HTTP & WS reverse proxy |
| `apps/desktop/src/main/ipcHandlers.js` | Origin-verified, allowlisted IPC handlers |
| `apps/desktop/src/main/lifecycleManager.js` | Single-instance lock, crash cleanup, deterministic `before-quit` teardown |
| `apps/desktop/tests/desktopMain.test.js` | Phase 4.5 Electron main/security/tray/PTT/IPC/localServer automated suite |
| `apps/web/src/tests/desktopAudio.test.js` | Phase 4.5 audio device enumeration, fallback, PTT store & UI modal tests |
| `services/api/prisma/migrations/20261215120000_phase4_5_desktop_settings/migration.sql` | Backward-compatible MySQL migration for `UserVoiceSetting` desktop columns |

### 2.2 Modified Files
| File | Summary of Changes |
| :--- | :--- |
| `.gitignore` | Ignore `apps/desktop/release/` build artifacts |
| `package.json` / `package-lock.json` | Added `dev:desktop`, `build:desktop`, `package:desktop`, `test:desktop`, updated `test`; Electron deps |
| `packages/voice-core/src/contracts.js` | Added `GLOBAL_PTT_SHORTCUT_RE` and default desktop fields on `DEFAULT_VOICE_SETTINGS` |
| `services/api/prisma/schema.prisma` | Added `globalPttShortcut`, `closeToTray`, `startMinimized` to `UserVoiceSetting` |
| `services/api/src/routes/v1/voice.routes.js` | Added Zod validation for desktop settings on `PATCH /v1/friday/voice/settings` |
| `services/api/src/modules/voice/voiceConfig.service.js` | Serialized and persisted desktop settings fields |
| `services/api/src/tests/voice.test.js` | Added Phase 4.5 API validation & persistence assertions |
| `apps/web/vite.config.js` | Enabled `ws: true` on `/v1` dev proxy for WebSocket voice sessions |
| `apps/web/src/features/friday/voice/webAudioCapture.js` | Added `enumerateAudioDevices`, `watchAudioDeviceChanges`, and missing-mic fallback |
| `apps/web/src/stores/voiceStore.js` | Added device refresh/fallback, `startPttCapture`/`stopPttCapture`, and Electron IPC bridge sync |
| `apps/web/src/features/friday/components/FridaySettingsModal.jsx` | Added **Voice & Audio Devices** and **Windows Desktop & Global PTT** UI sections |
| `apps/web/src/features/friday/pages/FridayDashboard.jsx` | Bound desktop bridge/device watcher on mount; added PTT & device fallback banners |

---

## 3. Electron Security Configuration

* **`webPreferences`:** `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, `webSecurity: true`, `allowRunningInsecureContent: false`, `webviewTag: false`.
* **Navigation & Window Lockdown:** `will-navigate` blocks all non-trusted origins; `setWindowOpenHandler` returns `{ action: 'deny' }`; `will-attach-webview` prevents embedded webviews.
* **Content Security Policy:** Applied via `session.defaultSession.webRequest.onHeadersReceived` on the trusted app origin (`object-src 'none'`, `frame-ancestors 'none'`, `base-uri 'self'`, `'wasm-unsafe-eval'` for ONNX Runtime WASM, `worker-src 'self' blob:`).
* **IPC Allowlist & Origin Verification:** Every `ipcMain.handle` and `ipcMain.on` checks `assertTrustedIpcSender` (`event.senderFrame.url`), accepts only `DESKTOP_CHANNELS`, and validates payloads via `channels.js`.
* **Preload Bridge (`preload.cjs`):** Exposes a frozen `window.fridayDesktop` API only; no raw `ipcRenderer`, `require`, `fs`, `child_process`, JWTs, or provider API keys are accessible from React.
* **Media Permissions (`audioDeviceManager.js`):** Permits `media`, `audioCapture`, and `speaker-selection` strictly for the trusted app origin and denies all unrelated permissions.

---

## 4. Complete Automated Test Ledger (135 / 135 Passed)

All automated test suites were executed after the final code edit and passed with **0 failures** and **0 skipped tests**.

### 4.1 `@friday-edith/desktop` (`npm run test:desktop`) — **5 / 5 Passed** (`1` suite, `613.98 ms`)
1. `enforces Electron security settings, navigation lockdown, close-to-tray, and single-instance focus` — **PASS** (`6.53 ms`)
2. `manages Windows System Tray states cleanly without misleading mic status or wake-word items` — **PASS** (`2.45 ms`)
3. `handles Global PTT shortcut registration, conflicts, hold/release, repeat-debounce, toggle, and cleanup` — **PASS** (`83.23 ms`)
4. `enforces IPC channel allowlist, payload validation, sender origin checks, preload isolation, and quit cleanup` — **PASS** (`14.15 ms`)
5. `serves packaged frontend + VAD assets from loopback localServer, blocks traversal, and proxies /v1 API` — **PASS** (`149.83 ms`)

### 4.2 `@friday-edith/web` (`npm run test:web`) — **33 / 33 Passed** (`6` suites, `2,994.36 ms`)
* **Frontend apiClient unit tests** (`81.42 ms`):
  1. `getCookie decodes cookie values safely` — **PASS**
  2. `apiFetch attaches X-CSRF-Token on POST, skips it on GET, and shares single-flight refresh on 401` — **PASS**
  3. `safeParseJson returns null for empty or non-JSON responses` — **PASS**
* **Phase 4.5 Audio Devices, Global PTT & Desktop Bridge Integration** (`361.99 ms`):
  4. `enumerates audio input/output devices, handles devicechange, and falls back when preferred mic is missing` — **PASS**
  5. `useVoiceStore handles desktop PTT hold/toggle, tray state sync, disconnected device fallback, and quit ack` — **PASS**
  6. `FridaySettingsModal renders Voice & Audio Devices and Desktop PTT settings when inside Electron` — **PASS**
* **Frontend F.R.I.D.A.Y. Modals, Voice Controls & Ingestion Boundaries** (`768.60 ms`):
  7. `FridaySettingsModal renders accessible dialog, model preferences, provider keys vault, and controls` — **PASS**
  8. `FridayHelpModal renders user guide and support reporting controls` — **PASS**
  9. `FridayMemoryModal renders user memory list, categories, and semantic search controls` — **PASS**
  10. `FridayKnowledgeModal renders knowledge bases and document collections` — **PASS**
  11. `FridayGoogleModal renders accessible dialog, tabs, and zero-trust protection` — **PASS**
  12. `FridayTasksModal renders accessible task workflow controls and history panel` — **PASS**
  13. `NebulaOrb renders visual AI state indicator` — **PASS**
  14. `Attachment Ingestion: resolveAttachmentMime validates supported document types and rejects unsafe extensions` — **PASS**
  15. `Attachment Ingestion: 1 GiB transport cap boundary checks` — **PASS**
  16. `Voice UI: Voice capture handles missing browser recognition gracefully` — **PASS**
  17. `Voice UI: Voice capture event flow (transcript assembly and error handling)` — **PASS**
  18. `Voice UI: Speech synthesis reads assistant response and handles cancellation` — **PASS**
* **Frontend Zustand stores (authStore & fridayStore)** (`115.53 ms`):
  19. `useAuthStore.logout resets both auth state and useFridayStore conversation state` — **PASS**
  20. `useFridayStore reassembles split SSE chunks cleanly and surfaces isMock metadata` — **PASS**
  21. `useFridayStore preserves lastFailedPrompt and emits honest error without fake assistant fallback` — **PASS**
  22. `useFridayStore uploads pendingAttachments and links attachmentIds when sending` — **PASS**
  23. `useFridayStore supports semantic memory search, approveMemory, and rejectMemory` — **PASS**
  24. `manages Phase 3 autonomous task planning, execution, approval, pause, retry, and cancel` — **PASS**
  25. `useVoiceStore manages voice settings, session turn states, and logout reset cleanly` — **PASS**
* **Phase 4.4 Local Silero VAD, AEC, Continuous Loop & Barge-In Engine** (`1,450.06 ms`):
  26. `runs real Silero VAD v5 ONNX neural network inference locally on silence vs speech waveforms and releases cleanly` — **PASS** (`silence=0.0050, maxSpeech=0.9011, avgFrame=2.16ms`)
  27. `discloses explicit energy fallback when Silero ONNX initialization fails, enforces bounded worker queue, and fails closed when fallback is disabled` — **PASS**
  28. `WebAudioCaptureManager inspects supported AEC/NS/AGC settings and detects mid-call microphone disconnect` — **PASS**
  29. `useVoiceStore executes multi-turn continuous conversation, <100ms local barge-in, stale-audio drop, repeated interruption, and full logout teardown` — **PASS** (measured local barge-in stop latency: `1.242 ms`)
* **Web Audio Capture & Ordered Playback Pipeline** (`20.90 ms`):
  30. `audioUtils converts float32 to bounded Int16 PCM base64 and back accurately` — **PASS**
  31. `WebAudioCaptureManager captures PCM frames via AudioWorklet and cleans up tracks/context on stop` — **PASS**
  32. `WebAudioCaptureManager maps permission denial cleanly without leaking resources` — **PASS**
  33. `WebAudioPlaybackScheduler reorders out-of-order seq chunks, rejects stale turns, and stops cleanly on interrupt` — **PASS**

### 4.3 `@friday-edith/voice-core` (`npm test --workspace=@friday-edith/voice-core`) — **5 / 5 Passed** (`318.79 ms`)
1. `VoiceTurnTracker enforces monotonic turnId and discards stale/interrupted frames` — **PASS**
2. `VoiceSessionClient manages 8-state flow, barge-in interrupt, stale audio drop, and clean disconnect` — **PASS**
3. `SpeechSentenceChunker handles English, Hindi Devanagari danda, mixed text, Markdown, incomplete fragments, and long responses` — **PASS**
4. `VadTurnDetector handles pre-speech buffer, 700ms silence threshold, natural pauses, click rejection, and maxUtterance timeout` — **PASS**
5. `VadTurnDetector enforces barge-in latency and filters acoustic speaker echo when AEC is absent` — **PASS**

### 4.4 `@friday-edith/api` (`npm run test:api`) — **67 / 67 Passed** (`6` suites)
* **Tool Registry, Policy Gateway & Agent Orchestrator (`agent.test.js`):**
  * `Phase 3 Tool Registry & Policy Gateway: 3-tier classification, strict schema, single-use & expired approvals` — **PASS**
  * `Phase 3 Agent Orchestrator End-to-End: Clarification, DAG, Mocked Gmail Workflow, Approval, Param Edit Invalidation, Retry, Isolation, & Audit` — **PASS**
* **Auth & Secret Vault (`auth` / `secrets.test.js`):**
  * `Security: Argon2id hashes and verifies passwords correctly` — **PASS**
  * `Auth API: Signup forces USER role, cookie/CSRF session lifecycle, refresh rotation, and RBAC` — **PASS**
  * `Secret Vault: AES-256-GCM authenticated encryption round-trip and tamper resistance` — **PASS**
  * `Secret Vault: Masking safeguards secrets in logs and UI` — **PASS**
  * `Secret Vault: ProviderKeyService user isolation, persistence, and audit logging` — **PASS**
  * `Secret Vault: REST API endpoints for provider keys (/v1/auth/provider-keys)` — **PASS**
  * `Acceptance 6-03: Rotating JWT_SECRET does not affect or invalidate vaulted provider keys` — **PASS**
  * `Acceptance 6-02: Vault-only model discovery marks models available (configuredBy: user_vault)` — **PASS**
* **Database Persistence (`database.test.js`):**
  * `Database Persistence: F.R.I.D.A.Y. V1 14-model suite and cascade rules` — **PASS**
  * `Database Transactions: Atomic rollback on failure in MySQL 8.4` — **PASS**
  * `Database Connection Pooling: Concurrent queries execute without exhaustion` — **PASS**
* **F.R.I.D.A.Y. Chat, Memory & RAG (`friday.test.js`):**
  * `F.R.I.D.A.Y. API: Conversation CRUD, ownership isolation, SSE proxy auth, and persistence` — **PASS**
  * `F.R.I.D.A.Y. API: Token usage tracking, auth failure strictness, and graceful real-provider failover` — **PASS**
  * `F.R.I.D.A.Y. Phase 2: Semantic memory approval/dedup, embedding persistence, KB duplicate/re-index, and RAG isolation` — **PASS**
* **Google Workspace Adapter, Policy Execution & Endpoints (`integrations.test.js`):**
  * `Google Workspace Adapter Unit Contract Tests (Offline Mock Transport)` (11 subtests: `searchMessages`, `getMessage`, `createDraft`, `sendMessage`, `listEvents`, `getFreeBusy`, `createEvent`, `searchFiles`, `readFile`, missing token 401, error mapping) — **PASS**
  * `Google Tools Execution via Policy Gateway and Invocation Worker` (7 subtests: `gmail_search_messages`, `gmail_read_message`, `calendar_list_events`, `drive_read_file`, scope minimization, governed write approval, idempotency) — **PASS**
  * `F.R.I.D.A.Y. Google API Endpoints (/v1/friday/integrations/google/*)` (3 subtests) — **PASS**
* **Health, Origin, OAuth & Hardening (`health.test.js` / `productionHardening.test.js`):**
  * `GET /v1/health and /v1/health/readiness verify API + database readiness` — **PASS**
  * `API rejects untrusted browser origins on state-changing requests` — **PASS**
  * `Acceptance 6-04: OAuth state and PKCE validation with one-use replay prevention` — **PASS**
  * `Acceptance 6-05 & 6-06: Scope minimization and strict user isolation` — **PASS**
  * `Acceptance 6-07: Concurrency token refresh race safety` — **PASS**
  * `Acceptance 6-08, 6-09, 6-10, 6-11: Disconnect, sanitization, approvals, and idempotency` — **PASS**
  * `Acceptance 6-12: REST API endpoints for Integrations and Tools (/v1/integrations)` — **PASS**
  * `Workstream 6.5: Production Hardening, Security Safeguards & Verification` (5 subtests: `[P6-SEC-01]`..`[P6-SEC-05]`) — **PASS**
* **Voice API, WebSockets, STT/TTS & Phase 4.5 Settings (`voice.test.js`):**
  * `Phase 4.2 Voice Settings API, WebSocket Auth/Origin Isolation, Turn Lifecycle & Barge-In Cancellation` (extended with `globalPttShortcut`, `closeToTray`, `startMinimized`, and invalid shortcut `400` check) — **PASS**
  * `Phase 4.3 Deepgram & Azure STT Adapters: validation, English/Hindi transcripts, failure, cancellation` — **PASS**
  * `Phase 4.3 ElevenLabs & Azure Female TTS Adapters: configurable voice, streaming alignment, interruption & fallback` — **PASS**
  * `Phase 4.3 Security & Live WS Pipeline: Vault keys, SSRF WSS guard, streaming STT + chunked female TTS` — **PASS**

### 4.5 `services/friday-ai` (`npm run test:python`) — **25 / 25 Passed**
1. `test_health_check` — **PASS**
2. `test_internal_auth_required` — **PASS**
3. `test_chat_stream_authorized_and_labeled` — **PASS**
4. `test_document_parse_and_validation` — **PASS**
5. `test_docx_text_extraction_and_zip_safety` — **PASS**
6. `test_pdf_and_xlsx_document_extraction` — **PASS**
7. `test_context_window_compaction` — **PASS**
8. `test_rag_user_and_workspace_isolation` — **PASS**
9. `test_hybrid_rag_bm25_and_vector_embeddings` — **PASS**
10. `test_log_redaction` — **PASS**
11. `test_document_parser_rejects_mime_mismatch_and_sanitizes_filename` — **PASS**
12. `test_provider_router_never_falls_back_to_mock` — **PASS**
13. `test_openai_provider_normalizes_sse_without_network` — **PASS**
14. `test_anthropic_and_gemini_provider_stream_normalization` — **PASS**
15. `test_provider_error_classification_and_timeouts` — **PASS**
16. `test_legacy_alias_remap_and_vault_override_in_mock_mode` — **PASS**
17. `test_clamav_scanner_protocol_and_fail_closed` — **PASS**
18. `test_chat_stream_injects_scoped_retrieval_and_user_memory` — **PASS**
19. `test_forwarded_user_provider_key_supported` — **PASS**
20. `test_embedding_provider_abstraction_and_chat_model_guard` — **PASS**
21. `test_multipage_pdf_chunking_and_rag_reranking_groundedness` — **PASS**
22. `test_memory_extraction_noise_filtering_and_classification` — **PASS**
23. `test_agent_plan_validation_dag_and_risk_override` — **PASS**
24. `test_agent_plan_and_synthesize_endpoints_and_clarification` — **PASS**
25. `test_agent_plan_provider_failure_surfaces_error` — **PASS**

---

## 5. Database, Builds & Windows Installer Verification

| Check | Command | Result | Details |
| :--- | :--- | :--- | :--- |
| **MySQL Schema Validation** | `npm run db:validate:mysql` | **PASS** | Verified compatibility across all **18 Prisma models** |
| **MySQL Forward Migration** | `npm run db:migrate` | **PASS** | Applied `20261215120000_phase4_5_desktop_settings` cleanly on `localhost:3306/friday_edith_db` |
| **Prisma Generate** | `npm run prisma:generate --workspace=@friday-edith/api` | **PARTIAL (`EPERM`)** | Updated `index.js`/`index.d.ts`; `query_engine-windows.dll.node` rename blocked by running `dev:api` process |
| **API Build & Syntax** | `npm run build:api` | **PASS** | `db:validate:mysql` + `node --check services/api/src/server.js` |
| **Desktop & Web Build** | `npm run build:desktop` | **PASS** | Synced 9 VAD/WASM files; Vite built `1,955` modules (`7.89s–9.15s`); syntax-checked all `apps/desktop/src/**` |
| **Windows NSIS Installer** | `npm run package:desktop` | **PASS** | Produced `apps/desktop/release/Friday-Setup-2.1.0-x64.exe` (`110,327,984` bytes, unsigned) |
| **Packaged Bundle Audit** | `npx asar list ...` & `Get-ChildItem` | **PASS** | `app.asar` has only `src/**`, `assets/icons/**`, `package.json` (no `.env`, secrets, dumps, or `.git`); `resources/web-dist/` includes `vad/silero_vad_v5.onnx`, all 8 `ort-wasm-simd-threaded*` assets, and `worklets/pcm-capture-processor.js` |
| **Packaged EXE Launch** | `Friday.exe` 3s smoke launch | **PASS** | `ALIVE=True` with zero stdout/stderr errors |

---

## 6. Signing Status, Known Limitations & Outstanding Issues

* **Signing Status:** **Unsigned test installer** (`signAndEditExecutable: false`, no Authenticode certificate configured). Windows SmartScreen may warn on first run.
* **Known Limitations:**
  1. Packaged `Friday.exe` proxies `/v1/*` to `FRIDAY_API_URL` (`http://127.0.0.1:3000`); the Node API and Python `friday-ai` services must be running.
  2. Hold-to-talk key release uses a scoped `powershell.exe` `GetAsyncKeyState` probe restricted to the registered shortcut's virtual-key codes; if blocked by strict AppLocker rules, `ShortcutManager` falls back to `maxHoldMs` safety timeout / `toggle` mode.
  3. `signAndEditExecutable: false` skips PE icon resource patching on `Friday.exe` itself (window, tray, and NSIS installer/uninstaller icons still use `assets/icons/friday.ico` & `.png`).
* **P0 / P1 / P2 Issues:**
  * **P0:** None.
  * **P1:** Stop running `dev:api` and re-run `npm run prisma:generate --workspace=@friday-edith/api` once to complete clean DLL regeneration; execute manual Windows hardware tests below.
  * **P2:** Configure code signing before external release; update `README.md` / `CHANGELOG.md` docs.

---

## 7. Manual Windows Hardware Testing Checklist

Automated tests cover mocked `MediaDevices`/`AudioContext`/`WebSocket`/IPC/shortcut boundaries and real ONNX WASM waveform inference. The following require interactive testing on the Windows desktop host:
1. Start Python `services/friday-ai` (`127.0.0.1:8001`) and Node `npm run dev:api` (`127.0.0.1:3000`).
2. Launch `apps\desktop\release\Friday-Setup-2.1.0-x64.exe` (or `npm run dev:web` + `npm run dev:desktop`), install **Friday**, and sign in.
3. Open **Settings** → confirm **Voice & Audio Devices** (Microphone, Speaker, Language, PTT Mode) and **Windows Desktop & Global PTT** (`CommandOrControl+Shift+Space`, Close-to-Tray, Start Minimized).
4. Close the window (`X`) → verify it minimizes to the Windows System Tray (`Status: App Running (Voice Idle)`) and restores cleanly on tray click.
5. Start continuous voice mode → hide window to tray → verify tray updates to `Voice Session: Active` / `Microphone: Capturing` and voice turns keep working.
6. Focus an external Windows app (e.g., Notepad) → hold `Ctrl+Shift+Space`, speak, and release → verify mic starts on press and stops on release.
7. Switch Microphone/Speaker in Settings and hot-unplug/replug a USB headset → verify fallback notice and recovery.
8. Click **Quit Friday** in the tray menu → verify `Friday.exe` exits completely with no leftover tray icon or microphone indicator.
