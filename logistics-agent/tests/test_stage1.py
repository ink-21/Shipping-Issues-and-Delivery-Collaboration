from conftest import unwrap


def test_health_static_and_error_contract(client):
    health = unwrap(client.get("/api/health"))
    assert health["status"] == "up"
    assert health["framework"] == "FastAPI"
    assert health["database"] == "SQLite"
    assert health["knowledge_documents"] == 8
    assert "harness" in health
    page = client.get("/")
    assert page.status_code == 200
    assert "远川物流" in page.text
    missing = unwrap(client.get("/api/not-exist"), 404)
    assert missing["code"] == "NOT_FOUND"


def test_bootstrap_roles_and_shipment_grants(client):
    dispatcher = unwrap(client.get("/api/bootstrap"))
    assert len(dispatcher["roles"]) == 6
    assert len(dispatcher["shipments"]) == 4
    assert len(dispatcher["agent_capabilities"]) == 6
    assert dispatcher["knowledge"]["documents"] == 8
    carrier = unwrap(client.get("/api/bootstrap", params={"role": "carrier"}))
    assert {item["id"] for item in carrier["shipments"]} == {"YC-DEMO-001", "YC-DEMO-004"}
    denied = unwrap(client.get("/api/bootstrap", params={"role": "unknown"}), 403)
    assert denied["code"] == "AUTH_DENIED"


def test_agent_list_and_shipment_evidence(client):
    listed = unwrap(client.post("/api/agent/chat", json={"role": "dispatcher", "message": "我有哪些运单"}))
    assert listed["intent"] == "list"
    assert listed["mode"] == "rules"
    assert listed["citations"][0]["id"] == "list_shipments"
    shipment = unwrap(client.get("/api/shipments/YC-DEMO-001"))
    assert shipment["read_only"] is False
    assert shipment["is_stale"] is False
    assert len(shipment["events"]) == 3
    assert {event["event_type"] for event in shipment["events"]} == {"PLAN", "LOCATION", "QUEUE"}


def test_knowledge_retrieval_and_rag_trace(client):
    query = "GPS 弱网为什么必须人工接管？"
    retrieved = unwrap(client.get("/api/knowledge/search", params={"q": query}))
    assert retrieved["matches"][0]["id"] == "KB-TAKEOVER-001"
    assert "logistics-f44" in retrieved["matches"][0]["evidence"]
    result = unwrap(client.post("/api/agent/chat", json={"role": "dispatcher", "message": query}))
    assert result["intent"] == "knowledge"
    assert "停止自动建议" in result["answer"]
    assert any(item["type"] == "knowledge" and item["id"] == "KB-TAKEOVER-001" for item in result["citations"])
    assert any(step["step"] == "knowledge_retrieved" for step in result["trace"])


def test_arrival_and_receipt_metrics_are_separate(client):
    result = unwrap(client.post("/api/agent/chat", json={"role": "dispatcher", "message": "查看到货和回执指标"}))
    assert result["intent"] == "metrics"
    assert "50%" in result["answer"]
    metrics = unwrap(client.get("/api/bootstrap"))["metrics"]
    assert metrics["arrival"] == {"on_time": 1, "total": 2, "rate": 50}
    assert metrics["receipt"] == {"on_time": 1, "total": 2, "rate": 50}
    assert "不据此判定验收" in metrics["note"]
