from __future__ import annotations  # 启用延迟注解以兼容现代类型写法。

import base64  # 用于对令牌载荷和签名进行 URL 安全编码。
import hashlib  # 用于计算 HMAC-SHA256 签名摘要。
import hmac  # 用于常量时间比较密码和签名，降低时序攻击风险。
import json  # 用于序列化与解析令牌载荷。
import os  # 用于读取部署平台注入的账号和密钥环境变量。
import secrets  # 用于生成随机令牌编号和默认会话密钥。
import time  # 用于生成令牌签发与过期时间戳。

from .store import BusinessError, ROLES  # 复用业务异常和既有业务角色定义。

LOGIN_TYPE_LABELS = {"admin": "管理员", "user": "普通用户"}  # 定义两个登录入口的中文标签。


def _env_text(name: str, default: str) -> str:  # 读取环境变量并在为空时回退默认值。
    value = os.getenv(name)  # 获取部署平台注入的环境变量。
    return value.strip() if isinstance(value, str) and value.strip() else default  # 忽略空白值并使用默认值。


def account_definitions() -> dict[str, dict[str, str]]:  # 根据环境变量构造管理员和普通用户两个演示账号。
    admin_username = _env_text("ADMIN_USERNAME", "admin")  # 管理员账号默认 admin，可在部署平台覆盖。
    user_username = _env_text("USER_USERNAME", "user")  # 普通用户账号默认 user，可在部署平台覆盖。
    return {  # 返回以账号名为键的账号定义映射。
        admin_username: {  # 定义管理员账号信息。
            "username": admin_username,  # 保存管理员登录账号。
            "password": _env_text("ADMIN_PASSWORD", "admin123"),  # 管理员默认密码，可在部署平台覆盖。
            "login_type": "admin",  # 标记该账号只能从管理员入口登录。
            "role": "manager",  # 管理员映射为运输负责人角色以获得审计与全量运单查看权限。
            "display_name": "系统管理员",  # 提供登录后展示的身份名称。
        },  # 结束管理员账号定义。
        user_username: {  # 定义普通用户账号信息。
            "username": user_username,  # 保存普通用户登录账号。
            "password": _env_text("USER_PASSWORD", "user123"),  # 普通用户默认密码，可在部署平台覆盖。
            "login_type": "user",  # 标记该账号只能从普通用户入口登录。
            "role": "dispatcher",  # 普通用户映射为现场调度员角色以执行日常查单和异常登记。
            "display_name": "普通用户",  # 提供登录后展示的身份名称。
        },  # 结束普通用户账号定义。
    }  # 结束账号定义映射。


