import sys
import os
sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "../..")))

# Ensure deterministic mock mode during test runs; prevent external network egress
os.environ["FRIDAY_AI_PROVIDER"] = "mock"
os.environ["OPENAI_API_KEY"] = ""
os.environ["ANTHROPIC_API_KEY"] = ""
os.environ["GEMINI_API_KEY"] = ""

from fastapi.testclient import TestClient
from app.main import app
from app.core.config import settings

# Enforce clean mock baseline on loaded settings
settings.FRIDAY_AI_PROVIDER = "mock"
settings.OPENAI_API_KEY = None
settings.ANTHROPIC_API_KEY = None
settings.GEMINI_API_KEY = None
from app.core.errors import (
    ProviderAuthenticationException,
    ProviderConfigurationException,
    ProviderEmbeddingUnsupportedException,
    ProviderModelException,
    ProviderRateLimitException,
    ProviderTimeoutException,
    ProviderUnavailableException,
    FridayAIException,
)
from app.core.logging import RedactingContextFilter
from app.context.window import context_manager
from app.rag.retriever import retriever
from app.ingestion.parser import document_parser
from app.orchestration.router import ModelRouter, router as model_router
from app.providers.base import NormalizedChunk
from app.providers.embeddings import EmbeddingRouter, embedding_router
import app.providers.embeddings as embeddings_mod
from app.memory.extractor import extract_rule_based_candidates
from app.agent.planner import AgentPlanInvalidException, validate_and_normalize_plan
from app.providers.http_providers import AnthropicProvider, GeminiProvider, OpenAIProvider
import app.providers.http_providers as http_providers
import asyncio
import io
import zipfile
from app.core.errors import MalwareDetectedException, MalwareScannerUnavailableException
from app.ingestion.malware import MalwareScanner
import logging

client = TestClient(app)
INTERNAL_HEADERS = {
    "X-Internal-Service-Token": settings.INTERNAL_SERVICE_SECRET,
    "X-User-Id": "usr_test_owner",
    "X-Request-Id": "req-test-123"
}


def test_health_check():
    response = client.get("/v1/health/")
    assert response.status_code == 200
    data = response.json()
    assert data["status"] == "healthy"
    assert "version" not in data, "Minimal liveness check must not leak deployment metadata"
    assert response.headers.get("x-request-id")


def test_internal_auth_required():
    payload = {
        "model": "claude-3-7-sonnet",
        "messages": [{"role": "user", "content": "Hello"}]
    }
    no_secret = client.post("/v1/chat/stream", json=payload)
    assert no_secret.status_code == 401
    assert no_secret.json()["errorCode"] == "UNAUTHORIZED_INTERNAL_CALLER"

    bad_secret = client.post(
        "/v1/chat/stream",
        json=payload,
        headers={"X-Internal-Service-Token": "wrong-secret", "X-User-Id": "usr_1"}
    )
    assert bad_secret.status_code == 401

    no_user = client.post(
        "/v1/chat/stream",
        json=payload,
        headers={"X-Internal-Service-Token": settings.INTERNAL_SERVICE_SECRET}
    )
    assert no_user.status_code == 401


def test_chat_stream_authorized_and_labeled():
    import json

    payload = {
        "model": "claude-3-7-sonnet",
        "messages": [
            {"role": "user", "content": "Initialize F.R.I.D.A.Y. systems"}
        ],
        "temperature": 0.5,
        "max_tokens": 1024
    }
    response = client.post("/v1/chat/stream", json=payload, headers=INTERNAL_HEADERS)
    assert response.status_code == 200
    assert response.headers.get("x-request-id") == "req-test-123"
    assert "text/event-stream" in response.headers["content-type"]

    events = []
    full_text = ""
    for line in response.text.splitlines():
        if line.startswith("data: "):
            frame = json.loads(line[6:])
            events.append(frame)
            if frame.get("event") == "chunk":
                full_text += frame.get("text", "")

    assert any(e.get("event") == "thinking" for e in events)
    assert any(e.get("event") == "done" for e in events)
    assert all(e.get("metadata", {}).get("is_mock") is True for e in events if e.get("event") != "error")
    assert "Simulated Response" in full_text


def test_document_parse_and_validation():
    sample_text = b"FRIDAY Architecture: Dual React UI, Express Backend, Python AI."
    response = client.post(
        "/v1/documents/parse",
        headers=INTERNAL_HEADERS,
        files={"file": ("architecture.txt", sample_text, "text/plain")}
    )
    assert response.status_code == 200
    data = response.json()
    assert data["status"] == "success"
    assert data["ownerUserId"] == "usr_test_owner"
    assert data["data"]["chunk_count"] == 1

    # Binary NUL-byte rejection
    binary_res = client.post(
        "/v1/documents/parse",
        headers=INTERNAL_HEADERS,
        files={"file": ("evil.txt", b"abc\x00def", "text/plain")}
    )
    assert binary_res.status_code == 400
    assert binary_res.json()["errorCode"] == "UNSUPPORTED_DOCUMENT_FORMAT"

    # Malformed JSON rejection
    bad_json_res = client.post(
        "/v1/documents/parse",
        headers=INTERNAL_HEADERS,
        files={"file": ("broken.json", b"{not-valid-json", "application/json")}
    )
    assert bad_json_res.status_code == 400

    # Unsupported MIME rejection
    bad_mime_res = client.post(
        "/v1/documents/parse",
        headers=INTERNAL_HEADERS,
        files={"file": ("payload.exe", b"MZ", "application/octet-stream")}
    )
    assert bad_mime_res.status_code == 400

    bad_pdf = client.post(
        "/v1/documents/parse", headers=INTERNAL_HEADERS,
        files={"file": ("fake.pdf", b"not a PDF", "application/pdf")}
    )
    assert bad_pdf.status_code == 400


