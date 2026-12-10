const http = require("node:http"); // 使用 Node.js 20 原生 HTTP 服务，减少生产依赖和部署复杂度。
const fs = require("node:fs"); // 加载文件系统模块以读取浏览器静态资源。
const path = require("node:path"); // 加载路径模块以定位 public 目录。
const { Store, BusinessError, ROLES, EVENT_LABELS } = require("./store"); // 复用数据仓库、业务异常和角色事件定义。
const { runAgent, modelConfigured } = require("./agent"); // 接入任务型智能体编排和模型配置状态。
const { KnowledgeBase } = require("./knowledge"); // 接入本地知识检索，为知识接口与智能体提供同源证据。

const publicDir = path.join(__dirname, "..", "public"); // 计算静态页面目录的绝对路径。
const staticFiles = { "/": "index.html", "/index.html": "index.html", "/app.js": "app.js", "/styles.css": "styles.css" }; // 使用白名单映射静态资源以阻止路径穿越。
const mimeTypes = { "index.html": "text/html; charset=utf-8", "app.js": "text/javascript; charset=utf-8", "styles.css": "text/css; charset=utf-8" }; // 为每种静态资源声明正确内容类型。

function sendJson(response, status, payload) { // 按统一结构发送 API JSON 响应。
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }); // 设置 JSON 编码并禁止缓存业务数据。
  response.end(JSON.stringify(payload)); // 序列化统一响应体并结束响应。
} // 结束 JSON 响应函数。

function sendSuccess(response, data, status = 200) { // 发送成功响应并保持统一字段结构。
  sendJson(response, status, { ok: true, data, error: null }); // 成功时 error 固定为空。
} // 结束成功响应函数。

function sendError(response, error) { // 将业务异常或未知异常转换为统一错误响应。
  const status = error instanceof BusinessError ? error.status : 500; // 业务异常使用指定状态，其余异常使用服务器错误。
  const code = error instanceof BusinessError ? error.code : "INTERNAL_ERROR"; // 业务异常保留稳定错误码，其余异常隐藏内部细节。
  const message = error instanceof BusinessError ? error.message : "服务器处理失败，请稍后重试"; // 未知异常不向客户端泄露堆栈。
  sendJson(response, status, { ok: false, data: null, error: { code, msg: message } }); // 失败时 data 固定为空。
} // 结束错误响应函数。

async function readJson(request) { // 有大小限制地读取并解析请求 JSON。
  const chunks = []; // 保存请求体数据块。
  let size = 0; // 记录请求体总字节数。
  for await (const chunk of request) { // 异步读取请求流以避免一次性占用大量内存。
    size += chunk.length; // 累加当前数据块长度。
    if (size > 1024 * 1024) throw new BusinessError("PAYLOAD_TOO_LARGE", "请求体不能超过 1MB", 413); // 超限请求立即拒绝。
    chunks.push(chunk); // 保存通过大小检查的数据块。
  } // 结束请求体读取循环。
  const text = Buffer.concat(chunks).toString("utf8"); // 将全部数据块合并为 UTF-8 文本。
  if (!text) return {}; // 空请求体按空对象处理，具体必填校验交由业务层完成。
  try { // 捕获 JSON 语法错误并转换为稳定业务错误。
    return JSON.parse(text); // 返回解析后的请求对象。
  } catch { // 只处理 JSON 解析失败。
    throw new BusinessError("INVALID_JSON", "请求体不是有效 JSON", 400); // 返回明确的参数格式错误。
  } // 结束 JSON 解析异常处理。
} // 结束请求 JSON 读取函数。

function serveStatic(response, pathname) { // 按白名单提供静态页面资源。
  const filename = staticFiles[pathname]; // 将请求路径映射到允许的文件名。
  if (!filename) { // 处理未登记的静态路径。
    response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }); // 返回纯文本 404 状态。
    response.end("页面不存在"); // 不暴露服务器文件系统路径。
    return; // 结束未命中资源处理。
  } // 结束静态资源白名单校验。
  const content = fs.readFileSync(path.join(publicDir, filename)); // 同步读取少量静态文件以保持路由实现简单。
  response.writeHead(200, { "Content-Type": mimeTypes[filename], "Cache-Control": "no-cache" }); // 返回正确内容类型并允许协商缓存。
  response.end(content); // 将静态资源发送给浏览器。
} // 结束静态资源服务函数。

