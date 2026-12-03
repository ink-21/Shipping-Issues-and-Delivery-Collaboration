const test = require("node:test"); // 使用 Node.js 20 原生测试运行器，避免增加测试框架依赖。
const assert = require("node:assert/strict"); // 使用严格断言验证接口状态和业务字段。
const fs = require("node:fs"); // 加载文件系统模块以创建和清理临时数据库目录。
const os = require("node:os"); // 加载操作系统模块以获取允许写入的临时根目录。
const path = require("node:path"); // 加载路径模块以拼接测试数据库目录。
const { createApplication } = require("../src/app"); // 复用真实 HTTP 应用进行端到端接口测试。

test("远川物流智能体端到端业务验证", async (t) => { // 在单一父测试中按确定顺序验证共享业务状态。
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "logistics-agent-test-")); // 为测试创建独立临时 SQLite 目录。
  const { server } = await createApplication({ dataDir }); // 启动真实应用但不在工作区生成数据库。
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve)); // 绑定随机空闲端口以避免端口冲突。
  const address = server.address(); // 读取随机端口和监听地址。
  const base = `http://127.0.0.1:${address.port}`; // 构造测试请求基础 URL。

  async function request(route, options = {}) { // 封装带角色和统一 JSON 的测试请求。
    const method = options.method || "GET"; // 缺省请求方法为 GET。
    const role = options.role || "dispatcher"; // 缺省使用现场调度员角色。
    const url = new URL(route, base); // 构造指向随机测试端口的 URL。
    if (method === "GET") url.searchParams.set("role", role); // GET 请求通过查询参数注入演示角色。
    const response = await fetch(url, { method, headers: { "Content-Type": "application/json" }, body: method === "GET" ? undefined : JSON.stringify({ ...options.body, role }) }); // 发送真实 HTTP 请求。
    const payload = await response.json(); // 解析统一 JSON 响应。
    return { status: response.status, payload }; // 同时返回 HTTP 状态和响应体供断言。
  } // 结束测试请求函数。

  try { // 确保所有断言结束后都能关闭服务并清理临时数据库。
    await t.test("健康检查与智能体首页可访问", async () => { // 验证部署健康检查和单页应用入口。
      const health = await request("/api/health"); // 请求健康检查接口。
      assert.equal(health.status, 200); // 健康检查必须返回成功状态。
      assert.equal(health.payload.ok, true); // 健康检查必须使用统一成功结构。
      assert.equal(health.payload.data.database, "SQLite"); // 明确数据库为 SQLite 而非内存模拟。
      const page = await fetch(base); // 请求浏览器单页应用入口。
      assert.equal(page.status, 200); // 页面入口必须可访问。
      assert.match(await page.text(), /远川查单智能体/); // 页面必须包含可交互智能体身份。
    }); // 结束健康与首页测试。

    await t.test("智能体调用授权列表和运单聚合工具", async () => { // 验证自然语言任务确实调用后端工具。
      const list = await request("/api/agent/chat", { method: "POST", body: { message: "我有哪些运单？" } }); // 提交授权运单列表任务。
      assert.equal(list.status, 200); // 列表任务应成功。
      assert.equal(list.payload.data.mode, "rules"); // 未配置模型时必须明确处于规则演示模式。
      assert.equal(list.payload.data.citations[0].id, "list_shipments"); // 必须返回授权列表工具引用。
      assert.match(list.payload.data.answer, /YC-DEMO-001/); // 答复必须包含真实工具查到的演示运单。
      const query = await request("/api/agent/chat", { method: "POST", body: { message: "YC-DEMO-001 到哪里？" } }); // 提交单票查单任务。
      assert.equal(query.status, 200); // 查单任务应成功。
      assert.equal(query.payload.data.intent, "shipment"); // 意图必须识别为运单查询。
      assert.match(query.payload.data.answer, /置信度/); // 答复必须包含置信度。
      assert.match(query.payload.data.answer, /数据更新于/); // 答复必须包含数据更新时间。
      assert.equal(query.payload.data.external_sent, false); // 查单结果不得自动外发。
    }); // 结束智能体工具测试。

    await t.test("正常运单可生成草稿但不能自动外发", async () => { // 验证证据完整且新鲜的正常草稿路径。
      const result = await request("/api/agent/chat", { method: "POST", role: "service", body: { message: "为 YC-DEMO-001 生成客户回复草稿" } }); // 由客服主管请求草稿。
      assert.equal(result.status, 200); // 正常草稿请求应成功。
      assert.equal(result.payload.data.intent, "draft"); // 意图必须识别为回复草稿。
      assert.equal(result.payload.data.requires_confirmation, true); // 草稿必须要求人工确认。
      assert.match(result.payload.data.answer, /草稿，未发送/); // 草稿必须明确未发送状态。
      assert.equal(result.payload.data.external_sent, false); // 智能体不得自动外发。
    }); // 结束正常草稿测试。

    await t.test("过期数据停止自动建议", async () => { // 验证超过五分钟刷新周期的硬约束。
      const result = await request("/api/shipments/YC-DEMO-002/draft", { method: "POST", role: "service", body: {} }); // 请求过期弱网运单草稿。
      assert.equal(result.status, 409); // 过期数据必须返回冲突状态。
      assert.equal(result.payload.ok, false); // 错误响应必须标记失败。
      assert.equal(result.payload.error.code, "DATA_STALE"); // 必须返回稳定待刷新错误码。
    }); // 结束过期数据测试。

    await t.test("未授权角色不能读取运单或生成草稿", async () => { // 验证按运单授权和角色操作权限。
      const denied = await request("/api/shipments/YC-DEMO-002", { role: "carrier" }); // 承运商经理请求未授权运单。
      assert.equal(denied.status, 403); // 未授权查询必须返回禁止访问。
      assert.equal(denied.payload.error.code, "AUTH_DENIED"); // 必须返回稳定授权错误码。
      const draftDenied = await request("/api/shipments/YC-DEMO-001/draft", { method: "POST", role: "manager", body: {} }); // 运输负责人请求无权限草稿操作。
      assert.equal(draftDenied.status, 403); // 角色越权必须返回禁止访问。
      assert.equal(draftDenied.payload.error.code, "AUTH_DENIED"); // 草稿操作也必须经过后端角色校验。
    }); // 结束权限测试。

    let riskEvent; // 保存高风险事件请求体供重复补齐测试复用。
    await t.test("高风险事件强制人工接管且重复事件不生成待办", async () => { // 验证危险品红线和业务编号幂等。
      riskEvent = { event_id: "TEST-DANGEROUS-001", event_type: "DANGEROUS_GOODS", description: "合成危险品处置测试事件", source: "自动化测试", occurred_at: new Date().toISOString(), evidence_complete: true }; // 构造危险品异常事件。
      const first = await request("/api/shipments/YC-DEMO-001/events", { method: "POST", body: riskEvent }); // 首次登记高风险事件。
      assert.equal(first.status, 201); // 首次事件登记应创建成功。
      assert.equal(first.payload.data.duplicate, false); // 首次事件不能标记为重复。
      assert.match(first.payload.data.manual_takeover_reason, /危险品/); // 高风险事件必须返回人工接管原因。
      const duplicate = await request("/api/shipments/YC-DEMO-001/events", { method: "POST", body: riskEvent }); // 使用相同业务编号模拟恢复后补齐。
      assert.equal(duplicate.payload.data.duplicate, true); // 相同业务编号必须被去重。
      const detail = await request("/api/shipments/YC-DEMO-001"); // 查询去重后的事件数量。
      assert.equal(detail.payload.data.events.filter((event) => event.id === riskEvent.event_id).length, 1); // 同一业务事件只能存在一条。
      const blocked = await request("/api/shipments/YC-DEMO-001/draft", { method: "POST", role: "service", body: {} }); // 高风险事件后请求自动草稿。
      assert.equal(blocked.status, 409); // 未接管前必须阻止自动草稿。
      assert.equal(blocked.payload.error.code, "COMPLIANCE_BLOCKED"); // 必须返回稳定合规拦截错误码。
    }); // 结束高风险与去重测试。

    await t.test("分派必须人工确认并包含完整字段", async () => { // 验证分派硬要求与人工接管前置。
      const baseAssignment = { event_id: riskEvent.event_id, assignee: "傅景", due_at: new Date(Date.now() + 3600000).toISOString(), return_reason: "无", suggestion: "按安全流程处置" }; // 构造完整分派字段。
      const unconfirmed = await request("/api/shipments/YC-DEMO-001/assignments", { method: "POST", body: { ...baseAssignment, confirmed: false } }); // 提交未确认分派。
      assert.equal(unconfirmed.payload.error.code, "CONFIRM_REQUIRED"); // 未确认分派不得生效。
      const blocked = await request("/api/shipments/YC-DEMO-001/assignments", { method: "POST", body: { ...baseAssignment, confirmed: true } }); // 未接管前提交已确认分派。
      assert.equal(blocked.payload.error.code, "COMPLIANCE_BLOCKED"); // 高风险分派必须先完成人工接管。
      const takeover = await request("/api/shipments/YC-DEMO-001/takeover", { method: "POST", role: "compliance", body: { reason: "危险品处置，执行安全流程", assignee: "傅景" } }); // 合规主管确认人工接管。
      assert.equal(takeover.status, 201); // 人工接管应保存成功。
      assert.ok(takeover.payload.data.confirmed_at); // 接管必须包含服务端确认时间。
      const confirmed = await request("/api/shipments/YC-DEMO-001/assignments", { method: "POST", body: { ...baseAssignment, confirmed: true } }); // 接管后确认完整分派。
      assert.equal(confirmed.status, 201); // 接管后分派应保存成功。
      assert.equal(confirmed.payload.data.return_reason, "无"); // 退回原因必须作为独立字段保存。
      assert.equal(confirmed.payload.data.assignee, "傅景"); // 处理人必须正确保存。
    }); // 结束分派硬要求测试。

    await t.test("人工接管后回复仍需客服签核且不自动外发", async () => { // 验证高风险人工处理链的最后一步。
      const result = await request("/api/shipments/YC-DEMO-001/replies", { method: "POST", role: "service", body: { draft: "已由傅景人工接管，请等待安全主管核对后回复，本内容不代表赔付承诺。", confirmed: true } }); // 客服主管签核人工回复。
      assert.equal(result.status, 201); // 完成接管后人工回复应可签核。
      assert.equal(result.payload.data.status, "已确认未发送"); // 回复状态必须明确未外发。
      assert.equal(result.payload.data.external_sent, false); // 系统不得执行自动外发。
    }); // 结束人工回复签核测试。

    await t.test("TMS 中断后仅返回只读快照并拒绝新建议", async () => { // 验证接口故障快照与停止建议机制。
      const offline = await request("/api/system/tms", { method: "POST", role: "engineer", body: { available: false } }); // 工程师模拟 TMS 中断。
      assert.equal(offline.status, 200); // 工程师状态切换应成功。
      const detail = await request("/api/shipments/YC-DEMO-001"); // 中断后查询运单。
      assert.equal(detail.payload.data.read_only, true); // 返回结果必须标记只读。
      assert.equal(detail.payload.data.is_stale, true); // 历史快照必须标记待刷新。
      assert.ok(detail.payload.data.snapshot_captured_at); // 快照必须带保存时间。
      const agent = await request("/api/agent/chat", { method: "POST", body: { message: "YC-DEMO-001 到哪里？" } }); // 中断后通过智能体查单。
      assert.match(agent.payload.data.answer, /只读快照/); // 智能体必须披露只读快照状态。
      const blocked = await request("/api/shipments/YC-DEMO-001/events", { method: "POST", body: { ...riskEvent, event_id: "TEST-OFFLINE-001" } }); // 中断时尝试登记新事件。
      assert.equal(blocked.status, 503); // 中断期间必须拒绝伪实时写入。
      assert.equal(blocked.payload.error.code, "SYSTEM_UNAVAILABLE"); // 必须返回系统不可用错误码。
      const online = await request("/api/system/tms", { method: "POST", role: "engineer", body: { available: true } }); // 恢复 TMS 接口。
      assert.equal(online.payload.data.available, true); // 恢复后接口状态必须可用。
    }); // 结束接口故障测试。

    await t.test("到货与回执分离统计且不判定验收", async () => { // 验证指标样本和未决口径提示。
      const result = await request("/api/bootstrap", { role: "manager" }); // 获取运输负责人指标。
      assert.equal(result.status, 200); // 指标初始化应成功。
      assert.equal(result.payload.data.metrics.arrival.total, 2); // 合成样本中只有两条已到货运单。
      assert.equal(result.payload.data.metrics.receipt.total, 2); // 回执指标使用独立分子但相同已到货样本范围。
      assert.equal(result.payload.data.metrics.arrival.on_time, 1); // 一条已到货运单按计划前到达。
      assert.equal(result.payload.data.metrics.receipt.on_time, 1); // 一条已到货运单在演示窗口内上传回执。
      assert.match(result.payload.data.metrics.note, /不据此判定验收/); // 指标必须明确不做验收判定。
    }); // 结束分离指标测试。

    await t.test("审计日志包含版本建议修正与签核人", async () => { // 验证完整处理过程可重建。
      const result = await request("/api/shipments/YC-DEMO-001/audits", { role: "compliance" }); // 合规主管查询高风险运单审计。
      assert.equal(result.status, 200); // 合规角色应可读取审计。
      assert.ok(result.payload.data.length >= 4); // 草稿、异常、接管、分派和回复应形成多条审计。
      assert.ok(result.payload.data.every((item) => item.actor && item.suggestion && item.correction && item.version)); // 每条记录必须包含签核人、建议、修正和版本。
    }); // 结束审计链测试。
  } finally { // 无论断言成功或失败都释放测试资源。
    await new Promise((resolve) => server.close(resolve)); // 关闭随机端口 HTTP 服务。
    fs.rmSync(dataDir, { recursive: true, force: true }); // 删除临时 SQLite 数据库和目录。
  } // 结束测试资源清理。
}); // 结束完整端到端业务验证。