def test_docx_text_extraction_and_zip_safety():
    payload = io.BytesIO()
    with zipfile.ZipFile(payload, "w") as archive:
        archive.writestr("word/document.xml", """
            <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
              <w:body><w:p><w:r><w:t>Safe document text</w:t></w:r></w:p></w:body>
            </w:document>
        """)
    parsed = document_parser.parse_content(
        "guide.docx", payload.getvalue(),
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    )
    assert parsed["chunks"][0]["text"] == "Safe document text"
    unsafe = io.BytesIO()
    with zipfile.ZipFile(unsafe, "w") as archive:
        archive.writestr("../outside.txt", "not extracted")
        archive.writestr("word/document.xml", "<w:document />")
    try:
        document_parser.parse_content(
            "bad.docx", unsafe.getvalue(),
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        )
        raise AssertionError("Unsafe archive path should be rejected")
    except Exception as exc:
        assert getattr(exc, "error_code", None) == "UNSUPPORTED_DOCUMENT_FORMAT"


def test_pdf_and_xlsx_document_extraction():
    content_stream = b"BT /F1 12 Tf 72 720 Td (Phase three PDF text) Tj ET"
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
        b"<< /Length " + str(len(content_stream)).encode() + b" >>\nstream\n" + content_stream + b"\nendstream",
    ]
    pdf = bytearray(b"%PDF-1.4\n")
    offsets = [0]
    for index, obj in enumerate(objects, start=1):
        offsets.append(len(pdf))
        pdf += f"{index} 0 obj\n".encode() + obj + b"\nendobj\n"
    xref_offset = len(pdf)
    pdf += f"xref\n0 {len(objects) + 1}\n".encode() + b"0000000000 65535 f \n"
    for offset in offsets[1:]:
        pdf += f"{offset:010d} 00000 n \n".encode()
    pdf += f"trailer\n<< /Size {len(objects) + 1} /Root 1 0 R >>\nstartxref\n{xref_offset}\n%%EOF\n".encode()
    parsed_pdf = document_parser.parse_content("brief.pdf", bytes(pdf), "application/pdf")
    assert "Phase three PDF text" in parsed_pdf["chunks"][0]["text"]

    from openpyxl import Workbook
    workbook = Workbook()
    sheet = workbook.active
    sheet.title = "Budget"
    sheet.append(["Category", "Amount"])
    sheet.append(["Hosting", 120])
    xlsx = io.BytesIO()
    workbook.save(xlsx)
    workbook.close()
    parsed_xlsx = document_parser.parse_content(
        "budget.xlsx", xlsx.getvalue(),
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    )
    extracted = parsed_xlsx["chunks"][0]["text"]
    assert "[Worksheet: Budget]" in extracted and "Hosting\t120" in extracted


def test_context_window_compaction():
    messages = [
        {"role": "developer", "content": "Follow strict coding standards."},
        *[
            {"role": "user" if i % 2 == 0 else "tool", "content": f"Message turn {i} with extensive context details."}
            for i in range(50)
        ]
    ]
    compacted = context_manager.prune_and_assemble(messages, system_prompt="System", max_budget=200)
    assert compacted[0]["role"] == "developer", "System/developer messages must be preserved"
    assert len(compacted) < 51
    assert len(compacted) > 1


def test_rag_user_and_workspace_isolation():
    chunks = [
        {"id": "1", "user_id": "usr_a", "workspace_id": "ws_1", "source": "secret.md", "chunk_index": 0, "text": "quantum architecture token"},
        {"id": "2", "user_id": "usr_b", "workspace_id": "ws_1", "source": "other.md", "chunk_index": 0, "text": "quantum architecture token"},
        {"id": "3", "user_id": "usr_a", "workspace_id": "ws_2", "source": "ws2.md", "chunk_index": 0, "text": "quantum architecture token"},
    ]
    results = retriever.retrieve("quantum architecture", chunks, user_id="usr_a", workspace_id="ws_1")
    assert len(results) == 1
    assert results[0]["id"] == "1"
    assert results[0]["prompt_injection_guarded"] is True
    assert '"document_text"' in results[0]["guarded_context"]
    assert retriever.retrieve("quantum", chunks, user_id="") == []


