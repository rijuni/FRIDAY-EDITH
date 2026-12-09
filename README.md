# F.R.I.D.A.Y. V1 AI Platform

> **Version 2.1 (V1 Release)** — Monorepo Architecture and Implementation Reference

**F.R.I.D.A.Y.** *(Female Replacement Intelligent Digital Assistant Youth)*: General-purpose AI assistant and intelligence workspace targeting comparable user-facing capabilities and workflows to ChatGPT and Claude. Featuring an atmospheric **Nebula UI** with cosmic plasma orb, conversational streaming, OpenAI / Anthropic / Gemini support, Google Workspace integrations, multimodal 1 GiB document ingestion, RAG retrieval, and persistent user memory.

---

## Architecture & Technology Stack

- **Frontend (`apps/web`):** React 18, JavaScript, Vite, Tailwind CSS, Zustand.
- **Application Backend (`services/api`):** Node.js, Express.js, JavaScript, Prisma ORM (MySQL 8.0 / 8.4 canonical engine via `prisma/schema.prisma`, 14 V1 models), Zod validation.
- **AI Microservice (`services/friday-ai`):** Python, FastAPI, Pydantic (on loopback `127.0.0.1:8001`), authenticated via `X-Internal-Service-Token` (`INTERNAL_SERVICE_SECRET`) + `X-User-Id`.

---

## Repository Structure

```text
Friday-Edith/
|-- apps/
|   `-- web/                # React 18 + Vite frontend (F.R.I.D.A.Y. Nebula UI)
|-- services/
|   |-- api/                # Public application backend (Node.js + Express + Prisma)
|   `-- friday-ai/          # AI assistant, document parser & RAG service (Python + FastAPI)
|-- packages/               # Shared contracts, event schemas, design tokens
|-- infrastructure/         # Native reverse-proxy, ClamAV config, and DB backup/restore scripts
|-- docs/                   # Operations runbook & architecture documentation
`-- scripts/                # Dev, build, test, and V1 release packaging automation
```

---

## Quickstart

```powershell
# Install Node dependencies & copy environment baseline
npm install
Copy-Item .env.example .env

# Deploy database migrations & seed baseline records (MySQL 8.4)
npm run db:migrate
npm run db:validate:mysql
npm run db:seed

# Start native services (run each in its own terminal, sharing INTERNAL_SERVICE_SECRET)
npm run dev:api       # Starts Node.js Express backend (Port 3000)
npm run dev:web       # Starts React + Vite frontend (Port 5173)
```

## Database migrations

MySQL 8.4 is the canonical database technology for development, staging, and production. Migrations are managed via Prisma in `services/api/prisma/migrations`. Use `npm run db:migrate` to apply pending migrations and `npm run db:validate:mysql` to verify schema compatibility and model definitions across all 14 F.R.I.D.A.Y. models.

For Python AI (`services/friday-ai`), activate its `.venv` and run Uvicorn on loopback (`127.0.0.1:8001`):

```powershell
services\friday-ai\.venv\Scripts\python.exe -m uvicorn app.main:app --host 127.0.0.1 --port 8001
```

### Friday provider gateway

F.R.I.D.A.Y. uses `FRIDAY_AI_PROVIDER=mock` by default so local development works without sending prompts outside your machine. Mock responses are labeled in the UI. Set `FRIDAY_AI_PROVIDER=auto` and provide API keys in either the user **Secret Vault** (`Settings -> AI Provider Keys`) or server-side `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, or `GEMINI_API_KEY` env variables. Missing credentials or unsupported models return an error instead of silently switching to mock output.

The gateway normalizes OpenAI Chat Completions, Anthropic Messages, and Gemini `generateContent` responses into Friday's SSE event format. Voice input and output use browser speech recognition and synthesis APIs and depend on browser support and microphone permission.

### Friday documents, knowledge bases, and memory

The authenticated API supports personal knowledge bases and user-managed memory:

```text
GET/POST    /v1/friday/knowledge-bases
GET/POST    /v1/friday/knowledge-bases/:id/documents
POST        /v1/friday/knowledge-bases/:id/documents/upload?filename=...
DELETE      /v1/friday/knowledge-bases/:id/documents   { "filename": "guide.md" }
DELETE      /v1/friday/knowledge-bases/:id
GET/POST    /v1/friday/memory
PATCH/DELETE /v1/friday/memory/:id
```

Knowledge-base ingestion and chat attachments accept UTF-8 `.txt`, `.md`, `.csv`, and `.json`, plus `.pdf`, `.docx`, and `.xlsx`, with a 1 GiB per-file transport ceiling through streamed upload routes. Upload bytes are streamed through the Node API to a temporary file in Friday AI, then scanned and parsed without base64 JSON buffering. The legacy buffered parser endpoints retain smaller limits. The extracted-text ceiling (4 MiB characters), office archive expansion ceiling (10 MiB), PDF page ceiling (100), and parser timeout remain in force to bound processing; a file can meet the upload ceiling and still be rejected if parsing limits are exceeded. Chat includes bounded extracted text in the conversation (up to 10,000 characters per attachment). Production ClamAV deployments must set `StreamMaxLength` to at least 1 GiB, reverse proxies must permit 1 GiB request bodies and long upload timeouts, and Friday AI needs at least 1 GiB of temporary disk space; malware scan failures remain fail-closed. ClamAV's INSTREAM protocol enforces `StreamMaxLength` independently of the application limit. [ClamAV protocol documentation](https://docs.clamav.net/manual/Usage/ClamdProtocol.html) Local development defaults to `MALWARE_SCAN_MODE=off`. Chunks are stored in Prisma and deleted with their knowledge base. Re-uploading a filename in the same knowledge base replaces its indexed chunks. Chat retrieves matching chunks only from the authenticated user's knowledge bases, sends at most five citations to the model, and stores citations in assistant-message metadata. Retrieval is bounded lexical matching for this development foundation; embeddings and semantic reranking remain later work. Memory is user-entered and editable/deletable; Friday does not silently extract personal facts from chat.

## Verification

```powershell
# Node workspace tests (API + Web + Runner) & production web build
npm test
npm run build:web
npm run build:api

# Python service tests
cd services\friday-ai; .\.venv\Scripts\python.exe app/tests/test_friday_ai.py
cd services\edith-engine; .\.venv\Scripts\python.exe -m pytest app/tests -v
```

See [docs/architecture/](file:///m:/Friday-Edith/docs/architecture/) for detailed design specs.

