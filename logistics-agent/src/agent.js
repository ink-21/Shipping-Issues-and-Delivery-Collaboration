const { ROLES, BusinessError } = require("./store"); // 复用角色定义和统一业务异常以返回真实权限上下文。

function modelConfigured() { // 判断 OpenAI 兼容模型接入所需的三个环境变量是否完整。
  return Boolean(process.env.MODEL_BASE_URL && process.env.MODEL_API_KEY && process.env.MODEL_NAME); // 缺少任意配置都不得宣称大模型已接入。
} // 结束模型配置检查函数。

function extractShipmentId(message) { // 从自然语言中提取符合演示编号格式的运单号。
  const match = message.match(/YC-[A-Z0-9-]+/i); // 支持用户输入大小写形式的 YC 业务编号。
  return match ? match[0].toUpperCase() : ""; // 未找到编号时返回空字符串并由意图逻辑处理。
} // 结束运单号提取函数。

function formatTime(value) { // 将 ISO 时间转换为便于人工核对的本地时间文本。
  return value ? new Date(value).toLocaleString("zh-CN", { hour12: false }) : "暂无记录"; // 空时间在答复中明确显示为暂无记录。
} // 结束时间格式化函数。

function selectIntent(message) { // 根据明确的任务关键词识别受限业务意图，不开放多轮闲聊。
  if (/指标|准时率|及时率|回执率/.test(message)) return "metrics"; // 指标问题调用分离统计工具。
  if (/草稿|回复|答复客户|话术/.test(message)) return "draft"; // 回复请求调用带合规检查的草稿工具。
  if (/分派|升级|处理人|路由/.test(message)) return "assignment"; // 分派请求只生成建议，绝不自动生效。
  if (/列表|哪些运单|全部运单/.test(message)) return "list"; // 列表请求调用授权运单查询工具。
  return "shipment"; // 默认按单票查单处理并聚合可追溯证据。
} // 结束业务意图识别函数。

function shipmentAnswer(shipment) { // 根据聚合运单生成带时间、置信度和风险提示的可追溯答复。
  const latest = shipment.events[0]; // 取最新事件作为当前答复的直接依据。
  const staleText = shipment.is_stale ? "数据已待刷新，以下仅为历史记录，可能滞后。" : "数据在一个刷新周期内。"; // 过期数据必须显式披露。
  const snapshotText = shipment.read_only ? `当前为 ${formatTime(shipment.snapshot_captured_at)} 的只读快照。` : ""; // 接口故障时说明快照时间。
  const riskText = shipment.manual_takeover_reason ? `已停止自动建议：${shipment.manual_takeover_reason}；接手人：${shipment.manual_takeover_assignee || "待确认"}。` : ""; // 风险事件只提示人工接管，不生成自动承诺。
  const evidenceText = latest ? `最新${shipment.event_labels[latest.event_type] || "事件"}：${latest.description}` : "暂无事件记录"; // 答复关联原始异常描述。
  return `运单 ${shipment.id} 状态为“${shipment.status}”。${evidenceText}。预计到达 ${formatTime(shipment.eta)}，数据更新于 ${formatTime(shipment.data_updated_at)}，置信度 ${(shipment.confidence * 100).toFixed(0)}%。${staleText}${snapshotText}${riskText}`; // 组合状态、证据、时效和人工接管边界。
} // 结束运单答复生成函数。

