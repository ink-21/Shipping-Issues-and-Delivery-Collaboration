import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from app.main import create_app


def unwrap(response, status=200):
    """同时校验 HTTP 状态和统一响应信封。"""
    assert response.status_code == status, response.text
    payload = response.json()
    if 200 <= status < 300:
        assert payload["ok"] is True
        assert payload["error"] is None
        return payload["data"]
    assert payload["ok"] is False
    assert payload["data"] is None
    return payload["error"]


@pytest.fixture
def client(tmp_path, monkeypatch):
    """每个用例使用独立数据库，并隔离开发者本机模型环境。"""
    for key in ("MODEL_PROVIDER", "MODEL_BASE_URL", "MODEL_NAME", "MODEL_API_KEY", "MODEL_TIMEOUT_MS"):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv("AUTH_REQUIRED", "0")  # 既有角色权限回归用例沿用显式角色参数，登录鉴权由独立用例验证。
    application = create_app(str(tmp_path / "data"))
    with TestClient(application, raise_server_exceptions=False) as test_client:
        yield test_client
