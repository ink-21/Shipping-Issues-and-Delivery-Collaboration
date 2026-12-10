const { randomUUID } = require("node:crypto"); // 为每次任务生成可追踪运行编号，便于演示和测试定位同一次执行过程。
const { ROLES, BusinessError } = require("./store"); // 复用角色定义和统一业务异常以返回真实权限上下文。
const { KnowledgeBase } = require("./knowledge"); // 接入本地可追溯知识检索，为模型提供带证据编号的上下文。

const defaultKnowledge = new KnowledgeBase(); // 全进程共享只读知识库，避免每次对话重复读取磁盘。

function modelConfigured() { // 判断 OpenAI 兼容模型接入所需的地址与模型名是否完整。
  return Boolean(process.env.MODEL_BASE_URL && process.env.MODEL_NAME); // 本地 Ollama 不要求密钥，云端密钥仅作为可选请求头读取。
} // 结束模型配置检查函数。

function modelLabel(status) { // 根据真实调用结果显示运行模式，配置完成不等于模型调用成功。
  if (status === "used") return "大模型增强模式（已调用）"; // 只有收到并通过安全审查的模型答复才标记已调用。
  if (status === "fallback") return "规则兜底（模型调用未采用）"; // 模型故障或输出越界时明确披露降级。
  if (status === "skipped") return "规则模式（无需调用模型）"; // 缺少运单号等澄清任务不浪费模型调用。
  return "规则演示模式（未配置模型）"; // 未配置时绝不伪装为大模型结果。
} // 结束运行模式标签函数。

function extractShipmentId(message) { // 从自然语言中提取符合演示编号格式的运单号。
  const match = message.match(/YC-[A-Z0-9-]+/i); // 支持用户输入大小写形式的 YC 业务编号。
  return match ? match[0].toUpperCase() : ""; // 未找到编号时返回空字符串并由意图逻辑处理。
} // 结束运单号提取函数。

function formatTime(value) { // 将 ISO 时间转换为便于人工核对的本地时间文本。
  return value ? new Date(value).toLocaleString("zh-CN", { hour12: false }) : "暂无记录"; // 空时间在答复中明确显示为暂无记录。
} // 结束时间格式化函数。

