from __future__ import annotations

import json
import sqlite3
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Iterator


ROLES = {
    "dispatcher": {"name": "林亦舟", "title": "现场调度员"},
    "service": {"name": "唐映秋", "title": "客服主管"},
    "manager": {"name": "顾明岚", "title": "运输负责人"},
    "compliance": {"name": "傅景", "title": "安全与合规主管"},
    "engineer": {"name": "秦芮", "title": "TMS 工程师"},
    "carrier": {"name": "叶书", "title": "承运商经理"},
}

EVENT_LABELS = {
    "QUEUE": "卸货排队",
    "ROAD_BLOCK": "道路封闭",
    "GPS_WEAK": "GPS 弱网",
    "ADDRESS_CHANGE": "客户改地址",
    "RECEIPT_DELAY": "回执延迟",
    "COMPENSATION": "赔付诉求",
    "DANGEROUS_GOODS": "危险品处置",
    "EMERGENCY": "紧急事故",
    "MISSING_EVIDENCE": "依据缺失",
    "LOCATION": "车辆轨迹",
    "PLAN": "运输计划",
    "ARRIVED": "车辆到货",
    "RECEIPT": "签收回执",
}

MANUAL_REASONS = {
    "GPS_WEAK": "GPS 弱网，位置可能不是当前状态",
    "ADDRESS_CHANGE": "客户改地址，须人工核对新地址与运输计划",
    "RECEIPT_DELAY": "签收回执延迟，须人工区分到货与签收",
    "COMPENSATION": "涉及赔付，系统不得承诺金额或责任",
    "DANGEROUS_GOODS": "涉及危险品处置，必须执行安全流程",
    "EMERGENCY": "涉及紧急事故，必须立即人工接管",
    "MISSING_EVIDENCE": "轨迹、计划或异常依据缺失，禁止猜测补齐",
}


class BusinessError(Exception):
    """带有稳定业务码和 HTTP 状态码的异常。"""

    def __init__(self, code: str, message: str, status: int = 400) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.status = status


def _fail(code: str, message: str, status: int = 400) -> None:
    raise BusinessError(code, message, status)


def _require_text(value: Any, label: str) -> str:
    if not isinstance(value, str) or not value.strip():
        _fail("VALIDATION_ERROR", f"{label}不能为空")
    return value.strip()


def _utc_now() -> str:
    # 与 Node 的 toISOString 一样，统一输出毫秒精度的 UTC 时间。
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _minutes_ago(minutes: int) -> str:
    value = datetime.now(timezone.utc) - timedelta(minutes=minutes)
    return value.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _parse_datetime(value: str) -> datetime:
    text = value[:-1] + "+00:00" if value.endswith("Z") else value
    parsed = datetime.fromisoformat(text)
    # 无时区的演示时间按 UTC 解释；带偏移量的时间统一换算后比较。
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