async function callModel(message, toolResult) { // 可选调用 OpenAI 兼容接口，将结构化工具结果转换为自然语言。
  const endpoint = `${process.env.MODEL_BASE_URL.replace(/\/$/, "")}/chat/completions`; // 拼接标准聊天补全地址且不泄露密钥。
  const response = await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${process.env.MODEL_API_KEY}` }, body: JSON.stringify({ model: process.env.MODEL_NAME, temperature: 0.1, messages: [{ role: "system", content: "你是远川物流查单与异常响应智能体。只能依据给定工具 JSON 答复，不得猜测。答复必须保留数据更新时间与置信度；待刷新或快照必须明示；赔付、危险品、紧急事故及弱网、改地址、回执延迟、依据缺失必须停止自动建议并要求人工接管；不得自动外发、结算、控制车辆或承诺赔付金额。不做闲聊。" }, { role: "user", content: `用户问题：${message}\n工具结果：${JSON.stringify(toolResult)}` }] }), signal: AbortSignal.timeout(20000) }); // 二十秒超时避免模型接口阻塞整个 Web 进程。
  if (!response.ok) throw new Error(`模型接口返回 ${response.status}`); // 模型故障向上返回明确错误，不伪造模型答复。
  const payload = await response.json(); // 解析 OpenAI 兼容响应体。
  const answer = payload.choices && payload.choices[0] && payload.choices[0].message && payload.choices[0].message.content; // 读取第一条模型消息。
  if (!answer) throw new Error("模型接口未返回有效内容"); // 空内容不能作为有效智能体结果。
  if (/承诺.{0,8}(赔付|赔偿).{0,12}(元|块)|赔付\s*\d+\s*元|赔偿\s*\d+\s*元/i.test(answer)) throw new Error("模型输出触及赔付承诺红线"); // 对模型输出做赔付金额安全审查，命中即拦截。
  return answer; // 返回通过边界审查的模型文本。
} // 结束模型调用函数。

async function runAgent(store, body) { // 执行单轮任务型智能体流程：识别意图、调用工具、合规生成答复。
  const role = body.role; // 保存当前演示角色用于所有工具授权校验。
  store.assertRole(role); // 未知角色不能调用任何智能体工具。
  const message = typeof body.message === "string" ? body.message.trim() : ""; // 读取并清理用户任务文本。
  if (!message) { // 空消息无需调用模型或数据库工具。
    throw new BusinessError("VALIDATION_ERROR", "请输入要查询或处理的物流任务", 400); // 使用统一业务异常返回空任务提示。
  } // 结束空消息校验。
  if (message.length > 1000) { // 限制任务文本长度以避免不必要模型消耗。
    throw new BusinessError("VALIDATION_ERROR", "单次任务不能超过 1000 字", 400); // 使用统一业务异常限制单次任务长度。
  } // 结束消息长度校验。
  const intent = selectIntent(message); // 识别本次任务允许使用的工具。
  const shipmentId = extractShipmentId(message); // 提取用户明确指定的运单号。
  let toolName = "get_shipment"; // 默认工具为运单聚合查询。
  let toolResult; // 保存结构化工具结果供规则和模型两种模式共同使用。
  let answer = ""; // 保存最终智能体答复。
  let requiresConfirmation = false; // 标记结果是否需要后续人工确认。
  if (intent === "list") { // 处理授权运单列表意图。
    toolName = "list_shipments"; // 记录实际调用工具名称。
    toolResult = store.listShipments(role); // 数据层自动执行按角色和运单授权过滤。
    answer = toolResult.length ? `当前可查看 ${toolResult.length} 条授权运单：${toolResult.map((item) => `${item.id}（${item.status}${item.is_stale ? "，待刷新" : ""}）`).join("；")}。` : "当前角色没有可查看的授权运单。"; // 列表结果不包含未授权数据。
  } else if (intent === "metrics") { // 处理到货与回执指标意图。
    toolName = "get_metrics"; // 记录分离指标工具名称。
    toolResult = store.metrics(role); // 计算当前角色授权范围内的两类独立指标。
    answer = `当前授权样本共 ${toolResult.sample_size} 条。到货准时率：${toolResult.arrival.rate === null ? "暂无已到货样本" : `${toolResult.arrival.rate}%（${toolResult.arrival.on_time}/${toolResult.arrival.total}）`}；回执及时率：${toolResult.receipt.rate === null ? "暂无已到货样本" : `${toolResult.receipt.rate}%（${toolResult.receipt.on_time}/${toolResult.receipt.total}）`}。${toolResult.note}`; // 指标结果不做未固定口径的达标判断。
  } else { // 处理需要具体运单编号的查单、草稿和分派意图。
    if (!shipmentId) { // 无编号时返回可操作的下一步，而不是猜测一条运单。
      return { mode: modelConfigured() ? "model" : "rules", mode_label: modelConfigured() ? "大模型增强模式" : "规则演示模式（未配置模型）", intent, answer: "请提供具体运单号，例如：YC-DEMO-001 到哪里？你也可以先问“我有哪些运单”。", citations: [], requires_confirmation: false, external_sent: false }; // 缺少关键参数时明确追问。
    } // 结束运单号必填检查。
    if (intent === "draft") { // 处理回复草稿意图。
      toolName = "draft_reply"; // 记录草稿工具名称。
      toolResult = store.draftReply(shipmentId, role); // 复用后端新鲜度、证据完整性和人工接管硬约束。
      answer = `${toolResult.draft}\n该内容仅为草稿，须客服主管确认，系统不会自动发送。`; // 明确草稿的人工确认与外发边界。
      requiresConfirmation = true; // 草稿需要人工签核。
    } else { // 处理查单与分派建议意图。
      toolName = "get_shipment"; // 记录运单聚合工具名称。
      toolResult = store.getShipment(shipmentId, role); // 获取实时聚合或故障只读快照。
      answer = shipmentAnswer(toolResult); // 生成带证据和新鲜度的基础答复。
      if (intent === "assignment") { // 在查单基础上追加结构化分派建议。
        toolName = "suggest_assignment"; // 标记最终工具为分派建议而非实际分派。
        if (toolResult.read_only || toolResult.is_stale || toolResult.manual_takeover_reason) { // 风险或过期数据不允许自动路由建议。
          answer += "\n当前不满足自动分派建议条件，请先人工核对并完成接管；系统未创建任何待办。"; // 明确停止建议且没有副作用。
        } else { // 正常证据仅生成待人工确认的分派字段。
          const latest = toolResult.events[0]; // 取最新异常作为建议关联编号。
          toolResult = { shipment: toolResult, suggestion: { event_id: latest.id, assignee: "叶书", due_at: "请在页面中选择明确截止时间", return_reason: "无", status: "待人工确认" } }; // 返回结构化建议但不写入分派表。
          answer += `\n分派建议：关联事件 ${latest.id}，建议处理人叶书，退回原因“无”；请在“回复与分派”中填写截止时间并人工确认。`; // 建议不包含自动生效行为。
          requiresConfirmation = true; // 分派建议必须人工确认。
        } // 结束正常分派建议分支。
      } // 结束分派意图处理。
    } // 结束查单与分派分支。
  } // 结束具体运单任务分支。
  const citations = shipmentId ? [{ type: "shipment", id: shipmentId }, { type: "tool", id: toolName }] : [{ type: "tool", id: toolName }]; // 返回运单和工具引用供界面展示依据。
  if (modelConfigured()) { // 配置完整时才调用大模型增强表达。
    try { // 模型故障不能影响规则工具结果的可追溯性。
      answer = await callModel(message, { tool: toolName, result: toolResult, boundary_answer: answer }); // 模型只能依据工具 JSON 和边界答复生成文本。
    } catch (error) { // 模型不可用或输出被拦截时明确告知并保留规则结果。
      answer = `【模型未采用：${error.message}】\n${answer}`; // 不静默伪装成模型成功，也不丢弃已执行的工具结果。
    } // 结束模型异常处理。
  } // 结束可选模型增强分支。
  return { mode: modelConfigured() ? "model" : "rules", mode_label: modelConfigured() ? "大模型增强模式" : "规则演示模式（未配置模型）", intent, answer, citations, requires_confirmation: requiresConfirmation, external_sent: false, actor: ROLES[role].name }; // 返回模式、答复、引用和未外发状态。
} // 结束智能体执行函数。

module.exports = { runAgent, modelConfigured }; // 导出智能体入口和模型配置状态供 HTTP 路由使用。
