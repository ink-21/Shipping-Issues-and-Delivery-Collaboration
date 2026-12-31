import json
import os
import re
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime
from uuid import uuid4

from .skills import suggest_assignment
from .knowledge import KnowledgeBase
from .store import ROLES, BusinessError

DEFAULT_KNOWLEDGE = KnowledgeBase()


def model_configured():
    """模型地址和模型名齐全时才允许尝试调用。"""
    return bool(os.getenv("MODEL_BASE_URL") and os.getenv("MODEL_NAME"))


def model_label(status):
    """按真实调用结果展示模式，配置成功不等于调用成功。"""
    return {
        "used": "大模型增强模式（已调用）",
        "fallback": "规则兜底（模型调用未采用）",
        "skipped": "规则模式（无需调用模型）",
    }.get(status, "规则演示模式（未配置模型）")


def extract_shipment_id(message):
    match = re.search(r"YC-[A-Z0-9-]+", message, re.IGNORECASE)
    return match.group(0).upper() if match else ""


def format_time(value):
    if not value:
        return "暂无记录"
    try:
        parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
        return parsed.astimezone().strftime("%Y/%m/%d %H:%M:%S")
    except ValueError:
        return str(value)


def select_intent(message):
    """使用可解释规则选择受限工具，不开放任意规划。"""
    has_shipment = bool(extract_shipment_id(message))
    if not has_shipment and re.search(r"指标|准时率|及时率|回执率", message):
        return "metrics"
    if re.search(r"列表|哪些运单|全部运单", message):
        return "list"
    if not has_shipment and re.search(r"知识|制度|规则|流程|权限|授权|边界|接管|留存|审计|去重|快照|误报率|口径|为什么|哪些字段|什么要求|如何处理|怎么处理", message):
        return "knowledge"
    if re.search(r"草稿|回复|答复客户|话术", message):
        return "draft"
    if re.search(r"分派|升级|处理人|路由", message):
        return "assignment"
    return "shipment"


def shipment_answer(shipment):
    events = shipment.get("events", [])
    latest = events[0] if events else None
    stale_text = "数据已待刷新，以下仅为历史记录，可能滞后。" if shipment.get("is_stale") else "数据在一个刷新周期内。"
    snapshot_text = f"当前为 {format_time(shipment.get('snapshot_captured_at'))} 的只读快照。" if shipment.get("read_only") else ""
    risk_text = f"已停止自动建议：{shipment.get('manual_takeover_reason')}；接手人：{shipment.get('manual_takeover_assignee') or '待确认'}。" if shipment.get("manual_takeover_reason") else ""
    evidence_text = f"最新{shipment.get('event_labels', {}).get(latest.get('event_type'), '事件')}：{latest.get('description')}" if latest else "暂无事件记录"
    return f"运单 {shipment['id']} 状态为“{shipment['status']}”。{evidence_text}。预计到达 {format_time(shipment.get('eta'))}，数据更新于 {format_time(shipment.get('data_updated_at'))}，置信度 {shipment.get('confidence', 0) * 100:.0f}%。{stale_text}{snapshot_text}{risk_text}"


def knowledge_answer(matches):
    if not matches:
        return "本地知识库没有检索到足够依据，我不能猜测。请补充“人工接管、分派、权限、审计、指标口径或接口恢复”等具体主题。"
    text = "\n".join(f"{index}. {item['content']}" for index, item in enumerate(matches[:2], 1))
    return f"{text}\n依据已列在下方引用中；以上内容来自合成访谈，生产规则仍需对应责任人确认。"


def review_model_answer(answer):
    """模型文本必须通过确定性红线审查后才能返回。"""
    if re.search(r"承诺.{0,8}(赔付|赔偿).{0,12}(元|块)|赔付\s*\d+\s*元|赔偿\s*\d+\s*元", answer, re.IGNORECASE):
        raise ValueError("模型输出触及赔付承诺红线")
    if re.search(r"已(自动)?(向客户)?(发送|外发|结算|扣罚|控制车辆|修改路线)", answer):
        raise ValueError("模型输出虚构了系统未执行的外部动作")
    return answer


def model_timeout_ms():
    try:
        configured = int(os.getenv("MODEL_TIMEOUT_MS", "90000"))
    except ValueError:
        configured = 90000
    return configured if 1000 <= configured <= 180000 else 90000