def test_hybrid_rag_bm25_and_vector_embeddings():
    chunks = [
        {
            "id": "c1",
            "user_id": "usr_dev",
            "source": "auth.md",
            "text": "Authentication uses Argon2id and SHA-256 hashed refresh tokens.",
            "embedding": [0.9, 0.1, 0.0]
        },
        {
            "id": "c2",
            "user_id": "usr_dev",
            "source": "styling.md",
            "text": "Nebula theme uses cyan and violet energy glow effects.",
            "embedding": [0.0, 0.1, 0.9]
        }
    ]
    lexical_res = retriever.retrieve(
        "argon2id refresh tokens",
        chunks,
        user_id="usr_dev",
        top_k=2
    )
    assert len(lexical_res) == 1
    assert lexical_res[0]["id"] == "c1"
    assert lexical_res[0]["bm25_score"] > 0
    assert lexical_res[0]["retrieval_mode"] == "bm25_fallback"

    vector_res = retriever.retrieve(
        "login credentials",
        chunks,
        user_id="usr_dev",
        top_k=2,
        query_embedding=[0.9, 0.1, 0.0]
    )
    assert len(vector_res) >= 1
    assert vector_res[0]["id"] == "c1"
    assert vector_res[0]["semantic_score"] > 0.8
    assert vector_res[0]["retrieval_mode"] == "hybrid_dense_bm25"


def test_log_redaction():
    log_filter = RedactingContextFilter()
    record = logging.LogRecord(
        name="friday_ai",
        level=logging.INFO,
        pathname=__file__,
        lineno=1,
        msg="Bearer secretJwtToken123 sk-testsecretkey9999",
        args=(),
        exc_info=None
    )
    log_filter.filter(record)
    assert "secretJwtToken123" not in record.msg
    assert "sk-testsecretkey9999" not in record.msg
    assert "[REDACTED]" in record.msg


def test_document_parser_rejects_mime_mismatch_and_sanitizes_filename():
    from app.core.errors import UnsupportedDocumentFormatException
    parsed = document_parser.parse_content("C:\\temp\\guide.md", b"first paragraph\n\nsecond paragraph", "text/markdown")
    assert parsed["filename"] == "guide.md"
    assert parsed["chunk_count"] == 1
    try:
        document_parser.parse_content("guide.json", b"{}", "text/plain")
        raise AssertionError("MIME mismatch should fail")
    except UnsupportedDocumentFormatException:
        pass


def test_provider_router_never_falls_back_to_mock():
    previous = (settings.FRIDAY_AI_PROVIDER, settings.OPENAI_API_KEY)
    try:
        settings.FRIDAY_AI_PROVIDER = "auto"
        settings.OPENAI_API_KEY = None
        try:
            model_router.resolve_provider("gpt-4o")
            raise AssertionError("Unconfigured real provider should fail closed")
        except ProviderConfigurationException:
            pass
        try:
            model_router.resolve_provider("invented-model")
            raise AssertionError("Unknown model should be rejected")
        except FridayAIException as exc:
            assert exc.error_code == "MODEL_NOT_AVAILABLE"
    finally:
        settings.FRIDAY_AI_PROVIDER, settings.OPENAI_API_KEY = previous


def test_openai_provider_normalizes_sse_without_network():
    class FakeResponse:
        status_code = 200
        async def aiter_lines(self):
            yield 'data: {"choices":[{"delta":{"content":"Hello"}}]}'
            yield 'data: {"choices":[{"delta":{"content":" world"}}]}'
            yield 'data: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":5,"total_tokens":17}}'
            yield 'data: [DONE]'
        async def aclose(self):
            return None

    class FakeClient:
        request = None
        def __init__(self, **kwargs):
            pass
        def build_request(self, method, url, headers, json):
            self.request = {"method": method, "url": url, "headers": headers, "json": json}
            FakeClient.request = self.request
            return self.request
        async def send(self, request, stream=True):
            return FakeResponse()
        async def aclose(self):
            return None

    original_client = http_providers.httpx.AsyncClient
    original_key = settings.OPENAI_API_KEY
    http_providers.httpx.AsyncClient = FakeClient
    settings.OPENAI_API_KEY = "unit-test-key"
    try:
        async def collect():
            provider = OpenAIProvider("gpt-4o")
            return [event async for event in provider.generate_stream([{"role": "user", "content": "Hi"}])]
        chunks = asyncio.run(collect())
        assert [chunk.text for chunk in chunks if chunk.event == "chunk"] == ["Hello", " world"]
        assert chunks[-1].event == "done"
        assert chunks[-1].metadata["prompt_tokens"] == 12
        assert chunks[-1].metadata["completion_tokens"] == 5
        assert chunks[-1].metadata["total_tokens"] == 17
        assert FakeClient.request["headers"]["Authorization"] == "Bearer unit-test-key"
        assert FakeClient.request["json"]["stream"] is True
        assert FakeClient.request["json"]["stream_options"] == {"include_usage": True}
    finally:
        http_providers.httpx.AsyncClient = original_client
        settings.OPENAI_API_KEY = original_key