async function handleApi(request, response, url, store, knowledge) { // 处理所有以 /api 开头的业务请求。
  const method = request.method; // 保存 HTTP 方法用于路由匹配。
  const pathname = url.pathname; // 保存不含查询参数的请求路径。
  const role = url.searchParams.get("role") || "dispatcher"; // 演示环境通过角色参数切换身份，生产环境应由认证令牌决定。
  if (method === "GET" && pathname === "/api/health") { // 匹配部署平台和容器健康检查。
    sendSuccess(response, { status: "up", service: "远川物流智能体", database: "SQLite", node: process.version, agent_model_configured: modelConfigured(), knowledge_documents: knowledge.stats().documents, time: new Date().toISOString() }); // 返回进程、数据库和真实能力配置信息。
    return; // 结束健康检查路由。
  } // 结束健康检查匹配。
  if (method === "GET" && pathname === "/api/bootstrap") { // 匹配页面初始化数据请求。
    store.assertRole(role); // 页面初始化也必须使用有效角色。
    const shipments = store.listShipments(role); // 查询当前角色被授权的运单。
    sendSuccess(response, { roles: Object.entries(ROLES).map(([id, value]) => ({ id, ...value })), current_role: { id: role, ...ROLES[role] }, shipments, metrics: store.metrics(role), event_types: Object.entries(EVENT_LABELS).map(([id, label]) => ({ id, label })), system_available: store.systemAvailable(), agent_mode: modelConfigured() ? "model" : "rules", agent_mode_label: modelConfigured() ? "大模型已配置（待调用验证）" : "规则演示模式（未配置模型）", knowledge: knowledge.stats(), agent_capabilities: ["list_shipments", "get_shipment", "get_metrics", "draft_reply", "suggest_assignment", "search_knowledge"], demo: true }); // 一次返回页面所需角色、运单、指标、知识库和智能体能力。
    return; // 结束页面初始化路由。
  } // 结束页面初始化匹配。
  if (method === "GET" && pathname === "/api/knowledge/search") { // 匹配可独立验证的知识检索请求。
    store.assertRole(role); // 知识检索也要求有效演示角色，保持 API 权限行为一致。
    const query = (url.searchParams.get("q") || "").trim(); // 读取并清理自然语言检索词。
    if (!query) throw new BusinessError("VALIDATION_ERROR", "q 不能为空", 400); // 空检索不返回任意知识文档。
    if (query.length > 200) throw new BusinessError("VALIDATION_ERROR", "检索词不能超过 200 字", 400); // 限制外部输入长度以控制检索开销。
    sendSuccess(response, { query, matches: knowledge.search(query, 3), stats: knowledge.stats() }); // 返回透明得分、命中词元和原始证据引用。
    return; // 结束知识检索路由。
  } // 结束知识检索匹配。
  if (method === "POST" && pathname === "/api/system/tms") { // 匹配 TMS 中断与恢复模拟请求。
    const body = await readJson(request); // 读取角色和目标状态。
    if (typeof body.available !== "boolean") throw new BusinessError("VALIDATION_ERROR", "available 必须是布尔值"); // 防止字符串造成状态误判。
    sendSuccess(response, store.setSystem(body.available, body.role)); // 由数据层执行工程师权限校验并保存状态。
    return; // 结束接口状态路由。
  } // 结束接口状态匹配。
  if (method === "POST" && pathname === "/api/agent/chat") { // 匹配任务型智能体对话请求。
    const body = await readJson(request); // 读取用户任务和当前演示角色。
    sendSuccess(response, await runAgent(store, body, knowledge)); // 执行意图识别、知识检索、工具调用、合规检查和可选模型增强。
    return; // 结束智能体对话路由。
  } // 结束智能体对话匹配。
  const match = pathname.match(/^\/api\/shipments\/([^/]+)(?:\/([a-z]+))?$/); // 匹配运单详情及其单一子资源路径。
  if (!match) throw new BusinessError("NOT_FOUND", "接口不存在", 404); // 未匹配路径返回统一 404。
  const shipmentId = decodeURIComponent(match[1]); // 解码路径中的运单编号。
  const resource = match[2] || "detail"; // 没有子资源时按运单详情处理。
  if (method === "GET" && resource === "detail") { // 匹配运单聚合详情查询。
    sendSuccess(response, store.getShipment(shipmentId, role)); // 返回当前数据或故障只读快照。
    return; // 结束运单详情路由。
  } // 结束运单详情匹配。
  if (method === "GET" && resource === "audits") { // 匹配运单审计查询。
    sendSuccess(response, store.listAudits(shipmentId, role)); // 数据层会校验审计查看权限。
    return; // 结束审计查询路由。
  } // 结束审计查询匹配。
  if (method === "POST") { // 仅对写操作解析 JSON 请求体。
    const body = await readJson(request); // 读取写操作的角色和业务字段。
    if (resource === "events") { // 匹配异常事件登记与去重补齐。
      sendSuccess(response, store.addEvent(shipmentId, body), 201); // 返回事件登记结果和人工接管状态。
      return; // 结束异常登记路由。
    } // 结束异常事件匹配。
    if (resource === "draft") { // 匹配回复草稿生成请求。
      sendSuccess(response, store.draftReply(shipmentId, body.role)); // 返回未确认且不外发的草稿。
      return; // 结束草稿生成路由。
    } // 结束草稿生成匹配。
    if (resource === "replies") { // 匹配人工回复签核请求。
      sendSuccess(response, store.confirmReply(shipmentId, body), 201); // 保存已确认但未发送的回复。
      return; // 结束回复签核路由。
    } // 结束回复签核匹配。
    if (resource === "assignments") { // 匹配结构化分派签核请求。
      sendSuccess(response, store.confirmAssignment(shipmentId, body), 201); // 保存处理人、截止时间和退回原因。
      return; // 结束分派签核路由。
    } // 结束分派签核匹配。
    if (resource === "takeover") { // 匹配人工接管确认请求。
      sendSuccess(response, store.takeover(shipmentId, body), 201); // 保存接管原因、接手人和确认时间。
      return; // 结束人工接管路由。
    } // 结束人工接管匹配。
  } // 结束写操作请求体处理。
  throw new BusinessError("NOT_FOUND", "接口不存在", 404); // 已匹配运单但方法或子资源不支持时返回 404。
} // 结束 API 路由函数。

