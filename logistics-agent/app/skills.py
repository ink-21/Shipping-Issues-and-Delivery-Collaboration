"""确定性分派规则。只读取已经过权限过滤的运单，不写入待办。"""
from datetime import datetime, timedelta, timezone

from .store import ROLES, Store, _parse_datetime

# 课程演示时限，按生成建议的时间起算。
ROUTES = {
    "QUEUE": ("carrier", 60, "联系卸货点核实排队进度，反馈预计卸货时间。"),
    "ROAD_BLOCK": ("dispatcher", 30, "核实封路范围和预计恢复时间，提交调度复核。"),
}


def suggest_assignment(shipment, role):
    if role not in ("dispatcher", "service"):
        return None, "仅现场调度员或客服主管可以发起分派。"
    if shipment.get("read_only") or shipment["is_stale"]:
        return None, "当前为只读快照或数据待刷新，请先核对最新状态。"
    if shipment["manual_takeover_reason"]:
        return None, "该运单需人工处理，请核对接管记录。"

    assigned = {item["event_id"] for item in shipment["assignments"]}
    candidates = [event for event in shipment["events"]
                  if event["event_type"] in ROUTES and event["id"] not in assigned]
    if not candidates:
        return None, "没有待分派的排队或封路异常。"
    event = max(candidates, key=lambda item: _parse_datetime(item["occurred_at"]))
    if Store.manual_reason(shipment, event):
        return None, "异常依据不完整，请先人工核对。"
    owner, minutes, action = ROUTES[event["event_type"]]
    due = datetime.now(timezone.utc) + timedelta(minutes=minutes)
    return {
        "shipment_id": shipment["id"],
        "event_id": event["id"],
        "assignee": ROLES[owner]["name"],
        "due_at": due.isoformat(),
        "return_reason": "无",
        "suggestion": action,
    }, ""