def test_anthropic_and_gemini_provider_stream_normalization():
    class FakeResponse:
        status_code = 200
        def __init__(self, lines=None):
            self.lines = lines or []
        async def aiter_lines(self):
            for line in self.lines:
                yield line
        async def aclose(self):
            return None

    class FakeClient:
        last_request = None
        def __init__(self, **kwargs):
            pass
        async def __aenter__(self):
            return self
        async def __aexit__(self, exc_type, exc_val, exc_tb):
            return None
        def build_request(self, method, url, headers, json):
            FakeClient.last_request = {"method": method, "url": url, "headers": headers, "json": json}
            return FakeClient.last_request
        async def send(self, request, stream=True):
            if "anthropic.com" in request["url"]:
                return FakeResponse([
                    'data: {"type":"message_start","message":{"usage":{"input_tokens":14}}}',
                    'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Claude"}}',
                    'data: {"type":"message_delta","usage":{"output_tokens":6}}',
                ])
            return FakeResponse([
                'data: {"candidates":[{"content":{"parts":[{"text":"Gemini"}]}}],"usageMetadata":{"promptTokenCount":9,"candidatesTokenCount":4,"totalTokenCount":13}}'
            ])
        async def aclose(self):
            return None

    original_client = http_providers.httpx.AsyncClient
    original_keys = (settings.ANTHROPIC_API_KEY, settings.GEMINI_API_KEY)
    http_providers.httpx.AsyncClient = FakeClient
    settings.ANTHROPIC_API_KEY = "anthropic-test-key"
    settings.GEMINI_API_KEY = "gemini-test-key"
    try:
        async def collect(provider):
            return [chunk async for chunk in provider.generate_stream([{"role": "user", "content": "Hello"}], system_prompt="Be safe")]
        anthropic = asyncio.run(collect(AnthropicProvider(settings.ANTHROPIC_MODEL)))
        assert [item.text for item in anthropic if item.event == "chunk"] == ["Claude"]
        assert anthropic[-1].metadata["total_tokens"] == 20
        assert FakeClient.last_request["headers"]["x-api-key"] == "anthropic-test-key"
        assert FakeClient.last_request["json"]["system"] == "Be safe"
        gemini = asyncio.run(collect(GeminiProvider(settings.GEMINI_MODEL)))
        assert [item.text for item in gemini if item.event == "chunk"] == ["Gemini"]
        assert gemini[-1].metadata["total_tokens"] == 13
        assert ":streamGenerateContent?alt=sse" in FakeClient.last_request["url"]
        assert FakeClient.last_request["headers"]["x-goog-api-key"] == "gemini-test-key"
        assert FakeClient.last_request["json"]["systemInstruction"]["parts"][0]["text"] == "Be safe"
    finally:
        http_providers.httpx.AsyncClient = original_client
        settings.ANTHROPIC_API_KEY, settings.GEMINI_API_KEY = original_keys


def test_provider_error_classification_and_timeouts():
    class FakeErrResponse:
        def __init__(self, status_code, body=b'{"error":{"message":"invalid key"}}'):
            self.status_code = status_code
            self._body = body
        async def aread(self):
            return self._body
        async def aclose(self):
            return None

    class FakeErrClient:
        mode = "http"
        status_code = 401
        body = b"{}"
        def __init__(self, **kwargs):
            pass
        def build_request(self, method, url, headers, json):
            return {"url": url}
        async def send(self, request, stream=True):
            if FakeErrClient.mode == "timeout":
                raise http_providers.httpx.ReadTimeout("timeout")
            if FakeErrClient.mode == "connect":
                raise http_providers.httpx.ConnectError("unreachable")
            return FakeErrResponse(FakeErrClient.status_code, FakeErrClient.body)
        async def aclose(self):
            return None

    original_client = http_providers.httpx.AsyncClient
    original_key = settings.OPENAI_API_KEY
    http_providers.httpx.AsyncClient = FakeErrClient
    settings.OPENAI_API_KEY = "sk-test-invalid"
    try:
        async def run_openai():
            p = OpenAIProvider("gpt-4o")
            return [c async for c in p.generate_stream([{"role": "user", "content": "Hi"}])]

        for code, exc_cls in [
            (401, ProviderAuthenticationException),
            (429, ProviderRateLimitException),
            (404, ProviderModelException),
            (503, ProviderUnavailableException),
        ]:
            FakeErrClient.mode = "http"
            FakeErrClient.status_code = code
            try:
                asyncio.run(run_openai())
                raise AssertionError(f"Expected {exc_cls.__name__} for HTTP {code}")
            except exc_cls:
                pass

        FakeErrClient.mode = "timeout"
        try:
            asyncio.run(run_openai())
            raise AssertionError("Expected ProviderTimeoutException")
        except ProviderTimeoutException:
            pass

        FakeErrClient.mode = "connect"
        try:
            asyncio.run(run_openai())
            raise AssertionError("Expected ProviderUnavailableException")
        except ProviderUnavailableException:
            pass
    finally:
        http_providers.httpx.AsyncClient = original_client
        settings.OPENAI_API_KEY = original_key


