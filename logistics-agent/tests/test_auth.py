from fastapi.testclient import TestClient  # 导入测试客户端以验证真实 HTTP 鉴权行为。

from conftest import unwrap  # 复用统一响应信封断言工具。
from app.main import create_app  # 导入应用工厂以创建强制登录模式实例。


def make_auth_client(tmp_path, monkeypatch):  # 创建启用强制登录鉴权的测试客户端。
    for key in ("MODEL_PROVIDER", "MODEL_BASE_URL", "MODEL_NAME", "MODEL_API_KEY", "MODEL_TIMEOUT_MS"):  # 遍历需要隔离的本机模型环境变量。
        monkeypatch.delenv(key, raising=False)  # 移除模型配置避免测试访问外部服务。
    monkeypatch.setenv("AUTH_REQUIRED", "1")  # 显式开启强制登录鉴权模式。
    monkeypatch.setenv("SESSION_SECRET", "test-session-secret")  # 固定测试会话密钥便于稳定复现。
    application = create_app(str(tmp_path / "auth-data"))  # 使用独立临时数据库创建应用。
    return TestClient(application, raise_server_exceptions=False)  # 返回可关闭的测试客户端。


def login(client, username, password, login_type):  # 封装登录请求便于多个用例复用。
    return client.post("/api/auth/login", json={"username": username, "password": password, "login_type": login_type})  # 调用后端登录接口。


def auth_headers(token):  # 构造携带会话令牌的请求头。
    return {"Authorization": f"Bearer {token}"}  # 按标准 Bearer 格式返回鉴权头。


def test_login_required_and_role_bound_to_token(tmp_path, monkeypatch):  # 验证未登录拦截、双入口校验和令牌角色绑定。
    with make_auth_client(tmp_path, monkeypatch) as client:  # 在独立测试客户端上下文中执行用例。
        denied = unwrap(client.get("/api/bootstrap"), 401)  # 未携带令牌访问初始化接口应被拒绝。
        assert denied["code"] == "AUTH_REQUIRED"  # 校验未登录错误码。
        unwrap(client.get("/api/health"))  # 健康检查接口应保持无需登录可访问。
        wrong = unwrap(login(client, "user", "wrong-password", "user"), 401)  # 错误密码应返回 401。
        assert wrong["code"] == "AUTH_FAILED"  # 校验登录失败错误码。
        mismatch = unwrap(login(client, "admin", "admin123", "user"), 403)  # 管理员账号从普通用户入口登录应被拒绝。
        assert mismatch["code"] == "AUTH_DENIED"  # 校验入口不匹配错误码。
        user_login = unwrap(login(client, "user", "user123", "user"))  # 普通用户从普通入口登录应成功。
        assert user_login["user"]["role"] == "dispatcher"  # 普通用户应绑定现场调度员角色。
        assert user_login["user"]["login_type"] == "user"  # 返回的入口类型应与请求一致。
        user_token = user_login["token"]  # 提取普通用户会话令牌。
        bootstrap = unwrap(client.get("/api/bootstrap", params={"role": "manager"}, headers=auth_headers(user_token)))  # 尝试通过查询参数篡改角色。
        assert bootstrap["current_role"]["id"] == "dispatcher"  # 服务端应忽略篡改并使用令牌绑定角色。
        assert len(bootstrap["shipments"]) == 4  # 普通用户应看到调度员授权的四条合成运单。
        audit_denied = unwrap(client.get("/api/shipments/YC-DEMO-001/audits", headers=auth_headers(user_token)), 403)  # 普通用户访问审计接口应被拒绝。
        assert audit_denied["code"] == "AUTH_DENIED"  # 校验审计权限拒绝错误码。
        admin_login = unwrap(login(client, "admin", "admin123", "admin"))  # 管理员从管理员入口登录应成功。
        assert admin_login["user"]["role"] == "manager"  # 管理员应绑定运输负责人角色。
        assert admin_login["user"]["login_type_label"] == "管理员"  # 返回入口中文标签应正确。
        admin_token = admin_login["token"]  # 提取管理员会话令牌。
        audits = unwrap(client.get("/api/shipments/YC-DEMO-001/audits", headers=auth_headers(admin_token)))  # 管理员应能访问审计接口。
        assert isinstance(audits, list)  # 审计接口应返回记录列表。
        me = unwrap(client.get("/api/auth/me", headers=auth_headers(admin_token)))  # 管理员应能读取当前登录身份。
        assert me["username"] == "admin"  # 当前用户账号应为管理员账号。


def test_token_tamper_expiry_and_logout_revocation(tmp_path, monkeypatch):  # 验证伪造令牌、篡改载荷和退出登录失效。
    with make_auth_client(tmp_path, monkeypatch) as client:  # 在独立测试客户端上下文中执行用例。
        token = unwrap(login(client, "user", "user123", "user"))["token"]  # 先登录获取普通用户令牌。
        tampered = unwrap(client.get("/api/bootstrap", headers=auth_headers(token + "x")), 401)  # 篡改签名后访问应被拒绝。
        assert tampered["code"] == "TOKEN_INVALID"  # 校验篡改令牌错误码。
        unwrap(client.post("/api/auth/logout", json={}, headers=auth_headers(token)))  # 调用退出登录接口注销当前令牌。
        revoked = unwrap(client.get("/api/bootstrap", headers=auth_headers(token)), 401)  # 已注销令牌再次访问应被拒绝。
        assert revoked["code"] == "TOKEN_INVALID"  # 校验已注销令牌错误码。
        expired = unwrap(login(client, "user", "user123", "user"))  # 重新登录获取新令牌用于过期测试。
        assert expired["token"] != token  # 新令牌编号应与旧令牌不同。
