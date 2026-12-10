from datetime import datetime, timedelta, timezone

from conftest import unwrap


def test_draft_requires_review_and_never_sends(client):
    draft = unwrap(client.post("/api/shipments/YC-DEMO-001/draft", json={"role": "service"}))
    assert "【草稿，未发送】" in draft["draft"]
    assert draft["confirmed"] is False
    assert draft["external_sent"] is False
    rejected = unwrap(client.post("/api/shipments/YC-DEMO-001/replies", json={"role": "service", "draft": "人工核对后的回复", "confirmed": False}), 400)
    assert rejected["code"] == "CONFIRM_REQUIRED"
    confirmed = unwrap(client.post("/api/shipments/YC-DEMO-001/replies", json={"role": "service", "draft": "人工核对后的回复", "confirmed": True}), 201)
    assert confirmed["status"] == "已确认未发送"
    assert confirmed["external_sent"] is False


def test_stale_data_blocks_automatic_suggestion(client):
    error = unwrap(client.post("/api/shipments/YC-DEMO-002/draft", json={"role": "service"}), 409)
    assert error["code"] == "DATA_STALE"
    shipment = unwrap(client.get("/api/shipments/YC-DEMO-002"))
    assert shipment["is_stale"] is True
    assert shipment["manual_takeover_reason"]


def test_role_and_shipment_permissions_cannot_be_bypassed(client):
    denied = unwrap(client.get("/api/shipments/YC-DEMO-003", params={"role": "carrier"}), 403)
    assert denied["code"] == "AUTH_DENIED"
    forbidden = unwrap(client.post("/api/shipments/YC-DEMO-001/draft", json={"role": "manager"}), 403)
    assert forbidden["code"] == "AUTH_DENIED"


def test_high_risk_takeover_idempotency_and_audit_chain(client):
    event = {"role": "dispatcher", "event_id": "RISK-HIGH-001", "event_type": "DANGEROUS_GOODS", "description": "合成危险品异常，测试人工接管", "evidence_complete": True}
    added = unwrap(client.post("/api/shipments/YC-DEMO-001/events", json=event), 201)
    assert added["manual_takeover_reason"]
    duplicate = unwrap(client.post("/api/shipments/YC-DEMO-001/events", json=event))
    assert duplicate["duplicate"] is True
    blocked = unwrap(client.post("/api/shipments/YC-DEMO-001/replies", json={"role": "service", "draft": "未经接管的风险回复", "confirmed": True}), 409)
    assert blocked["code"] == "COMPLIANCE_BLOCKED"
    takeover = unwrap(client.post("/api/shipments/YC-DEMO-001/takeover", json={"role": "compliance", "reason": added["manual_takeover_reason"], "assignee": "傅景"}), 201)
    assert takeover["confirmed_by"] == "傅景"
    confirmed = unwrap(client.post("/api/shipments/YC-DEMO-001/replies", json={"role": "service", "draft": "已人工接管并核对，尚未发送", "confirmed": True}), 201)
    assert confirmed["external_sent"] is False
    audits = unwrap(client.get("/api/shipments/YC-DEMO-001/audits", params={"role": "compliance"}))
    assert len(audits) >= 3
    assert all(item["actor"] and item["suggestion"] and item["correction"] and item["version"] for item in audits)
    denied = unwrap(client.get("/api/shipments/YC-DEMO-001/audits", params={"role": "service"}), 403)
    assert denied["code"] == "AUTH_DENIED"


def test_assignment_requires_complete_fields_and_confirmation(client):
    body = {"role": "dispatcher", "event_id": "EXP-DEMO-001", "assignee": "叶书", "due_at": (datetime.now(timezone.utc) + timedelta(hours=1)).isoformat(), "return_reason": "无", "suggestion": "建议由承运商经理跟进", "confirmed": False}
    required = unwrap(client.post("/api/shipments/YC-DEMO-001/assignments", json=body), 400)
    assert required["code"] == "CONFIRM_REQUIRED"
    body["confirmed"] = True
    confirmed = unwrap(client.post("/api/shipments/YC-DEMO-001/assignments", json=body), 201)
    assert confirmed["status"] == "已确认"
    assert confirmed["return_reason"] == "无"
    body["event_id"] = "NOT-FOUND-EVENT"
    missing = unwrap(client.post("/api/shipments/YC-DEMO-001/assignments", json=body), 404)
    assert missing["code"] == "NOT_FOUND"


def test_tms_outage_read_only_recovery_and_replay(client):
    invalid = unwrap(client.post("/api/system/tms", json={"role": "engineer", "available": "false"}), 400)
    assert invalid["code"] == "VALIDATION_ERROR"
    stopped = unwrap(client.post("/api/system/tms", json={"role": "engineer", "available": False}))
    assert stopped["available"] is False
    snapshot = unwrap(client.get("/api/shipments/YC-DEMO-001"))
    assert snapshot["read_only"] is True
    assert snapshot["is_stale"] is True
    assert snapshot["snapshot_captured_at"]
    blocked = unwrap(client.post("/api/shipments/YC-DEMO-001/draft", json={"role": "service"}), 503)
    assert blocked["code"] == "SYSTEM_UNAVAILABLE"
    unwrap(client.post("/api/system/tms", json={"role": "engineer", "available": True}))
    event = {"role": "dispatcher", "event_id": "REPLAY-001", "event_type": "QUEUE", "description": "恢复后按原业务编号补齐", "evidence_complete": True}
    unwrap(client.post("/api/shipments/YC-DEMO-001/events", json=event), 201)
    duplicate = unwrap(client.post("/api/shipments/YC-DEMO-001/events", json=event))
    assert duplicate["duplicate"] is True