def test_legacy_alias_remap_and_vault_override_in_mock_mode():
    prev = (
        settings.FRIDAY_AI_PROVIDER,
        settings.ANTHROPIC_API_KEY,
        settings.ANTHROPIC_MODEL,
        settings.GEMINI_API_KEY,
        settings.GEMINI_MODEL,
    )
    try:
        settings.FRIDAY_AI_PROVIDER = "auto"
        settings.ANTHROPIC_API_KEY = "sk-ant-test-key"
        settings.ANTHROPIC_MODEL = "claude-sonnet-4-6"
        settings.GEMINI_API_KEY = "AIza-test-gemini-key"
        settings.GEMINI_MODEL = "gemini-3.8-flash"
        provider = model_router.resolve_provider("claude-3-7-sonnet")
        assert provider.model_id == "claude-sonnet-4-6"
        assert provider.is_mock is False

        gemini_legacy = model_router.resolve_provider("gemini-2.5-flash")
        assert gemini_legacy.model_id == "gemini-3.8-flash"
        assert gemini_legacy.is_mock is False

        gemini_pro_legacy = model_router.resolve_provider("gemini-2.5-pro")
        assert gemini_pro_legacy.model_id == "gemini-3.8-flash"

        gemini_ids = [m["id"] for m in model_router.available_models() if m["provider"] == "gemini"]
        assert "gemini-3.8-flash" in gemini_ids
        assert "gemini-3.5-flash" in gemini_ids
        assert "gemini-3.5-flash-lite" in gemini_ids
        assert "gemini-2.5-flash" not in gemini_ids
        assert "gemini-2.5-pro" not in gemini_ids

        settings.FRIDAY_AI_PROVIDER = "mock"
        settings.ANTHROPIC_API_KEY = None
        vault_provider = model_router.resolve_provider("claude-3-7-sonnet", api_key="sk-ant-vault-override")
        assert vault_provider.model_id == "claude-sonnet-4-6"
        assert vault_provider.is_mock is False
    finally:
        (
            settings.FRIDAY_AI_PROVIDER,
            settings.ANTHROPIC_API_KEY,
            settings.ANTHROPIC_MODEL,
            settings.GEMINI_API_KEY,
            settings.GEMINI_MODEL,
        ) = prev


def test_clamav_scanner_protocol_and_fail_closed():
    original_mode = settings.MALWARE_SCAN_MODE
    original_open = asyncio.open_connection
    class FakeReader:
        def __init__(self, response): self.response = response
        async def readuntil(self, marker): return self.response
    class FakeWriter:
        def __init__(self): self.data = bytearray()
        def write(self, data): self.data.extend(data)
        async def drain(self): return None
        def close(self): return None
        async def wait_closed(self): return None
    async def healthy_open(*args):
        writer = FakeWriter()
        return FakeReader(b"stream: OK\0"), writer
    try:
        settings.MALWARE_SCAN_MODE = "clamd"
        asyncio.open_connection = healthy_open
        assert asyncio.run(MalwareScanner().scan(b"clean sample")) == "clamav-clean"
        async def infected_open(*args):
            return FakeReader(b"stream: Eicar-Test-Signature FOUND\0"), FakeWriter()
        asyncio.open_connection = infected_open
        try:
            asyncio.run(MalwareScanner().scan(b"test signature"))
            raise AssertionError("Detected malware should be rejected")
        except MalwareDetectedException:
            pass
        async def unavailable_open(*args):
            raise OSError("clamd unavailable")
        asyncio.open_connection = unavailable_open
        try:
            asyncio.run(MalwareScanner().scan(b"clean sample"))
            raise AssertionError("Scanner failure must fail closed")
        except MalwareScannerUnavailableException:
            pass
    finally:
        settings.MALWARE_SCAN_MODE = original_mode
        asyncio.open_connection = original_open