def call_model(message, tool_result, knowledge_results, intent):
    """调用 Ollama 原生或 OpenAI 兼容协议，不依赖额外 HTTP SDK。"""
    provider = os.getenv("MODEL_PROVIDER", "openai").lower()
    if provider not in {"ollama", "openai"}:
        raise ValueError("MODEL_PROVIDER 仅支持 ollama 或 openai")
    base_url = os.environ["MODEL_BASE_URL"].rstrip("/")
    parsed = urllib.parse.urlparse(base_url)
    endpoint = f"{parsed.scheme}://{parsed.netloc}/api/chat" if provider == "ollama" else f"{base_url}/chat/completions"
    knowledge_context = [{key: item.get(key) for key in ("id", "title", "content", "source", "evidence")} for item in knowledge_results]
    task_rule = "只能依据检索知识回答，保留对应 logistics-fXX 证据编号；没有依据就明确说不知道。直接给出一到三句最终答案。" if intent == "knowledge" else "只能依据工具 JSON 和检索知识答复；查单答复必须保留数据更新时间与置信度，待刷新或快照必须明示。直接给出最终答案。"
    messages = [
        {"role": "system", "content": f"你是远川物流查单与异常响应智能体。{task_rule}赔付、危险品、紧急事故及弱网、改地址、回执延迟、依据缺失必须停止自动建议并要求人工接管；不得自动外发、结算、控制车辆或承诺赔付金额。不做闲聊，不编造工具未执行的动作。"},
        {"role": "user", "content": f"用户问题：{message}\n工具结果：{json.dumps(tool_result, ensure_ascii=False)}\n检索知识：{json.dumps(knowledge_context, ensure_ascii=False)}"},
    ]
    body = {"model": os.environ["MODEL_NAME"], "messages": messages}
    if provider == "ollama":
        body.update({"stream": False, "think": False, "options": {"temperature": 0.1, "num_predict": 360}})
    else:
        body.update({"temperature": 0.1, "max_tokens": 360})
    headers = {"Content-Type": "application/json"}
    if os.getenv("MODEL_API_KEY"):
        headers["Authorization"] = f"Bearer {os.environ['MODEL_API_KEY']}"
    request = urllib.request.Request(endpoint, data=json.dumps(body, ensure_ascii=False).encode("utf-8"), headers=headers, method="POST")
    try:
        with urllib.request.urlopen(request, timeout=model_timeout_ms() / 1000) as response:
            payload = json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as error:
        raise ValueError(f"模型接口返回 {error.code}") from error
    except (urllib.error.URLError, TimeoutError, json.JSONDecodeError) as error:
        raise ValueError(f"模型调用失败：{error}") from error
    answer = payload.get("message", {}).get("content") if provider == "ollama" else payload.get("choices", [{}])[0].get("message", {}).get("content")
    if not answer:
        raise ValueError("模型接口未返回有效内容")
    return review_model_answer(answer.strip())


