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

from .agent import model_configured, run_agent  # 导入智能体运行入口与模型配置检查函数。
from .auth import AuthManager  # 导入登录校验与会话令牌管理器。
from .knowledge import KnowledgeBase  # 导入本地知识库检索组件。
from .store import EVENT_LABELS, ROLES, BusinessError, Store  # 导入业务常量、异常和 SQLite 存储层。

ROOT = Path(__file__).resolve().parent.parent  # 计算项目根目录供静态资源和报告路径使用。
PUBLIC = ROOT / "public"  # 指向同源前端静态资源目录。
HARNESS_REPORT = ROOT / "reports" / "harness-latest.json"  # 指向三阶段 Harness 最新报告文件。
CAPABILITIES = ["list_shipments", "get_shipment", "get_metrics", "draft_reply", "suggest_assignment", "search_knowledge"]  # 声明智能体可调用的后端工具清单。
PUBLIC_API_PATHS = {"/api/health", "/api/auth/login"}  # 声明无需登录即可访问的健康检查和登录接口。


def current_role(request: Request, fallback: str = "dispatcher") -> str:  # 从已校验会话中解析业务角色，未启用鉴权时回退请求角色。
    user = getattr(request.state, "auth_user", None)  # 读取中间件写入的登录用户载荷。
    if user:  # 已登录时始终以服务端令牌绑定的角色为准。
        return user["role"]  # 返回服务端绑定的业务角色，防止前端篡改。
    return fallback or "dispatcher"  # 未启用鉴权或测试模式下保留原有角色参数行为。


def payload_with_role(request: Request, payload: dict) -> dict:  # 将请求体中的角色替换为服务端解析后的角色。
    data = dict(payload)  # 复制请求体避免修改原始模型数据。
    data["role"] = current_role(request, data.get("role") or "dispatcher")  # 写入服务端确认后的业务角色。
    return data  # 返回可供存储层直接使用的请求体。


def utc_now():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def success(data, status_code=200):
    return JSONResponse({"ok": True, "data": data, "error": None}, status_code=status_code)


def error_payload(code, message):
    return {"ok": False, "data": None, "error": {"code": code, "msg": message}}