def test_chat_stream_injects_scoped_retrieval_and_user_memory():
    captured = {}

    class TestProvider:
        model_id = "test-provider-model"
        is_mock = False
        def count_tokens(self, text):
            return max(1, len(text) // 4)
        async def generate_stream(self, messages, system_prompt="", temperature=0.7, max_tokens=4096, *args, **kwargs):
            captured["messages"] = messages
            captured["system_prompt"] = system_prompt
            yield NormalizedChunk(event="chunk", text="It is in your document.")
            yield NormalizedChunk(event="done")

    original_resolver = model_router.resolve_provider
    model_router.resolve_provider = lambda model, *args, **kwargs: TestProvider()
    try:
        response = client.post(
            "/v1/chat/stream",
            headers=INTERNAL_HEADERS,
            json={
                "model": "test-provider-model",
                "messages": [{"role": "user", "content": "Where is the authentication token described?"}],
                "knowledge_chunks": [{
                    "id": "chunk-a", "source": "Personal/security.md", "title": "security.md",
                    "text": "The authentication token must be stored securely.",
                    "chunk_index": 0, "knowledge_base_id": "kb-a"
                }],
                "memories": [{"id": "memory-a", "category": "user_preference", "content": "Prefers concise answers."}]
            }
        )
        assert response.status_code == 200
        assert "event: citations" in response.text
        assert "Personal/security.md" in response.text
        assert "The authentication token must be stored securely" in captured["messages"][-1]["content"]
        assert "Prefers concise answers" in captured["system_prompt"]
    finally:
        model_router.resolve_provider = original_resolver


def test_forwarded_user_provider_key_supported():
    captured_key = {}
    class CustomKeyProvider:
        model_id = "test-custom-key-model"
        is_mock = False
        def count_tokens(self, text):
            return max(1, len(text) // 4)
        async def generate_stream(self, messages, system_prompt="", temperature=0.7, max_tokens=4096, api_key=None):
            captured_key["api_key"] = api_key
            yield NormalizedChunk(event="chunk", text="Using user-scoped key.")
            yield NormalizedChunk(event="done")

    original_resolver = model_router.resolve_provider
    model_router.resolve_provider = lambda model: CustomKeyProvider()
    try:
        headers = {**INTERNAL_HEADERS, "X-Provider-Api-Key": "sk-user-vault-secret-key-9999"}
        response = client.post(
            "/v1/chat/stream",
            headers=headers,
            json={
                "model": "test-custom-key-model",
                "messages": [{"role": "user", "content": "Test custom key"}]
            }
        )
        assert response.status_code == 200
        assert captured_key.get("api_key") == "sk-user-vault-secret-key-9999"
        assert "Using user-scoped key" in response.text
    finally:
        model_router.resolve_provider = original_resolver


def test_embedding_provider_abstraction_and_chat_model_guard():
    # Reject chat-generation providers & models cleanly
    for bad_target in [("anthropic", None), ("openai", "gpt-4o"), ("gemini", "gemini-3.8-flash")]:
        try:
            embedding_router._candidate_chain(provider=bad_target[0], model=bad_target[1], api_keys={"openai": "sk-test", "gemini": "AIza-test"})
            raise AssertionError(f"Expected embedding rejection for {bad_target}")
        except ProviderEmbeddingUnsupportedException:
            pass

    class FakeResp:
        def __init__(self, status_code, body):
            self.status_code = status_code
            self._body = body
            self.text = str(body)
        def json(self):
            return self._body

    class FakeAsyncClient:
        def __init__(self, *args, **kwargs):
            pass
        async def __aenter__(self):
            return self
        async def __aexit__(self, exc_type, exc, tb):
            return False
        async def post(self, url, headers=None, json=None):
            if "generativelanguage.googleapis.com" in url:
                assert headers["x-goog-api-key"] == "AIza-fake-gemini-key"
                return FakeResp(200, {"embeddings": [{"values": [3.0, 4.0]} for _ in json["requests"]]})
            if "api.openai.com" in url:
                assert headers["Authorization"] == "Bearer sk-fake-openai-key"
                return FakeResp(200, {"data": [{"index": idx, "embedding": [0.0, 1.0]} for idx, _ in enumerate(json["input"])]})
            raise AssertionError(f"Unexpected URL {url}")

    orig_client = embeddings_mod.httpx.AsyncClient
    prev_state = (settings.FRIDAY_AI_PROVIDER, settings.EMBEDDING_PROVIDER, settings.GEMINI_API_KEY, settings.OPENAI_API_KEY)
    embeddings_mod.httpx.AsyncClient = FakeAsyncClient
    try:
        settings.FRIDAY_AI_PROVIDER = "auto"
        settings.EMBEDDING_PROVIDER = "auto"
        settings.GEMINI_API_KEY = "AIza-fake-gemini-key"
        settings.OPENAI_API_KEY = "sk-fake-openai-key"

        res = client.post("/v1/embeddings", headers=INTERNAL_HEADERS, json={"texts": ["hello world"], "task_type": "RETRIEVAL_DOCUMENT"})
        assert res.status_code == 200
        body = res.json()["data"]
        assert body["provider"] == "gemini"
        assert body["model"] == settings.GEMINI_EMBEDDING_MODEL
        assert body["dimensions"] == 2
        assert abs(body["embeddings"][0][0] - 0.6) < 1e-6

        res_openai = client.post(
            "/v1/embeddings",
            headers=INTERNAL_HEADERS,
            json={"texts": ["hello"], "provider": "openai", "model": "text-embedding-3-small"},
        )
        assert res_openai.status_code == 200
        assert res_openai.json()["data"]["provider"] == "openai"
        assert res_openai.json()["data"]["model"] == "text-embedding-3-small"
    finally:
        embeddings_mod.httpx.AsyncClient = orig_client
        settings.FRIDAY_AI_PROVIDER, settings.EMBEDDING_PROVIDER, settings.GEMINI_API_KEY, settings.OPENAI_API_KEY = prev_state


def test_multipage_pdf_chunking_and_rag_reranking_groundedness():
    from pypdf import PdfWriter

    # Build real 2-page PDF and verify page provenance on chunks
    content1 = b"BT /F1 12 Tf 72 720 Td (Page one covers billing architecture.) Tj ET"
    content2 = b"BT /F1 12 Tf 72 720 Td (Page two defines the 90 day retention policy.) Tj ET"
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 7 0 R >>",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
        b"<< /Length " + str(len(content1)).encode() + b" >>\nstream\n" + content1 + b"\nendstream",
        b"<< /Length " + str(len(content2)).encode() + b" >>\nstream\n" + content2 + b"\nendstream",
    ]
    pdf = bytearray(b"%PDF-1.4\n")
    offsets = [0]
    for index, obj in enumerate(objects, start=1):
        offsets.append(len(pdf))
        pdf += f"{index} 0 obj\n".encode() + obj + b"\nendobj\n"
    xref_offset = len(pdf)
    pdf += f"xref\n0 {len(objects) + 1}\n".encode() + b"0000000000 65535 f \n"
    for offset in offsets[1:]:
        pdf += f"{offset:010d} 00000 n \n".encode()
    pdf += f"trailer\n<< /Size {len(objects) + 1} /Root 1 0 R >>\nstartxref\n{xref_offset}\n%%EOF\n".encode()

    parsed = document_parser.parse_content("policy.pdf", bytes(pdf), "application/pdf")
    assert parsed["page_count"] == 2
    assert len(parsed["content_sha256"]) == 64
    assert parsed["chunks"][0]["page_number"] == 1
    assert parsed["chunks"][1]["page_number"] == 2

    # Metadata filter + exact-phrase rerank + grounded no-evidence notice
    chunks = [
        {
            "id": "p1", "user_id": "usr_test_owner", "knowledge_base_id": "kb1",
            "source": "Legal/policy.pdf", "title": "policy.pdf", "page_number": 1,
            "section_label": "Billing", "chunk_index": 0,
            "text": "Overview of invoices and accounts.", "embedding": [0.2, 0.8]
        },
        {
            "id": "p2", "user_id": "usr_test_owner", "knowledge_base_id": "kb1",
            "source": "Legal/policy.pdf", "title": "policy.pdf", "page_number": 2,
            "section_label": "Retention", "chunk_index": 1,
            "text": "The 90 day retention policy applies to archived audit logs.", "embedding": [0.98, 0.02]
        },
    ]
    hits = retriever.retrieve(
        "90 day retention policy",
        chunks,
        user_id="usr_test_owner",
        query_embedding=[1.0, 0.0],
        min_relevance=0.2,
        filters={"knowledge_base_ids": ["kb1"], "page_number": 2},
    )
    assert len(hits) == 1
    assert hits[0]["id"] == "p2"
    assert hits[0]["page_number"] == 2
    assert hits[0]["retrieval_mode"] == "hybrid_dense_bm25"

    # Grounded no-evidence prompt instruction check when KB contains unrelated chunks
    captured = {}
    class CaptureProvider:
        model_id = "test-rag-model"
        is_mock = False
        def count_tokens(self, text): return max(1, len(text) // 4)
        async def generate_stream(self, messages, system_prompt="", temperature=0.7, max_tokens=4096, api_key=None):
            captured["system_prompt"] = system_prompt
            yield NormalizedChunk(event="chunk", text="No relevant document evidence was found.")
            yield NormalizedChunk(event="done")

    orig_resolve = model_router.resolve_provider
    model_router.resolve_provider = lambda model, api_key=None: CaptureProvider()
    try:
        res = client.post(
            "/v1/chat/stream",
            headers=INTERNAL_HEADERS,
            json={
                "model": "test-rag-model",
                "messages": [{"role": "user", "content": "What is our quantum orbital fuel mix?"}],
                "has_knowledge_base": True,
                "knowledge_chunks": chunks,
                "query_embedding": [0.0, 0.0],
                "rag_min_relevance": 0.9,
            },
        )
        assert res.status_code == 200
        assert "no passages met the relevance threshold" in captured["system_prompt"]
        assert "do not fabricate document references" in captured["system_prompt"]
    finally:
        model_router.resolve_provider = orig_resolve


def test_memory_extraction_noise_filtering_and_classification():
    assert extract_rule_based_candidates("Hi!") == []
    assert extract_rule_based_candidates("Just for now, format this output as YAML.") == []

    extracted = extract_rule_based_candidates(
        "I prefer concise bulleted answers. We are working on Friday V1 MySQL migration. Usually I deploy on weekends."
    )
    types = {item["memory_type"] for item in extracted}
    assert "USER_PREFERENCE" in types
    assert "ONGOING_PROJECT" in types
    assert "INFERRED_INFO" in types
    inferred = [item for item in extracted if item["memory_type"] == "INFERRED_INFO"][0]
    assert inferred["requires_approval"] is True


def test_agent_plan_validation_dag_and_risk_override():
    catalog = [
        {"id": "gmail_search_messages", "riskTier": "READ_ONLY"},
        {"id": "gmail_send_message", "riskTier": "SENSITIVE"},
        {"id": "report_format", "riskTier": "READ_ONLY"},
    ]

    # Model tries to downgrade sensitive tool to READ_ONLY -> backend enforces authoritative tier
    normalized = validate_and_normalize_plan(
        {
            "goal_summary": "Search emails then send update",
            "needs_clarification": False,
            "steps": [
                {
                    "step_key": "step_send",
                    "title": "Send follow up email",
                    "step_type": "TOOL",
                    "tool_id": "gmail_send_message",
                    "params": {"to": "a@example.com", "subject": "Hi", "body": "Body"},
                    "depends_on": ["step_search"],
                    "risk_tier": "READ_ONLY",
                    "requires_approval": False,
                    "retryable": True,
                },
                {
                    "step_key": "step_search",
                    "title": "Search inbox",
                    "step_type": "TOOL",
                    "tool_id": "gmail_search_messages",
                    "params": {"query": "roadmap"},
                    "depends_on": [],
                },
            ],
        },
        catalog,
    )
    assert [s.step_key for s in normalized.steps] == ["step_search", "step_send"]
    send_step = normalized.steps[1]
    assert send_step.risk_tier == "SENSITIVE"
    assert send_step.requires_approval is True
    assert send_step.retryable is False

    # Reject unknown tool
    try:
        validate_and_normalize_plan(
            {
                "goal_summary": "Run shell",
                "steps": [
                    {
                        "step_key": "bad_step",
                        "title": "Execute shell",
                        "step_type": "TOOL",
                        "tool_id": "arbitrary_shell_exec",
                        "params": {},
                    }
                ],
            },
            catalog,
        )
        assert False, "Unregistered tool should raise AgentPlanInvalidException"
    except AgentPlanInvalidException as exc:
        assert exc.error_code == "AGENT_PLAN_INVALID"

    # Reject cyclic dependency
    try:
        validate_and_normalize_plan(
            {
                "goal_summary": "Cycle check",
                "steps": [
                    {
                        "step_key": "step_a",
                        "title": "Step A",
                        "step_type": "TOOL",
                        "tool_id": "gmail_search_messages",
                        "params": {"query": "x"},
                        "depends_on": ["step_b"],
                    },
                    {
                        "step_key": "step_b",
                        "title": "Step B",
                        "step_type": "TOOL",
                        "tool_id": "report_format",
                        "params": {"title": "T", "summary": "S"},
                        "depends_on": ["step_a"],
                    },
                ],
            },
            catalog,
        )
        assert False, "Cyclic dependency should raise AgentPlanInvalidException"
    except AgentPlanInvalidException as exc:
        assert "Cyclic" in exc.message


def test_agent_plan_and_synthesize_endpoints_and_clarification():
    catalog = [
        {"id": "gmail_search_messages", "riskTier": "READ_ONLY"},
        {"id": "gmail_send_message", "riskTier": "SENSITIVE"},
        {"id": "rag_search", "riskTier": "READ_ONLY"},
        {"id": "report_format", "riskTier": "READ_ONLY"},
    ]

    # Missing recipient triggers clarification
    clarify_res = client.post(
        "/v1/agent/plan",
        json={
            "objective": "Send email with the latest launch checklist",
            "tool_catalog": catalog,
        },
        headers=INTERNAL_HEADERS,
    )
    assert clarify_res.status_code == 200
    clarify_data = clarify_res.json()["data"]["plan"]
    assert clarify_data["needs_clarification"] is True
    assert len(clarify_data["clarification_questions"]) >= 1

    # Clarified objective produces ordered multi-step plan
    plan_res = client.post(
        "/v1/agent/plan",
        json={
            "objective": "Search Gmail for invoices and prepare a summary",
            "tool_catalog": catalog,
        },
        headers=INTERNAL_HEADERS,
    )
    assert plan_res.status_code == 200
    plan_data = plan_res.json()["data"]["plan"]
    assert plan_data["needs_clarification"] is False
    assert [s["tool_id"] for s in plan_data["steps"]] == ["gmail_search_messages", "report_format"]
    assert plan_data["steps"][1]["depends_on"] == [plan_data["steps"][0]["step_key"]]

    # Grounded synthesis endpoint
    synth_res = client.post(
        "/v1/agent/synthesize",
        json={
            "objective": "Summarize invoice status",
            "goal_summary": "Check Gmail and produce report",
            "step_outputs": [
                {"step_key": "search_emails", "tool_id": "gmail_search_messages", "status": "COMPLETED", "output": {"count": 2}}
            ],
        },
        headers=INTERNAL_HEADERS,
    )
    assert synth_res.status_code == 200
    synth_data = synth_res.json()["data"]
    assert "summary" in synth_data
    assert synth_data["is_mock"] is True


def test_agent_plan_provider_failure_surfaces_error():
    prev_provider = settings.FRIDAY_AI_PROVIDER
    try:
        settings.FRIDAY_AI_PROVIDER = "gemini"
        res = client.post(
            "/v1/agent/plan",
            json={
                "objective": "Search uploaded documents for security policy",
                "tool_catalog": [{"id": "rag_search", "riskTier": "READ_ONLY"}],
            },
            headers=INTERNAL_HEADERS,
        )
        # Missing live Gemini credential must fail cleanly instead of returning silent mock plan
        assert res.status_code >= 400
    finally:
        settings.FRIDAY_AI_PROVIDER = prev_provider


if __name__ == "__main__":
    print("Running F.R.I.D.A.Y. AI Service Tests...")
    test_health_check()
    test_internal_auth_required()
    test_chat_stream_authorized_and_labeled()
    test_document_parse_and_validation()
    test_context_window_compaction()
    test_rag_user_and_workspace_isolation()
    test_hybrid_rag_bm25_and_vector_embeddings()
    test_log_redaction()
    test_document_parser_rejects_mime_mismatch_and_sanitizes_filename()
    test_docx_text_extraction_and_zip_safety()
    test_pdf_and_xlsx_document_extraction()
    test_provider_router_never_falls_back_to_mock()
    test_openai_provider_normalizes_sse_without_network()
    test_anthropic_and_gemini_provider_stream_normalization()
    test_provider_error_classification_and_timeouts()
    test_legacy_alias_remap_and_vault_override_in_mock_mode()
    test_clamav_scanner_protocol_and_fail_closed()
    test_chat_stream_injects_scoped_retrieval_and_user_memory()
    test_forwarded_user_provider_key_supported()
    test_embedding_provider_abstraction_and_chat_model_guard()
    test_multipage_pdf_chunking_and_rag_reranking_groundedness()
    test_memory_extraction_noise_filtering_and_classification()
    test_agent_plan_validation_dag_and_risk_override()
    test_agent_plan_and_synthesize_endpoints_and_clarification()
    test_agent_plan_provider_failure_surfaces_error()
    print("All 25 F.R.I.D.A.Y. AI Python tests passed successfully.")