class Store:
    """使用独立 SQLite 连接实现权限、证据链和人工签核业务。"""

    def __init__(self, data_dir: str | Path) -> None:
        self.data_dir = Path(data_dir)
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.file = str(self.data_dir / "logistics.sqlite")
        self.refresh_ms = 5 * 60 * 1000
        # 初始化和种子写入处于同一事务，避免并发启动产生不完整数据。
        with self._connection(write=True) as conn:
            self._initialize(conn)
            self._seed(conn)

    @contextmanager
    def _connection(self, write: bool = False) -> Iterator[sqlite3.Connection]:
        # 每次操作使用新连接；写事务成功后提交，异常时整体回滚并关闭连接。
        conn = sqlite3.connect(self.file, timeout=30)
        conn.row_factory = sqlite3.Row
        try:
            conn.execute("PRAGMA foreign_keys = ON")
            if write:
                conn.execute("BEGIN IMMEDIATE")
            with conn:
                yield conn
        finally:
            conn.close()

    @staticmethod
    def _all(conn: sqlite3.Connection, sql: str, params: tuple[Any, ...] = ()) -> list[dict[str, Any]]:
        return [dict(row) for row in conn.execute(sql, params).fetchall()]

    @staticmethod
    def _get(conn: sqlite3.Connection, sql: str, params: tuple[Any, ...] = ()) -> dict[str, Any] | None:
        row = conn.execute(sql, params).fetchone()
        return dict(row) if row is not None else None

    def _initialize(self, conn: sqlite3.Connection) -> None:
        schema = (
            """CREATE TABLE IF NOT EXISTS shipments (
                id TEXT PRIMARY KEY, customer TEXT NOT NULL, route TEXT NOT NULL,
                origin TEXT NOT NULL, destination TEXT NOT NULL, carrier TEXT NOT NULL,
                carrier_sub_id TEXT NOT NULL, status TEXT NOT NULL,
                planned_arrival_at TEXT NOT NULL, eta TEXT NOT NULL, arrived_at TEXT,
                receipt_uploaded_at TEXT, driver_location_masked TEXT NOT NULL,
                receiver_phone_masked TEXT NOT NULL, data_updated_at TEXT NOT NULL,
                confidence REAL NOT NULL, version INTEGER NOT NULL,
                manual_takeover_reason TEXT, manual_takeover_assignee TEXT,
                manual_takeover_at TEXT
            )""",
            """CREATE TABLE IF NOT EXISTS events (
                id TEXT PRIMARY KEY, shipment_id TEXT NOT NULL, event_type TEXT NOT NULL,
                source TEXT NOT NULL, description TEXT NOT NULL, occurred_at TEXT NOT NULL,
                updated_at TEXT NOT NULL, version INTEGER NOT NULL, confidence REAL NOT NULL,
                evidence_complete INTEGER NOT NULL,
                FOREIGN KEY(shipment_id) REFERENCES shipments(id)
            )""",
            """CREATE TABLE IF NOT EXISTS grants (
                role TEXT NOT NULL, shipment_id TEXT NOT NULL,
                PRIMARY KEY(role, shipment_id),
                FOREIGN KEY(shipment_id) REFERENCES shipments(id)
            )""",
            """CREATE TABLE IF NOT EXISTS assignments (
                id INTEGER PRIMARY KEY AUTOINCREMENT, shipment_id TEXT NOT NULL,
                event_id TEXT NOT NULL, assignee TEXT NOT NULL, due_at TEXT NOT NULL,
                return_reason TEXT NOT NULL, suggestion TEXT NOT NULL, status TEXT NOT NULL,
                confirmed_by TEXT NOT NULL, confirmed_at TEXT NOT NULL, version INTEGER NOT NULL
            )""",
            """CREATE TABLE IF NOT EXISTS replies (
                id INTEGER PRIMARY KEY AUTOINCREMENT, shipment_id TEXT NOT NULL,
                draft TEXT NOT NULL, status TEXT NOT NULL, confirmed_by TEXT NOT NULL,
                confirmed_at TEXT NOT NULL, version INTEGER NOT NULL
            )""",
            """CREATE TABLE IF NOT EXISTS audits (
                id INTEGER PRIMARY KEY AUTOINCREMENT, shipment_id TEXT, action TEXT NOT NULL,
                actor TEXT NOT NULL, role TEXT NOT NULL, suggestion TEXT NOT NULL,
                correction TEXT NOT NULL, version INTEGER NOT NULL, created_at TEXT NOT NULL
            )""",
            """CREATE TABLE IF NOT EXISTS snapshots (
                shipment_id TEXT PRIMARY KEY, payload TEXT NOT NULL, captured_at TEXT NOT NULL
            )""",
            """CREATE TABLE IF NOT EXISTS meta (
                key TEXT PRIMARY KEY, value TEXT NOT NULL
            )""",
        )
        for statement in schema:
            conn.execute(statement)
        conn.execute("INSERT OR IGNORE INTO meta(key, value) VALUES('tms_available', 'true')")

    def _is_stale(self, shipment: dict[str, Any]) -> bool:
        elapsed = datetime.now(timezone.utc) - _parse_datetime(shipment["data_updated_at"])
        return elapsed.total_seconds() * 1000 > self.refresh_ms

    def assert_role(self, role: str) -> None:
        if not isinstance(role, str) or role not in ROLES:
            _fail("AUTH_DENIED", "未知角色或角色未授权", 403)

    def assert_any_role(self, role: str, allowed: list[str] | tuple[str, ...]) -> None:
        self.assert_role(role)
        if role not in allowed:
            _fail("AUTH_DENIED", "当前角色无权执行此操作", 403)

    def _assert_access(self, conn: sqlite3.Connection, shipment_id: str, role: str) -> None:
        grant = self._get(
            conn,
            "SELECT 1 AS allowed FROM grants WHERE shipment_id = ? AND role = ?",
            (shipment_id, role),
        )
        if grant is None:
            _fail("AUTH_DENIED", "当前角色未获得该运单授权", 403)

    def assert_access(self, shipment_id: str, role: str) -> None:
        self.assert_role(role)
        with self._connection() as conn:
            self._assert_access(conn, shipment_id, role)

    @staticmethod
    def _system_available(conn: sqlite3.Connection) -> bool:
        row = Store._get(conn, "SELECT value FROM meta WHERE key = 'tms_available'")
        return row["value"] == "true"

    def system_available(self) -> bool:
        with self._connection() as conn:
            return self._system_available(conn)

    def list_shipments(self, role: str) -> list[dict[str, Any]]:
        self.assert_role(role)
        with self._connection() as conn:
            rows = self._all(
                conn,
                """SELECT s.* FROM shipments s
                   JOIN grants g ON g.shipment_id = s.id
                   WHERE g.role = ? ORDER BY s.data_updated_at DESC""",
                (role,),
            )
            available = self._system_available(conn)
        for row in rows:
            row.update(
                is_stale=self._is_stale(row),
                system_available=available,
                read_only=not available,
            )
        return rows

    def _build_shipment(self, conn: sqlite3.Connection, shipment_id: str) -> dict[str, Any]:
        shipment = self._get(conn, "SELECT * FROM shipments WHERE id = ?", (shipment_id,))
        if shipment is None:
            _fail("NOT_FOUND", "运单不存在", 404)
        events = self._all(
            conn,
            "SELECT * FROM events WHERE shipment_id = ? ORDER BY occurred_at DESC, version DESC",
            (shipment_id,),
        )
        assignments = self._all(
            conn,
            "SELECT * FROM assignments WHERE shipment_id = ? ORDER BY id DESC",
            (shipment_id,),
        )
        replies = self._all(
            conn,
            "SELECT * FROM replies WHERE shipment_id = ? ORDER BY id DESC",
            (shipment_id,),
        )
        shipment.update(
            event_labels=EVENT_LABELS.copy(),
            events=events,
            assignments=assignments,
            replies=replies,
            is_stale=self._is_stale(shipment),
            manual_takeover={
                "reason": shipment["manual_takeover_reason"],
                "assignee": shipment["manual_takeover_assignee"],
                "confirmed_at": shipment["manual_takeover_at"],
            },
        )
        return shipment

    def build_shipment(self, shipment_id: str) -> dict[str, Any]:
        with self._connection() as conn:
            return self._build_shipment(conn, shipment_id)

    def get_shipment(self, shipment_id: str, role: str) -> dict[str, Any]:
        self.assert_role(role)
        with self._connection() as conn:
            self._assert_access(conn, shipment_id, role)
            if not self._system_available(conn):
                snapshot = self._get(
                    conn,
                    "SELECT * FROM snapshots WHERE shipment_id = ?",
                    (shipment_id,),
                )
                if snapshot is None:
                    _fail("SYSTEM_UNAVAILABLE", "TMS 不可用且没有历史快照，请继续人工流程", 503)
                result = json.loads(snapshot["payload"])
                result.update(
                    snapshot_captured_at=snapshot["captured_at"],
                    system_available=False,
                    read_only=True,
                    is_stale=True,
                )
                return result
            result = self._build_shipment(conn, shipment_id)
            result.update(system_available=True, read_only=False)
            return result

    def _save_snapshot(self, conn: sqlite3.Connection, shipment_id: str) -> None:
        payload = json.dumps(self._build_shipment(conn, shipment_id), ensure_ascii=False, separators=(",", ":"))
        conn.execute(
            "INSERT OR REPLACE INTO snapshots(shipment_id, payload, captured_at) VALUES(?, ?, ?)",
            (shipment_id, payload, _utc_now()),
        )

    def save_snapshot(self, shipment_id: str) -> None:
        with self._connection(write=True) as conn:
            self._save_snapshot(conn, shipment_id)

    def _snapshot_all(self, conn: sqlite3.Connection) -> None:
        rows = self._all(conn, "SELECT id FROM shipments")
        for row in rows:
            self._save_snapshot(conn, row["id"])

    def snapshot_all(self) -> None:
        with self._connection(write=True) as conn:
            self._snapshot_all(conn)

    @staticmethod
    def _save_audit(
        conn: sqlite3.Connection,
        shipment_id: str | None,
        action: str,
        actor: str,
        role: str,
        suggestion: str,
        correction: str,
        version: int = 1,
    ) -> None:
        # 审计只保存业务重建所需信息，不记录口令或非必要个人信息。
        conn.execute(
            """INSERT INTO audits(
                shipment_id, action, actor, role, suggestion, correction, version, created_at
            ) VALUES(?, ?, ?, ?, ?, ?, ?, ?)""",
            (shipment_id, action, actor, role, suggestion, correction, version, _utc_now()),
        )

    def save_audit(
        self,
        shipment_id: str | None,
        action: str,
        actor: str,
        role: str,
        suggestion: str,
        correction: str,
        version: int = 1,
    ) -> None:
        with self._connection(write=True) as conn:
            self._save_audit(conn, shipment_id, action, actor, role, suggestion, correction, version)

    @staticmethod
    def manual_reason(shipment: dict[str, Any], latest_event: dict[str, Any] | None) -> str:
        if latest_event and MANUAL_REASONS.get(latest_event["event_type"]):
            return MANUAL_REASONS[latest_event["event_type"]]
        if latest_event and not latest_event["evidence_complete"]:
            return MANUAL_REASONS["MISSING_EVIDENCE"]
        return shipment["manual_takeover_reason"] or ""

    def add_event(self, shipment_id: str, body: dict[str, Any]) -> dict[str, Any]:
        role = body.get("role")
        self.assert_any_role(role, ("dispatcher",))
        with self._connection(write=True) as conn:
            self._assert_access(conn, shipment_id, role)
            if not self._system_available(conn):
                _fail("SYSTEM_UNAVAILABLE", "TMS 中断期间仅允许只读快照和原人工流程", 503)
            event_id = _require_text(body.get("event_id"), "业务事件编号")
            event_type = _require_text(body.get("event_type"), "异常类型")
            if event_type not in EVENT_LABELS:
                _fail("VALIDATION_ERROR", "不支持的异常类型")
            description = _require_text(body.get("description"), "异常描述")
            source = _require_text(body.get("source") or "调度补录", "数据来源")
            occurred_at = _require_text(body.get("occurred_at") or _utc_now(), "发生时间")
            try:
                _parse_datetime(occurred_at)
            except ValueError:
                _fail("VALIDATION_ERROR", "发生时间格式无效")
            shipment = self._build_shipment(conn, shipment_id)
            evidence_complete = 0 if body.get("evidence_complete") is False else 1
            cursor = conn.execute(
                """INSERT OR IGNORE INTO events(
                    id, shipment_id, event_type, source, description, occurred_at,
                    updated_at, version, confidence, evidence_complete
                ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (
                    event_id, shipment_id, event_type, source, description, occurred_at,
                    _utc_now(), 1, 0.9, evidence_complete,
                ),
            )
            if cursor.rowcount == 0:
                return {
                    "duplicate": True,
                    "event_id": event_id,
                    "shipment": self._build_shipment(conn, shipment_id),
                }
            latest_event = {"event_type": event_type, "evidence_complete": evidence_complete}
            reason = self.manual_reason(shipment, latest_event)
            if event_type in ("COMPENSATION", "DANGEROUS_GOODS", "EMERGENCY"):
                assignee = "傅景"
            else:
                assignee = "唐映秋" if reason else shipment["manual_takeover_assignee"]
            conn.execute(
                """UPDATE shipments SET status = ?, data_updated_at = ?, version = version + 1,
                   manual_takeover_reason = ?, manual_takeover_assignee = ?, manual_takeover_at = ?
                   WHERE id = ?""",
                (
                    "异常处理中", _utc_now(), reason or None, assignee or None,
                    None if reason else shipment["manual_takeover_at"], shipment_id,
                ),
            )
            self._save_audit(
                conn, shipment_id, "登记异常事件", ROLES[role]["name"], role,
                reason or "事件已登记，等待人工分派", description, shipment["version"] + 1,
            )
            self._save_snapshot(conn, shipment_id)
            return {
                "duplicate": False,
                "event_id": event_id,
                "manual_takeover_reason": reason,
                "manual_takeover_assignee": assignee,
                "shipment": self._build_shipment(conn, shipment_id),
            }

    def draft_reply(self, shipment_id: str, role: str) -> dict[str, Any]:
        self.assert_any_role(role, ("service", "dispatcher"))
        with self._connection(write=True) as conn:
            self._assert_access(conn, shipment_id, role)
            if not self._system_available(conn):
                _fail("SYSTEM_UNAVAILABLE", "TMS 中断，停止自动建议并显示只读快照", 503)
            shipment = self._build_shipment(conn, shipment_id)
            if self._is_stale(shipment):
                _fail("DATA_STALE", "数据超过一个刷新周期，请人工核对后再回复", 409)
            latest_event = shipment["events"][0] if shipment["events"] else None
            if latest_event is None:
                _fail("MISSING_EVIDENCE", "缺少异常事件，无法生成可追溯回复", 409)
            reason = self.manual_reason(shipment, latest_event)
            if reason:
                _fail("COMPLIANCE_BLOCKED", f"{reason}，请完成人工接管", 409)
            has_location = any(event["event_type"] == "LOCATION" for event in shipment["events"])
            has_plan = any(event["event_type"] == "PLAN" for event in shipment["events"])
            if not has_location or not has_plan:
                _fail("MISSING_EVIDENCE", "草稿必须同时关联轨迹、运输计划和异常记录", 409)
            # JavaScript toFixed(0) 对正数的半值向上舍入，不能直接使用 Python 的银行家舍入。
            confidence = str(int(shipment["confidence"] * 100 + 0.5))
            draft = (
                f'【草稿，未发送】运单 {shipment["id"]} 当前状态为{shipment["status"]}，'
                f'最新记录：{latest_event["description"]}。预计到达时间 {shipment["eta"]}；'
                f'数据更新于 {shipment["data_updated_at"]}，置信度 {confidence}%。请人工核对后使用。'
            )
            self._save_audit(
                conn, shipment_id, "生成回复草稿", ROLES[role]["name"], role,
                draft, "尚未人工确认", shipment["version"],
            )
            return {
                "draft": draft,
                "version": shipment["version"],
                "confirmed": False,
                "external_sent": False,
            }

    def confirm_reply(self, shipment_id: str, body: dict[str, Any]) -> dict[str, Any]:
        role = body.get("role")
        self.assert_any_role(role, ("service",))
        with self._connection(write=True) as conn:
            self._assert_access(conn, shipment_id, role)
            if body.get("confirmed") is not True:
                _fail("CONFIRM_REQUIRED", "回复必须经客服主管明确确认")
            draft = _require_text(body.get("draft"), "回复内容")
            if not self._system_available(conn):
                _fail("SYSTEM_UNAVAILABLE", "TMS 中断期间请继续原人工回复流程", 503)
            shipment = self._build_shipment(conn, shipment_id)
            latest_event = shipment["events"][0] if shipment["events"] else None
            reason = self.manual_reason(shipment, latest_event)
            if reason and not shipment["manual_takeover_at"]:
                _fail("COMPLIANCE_BLOCKED", "请先记录人工接管人及确认时间", 409)
            if self._is_stale(shipment) and "待刷新" not in draft and "可能滞后" not in draft:
                _fail("DATA_STALE", "过期数据回复必须明确标注待刷新或可能滞后", 409)
            confirmed_at = _utc_now()
            conn.execute(
                """INSERT INTO replies(
                    shipment_id, draft, status, confirmed_by, confirmed_at, version
                ) VALUES(?, ?, ?, ?, ?, ?)""",
                (shipment_id, draft, "已确认未发送", ROLES[role]["name"], confirmed_at, shipment["version"]),
            )
            self._save_audit(
                conn, shipment_id, "确认客户回复", ROLES[role]["name"], role,
                "人工确认回复草稿", draft, shipment["version"],
            )
            self._save_snapshot(conn, shipment_id)
            return {
                "status": "已确认未发送",
                "confirmed_by": ROLES[role]["name"],
                "confirmed_at": confirmed_at,
                "external_sent": False,
            }

    def confirm_assignment(self, shipment_id: str, body: dict[str, Any]) -> dict[str, Any]:
        role = body.get("role")
        self.assert_any_role(role, ("dispatcher", "service"))
        with self._connection(write=True) as conn:
            self._assert_access(conn, shipment_id, role)
            if body.get("confirmed") is not True:
                _fail("CONFIRM_REQUIRED", "分派建议必须经人工明确确认")
            event_id = _require_text(body.get("event_id"), "关联异常事件")
            assignee = _require_text(body.get("assignee"), "处理人")
            due_at = _require_text(body.get("due_at"), "截止时间")
            return_reason = _require_text(body.get("return_reason"), "退回原因")
            suggestion = _require_text(body.get("suggestion") or "人工确认异常分派", "分派建议")
            try:
                deadline = _parse_datetime(due_at)
            except ValueError:
                _fail("VALIDATION_ERROR", "截止时间格式无效")
            if not self._system_available(conn):
                _fail("SYSTEM_UNAVAILABLE", "TMS 中断期间仅允许只读快照和原人工流程", 503)
            shipment = self._build_shipment(conn, shipment_id)
            event = next((item for item in shipment["events"] if item["id"] == event_id), None)
            if event is None:
                _fail("NOT_FOUND", "关联异常事件不存在", 404)
            if event["event_type"] in ("PLAN", "LOCATION", "ARRIVED", "RECEIPT"):
                _fail("VALIDATION_ERROR", "只能分派异常事件")
            if deadline <= datetime.now(timezone.utc):
                _fail("VALIDATION_ERROR", "截止时间必须晚于当前时间")
            if any(item["event_id"] == event_id for item in shipment["assignments"]):
                _fail("ALREADY_ASSIGNED", "该异常已有确认记录，请刷新查看", 409)
            reason = self.manual_reason(shipment, event)
            if reason and not shipment["manual_takeover_at"]:
                _fail("COMPLIANCE_BLOCKED", "请先完成人工接管再确认分派", 409)
            confirmed_at = _utc_now()
            conn.execute(
                """INSERT INTO assignments(
                    shipment_id, event_id, assignee, due_at, return_reason, suggestion,
                    status, confirmed_by, confirmed_at, version
                ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (
                    shipment_id, event_id, assignee, due_at, return_reason, suggestion,
                    "已确认", ROLES[role]["name"], confirmed_at, shipment["version"],
                ),
            )
            correction = f"处理人：{assignee}；截止时间：{due_at}；退回原因：{return_reason}"
            self._save_audit(
                conn, shipment_id, "确认异常分派", ROLES[role]["name"], role,
                suggestion, correction, shipment["version"],
            )
            self._save_snapshot(conn, shipment_id)
            return {
                "status": "已确认",
                "assignee": assignee,
                "due_at": due_at,
                "return_reason": return_reason,
                "confirmed_by": ROLES[role]["name"],
                "confirmed_at": confirmed_at,
            }

    def takeover(self, shipment_id: str, body: dict[str, Any]) -> dict[str, Any]:
        role = body.get("role")
        self.assert_any_role(role, ("dispatcher", "service", "compliance"))
        with self._connection(write=True) as conn:
            self._assert_access(conn, shipment_id, role)
            reason = _require_text(body.get("reason"), "接管原因")
            assignee = _require_text(body.get("assignee"), "接手人")
            confirmed_at = _utc_now()
            shipment = self._build_shipment(conn, shipment_id)
            conn.execute(
                """UPDATE shipments SET manual_takeover_reason = ?, manual_takeover_assignee = ?,
                   manual_takeover_at = ?, version = version + 1 WHERE id = ?""",
                (reason, assignee, confirmed_at, shipment_id),
            )
            self._save_audit(
                conn, shipment_id, "确认人工接管", ROLES[role]["name"], role,
                "停止自动建议", f"接手人：{assignee}；原因：{reason}", shipment["version"] + 1,
            )
            self._save_snapshot(conn, shipment_id)
            return {
                "reason": reason,
                "assignee": assignee,
                "confirmed_at": confirmed_at,
                "confirmed_by": ROLES[role]["name"],
            }

    def list_audits(self, shipment_id: str, role: str) -> list[dict[str, Any]]:
        self.assert_any_role(role, ("manager", "compliance"))
        with self._connection() as conn:
            self._assert_access(conn, shipment_id, role)
            return self._all(
                conn,
                "SELECT * FROM audits WHERE shipment_id = ? ORDER BY id DESC",
                (shipment_id,),
            )

    def metrics(self, role: str) -> dict[str, Any]:
        self.assert_role(role)
        with self._connection() as conn:
            shipments = self._all(
                conn,
                """SELECT s.* FROM shipments s
                   JOIN grants g ON g.shipment_id = s.id WHERE g.role = ?""",
                (role,),
            )
        arrived = [item for item in shipments if item["arrived_at"]]
        arrival_on_time = sum(
            _parse_datetime(item["arrived_at"]) <= _parse_datetime(item["planned_arrival_at"])
            for item in arrived
        )
        receipt_on_time = sum(
            bool(item["receipt_uploaded_at"])
            and (_parse_datetime(item["receipt_uploaded_at"]) - _parse_datetime(item["arrived_at"])).total_seconds()
            <= 24 * 60 * 60
            for item in arrived
        )
        total = len(arrived)
        return {
            "sample_size": len(shipments),
            "arrival": {
                "on_time": arrival_on_time,
                "total": total,
                "rate": int(arrival_on_time / total * 100 + 0.5) if total else None,
            },
            "receipt": {
                "on_time": receipt_on_time,
                "total": total,
                "rate": int(receipt_on_time / total * 100 + 0.5) if total else None,
            },
            "note": "仅统计已到货运单；24 小时为演示计算窗口，正式分母、时间窗和排除规则待业务固定，不据此判定验收。",
        }

    def set_system(self, available: bool, role: str) -> dict[str, Any]:
        self.assert_any_role(role, ("engineer",))
        with self._connection(write=True) as conn:
            if not available:
                self._snapshot_all(conn)
            conn.execute(
                "INSERT OR REPLACE INTO meta(key, value) VALUES('tms_available', ?)",
                ("true" if available else "false",),
            )
            self._save_audit(
                conn, None, "恢复 TMS 接口" if available else "模拟 TMS 中断",
                ROLES[role]["name"], role,
                "恢复后按业务编号去重补齐" if available else "切换只读快照",
                "人工模拟", 1,
            )
            return {"available": available, "read_only": not available, "changed_at": _utc_now()}

    def _seed(self, conn: sqlite3.Connection) -> None:
        row = self._get(conn, "SELECT COUNT(*) AS count FROM shipments")
        if row["count"] > 0:
            return
        shipments = [
            {
                "id": "YC-DEMO-001", "customer": "合成客户 A", "route": "上海—苏州演示干线",
                "origin": "上海青浦仓", "destination": "苏州工业园仓", "carrier": "远川合成承运商",
                "sub": "CARRIER-DEMO-001-A", "status": "在途", "plan": _minutes_ago(-60),
                "eta": _minutes_ago(-45), "arrived": None, "receipt": None,
                "location": "苏州市·**物流园", "phone": "138****2101", "updated": _minutes_ago(2),
                "confidence": 0.96, "reason": None, "assignee": None, "takeover": None,
            },
            {
                "id": "YC-DEMO-002", "customer": "合成客户 B", "route": "上海—杭州演示干线",
                "origin": "上海青浦仓", "destination": "杭州余杭仓", "carrier": "远川合成承运商",
                "sub": "CARRIER-DEMO-002-A", "status": "异常处理中", "plan": _minutes_ago(30),
                "eta": _minutes_ago(-20), "arrived": None, "receipt": None,
                "location": "杭州市·**服务区", "phone": "139****3202", "updated": _minutes_ago(12),
                "confidence": 0.58, "reason": MANUAL_REASONS["GPS_WEAK"],
                "assignee": "唐映秋", "takeover": None,
            },
            {
                "id": "YC-DEMO-003", "customer": "合成客户 C", "route": "上海—南京演示干线",
                "origin": "上海青浦仓", "destination": "南京江宁仓", "carrier": "远川合成承运商",
                "sub": "CARRIER-DEMO-003-A", "status": "已到货", "plan": _minutes_ago(180),
                "eta": _minutes_ago(150), "arrived": _minutes_ago(120), "receipt": None,
                "location": "南京市·**收货仓", "phone": "137****4303", "updated": _minutes_ago(10),
                "confidence": 0.72, "reason": MANUAL_REASONS["ADDRESS_CHANGE"],
                "assignee": "唐映秋", "takeover": None,
            },
            {
                "id": "YC-DEMO-004", "customer": "合成客户 D", "route": "上海—无锡演示干线",
                "origin": "上海青浦仓", "destination": "无锡新吴仓", "carrier": "远川合成承运商",
                "sub": "CARRIER-DEMO-004-A", "status": "已签收", "plan": _minutes_ago(300),
                "eta": _minutes_ago(300), "arrived": _minutes_ago(330), "receipt": _minutes_ago(300),
                "location": "无锡市·**收货仓", "phone": "136****5404", "updated": _minutes_ago(30),
                "confidence": 0.99, "reason": None, "assignee": None, "takeover": None,
            },
        ]
        for item in shipments:
            conn.execute(
                """INSERT INTO shipments(
                    id, customer, route, origin, destination, carrier, carrier_sub_id, status,
                    planned_arrival_at, eta, arrived_at, receipt_uploaded_at,
                    driver_location_masked, receiver_phone_masked, data_updated_at, confidence,
                    version, manual_takeover_reason, manual_takeover_assignee, manual_takeover_at
                ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (
                    item["id"], item["customer"], item["route"], item["origin"], item["destination"],
                    item["carrier"], item["sub"], item["status"], item["plan"], item["eta"],
                    item["arrived"], item["receipt"], item["location"], item["phone"],
                    item["updated"], item["confidence"], 1, item["reason"], item["assignee"],
                    item["takeover"],
                ),
            )
        events = [
            ("PLAN-DEMO-001", "YC-DEMO-001", "PLAN", "TMS 计划接口", "计划从上海青浦仓发往苏州工业园仓", _minutes_ago(80), 1, 0.99, 1),
            ("LOC-DEMO-001", "YC-DEMO-001", "LOCATION", "GPS 合成回传", "车辆位于苏州市·**物流园附近", _minutes_ago(3), 1, 0.96, 1),
            ("EXP-DEMO-001", "YC-DEMO-001", "QUEUE", "司机安全停车后反馈", "卸货排队，预计等待 30 分钟", _minutes_ago(4), 1, 0.9, 1),
            ("PLAN-DEMO-002", "YC-DEMO-002", "PLAN", "TMS 计划接口", "计划从上海青浦仓发往杭州余杭仓", _minutes_ago(100), 1, 0.99, 1),
            ("LOC-DEMO-002", "YC-DEMO-002", "LOCATION", "GPS 合成回传", "最后已知位置为杭州市·**服务区", _minutes_ago(15), 1, 0.55, 0),
            ("EXP-DEMO-002", "YC-DEMO-002", "GPS_WEAK", "司机安全停车后反馈", "堵了，进不去；GPS 弱网导致位置未更新", _minutes_ago(12), 1, 0.58, 0),
            ("PLAN-DEMO-003", "YC-DEMO-003", "PLAN", "TMS 计划接口", "原计划送往南京江宁仓", _minutes_ago(240), 1, 0.99, 1),
            ("EXP-DEMO-003", "YC-DEMO-003", "ADDRESS_CHANGE", "客服补录", "客户临时改地址，新地址待人工核对", _minutes_ago(150), 1, 0.7, 0),
            ("ARR-DEMO-003", "YC-DEMO-003", "ARRIVED", "TMS 到货接口", "车辆已到货，签收回执尚未上传", _minutes_ago(120), 1, 0.9, 1),
            ("PLAN-DEMO-004", "YC-DEMO-004", "PLAN", "TMS 计划接口", "计划从上海青浦仓发往无锡新吴仓", _minutes_ago(400), 1, 0.99, 1),
            ("ARR-DEMO-004", "YC-DEMO-004", "ARRIVED", "TMS 到货接口", "车辆按计划前到达收货仓", _minutes_ago(330), 1, 0.98, 1),
            ("RCP-DEMO-004", "YC-DEMO-004", "RECEIPT", "回执合成上传", "签收回执已关联运单并上传", _minutes_ago(300), 1, 0.99, 1),
        ]
        for item in events:
            conn.execute(
                """INSERT INTO events(
                    id, shipment_id, event_type, source, description, occurred_at,
                    updated_at, version, confidence, evidence_complete
                ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (item[0], item[1], item[2], item[3], item[4], item[5], item[5], item[6], item[7], item[8]),
            )
        # 承运商经理仅获得两条指定运单，其余角色获得全部合成运单授权。
        for shipment in shipments:
            for role in ROLES:
                if role != "carrier" or shipment["id"] in ("YC-DEMO-001", "YC-DEMO-004"):
                    conn.execute(
                        "INSERT INTO grants(role, shipment_id) VALUES(?, ?)",
                        (role, shipment["id"]),
                    )
        self._snapshot_all(conn)


__all__ = ["ROLES", "EVENT_LABELS", "MANUAL_REASONS", "BusinessError", "Store"]