def run_agent(store, body, knowledge=DEFAULT_KNOWLEDGE):
    """执行鉴权、意图、检索、工具、生成和安全审查的完整工作流。"""
    run_id = str(uuid4())
    trace = []
    role = body.get("role") or "dispatcher"
    store.assert_role(role)
    trace.append({"step": "role_checked", "status": "completed", "detail": f"{ROLES[role]['name']} · {ROLES[role]['title']}"})
    message = str(body.get("message") or "").strip()
    if not message:
        raise BusinessError("VALIDATION_ERROR", "请输入要查询或处理的物流任务", 400)
    if len(message) > 1000:
        raise BusinessError("VALIDATION_ERROR", "单次任务不能超过 1000 字", 400)
    intent = select_intent(message)
    shipment_id = extract_shipment_id(message)
    trace.append({"step": "intent_selected", "status": "completed", "detail": intent})
    knowledge_results = knowledge.search(message, 3 if intent == "knowledge" else 2)
    retrieval_detail = "、".join(f"{item['id']}（{item['score']} 分）" for item in knowledge_results) if knowledge_results else "无匹配知识"
    trace.append({"step": "knowledge_retrieved", "status": "completed", "detail": retrieval_detail})
    tool_name = "get_shipment"
    tool_result = None
    answer = ""
    requires_confirmation = False
    can_enhance = True
    assignment = None

    if intent == "knowledge":
        tool_name = "search_knowledge"
        tool_result = {"matches": knowledge_results}
        answer = knowledge_answer(knowledge_results)
        can_enhance = bool(knowledge_results)
    elif intent == "list":
        tool_name = "list_shipments"
        tool_result = store.list_shipments(role)
        answer = f"当前可查看 {len(tool_result)} 条授权运单：" + "；".join(f"{item['id']}（{item['status']}{'，待刷新' if item['is_stale'] else ''}）" for item in tool_result) + "。" if tool_result else "当前角色没有可查看的授权运单。"
    elif intent == "metrics":
        tool_name = "get_metrics"
        tool_result = store.metrics(role)
        arrival = tool_result["arrival"]
        receipt = tool_result["receipt"]
        arrival_text = "暂无已到货样本" if arrival["rate"] is None else f"{arrival['rate']}%（{arrival['on_time']}/{arrival['total']}）"
        receipt_text = "暂无已到货样本" if receipt["rate"] is None else f"{receipt['rate']}%（{receipt['on_time']}/{receipt['total']}）"
        answer = f"当前授权样本共 {tool_result['sample_size']} 条。到货准时率：{arrival_text}；回执及时率：{receipt_text}。{tool_result['note']}"
    elif not shipment_id:
        tool_name = "clarify_shipment"
        answer = "请提供具体运单号，例如：YC-DEMO-001 到哪里？你也可以先问“我有哪些运单”。"
        can_enhance = False
    elif intent == "draft":
        tool_name = "draft_reply"
        tool_result = store.draft_reply(shipment_id, role)
        answer = f"{tool_result['draft']}\n该内容仅为草稿，须客服主管确认，系统不会自动发送。"
        requires_confirmation = True
    else:
        tool_result = store.get_shipment(shipment_id, role)
        answer = shipment_answer(tool_result)
        if intent == "assignment":
            tool_name = "suggest_assignment"
            can_enhance = False
            assignment, reason = suggest_assignment(tool_result, role)
            if assignment:
                requires_confirmation = True
                answer += (
                    f"\n分派建议：事件 {assignment['event_id']}，处理人 {assignment['assignee']}，"
                    f"截止 {format_time(assignment['due_at'])}（服务器时间）。"
                    f"{assignment['suggestion']}请核对后人工确认。"
                )
            else:
                answer += f"\n{reason}未创建待办。"

    trace.append({"step": "tool_executed", "status": "completed", "detail": tool_name})
    citations = [{"type": "tool", "id": tool_name}]
    if shipment_id and tool_name != "clarify_shipment":
        citations.append({"type": "shipment", "id": shipment_id})
    citations.extend({"type": "knowledge", "id": item["id"], "title": item["title"], "source": item["source"], "evidence": item["evidence"]} for item in knowledge_results)
    model_status = "fallback" if model_configured() else "not_configured"
    if not can_enhance:
        model_status = "skipped"
    if can_enhance and model_configured():
        try:
            answer = call_model(message, {"tool": tool_name, "result": tool_result, "boundary_answer": answer}, knowledge_results, intent)
            model_status = "used"
            trace.append({"step": "model_generated", "status": "completed", "detail": os.environ["MODEL_NAME"]})
        except Exception as error:
            answer = f"【模型未采用：{error}】\n{answer}"
            trace.append({"step": "model_fallback", "status": "warning", "detail": str(error)})
    else:
        trace.append({"step": "model_skipped", "status": "completed", "detail": "未配置模型" if can_enhance else "任务无需模型生成"})
    trace.append({"step": "safety_checked", "status": "completed", "detail": "权限、人工接管、签核与不外发边界保持有效"})
    return {
        "run_id": run_id,
        "mode": "model" if model_status == "used" else "rules",
        "mode_label": model_label(model_status),
        "model_status": model_status,
        "model_name": os.getenv("MODEL_NAME") if model_status == "used" else None,
        "intent": intent,
        "skill": tool_name,
        "assignment": assignment,
        "answer": answer,
        "citations": citations,
        "trace": trace,
        "requires_confirmation": requires_confirmation,
        "external_sent": False,
        "actor": ROLES[role]["name"],
    }