async function createApplication(options = {}) { // 创建可测试也可直接启动的 HTTP 应用。
  const dataDir = options.dataDir || process.env.DATA_DIR || path.join(process.cwd(), "data"); // 允许测试、容器和本地分别指定数据库目录。
  const store = await Store.create(dataDir); // 初始化 SQLite 数据库和演示数据。
  const knowledge = options.knowledge || new KnowledgeBase(); // 允许测试注入小型知识库，生产默认加载项目内正式合成语料。
  const server = http.createServer(async (request, response) => { // 创建单进程 HTTP 服务。
    try { // 统一捕获路由、参数和业务异常。
      const url = new URL(request.url, "http://localhost"); // 使用固定基址解析请求路径，基址不参与业务授权。
      if (url.pathname.startsWith("/api/")) await handleApi(request, response, url, store, knowledge); // 将 API 请求交给业务路由并共享只读知识库。
      else if (request.method === "GET") serveStatic(response, url.pathname); // 仅允许 GET 请求访问静态页面。
      else throw new BusinessError("METHOD_NOT_ALLOWED", "静态资源仅支持 GET", 405); // 拒绝静态路径上的写操作。
    } catch (error) { // 捕获所有未在路由内处理的异常。
      sendError(response, error); // 使用统一错误结构返回客户端。
    } // 结束请求异常处理。
  }); // 结束 HTTP 服务创建。
  return { server, store }; // 返回服务器和数据仓库供启动脚本及测试使用。
} // 结束应用工厂函数。

module.exports = { createApplication }; // 导出应用工厂，便于自动化测试绑定随机空闲端口。
