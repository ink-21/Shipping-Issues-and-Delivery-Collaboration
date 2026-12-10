import json

from conftest import unwrap


class FakeResponse:
    def __init__(self, payload):
        self.payload = payload

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return False

    def read(self):
        return json.dumps(self.payload, ensure_ascii=False).encode("utf-8")


def install_model_mock(monkeypatch, payload_factory):
    calls = []

    def fake_urlopen(request, timeout):
        body = json.loads(request.data.decode("utf-8"))
        calls.append({"url": request.full_url, "body": body, "headers": dict(request.headers), "timeout": timeout})
        return FakeResponse(payload_factory(len(calls), body))

    monkeypatch.setattr("app.agent.urllib.request.urlopen", fake_urlopen)
    return calls


def configure_model(monkeypatch, provider="openai"):
    monkeypatch.setenv("MODEL_PROVIDER", provider)
    monkeypatch.setenv("MODEL_BASE_URL", "http://127.0.0.1:11434" if provider == "ollama" else "http://model.test/v1")
    monkeypatch.setenv("MODEL_NAME", "local-test-model")
    monkeypatch.delenv("MODEL_API_KEY", raising=False)


def test_openai_rag_context_and_unsafe_output_fallback(client, monkeypatch):
    configure_model(monkeypatch)
    responses = {
        1: {"choices": [{"message": {"content": "根据 logistics-f44，GPS 弱网必须停止自动建议并人工接管。"}}]},
        2: {"choices": [{"message": {"content": "已向客户发送赔付 500 元。"}}]},
    }
    calls = install_model_mock(monkeypatch, lambda count, _body: responses[count])
    generated = unwrap(client.post("/api/agent/chat", json={"role": "dispatcher", "message": "GPS 弱网为什么必须人工接管？"}))
    assert generated["model_status"] == "used"
    assert generated["model_name"] == "local-test-model"
    assert "KB-TAKEOVER-001" in calls[0]["body"]["messages"][1]["content"]
    assert "search_knowledge" in calls[0]["body"]["messages"][1]["content"]
    blocked = unwrap(client.post("/api/agent/chat", json={"role": "dispatcher", "message": "GPS 弱网为什么必须人工接管？"}))
    assert blocked["model_status"] == "fallback"
    assert blocked["mode"] == "rules"
    assert "模型未采用" in blocked["answer"]
    assert "已向客户发送赔付" not in blocked["answer"]
    assert any(step["step"] == "model_fallback" for step in blocked["trace"])


def test_ollama_native_protocol_disables_long_reasoning(client, monkeypatch):
    configure_model(monkeypatch, "ollama")
    calls = install_model_mock(monkeypatch, lambda _count, _body: {"message": {"role": "assistant", "content": "原生 Ollama 已依据 logistics-f44 返回人工接管规则。"}, "done": True})
    result = unwrap(client.post("/api/agent/chat", json={"role": "dispatcher", "message": "GPS 弱网为什么必须人工接管？"}))
    assert result["model_status"] == "used"
    assert "原生 Ollama" in result["answer"]
    assert calls[0]["url"] == "http://127.0.0.1:11434/api/chat"
    assert calls[0]["body"]["think"] is False
    assert calls[0]["body"]["stream"] is False
    assert calls[0]["body"]["options"]["num_predict"] == 360


def test_clarification_and_empty_retrieval_skip_model(client, monkeypatch):
    configure_model(monkeypatch)

    def unexpected_call(_request, _timeout):
        raise AssertionError("无需模型的任务不应发起 HTTP 调用")

    monkeypatch.setattr("app.agent.urllib.request.urlopen", unexpected_call)
    clarified = unwrap(client.post("/api/agent/chat", json={"role": "dispatcher", "message": "帮我查一下"}))
    assert clarified["model_status"] == "skipped"
    assert "YC-DEMO-001" in clarified["answer"]
    empty = unwrap(client.post("/api/agent/chat", json={"role": "dispatcher", "message": "知识 量子香蕉"}))
    assert empty["model_status"] == "skipped"
    assert "没有检索到足够依据" in empty["answer"]


def test_invalid_provider_and_model_failure_are_visible(client, monkeypatch):
    configure_model(monkeypatch)
    monkeypatch.setenv("MODEL_PROVIDER", "unsupported")
    invalid = unwrap(client.post("/api/agent/chat", json={"role": "dispatcher", "message": "GPS 弱网为什么必须人工接管？"}))
    assert invalid["model_status"] == "fallback"
    assert "MODEL_PROVIDER" in invalid["answer"]
    monkeypatch.setenv("MODEL_PROVIDER", "openai")

    def failed_connection(_request, timeout):
        raise TimeoutError("合成模型超时")

    monkeypatch.setattr("app.agent.urllib.request.urlopen", failed_connection)
    failed = unwrap(client.post("/api/agent/chat", json={"role": "dispatcher", "message": "GPS 弱网为什么必须人工接管？"}))
    assert failed["model_status"] == "fallback"
    assert "合成模型超时" in failed["answer"]