class InputModel(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    role: str = "dispatcher"


class LoginRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)  # 禁止额外字段并自动去除首尾空白。
    username: str = Field(min_length=1, max_length=64)  # 校验登录账号非空且长度受限。
    password: str = Field(min_length=1, max_length=128)  # 校验登录密码非空且长度受限。
    login_type: str = Field(min_length=1, max_length=16)  # 校验登录入口类型为 admin 或 user。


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
    app.state.store = Store(data_dir or os.getenv("DATA_DIR") or str(ROOT / "data"))  # 初始化 SQLite 业务存储并支持测试隔离目录。
    app.state.knowledge = KnowledgeBase()  # 初始化本地知识库检索组件。
    app.state.auth = AuthManager()  # 初始化登录校验和会话令牌管理器。
    app.state.auth_required = os.getenv("AUTH_REQUIRED", "1").strip().lower() not in ("0", "false", "off", "no")  # 默认强制登录鉴权，测试可通过环境变量显式关闭。
    # 放行只读跨域请求，供常驻唤醒页读取健康状态判断实例是否已就绪。
    app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["GET", "OPTIONS"], allow_headers=["*"])

    @app.middleware("http")
    async def enforce_api_contract(request: Request, call_next):
        content_length = request.headers.get("content-length")
        try:
            payload_too_large = bool(content_length) and int(content_length) > 1024 * 1024
        except ValueError:
            return JSONResponse(error_payload("VALIDATION_ERROR", "Content-Length 格式无效"), status_code=400)
        if request.url.path.startswith("/api/") and payload_too_large:  # 仅对接口路径限制过大的请求体。
            return JSONResponse(error_payload("PAYLOAD_TOO_LARGE", "请求体不能超过 1MB"), status_code=413)  # 返回 413 负载过大错误。
        if request.url.path.startswith("/api/") and request.url.path not in PUBLIC_API_PATHS:  # 除健康检查和登录外，接口都需要校验会话令牌。
            authorization = request.headers.get("authorization", "")  # 读取 Authorization 请求头。
            token = authorization[7:].strip() if authorization.lower().startswith("bearer ") else ""  # 提取 Bearer 令牌。
            if token:  # 请求携带令牌时执行签名和有效期校验。
                try:  # 捕获令牌校验抛出的业务异常。
                    request.state.auth_user = app.state.auth.verify(token)  # 将校验通过的用户载荷写入请求上下文。
                except BusinessError as error:  # 处理过期、伪造或已注销令牌。
                    if app.state.auth_required:  # 强制鉴权模式下直接拒绝无效令牌。
                        return JSONResponse(error_payload(error.code, error.message), status_code=error.status)  # 返回 401 鉴权错误。
            elif app.state.auth_required:  # 强制鉴权模式下缺少令牌直接拒绝。
                return JSONResponse(error_payload("AUTH_REQUIRED", "请先登录后再访问系统接口"), status_code=401)  # 返回 401 未登录错误。
        response = await call_next(request)  # 继续执行后续接口处理逻辑。
        if request.url.path.startswith("/api/"):  # 仅对接口响应添加禁止缓存头。
            response.headers["Cache-Control"] = "no-store"  # 防止浏览器缓存敏感业务数据。
        return response  # 返回最终响应。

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

    @app.post("/api/auth/login")
    def login(body: LoginRequest):  # 校验管理员或普通用户账号密码并签发会话令牌。
        return success(app.state.auth.login(body.username, body.password, body.login_type))  # 返回令牌与用户身份信息。

    @app.get("/api/auth/me")
    def auth_me(request: Request):  # 返回当前登录用户信息供前端恢复会话。
        user = getattr(request.state, "auth_user", None)  # 读取中间件校验后的登录用户载荷。
        if not user:  # 未登录或测试模式未携带令牌时拒绝访问。
            raise BusinessError("AUTH_REQUIRED", "请先登录后再访问系统接口", 401)  # 返回未登录错误。
        return success(app.state.auth.me(user))  # 返回脱敏后的当前用户信息。

    @app.post("/api/auth/logout")
    def logout(request: Request):  # 注销当前会话令牌。
        user = getattr(request.state, "auth_user", None)  # 读取当前登录用户载荷。
        if user:  # 存在有效会话时记录令牌注销。
            app.state.auth.logout(user)  # 将令牌编号加入注销集合。
        return success({"logged_out": True})  # 返回退出成功标记供前端清理本地令牌。

    @app.get("/api/health")
    def health():
        return success({"status": "up", "service": "远川物流智能体", "framework": "FastAPI", "database": "SQLite", "python": platform.python_version(), "agent_model_configured": model_configured(), "knowledge_documents": app.state.knowledge.stats()["documents"], "harness": harness_status(), "time": utc_now()})

    @app.get("/api/bootstrap")
    def bootstrap(request: Request, role: str = Query(default="dispatcher")):
        store = app.state.store  # 获取业务存储实例。
        role = current_role(request, role)  # 优先采用登录令牌绑定的角色。
        store.assert_role(role)  # 校验解析后的角色合法。
        configured = model_configured()  # 检查大模型是否已配置。
        return success({
            "roles": [{"id": key, **value} for key, value in ROLES.items()],  # 返回角色字典供前端权限判断。
            "current_role": {"id": role, **ROLES[role]},  # 返回服务端确认的当前角色。
            "shipments": store.list_shipments(role),  # 返回当前角色授权运单列表。
            "metrics": store.metrics(role),  # 返回当前角色范围内的分离指标。
            "event_types": [{"id": key, "label": value} for key, value in EVENT_LABELS.items()],  # 返回异常事件字典。
            "system_available": store.system_available(),  # 返回 TMS 接口当前可用状态。
            "agent_mode": "model" if configured else "rules",  # 返回智能体实际运行模式。
            "agent_mode_label": "大模型已配置（待调用验证）" if configured else "规则演示模式（未配置模型）",  # 返回运行模式中文说明。
            "knowledge": app.state.knowledge.stats(),  # 返回知识库统计信息。
            "agent_capabilities": CAPABILITIES,  # 返回智能体工具清单。
            "harness": harness_status(),  # 返回 Harness 最新结果摘要。
            "demo": True,  # 标记当前为合成演示环境。
        })  # 结束初始化数据响应。

    @app.get("/api/knowledge/search")
    def search_knowledge(request: Request, role: str = Query(default="dispatcher"), q: str = Query(min_length=1, max_length=200)):
        role = current_role(request, role)  # 优先采用登录令牌绑定的角色。
        app.state.store.assert_role(role)  # 校验角色合法。
        query = q.strip()  # 去除检索词首尾空白。
        if not query:  # 检查去除空白后的检索词是否为空。
            raise BusinessError("VALIDATION_ERROR", "q 不能为空", 400)  # 返回参数校验错误。
        return success({"query": query, "matches": app.state.knowledge.search(query, 3), "stats": app.state.knowledge.stats()})  # 返回检索结果与统计。

    @app.get("/api/harness/status")
    def get_harness_status(request: Request, role: str = Query(default="dispatcher")):
        role = current_role(request, role)  # 优先采用登录令牌绑定的角色。
        app.state.store.assert_role(role)  # 校验角色合法。
        return success(harness_status())  # 返回 Harness 最新状态。

    @app.post("/api/agent/chat")
    def agent_chat(request: Request, body: AgentRequest):
        return success(run_agent(app.state.store, payload_with_role(request, body.model_dump()), app.state.knowledge))  # 以服务端角色调用任务型智能体。

    @app.post("/api/system/tms")
    def set_tms(request: Request, body: SystemRequest):
        return success(app.state.store.set_system(body.available, current_role(request, body.role)))  # 以服务端角色切换 TMS 状态。

    @app.get("/api/shipments/{shipment_id}")
    def get_shipment(request: Request, shipment_id: str, role: str = Query(default="dispatcher")):
        return success(app.state.store.get_shipment(shipment_id, current_role(request, role)))  # 按服务端角色查询授权运单详情。

    @app.get("/api/shipments/{shipment_id}/audits")
    def get_audits(request: Request, shipment_id: str, role: str = Query(default="dispatcher")):
        return success(app.state.store.list_audits(shipment_id, current_role(request, role)))  # 按服务端角色查询审计记录。

    @app.post("/api/shipments/{shipment_id}/events")
    def add_event(request: Request, shipment_id: str, body: EventRequest, response: Response):
        result = app.state.store.add_event(shipment_id, payload_with_role(request, body.model_dump()))  # 以服务端角色登记异常事件。
        response.status_code = 200 if result.get("duplicate") else 201  # 重复事件返回 200，新建返回 201。
        return success(result, status_code=response.status_code)  # 返回登记结果。

    @app.post("/api/shipments/{shipment_id}/draft")
    def draft_reply(request: Request, shipment_id: str, body: InputModel):
        return success(app.state.store.draft_reply(shipment_id, current_role(request, body.role)))  # 以服务端角色生成回复草稿。

    @app.post("/api/shipments/{shipment_id}/replies")
    def confirm_reply(request: Request, shipment_id: str, body: ReplyRequest):
        return success(app.state.store.confirm_reply(shipment_id, payload_with_role(request, body.model_dump())), status_code=201)  # 以服务端角色确认客户回复。

    @app.post("/api/shipments/{shipment_id}/assignments")
    def confirm_assignment(request: Request, shipment_id: str, body: AssignmentRequest):
        return success(app.state.store.confirm_assignment(shipment_id, payload_with_role(request, body.model_dump())), status_code=201)  # 以服务端角色确认异常分派。

    @app.post("/api/shipments/{shipment_id}/takeover")
    def takeover(request: Request, shipment_id: str, body: TakeoverRequest):
        return success(app.state.store.takeover(shipment_id, payload_with_role(request, body.model_dump())), status_code=201)  # 以服务端角色确认人工接管。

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
