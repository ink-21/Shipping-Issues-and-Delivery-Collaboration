import json
import logging
import os
import platform
from datetime import datetime, timezone
from pathlib import Path

from fastapi import FastAPI, Query, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel, ConfigDict, Field, StrictBool
from starlette.exceptions import HTTPException as StarletteHTTPException

from .agent import model_configured, run_agent
from .knowledge import KnowledgeBase
from .store import EVENT_LABELS, ROLES, BusinessError, Store

ROOT = Path(__file__).resolve().parent.parent
PUBLIC = ROOT / "public"
HARNESS_REPORT = ROOT / "reports" / "harness-latest.json"
CAPABILITIES = ["list_shipments", "get_shipment", "get_metrics", "draft_reply", "suggest_assignment", "search_knowledge"]


def utc_now():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def success(data, status_code=200):
    return JSONResponse({"ok": True, "data": data, "error": None}, status_code=status_code)


def error_payload(code, message):
    return {"ok": False, "data": None, "error": {"code": code, "msg": message}}


class InputModel(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    role: str = "dispatcher"


class AgentRequest(InputModel):
    message: str = Field(min_length=1, max_length=1000)


class SystemRequest(InputModel):
    available: StrictBool


class EventRequest(InputModel):
    event_id: str = Field(min_length=1, max_length=100)
    event_type: str = Field(min_length=1, max_length=50)
    description: str = Field(min_length=1, max_length=2000)
    source: str | None = Field(default=None, max_length=100)
    occurred_at: str | None = None
    evidence_complete: StrictBool = True
    eta: str | None = None
    confidence: float | None = Field(default=None, ge=0, le=1)


class ReplyRequest(InputModel):
    draft: str = Field(min_length=1, max_length=5000)
    confirmed: StrictBool = False


class AssignmentRequest(InputModel):
    event_id: str = Field(min_length=1)
    assignee: str = Field(min_length=1, max_length=100)
    due_at: str = Field(min_length=1)
    return_reason: str = Field(min_length=1, max_length=1000)
    suggestion: str | None = Field(default=None, max_length=2000)
    confirmed: StrictBool = False


class TakeoverRequest(InputModel):
    reason: str = Field(min_length=1, max_length=1000)
    assignee: str = Field(min_length=1, max_length=100)


def harness_status():
    """读取 Harness 实测报告，未运行时明确返回未运行。"""
    if not HARNESS_REPORT.exists():
        return {"status": "not_run", "passed": 0, "failed": 0, "stages": []}
    try:
        report = json.loads(HARNESS_REPORT.read_text(encoding="utf-8"))
        return {"status": "passed" if report.get("success") else "failed", "passed": report.get("total", {}).get("passed", 0), "failed": report.get("total", {}).get("failed", 0), "generated_at": report.get("generated_at"), "stages": [{"name": stage.get("name"), "passed": stage.get("passed"), "failed": stage.get("failed"), "success": stage.get("success")} for stage in report.get("stages", [])]}
    except (OSError, json.JSONDecodeError):
        return {"status": "unreadable", "passed": 0, "failed": 0, "stages": []}


def create_app(data_dir=None):
    """应用工厂允许 Harness 为每个用例使用独立临时数据库。"""
    app = FastAPI(title="远川物流查单与异常响应智能体", version="2.0.0", description="FastAPI + SQLite + RAG + 三阶段 Harness 的合成业务 MVP")
    app.state.store = Store(data_dir or os.getenv("DATA_DIR") or str(ROOT / "data"))
    app.state.knowledge = KnowledgeBase()
    # 放行只读跨域请求，供常驻唤醒页读取健康状态判断实例是否已就绪。
    app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["GET", "OPTIONS"], allow_headers=["*"])

    @app.middleware("http")
    async def enforce_api_contract(request: Request, call_next):
        content_length = request.headers.get("content-length")
        try:
            payload_too_large = bool(content_length) and int(content_length) > 1024 * 1024
        except ValueError:
            return JSONResponse(error_payload("VALIDATION_ERROR", "Content-Length 格式无效"), status_code=400)
        if request.url.path.startswith("/api/") and payload_too_large:
            return JSONResponse(error_payload("PAYLOAD_TOO_LARGE", "请求体不能超过 1MB"), status_code=413)
        response = await call_next(request)
        if request.url.path.startswith("/api/"):
            response.headers["Cache-Control"] = "no-store"
        return response

    @app.exception_handler(BusinessError)
    async def handle_business_error(_request, error):
        return JSONResponse(error_payload(error.code, error.message), status_code=error.status)

    @app.exception_handler(RequestValidationError)
    async def handle_validation_error(_request, _error):
        return JSONResponse(error_payload("VALIDATION_ERROR", "请求参数缺失或格式不符合要求"), status_code=400)

    @app.exception_handler(StarletteHTTPException)
    async def handle_http_error(_request, error):
        code = "METHOD_NOT_ALLOWED" if error.status_code == 405 else "NOT_FOUND"
        message = "请求方法不允许" if error.status_code == 405 else "页面或接口不存在"
        return JSONResponse(error_payload(code, message), status_code=error.status_code)

    @app.exception_handler(Exception)
    async def handle_internal_error(_request, error):
        logging.exception("Unhandled application error: %s", error)
        return JSONResponse(error_payload("INTERNAL_ERROR", "服务器处理失败，请稍后重试"), status_code=500)

    @app.get("/api/health")
    def health():
        return success({"status": "up", "service": "远川物流智能体", "framework": "FastAPI", "database": "SQLite", "python": platform.python_version(), "agent_model_configured": model_configured(), "knowledge_documents": app.state.knowledge.stats()["documents"], "harness": harness_status(), "time": utc_now()})

    @app.get("/api/bootstrap")
    def bootstrap(role: str = Query(default="dispatcher")):
        store = app.state.store
        store.assert_role(role)
        configured = model_configured()
        return success({
            "roles": [{"id": key, **value} for key, value in ROLES.items()],
            "current_role": {"id": role, **ROLES[role]},
            "shipments": store.list_shipments(role),
            "metrics": store.metrics(role),
            "event_types": [{"id": key, "label": value} for key, value in EVENT_LABELS.items()],
            "system_available": store.system_available(),
            "agent_mode": "model" if configured else "rules",
            "agent_mode_label": "大模型已配置（待调用验证）" if configured else "规则演示模式（未配置模型）",
            "knowledge": app.state.knowledge.stats(),
            "agent_capabilities": CAPABILITIES,
            "harness": harness_status(),
            "demo": True,
        })

    @app.get("/api/knowledge/search")
    def search_knowledge(role: str = Query(default="dispatcher"), q: str = Query(min_length=1, max_length=200)):
        app.state.store.assert_role(role)
        query = q.strip()
        if not query:
            raise BusinessError("VALIDATION_ERROR", "q 不能为空", 400)
        return success({"query": query, "matches": app.state.knowledge.search(query, 3), "stats": app.state.knowledge.stats()})

    @app.get("/api/harness/status")
    def get_harness_status(role: str = Query(default="dispatcher")):
        app.state.store.assert_role(role)
        return success(harness_status())

    @app.post("/api/agent/chat")
    def agent_chat(body: AgentRequest):
        return success(run_agent(app.state.store, body.model_dump(), app.state.knowledge))

    @app.post("/api/system/tms")
    def set_tms(body: SystemRequest):
        return success(app.state.store.set_system(body.available, body.role))

    @app.get("/api/shipments/{shipment_id}")
    def get_shipment(shipment_id: str, role: str = Query(default="dispatcher")):
        return success(app.state.store.get_shipment(shipment_id, role))

    @app.get("/api/shipments/{shipment_id}/audits")
    def get_audits(shipment_id: str, role: str = Query(default="dispatcher")):
        return success(app.state.store.list_audits(shipment_id, role))

    @app.post("/api/shipments/{shipment_id}/events")
    def add_event(shipment_id: str, body: EventRequest, response: Response):
        result = app.state.store.add_event(shipment_id, body.model_dump())
        response.status_code = 200 if result.get("duplicate") else 201
        return success(result, status_code=response.status_code)

    @app.post("/api/shipments/{shipment_id}/draft")
    def draft_reply(shipment_id: str, body: InputModel):
        return success(app.state.store.draft_reply(shipment_id, body.role))

    @app.post("/api/shipments/{shipment_id}/replies")
    def confirm_reply(shipment_id: str, body: ReplyRequest):
        return success(app.state.store.confirm_reply(shipment_id, body.model_dump()), status_code=201)

    @app.post("/api/shipments/{shipment_id}/assignments")
    def confirm_assignment(shipment_id: str, body: AssignmentRequest):
        return success(app.state.store.confirm_assignment(shipment_id, body.model_dump()), status_code=201)

    @app.post("/api/shipments/{shipment_id}/takeover")
    def takeover(shipment_id: str, body: TakeoverRequest):
        return success(app.state.store.takeover(shipment_id, body.model_dump()), status_code=201)

    @app.get("/", include_in_schema=False)
    def index():
        return FileResponse(PUBLIC / "index.html", media_type="text/html; charset=utf-8")

    @app.get("/index.html", include_in_schema=False)
    def index_file():
        return FileResponse(PUBLIC / "index.html", media_type="text/html; charset=utf-8")

    @app.get("/app.js", include_in_schema=False)
    def javascript():
        return FileResponse(PUBLIC / "app.js", media_type="text/javascript; charset=utf-8")

    @app.get("/styles.css", include_in_schema=False)
    def stylesheet():
        return FileResponse(PUBLIC / "styles.css", media_type="text/css; charset=utf-8")

    return app


app = create_app()