class AuthManager:  # 封装登录校验、令牌签发、令牌验证与退出注销逻辑。
    def __init__(self, secret: str | None = None, ttl_seconds: int = 8 * 60 * 60) -> None:  # 初始化签名密钥、有效期和注销集合。
        self.secret = (secret or os.getenv("SESSION_SECRET") or secrets.token_hex(32)).encode("utf-8")  # 优先使用平台密钥，否则生成进程级随机密钥。
        self.ttl_seconds = ttl_seconds  # 保存令牌默认有效秒数。
        self.revoked: dict[str, int] = {}  # 记录已退出登录的令牌编号及其过期时间。

    @staticmethod
    def _b64encode(raw: bytes) -> str:  # 将字节编码为无填充 URL 安全字符串。
        return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")  # 去掉等号便于放入 Authorization 请求头。

    @staticmethod
    def _b64decode(text: str) -> bytes:  # 将 URL 安全字符串还原为字节。
        padding = "=" * (-len(text) % 4)  # 补齐 Base64 解码所需的等号。
        return base64.urlsafe_b64decode(text + padding)  # 返回补齐后的解码结果。

    def _sign(self, payload_text: str) -> str:  # 对载荷文本计算 HMAC-SHA256 签名。
        digest = hmac.new(self.secret, payload_text.encode("utf-8"), hashlib.sha256).digest()  # 生成不可伪造的签名摘要。
        return self._b64encode(digest)  # 将签名编码为可放入令牌的字符串。

    @staticmethod
    def _user_from_payload(payload: dict) -> dict:  # 将令牌载荷转换为返回给前端的用户信息。
        role_info = ROLES.get(payload.get("role", ""), {})  # 读取映射角色的姓名和岗位信息。
        kind = payload.get("kind", "")  # 读取登录入口类型。
        return {  # 返回统一的用户信息结构。
            "username": payload.get("sub", ""),  # 返回登录账号。
            "login_type": kind,  # 返回登录入口类型。
            "login_type_label": LOGIN_TYPE_LABELS.get(kind, ""),  # 返回入口中文标签。
            "display_name": payload.get("display_name", ""),  # 返回展示身份名称。
            "role": payload.get("role", ""),  # 返回服务端绑定的业务角色。
            "role_name": role_info.get("name", ""),  # 返回角色对应人员姓名。
            "role_title": role_info.get("title", ""),  # 返回角色对应岗位名称。
        }  # 结束用户信息结构。

    def login(self, username: str, password: str, login_type: str) -> dict:  # 校验登录入口、账号与密码并签发会话令牌。
        if login_type not in LOGIN_TYPE_LABELS:  # 拒绝未知的登录入口类型。
            raise BusinessError("VALIDATION_ERROR", "登录入口类型无效", 400)  # 返回参数校验错误。
        accounts = account_definitions()  # 每次登录读取最新账号配置以支持环境变量覆盖。
        account = accounts.get(username)  # 按账号名查找对应账号。
        password_ok = account is not None and hmac.compare_digest(account["password"].encode("utf-8"), password.encode("utf-8"))  # 使用常量时间比较校验密码。
        if not password_ok:  # 账号不存在或密码错误时统一返回模糊提示。
            raise BusinessError("AUTH_FAILED", "账号或密码错误", 401)  # 返回登录失败错误。
        if account["login_type"] != login_type:  # 检查账号是否属于当前选择的登录窗口。
            label = LOGIN_TYPE_LABELS.get(login_type, login_type)  # 读取当前入口的中文名称。
            raise BusinessError("AUTH_DENIED", f"该账号不能从{label}入口登录", 403)  # 阻止跨入口登录。
        now = int(time.time())  # 记录当前 Unix 时间戳用于计算过期时间。
        payload = {  # 构造令牌载荷。
            "sub": account["username"],  # 保存登录账号。
            "kind": account["login_type"],  # 保存登录入口类型。
            "role": account["role"],  # 保存服务端绑定的业务角色。
            "display_name": account["display_name"],  # 保存登录后展示的身份名称。
            "iat": now,  # 记录令牌签发时间。
            "exp": now + self.ttl_seconds,  # 记录令牌过期时间。
            "jti": secrets.token_urlsafe(12),  # 生成唯一令牌编号用于退出登录注销。
        }  # 结束令牌载荷构造。
        payload_text = self._b64encode(json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))  # 将载荷序列化并编码为字符串。
        token = f"{payload_text}.{self._sign(payload_text)}"  # 拼接载荷与签名形成完整令牌。
        return {"token": token, "token_type": "Bearer", "expires_in": self.ttl_seconds, "user": self._user_from_payload(payload)}  # 返回完整登录结果。

    def verify(self, token: str) -> dict:  # 校验令牌签名、有效期和注销状态。
        if not isinstance(token, str) or token.count(".") != 1:  # 检查令牌格式是否合法。
            raise BusinessError("TOKEN_INVALID", "登录凭证格式无效，请重新登录", 401)  # 返回令牌无效错误。
        payload_text, signature = token.split(".", 1)  # 拆分载荷与签名两部分。
        if not hmac.compare_digest(signature, self._sign(payload_text)):  # 使用常量时间比较验证签名。
            raise BusinessError("TOKEN_INVALID", "登录凭证签名无效，请重新登录", 401)  # 返回签名校验失败错误。
        try:  # 捕获载荷解析异常。
            payload = json.loads(self._b64decode(payload_text).decode("utf-8"))  # 解码并解析令牌载荷。
        except (ValueError, UnicodeDecodeError):  # 处理损坏或非法载荷。
            raise BusinessError("TOKEN_INVALID", "登录凭证无法解析，请重新登录", 401)  # 返回令牌无效错误。
        if not isinstance(payload, dict) or payload.get("role") not in ROLES:  # 检查载荷结构和角色是否合法。
            raise BusinessError("TOKEN_INVALID", "登录凭证内容无效，请重新登录", 401)  # 返回令牌无效错误。
        if int(payload.get("exp", 0)) <= int(time.time()):  # 检查令牌是否已过期。
            raise BusinessError("TOKEN_EXPIRED", "登录已过期，请重新登录", 401)  # 返回令牌过期错误。
        self.revoked = {key: value for key, value in self.revoked.items() if value > int(time.time())}  # 清理已过期的注销记录。
        if payload.get("jti") in self.revoked:  # 检查令牌是否已通过退出登录注销。
            raise BusinessError("TOKEN_INVALID", "登录已退出，请重新登录", 401)  # 返回已注销错误。
        return payload  # 返回校验通过的令牌载荷。

    def logout(self, payload: dict) -> None:  # 将当前令牌编号加入注销集合。
        jti = payload.get("jti")  # 读取令牌唯一编号。
        if jti:  # 仅在令牌包含编号时记录注销。
            self.revoked[str(jti)] = int(payload.get("exp", time.time() + self.ttl_seconds))  # 记录注销编号直到原过期时间。

    @staticmethod
    def me(payload: dict) -> dict:  # 根据已校验令牌返回当前登录用户信息。
        return AuthManager._user_from_payload(payload)  # 复用统一的用户信息转换逻辑。