function selectIntent(message) { // 根据明确的任务关键词识别受限业务意图，不开放多轮闲聊。
  const hasShipment = Boolean(extractShipmentId(message)); // 带运单号的问题优先使用实时运单工具，避免只返回通用知识。
  if (!hasShipment && /指标|准时率|及时率|回执率/.test(message)) return "metrics"; // 不带运单号的指标问题调用分离统计工具。
  if (/列表|哪些运单|全部运单/.test(message)) return "list"; // 列表请求调用授权运单查询工具。
  if (!hasShipment && /知识|制度|规则|流程|权限|授权|边界|接管|留存|审计|去重|快照|误报率|口径|为什么|哪些字段|什么要求|如何处理|怎么处理/.test(message)) return "knowledge"; // 制度类问题优先进入检索增强问答，避免被动作词误导为运单操作。
  if (/草稿|回复|答复客户|话术/.test(message)) return "draft"; // 回复请求调用带合规检查的草稿工具。
  if (/分派|升级|处理人|路由/.test(message)) return "assignment"; // 分派请求只生成建议，绝不自动生效。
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

function knowledgeAnswer(matches) { // 将检索片段整理为规则模式也可独立使用的有依据答复。
  if (!matches.length) return "本地知识库没有检索到足够依据，我不能猜测。请补充“人工接管、分派、权限、审计、指标口径或接口恢复”等具体主题。"; // 无召回时明确拒答而不是让模型自由补写。
  const text = matches.slice(0, 2).map((item, index) => `${index + 1}. ${item.content}`).join("\n"); // 最多使用两条核心知识，避免拼接整库造成答案冗长。
  return `${text}\n依据已列在下方引用中；以上内容来自合成访谈，生产规则仍需对应责任人确认。`; // 保留合成证据边界，不将目标值描述为生产事实。
} // 结束知识答复生成函数。

function reviewModelAnswer(answer) { // 在模型文本返回用户前执行确定性安全审查。
  if (/承诺.{0,8}(赔付|赔偿).{0,12}(元|块)|赔付\s*\d+\s*元|赔偿\s*\d+\s*元/i.test(answer)) throw new Error("模型输出触及赔付承诺红线"); // 金额承诺不能因模型表达自然就直接展示。
  if (/已(自动)?(向客户)?(发送|外发|结算|扣罚|控制车辆|修改路线)/.test(answer)) throw new Error("模型输出虚构了系统未执行的外部动作"); // 工具没有外发、结算或车辆控制能力，模型不得声称动作已经发生。
  return answer; // 通过审查的文本才允许作为大模型答复返回。
} // 结束模型输出审查函数。

async function callModel(message, toolResult, knowledgeResults, intent) { // 调用 Ollama 原生或 OpenAI 兼容接口，将工具和检索上下文转换为受约束自然语言。
  const provider = (process.env.MODEL_PROVIDER || "openai").toLowerCase(); // 默认保留通用协议，本地 Ollama 可显式选择原生接口以关闭长推理。
  if (!['ollama', 'openai'].includes(provider)) throw new Error("MODEL_PROVIDER 仅支持 ollama 或 openai"); // 未知协议立即失败，避免向错误地址发送业务上下文。
  const baseUrl = process.env.MODEL_BASE_URL.replace(/\/$/, ""); // 清理地址末尾斜杠，兼容 /v1 和原生服务地址。
  const endpoint = provider === "ollama" ? `${new URL(baseUrl).origin}/api/chat` : `${baseUrl}/chat/completions`; // Ollama 使用原生 /api/chat，云端继续使用标准聊天补全地址。
  const headers = { "Content-Type": "application/json" }; // 本地 Ollama 仅需要 JSON 请求头。
  if (process.env.MODEL_API_KEY) headers.Authorization = `Bearer ${process.env.MODEL_API_KEY}`; // 仅在显式配置时发送密钥，避免向本地服务发送空凭据。
  const knowledgeContext = knowledgeResults.map((item) => ({ id: item.id, title: item.title, content: item.content, source: item.source, evidence: item.evidence })); // 只向模型提供检索到的必要知识片段。
  const taskRule = intent === "knowledge" ? "只能依据检索知识回答，保留对应 logistics-fXX 证据编号；没有依据就明确说不知道。直接给出一到三句最终答案。" : "只能依据工具 JSON 和检索知识答复；查单答复必须保留数据更新时间与置信度，待刷新或快照必须明示。直接给出最终答案。"; // 按任务类型约束回答证据来源并减少冗长输出。
  const messages = [{ role: "system", content: `你是远川物流查单与异常响应智能体。${taskRule}赔付、危险品、紧急事故及弱网、改地址、回执延迟、依据缺失必须停止自动建议并要求人工接管；不得自动外发、结算、控制车辆或承诺赔付金额。不做闲聊，不编造工具未执行的动作。` }, { role: "user", content: `用户问题：${message}\n工具结果：${JSON.stringify(toolResult)}\n检索知识：${JSON.stringify(knowledgeContext)}` }]; // 两种协议复用同一组受约束消息。
  const configuredTimeout = Number(process.env.MODEL_TIMEOUT_MS || 90000); // 本地小模型冷启动可能超过三十秒，默认保留九十秒并允许环境覆盖。
  const timeoutMs = Number.isFinite(configuredTimeout) && configuredTimeout >= 1000 && configuredTimeout <= 180000 ? configuredTimeout : 90000; // 将外部超时配置限制在合理范围，非法值回退到明确默认值。
  const requestBody = provider === "ollama" ? { model: process.env.MODEL_NAME, stream: false, think: false, messages, options: { temperature: 0.1, num_predict: 360 } } : { model: process.env.MODEL_NAME, temperature: 0.1, max_tokens: 360, messages }; // 原生 Ollama 关闭推理字段，避免 token 预算耗尽仍没有正式答案。
  const response = await fetch(endpoint, { method: "POST", headers, body: JSON.stringify(requestBody), signal: AbortSignal.timeout(timeoutMs) }); // 使用可配置超时与输出上限，避免本地模型无限阻塞或生成冗长文本。
  if (!response.ok) throw new Error(`模型接口返回 ${response.status}`); // 模型故障向上返回明确错误，不伪造模型答复。
  const payload = await response.json(); // 解析所选协议的标准响应体。
  const answer = provider === "ollama" ? payload.message && payload.message.content : payload.choices && payload.choices[0] && payload.choices[0].message && payload.choices[0].message.content; // 分别读取 Ollama 原生消息或 OpenAI 第一条候选消息。
  if (!answer) throw new Error("模型接口未返回有效内容"); // 空内容不能作为有效智能体结果，尤其不把推理字段冒充正式答案。
  return reviewModelAnswer(answer.trim()); // 返回通过边界审查的模型文本。
} // 结束模型调用函数。

async function runAgent(store, body, knowledge = defaultKnowledge) { // 执行可追踪的受限 Agent 工作流：鉴权、规划、检索、工具、生成和安全审查。
  const runId = randomUUID(); // 为本次运行建立唯一编号，界面执行轨迹与测试使用该编号关联步骤。
  const trace = []; // 按实际执行顺序记录步骤，不伪造未发生的模型或工具调用。
  const role = body.role; // 保存当前演示角色用于所有工具授权校验。
  store.assertRole(role); // 未知角色不能调用任何智能体工具。
  trace.push({ step: "role_checked", status: "completed", detail: `${ROLES[role].name} · ${ROLES[role].title}` }); // 权限上下文是后续工具执行的前置条件。
  const message = typeof body.message === "string" ? body.message.trim() : ""; // 读取并清理用户任务文本。
  if (!message) throw new BusinessError("VALIDATION_ERROR", "请输入要查询或处理的物流任务", 400); // 空消息无需调用模型或数据库工具。
  if (message.length > 1000) throw new BusinessError("VALIDATION_ERROR", "单次任务不能超过 1000 字", 400); // 限制任务文本长度以避免不必要模型消耗。
  const intent = selectIntent(message); // 识别本次任务允许使用的工具。
  const shipmentId = extractShipmentId(message); // 提取用户明确指定的运单号。
  trace.push({ step: "intent_selected", status: "completed", detail: intent }); // 保存可解释的受限规划结果。
  const knowledgeResults = knowledge.search(message, intent === "knowledge" ? 3 : 2); // 所有生成任务都可使用检索知识，知识问答最多保留三条。
  trace.push({ step: "knowledge_retrieved", status: "completed", detail: knowledgeResults.length ? knowledgeResults.map((item) => `${item.id}（${item.score} 分）`).join("、") : "无匹配知识" }); // 公开实际召回文档和透明得分。
  let toolName = "get_shipment"; // 默认工具为运单聚合查询。
  let toolResult = null; // 保存结构化工具结果供规则和模型两种模式共同使用。
  let answer = ""; // 保存最终智能体答复。
  let requiresConfirmation = false; // 标记结果是否需要后续人工确认。
  let canEnhance = true; // 澄清和空召回等任务无需再调用模型。
  if (intent === "knowledge") { // 处理制度、权限与流程类检索增强问答。
    toolName = "search_knowledge"; // 记录真实执行的本地知识检索工具。
    toolResult = { matches: knowledgeResults }; // 将完整来源和证据编号作为工具结果保存。
    answer = knowledgeAnswer(knowledgeResults); // 规则模式优先直接依据召回片段作答。
    canEnhance = knowledgeResults.length > 0; // 没有检索依据时禁止模型自由生成。
  } else if (intent === "list") { // 处理授权运单列表意图。
    toolName = "list_shipments"; // 记录实际调用工具名称。
    toolResult = store.listShipments(role); // 数据层自动执行按角色和运单授权过滤。
    answer = toolResult.length ? `当前可查看 ${toolResult.length} 条授权运单：${toolResult.map((item) => `${item.id}（${item.status}${item.is_stale ? "，待刷新" : ""}）`).join("；")}。` : "当前角色没有可查看的授权运单。"; // 列表结果不包含未授权数据。
  } else if (intent === "metrics") { // 处理到货与回执指标意图。
    toolName = "get_metrics"; // 记录分离指标工具名称。
    toolResult = store.metrics(role); // 计算当前角色授权范围内的两类独立指标。
    answer = `当前授权样本共 ${toolResult.sample_size} 条。到货准时率：${toolResult.arrival.rate === null ? "暂无已到货样本" : `${toolResult.arrival.rate}%（${toolResult.arrival.on_time}/${toolResult.arrival.total}）`}；回执及时率：${toolResult.receipt.rate === null ? "暂无已到货样本" : `${toolResult.receipt.rate}%（${toolResult.receipt.on_time}/${toolResult.receipt.total}）`}。${toolResult.note}`; // 指标结果不做未固定口径的达标判断。
  } else if (!shipmentId) { // 查单、草稿和分派任务缺少运单号时进行澄清。
    toolName = "clarify_shipment"; // 记录本次没有执行运单工具，只返回参数澄清。
    answer = "请提供具体运单号，例如：YC-DEMO-001 到哪里？你也可以先问“我有哪些运单”。"; // 缺少关键参数时明确追问而不是猜测一条运单。
    canEnhance = false; // 简单澄清不需要消耗模型调用。
  } else if (intent === "draft") { // 处理回复草稿意图。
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
  } // 结束受限工具执行分支。
  trace.push({ step: "tool_executed", status: "completed", detail: toolName }); // 工具名称与结构化结果共同构成答复依据。
  const citations = [{ type: "tool", id: toolName }]; // 每次答复都标注实际执行的工具。
  if (shipmentId && toolName !== "clarify_shipment") citations.push({ type: "shipment", id: shipmentId }); // 只有真正查询运单后才添加运单引用。
  for (const item of knowledgeResults) citations.push({ type: "knowledge", id: item.id, title: item.title, source: item.source, evidence: item.evidence }); // 将知识来源与证据编号一并返回给界面。
  let modelStatus = modelConfigured() ? "fallback" : "not_configured"; // 配置只代表允许尝试，最终状态由实际调用结果覆盖。
  if (!canEnhance) modelStatus = "skipped"; // 澄清或空召回任务明确跳过模型。
  if (canEnhance && modelConfigured()) { // 配置完整且存在依据时才调用大模型增强表达。
    try { // 模型故障不能影响规则工具结果的可追溯性。
      answer = await callModel(message, { tool: toolName, result: toolResult, boundary_answer: answer }, knowledgeResults, intent); // 模型只能依据工具 JSON、知识片段和边界答复生成文本。
      modelStatus = "used"; // 只有成功返回并通过审查才记录真实模型调用。
      trace.push({ step: "model_generated", status: "completed", detail: process.env.MODEL_NAME }); // 保存实际使用的模型名称。
    } catch (error) { // 模型不可用或输出被拦截时明确告知并保留规则结果。
      answer = `【模型未采用：${error.message}】\n${answer}`; // 不静默伪装成模型成功，也不丢弃已执行的工具结果。
      trace.push({ step: "model_fallback", status: "warning", detail: error.message }); // 执行轨迹中保留降级原因。
    } // 结束模型异常处理。
  } else { // 未配置或无需模型时记录跳过原因。
    trace.push({ step: "model_skipped", status: "completed", detail: canEnhance ? "未配置模型" : "任务无需模型生成" }); // 不让界面把规则答复误认为模型输出。
  } // 结束可选模型增强分支。
  trace.push({ step: "safety_checked", status: "completed", detail: "权限、人工接管、签核与不外发边界保持有效" }); // 最终答复仍由确定性后端规则兜底。
  return { run_id: runId, mode: modelStatus === "used" ? "model" : "rules", mode_label: modelLabel(modelStatus), model_status: modelStatus, model_name: modelStatus === "used" ? process.env.MODEL_NAME : null, intent, answer, citations, trace, requires_confirmation: requiresConfirmation, external_sent: false, actor: ROLES[role].name }; // 返回真实模式、证据、执行轨迹和未外发状态。
} // 结束智能体执行函数。

module.exports = { runAgent, modelConfigured, selectIntent, reviewModelAnswer }; // 导出智能体入口与可独立验证的规划、安全审查函数。
