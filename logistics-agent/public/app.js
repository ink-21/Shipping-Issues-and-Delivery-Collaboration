const state = { role: "dispatcher", token: sessionStorage.getItem("yc_auth_token") || "", user: null, loginType: "user", bootstrap: null, current: null, toastTimer: null }; // 保存登录令牌、当前用户、登录入口和页面数据。
const byId = (id) => document.getElementById(id); // 提供简短的 DOM 元素查询入口。
const LOGIN_COPY = { user: { title: "普通用户登录", desc: "使用现场调度员账号登录，可查单、登记异常并生成回复草稿。", hint: "演示账号：user / user123", placeholder: "请输入普通用户账号" }, admin: { title: "管理员登录", desc: "使用管理员账号登录，可查看全部授权运单、指标与审计日志。", hint: "演示账号：admin / admin123", placeholder: "请输入管理员账号" } }; // 定义两个登录入口的标题、说明、演示账号和占位提示。

function escapeHtml(value) { // 转义动态文本，防止异常描述或回复内容注入 HTML。
  return String(value ?? "").replace(/[&<>'"]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" })[char]); // 将特殊字符替换为安全 HTML 实体。
} // 结束 HTML 转义函数。

function formatTime(value) { // 将后端 ISO 时间转换为中文本地时间。
  return value ? new Date(value).toLocaleString("zh-CN", { hour12: false }) : "暂无记录"; // 空时间统一显示暂无记录。
} // 结束时间格式化函数。

function toLocalInput(date) { // 将 Date 转换为 datetime-local 控件所需的本地格式。
  const offset = date.getTimezoneOffset() * 60000; // 计算本地时区相对 UTC 的毫秒偏移。
  return new Date(date.getTime() - offset).toISOString().slice(0, 16); // 输出不包含秒和时区的本地时间字符串。
} // 结束日期输入格式转换函数。

async function api(path, options = {}) { // 封装统一 API 请求、会话令牌注入和错误处理。
  const method = options.method || "GET"; // 缺省使用 GET 方法读取数据。
  const url = new URL(path, window.location.origin); // 基于当前站点构造同源 API 地址。
  const isAuthPath = path.startsWith("/api/auth/"); // 登录、会话恢复和退出接口不注入业务角色字段。
  if (method === "GET" && !isAuthPath) url.searchParams.set("role", state.role); // 非鉴权 GET 请求继续携带当前角色以兼容后端参数校验。
  const body = method === "GET" ? undefined : JSON.stringify(isAuthPath ? { ...options.body } : { ...options.body, role: state.role }); // 鉴权请求只发送自身字段，业务写请求才注入角色。
  const headers = body ? { "Content-Type": "application/json" } : {}; // 有请求体时声明 JSON 内容类型。
  if (state.token) headers.Authorization = `Bearer ${state.token}`; // 已登录时附加 Bearer 会话令牌。
  const response = await fetch(url, { method, headers, body }); // 发送同源请求并携带会话令牌。
  const payload = await response.json(); // 解析后端统一响应结构。
  if (!payload.ok) { // 将业务错误转换为前端可识别异常。
    const error = new Error(payload.error.msg); // 使用后端用户提示创建错误。
    error.code = payload.error.code; // 保留稳定业务错误码用于界面诊断。
    if (response.status === 401 && path !== "/api/auth/login") { // 会话缺失、过期或失效时回到登录页。
      clearSession(); // 清除本地失效令牌与用户信息。
      showLogin(error.message); // 显示登录页并提示重新登录。
    } // 结束会话失效处理。
    throw error; // 交由具体交互逻辑展示。
  } // 结束业务错误处理。
  return payload.data; // 仅返回统一结构中的业务数据。
} // 结束 API 请求函数。

function showToast(message, isError = false) { // 显示短暂全局操作反馈。
  clearTimeout(state.toastTimer); // 清除前一条消息的自动隐藏计时器。
  byId("toast").textContent = message; // 使用 textContent 避免消息内容注入。
  byId("toast").className = `toast show${isError ? " error" : ""}`; // 设置成功或错误视觉状态。
  state.toastTimer = setTimeout(() => { byId("toast").className = "toast"; }, 4200); // 四点二秒后自动隐藏消息。
} // 结束全局消息函数。

function showError(error) { // 按统一格式展示业务错误码和说明。
  showToast(`${error.code || "REQUEST_FAILED"}：${error.message}`, true); // 将错误码与后端提示一起显示。
} // 结束错误展示函数。

function setLoginType(type) { // 切换管理员或普通用户登录入口。
  state.loginType = type === "admin" ? "admin" : "user"; // 归一化入口类型并写入状态。
  document.querySelectorAll(".login-tab").forEach((tab) => { // 遍历两个入口按钮更新选中态。
    const active = tab.dataset.loginType === state.loginType; // 判断当前按钮是否属于选中入口。
    tab.classList.toggle("active", active); // 切换按钮高亮样式。
    tab.setAttribute("aria-selected", active ? "true" : "false"); // 同步无障碍选中状态。
  }); // 结束入口按钮更新。
  const copy = LOGIN_COPY[state.loginType]; // 读取当前入口对应文案。
  byId("login-title").textContent = copy.title; // 更新表单标题。
  byId("login-desc").textContent = copy.desc; // 更新表单说明。
  byId("login-hint").textContent = copy.hint; // 更新演示账号提示。
  byId("login-error").classList.add("hidden"); // 切换入口时清除上一条错误提示。
  byId("login-username").placeholder = copy.placeholder; // 更新账号输入框占位提示。
} // 结束登录入口切换函数。

function showLoginError(message) { // 在登录表单内显示明确错误。
  const box = byId("login-error"); // 获取登录错误提示容器。
  box.textContent = message || ""; // 写入错误文案。
  box.classList.toggle("hidden", !message); // 有错误时显示提示区域。
} // 结束登录错误展示函数。

function showLogin(message = "") { // 显示登录页并隐藏业务工作台。
  byId("login-screen").classList.remove("hidden"); // 显示双入口登录页。
  byId("app-root").classList.add("hidden"); // 隐藏业务工作台。
  showLoginError(message); // 显示可选的会话提示信息。
  byId("login-password").value = ""; // 清空密码框避免残留敏感输入。
  setTimeout(() => byId("login-username").focus(), 0); // 登录页显示后将焦点移到账号输入框。
} // 结束登录页展示函数。

function clearSession() { // 清除本地登录令牌与用户状态。
  state.token = ""; // 清空内存中的令牌。
  state.user = null; // 清空内存中的用户信息。
  state.role = "dispatcher"; // 恢复默认角色避免残留上一账号权限。
  sessionStorage.removeItem("yc_auth_token"); // 清除浏览器会话存储中的令牌。
} // 结束会话清理函数。

function updateUserBadge() { // 在顶部栏展示当前登录身份和业务角色。
  const user = state.user; // 读取当前登录用户信息。
  if (!user) { byId("user-badge").textContent = ""; return; } // 未登录时不显示身份文本。
  byId("user-badge").textContent = `${user.display_name} · ${user.role_title}（${user.role_name}）`; // 组合身份、岗位和姓名展示。
  byId("user-badge").className = `user-badge${user.login_type === "admin" ? " admin" : ""}`; // 管理员使用独立视觉标记。
} // 结束登录身份渲染函数。

async function enterApp(user) { // 登录成功或会话恢复后进入业务工作台。
  state.user = user; // 保存当前登录用户信息。
  state.role = user.role; // 使用服务端绑定的业务角色。
  updateUserBadge(); // 更新顶部栏登录身份。
  byId("login-screen").classList.add("hidden"); // 隐藏登录页。
  byId("app-root").classList.remove("hidden"); // 显示业务工作台。
  showLoginError(""); // 清除登录页残留错误。
  try { // 捕获初始化数据加载失败。
    await loadBootstrap(); // 加载当前角色授权数据并选中首条运单。
  } catch (error) { // 初始化失败时保留工作台并提示明确错误。
    showError(error); // 显示可诊断的初始化错误。
  } // 结束初始化加载异常处理。
} // 结束进入工作台函数。

async function submitLogin(event) { // 提交登录表单并调用后端账号校验接口。
  event.preventDefault(); // 阻止表单默认提交刷新页面。
  const username = byId("login-username").value.trim(); // 读取并去除账号首尾空白。
  const password = byId("login-password").value; // 读取登录密码。
  if (!username || !password) { showLoginError("请输入账号和密码"); return; } // 前端先拦截空账号或空密码。
  byId("login-submit").disabled = true; // 请求期间禁用按钮避免重复提交。
  byId("login-submit").textContent = "正在校验…"; // 显示真实校验等待状态。
  try { // 捕获账号、密码、入口不匹配等错误。
    const result = await api("/api/auth/login", { method: "POST", body: { username, password, login_type: state.loginType } }); // 调用后端登录接口校验账号密码和入口类型。
    state.token = result.token; // 保存后端签发的会话令牌。
    sessionStorage.setItem("yc_auth_token", result.token); // 将令牌写入当前浏览器会话存储。
    byId("login-password").value = ""; // 登录成功后清空密码输入。
    await enterApp(result.user); // 按服务端返回的用户身份进入工作台。
  } catch (error) { // 处理账号密码错误或入口不匹配。
    showLoginError(error.message); // 在登录表单内展示明确错误。
  } finally { // 无论成功失败都恢复按钮状态。
    byId("login-submit").disabled = false; // 重新启用登录按钮。
    byId("login-submit").textContent = "登录"; // 恢复按钮默认文案。
  } // 结束登录请求状态恢复。
} // 结束登录提交函数。

async function logout() { // 退出当前账号并回到登录页。
  try { // 尽力通知后端注销令牌编号。
    if (state.token) await api("/api/auth/logout", { method: "POST", body: {} }); // 调用后端注销接口使令牌失效。
  } catch (_error) { // 忽略网络失败，本地仍执行退出清理。
  } // 结束后端注销异常处理。
  clearSession(); // 清除本地令牌与用户状态。
  state.bootstrap = null; // 清空初始化数据避免下一个账号看到旧数据。
  state.current = null; // 清空当前运单避免残留上一账号内容。
  byId("chat-messages").querySelectorAll(".user-message").forEach((node) => node.remove()); // 清理上一账号输入的任务消息。
  setLoginType("user"); // 退出后默认回到普通用户入口。
  showLogin(""); // 显示登录页等待重新校验。
} // 结束退出登录函数。

function switchView(name) { // 切换智能体、工作台、指标和审计视图。
  if (name === "audits" && !["manager", "compliance"].includes(state.role)) { // 前端提前阻止无审计权限角色进入。
    showToast("AUTH_DENIED：审计日志仅向运输负责人和合规主管开放", true); // 显示明确权限提示，后端仍会再次校验。
    return; // 保持当前视图不变。
  } // 结束审计视图权限检查。
  document.querySelectorAll(".view").forEach((view) => view.classList.toggle("active", view.id === `view-${name}`)); // 仅显示目标视图。
  document.querySelectorAll(".nav-item").forEach((item) => item.classList.toggle("active", item.dataset.view === name)); // 同步更新导航激活状态。
  if (name === "audits") loadAudits(); // 进入审计视图时加载所选运单审计记录。
} // 结束视图切换函数。

function switchDetailTab(name) { // 切换证据链、回复分派和人工接管分区。
  document.querySelectorAll(".detail-tab").forEach((tab) => tab.classList.toggle("active", tab.dataset.detailTab === name)); // 更新详情标签激活状态。
  document.querySelectorAll(".detail-tab-panel").forEach((panel) => panel.classList.toggle("active", panel.id === `detail-tab-${name}`)); // 仅显示目标详情分区。
} // 结束详情标签切换函数。

function renderRoles() { // 根据固定身份渲染角色相关入口。
  byId("audit-nav").classList.toggle("hidden", !["manager", "compliance"].includes(state.role)); // 无审计权限时隐藏审计导航。
  byId("tms-toggle").classList.toggle("hidden", state.role !== "engineer"); // 仅工程师显示 TMS 状态模拟按钮。
} // 结束角色渲染函数。

function renderSystem() { // 渲染 TMS 可用状态和智能体运行模式。
  const available = state.bootstrap.system_available; // 读取后端实际接口状态。
  byId("system-status").textContent = available ? "TMS 已连接" : "TMS 中断 · 只读快照"; // 明确区分在线与只读快照状态。
  byId("system-status").className = `status-pill ${available ? "online" : "offline"}`; // 使用绿色或红色状态徽标。
  byId("tms-toggle").textContent = available ? "模拟 TMS 中断" : "恢复 TMS 接口"; // 根据当前状态显示相反操作。
  byId("agent-mode").textContent = state.bootstrap.agent_mode_label; // 如实展示大模型已配置或规则演示模式。
  const harness = state.bootstrap.harness || { status: "not_run", passed: 0, failed: 0 }; // 读取后端生成的真实 Harness 报告摘要。
  const harnessText = harness.status === "not_run" ? "Harness 未运行" : `Harness ${harness.passed} 通过 / ${harness.failed} 失败`; // 不把静态页面标签当作测试结果。
  byId("knowledge-stats").textContent = `FastAPI · ${state.bootstrap.knowledge.documents} 篇知识文档 · ${state.bootstrap.agent_capabilities.length} 个后端工具 · ${harnessText}`; // 展示真实技术栈、知识规模和回归结果。
} // 结束系统状态渲染函数。

function renderMetrics() { // 渲染分离指标和统计口径说明。
  const metrics = state.bootstrap.metrics; // 读取当前角色授权范围内的指标。
  byId("arrival-rate").textContent = metrics.arrival.rate === null ? "—" : `${metrics.arrival.rate}%`; // 没有已到货样本时不显示虚假百分比。
  byId("receipt-rate").textContent = metrics.receipt.rate === null ? "—" : `${metrics.receipt.rate}%`; // 回执指标独立渲染。
  byId("arrival-fraction").textContent = `${metrics.arrival.on_time} / ${metrics.arrival.total} 条已到货运单准时`; // 展示到货指标分子和分母。
  byId("receipt-fraction").textContent = `${metrics.receipt.on_time} / ${metrics.receipt.total} 条已到货运单回执及时`; // 展示回执指标分子和分母。
  byId("metric-sample").textContent = metrics.sample_size; // 展示当前授权样本量。
  byId("metrics-note").textContent = metrics.note; // 展示正式口径未固定的说明。
} // 结束指标渲染函数。

function renderShipmentList() { // 按搜索词渲染当前角色授权运单。
  const query = byId("shipment-search").value.trim().toLowerCase(); // 读取不区分大小写的搜索词。
  const shipments = state.bootstrap.shipments.filter((item) => `${item.id} ${item.customer} ${item.route}`.toLowerCase().includes(query)); // 按运单号、客户和路线过滤。
  byId("shipment-count").textContent = state.bootstrap.shipments.length; // 数量徽标始终显示授权总数而非搜索数量。
  if (!shipments.length) { // 搜索无结果时显示明确空状态。
    byId("shipment-list").innerHTML = '<p class="panel-footnote">没有匹配的授权运单。</p>'; // 使用静态安全文本渲染空结果。
    return; // 结束空列表渲染。
  } // 结束空列表分支。
  byId("shipment-list").innerHTML = shipments.map((item) => `<button class="shipment-item${state.current && state.current.id === item.id ? " active" : ""}" data-shipment-id="${escapeHtml(item.id)}" type="button"><div class="shipment-item-top"><strong>${escapeHtml(item.id)}</strong><span class="mini-status${item.is_stale || item.manual_takeover_reason ? " warning" : ""}">${item.read_only ? "只读快照" : item.is_stale ? "待刷新" : escapeHtml(item.status)}</span></div><p>${escapeHtml(item.customer)} · ${escapeHtml(item.route)}</p><small>更新 ${escapeHtml(formatTime(item.data_updated_at))} · 置信度 ${Math.round(item.confidence * 100)}%</small></button>`).join(""); // 渲染运单摘要、数据新鲜度和置信度。
  document.querySelectorAll(".shipment-item").forEach((button) => button.addEventListener("click", () => selectShipment(button.dataset.shipmentId))); // 为每个运单按钮绑定详情查询。
} // 结束运单列表渲染函数。

function renderAuditOptions() { // 使用授权运单填充审计筛选器。
  const select = byId("audit-shipment"); // 获取审计运单选择器。
  const previous = select.value; // 保存重新渲染前的选中值。
  select.innerHTML = state.bootstrap.shipments.map((item) => `<option value="${escapeHtml(item.id)}">${escapeHtml(item.id)} · ${escapeHtml(item.customer)}</option>`).join(""); // 创建授权运单选项。
  if (state.bootstrap.shipments.some((item) => item.id === previous)) select.value = previous; // 优先保留之前选择的运单。
} // 结束审计选项渲染函数。

function renderDetail() { // 渲染选中运单的完整证据、风险与人工操作状态。
  const shipment = state.current; // 读取当前运单详情。
  byId("detail-empty").classList.add("hidden"); // 选中后隐藏空状态。
  byId("detail-content").classList.remove("hidden"); // 显示详情内容。
  byId("detail-title").textContent = shipment.id; // 显示运单业务编号。
  byId("detail-mode").textContent = shipment.read_only ? `只读快照 · ${formatTime(shipment.snapshot_captured_at)}` : "当前聚合"; // 明确当前数据或历史快照。
  const badges = [`<span class="badge">${escapeHtml(shipment.status)}</span>`]; // 创建运单状态徽标数组。
  if (shipment.is_stale) badges.push('<span class="badge warning">待刷新</span>'); // 过期数据添加待刷新标记。
  if (shipment.read_only) badges.push('<span class="badge warning">只读快照</span>'); // 故障数据添加只读标记。
  if (shipment.manual_takeover_reason) badges.push('<span class="badge danger">人工接管</span>'); // 风险数据添加人工接管标记。
  byId("detail-badges").innerHTML = badges.join(""); // 将安全状态徽标写入页面。
  const fields = [["客户", shipment.customer], ["线路", shipment.route], ["承运商", shipment.carrier], ["承运商子单", shipment.carrier_sub_id], ["预计到达", formatTime(shipment.eta)], ["实际到货", formatTime(shipment.arrived_at)], ["回执上传", formatTime(shipment.receipt_uploaded_at)], ["数据更新", formatTime(shipment.data_updated_at)], ["位置（脱敏）", shipment.driver_location_masked], ["电话（脱敏）", shipment.receiver_phone_masked], ["置信度", `${Math.round(shipment.confidence * 100)}%`], ["当前版本", `V${shipment.version}`]]; // 定义可追溯详情字段，敏感信息只展示脱敏值。
  byId("detail-meta").innerHTML = fields.map(([label, value]) => `<div><dt>${escapeHtml(label)}</dt><dd title="${escapeHtml(value)}">${escapeHtml(value)}</dd></div>`).join(""); // 使用定义列表渲染运单字段。
  const banner = byId("takeover-banner"); // 获取人工接管警示条。
  banner.classList.toggle("hidden", !shipment.manual_takeover_reason); // 无风险原因时隐藏警示条。
  banner.textContent = shipment.manual_takeover_reason ? `${shipment.manual_takeover_reason}。接手人：${shipment.manual_takeover_assignee || "待确认"}；确认时间：${formatTime(shipment.manual_takeover_at)}。` : ""; // 显示完整接管原因、接手人和时间。
  const riskTypes = ["GPS_WEAK", "ADDRESS_CHANGE", "RECEIPT_DELAY", "COMPENSATION", "DANGEROUS_GOODS", "EMERGENCY", "MISSING_EVIDENCE"]; // 定义需要在时间线上突出显示的风险事件。
  byId("timeline").innerHTML = shipment.events.map((event) => `<article class="timeline-item${riskTypes.includes(event.event_type) || !event.evidence_complete ? " risk" : ""}"><div class="timeline-top"><strong>${escapeHtml(shipment.event_labels[event.event_type] || event.event_type)}</strong><time>${escapeHtml(formatTime(event.occurred_at))}</time></div><p>${escapeHtml(event.description)}</p><span class="event-evidence">来源：${escapeHtml(event.source)} · V${event.version} · 置信度 ${Math.round(event.confidence * 100)}% · ${event.evidence_complete ? "依据完整" : "依据缺失"} · 事件号 ${escapeHtml(event.id)}</span></article>`).join(""); // 渲染带来源、版本和证据完整性的时间线。
  byId("assignment-form").reset();
  const assigned = new Set(shipment.assignments.map(item => item.event_id));
  const eventOptions = shipment.events.filter((event) => !assigned.has(event.id) && !["PLAN", "LOCATION", "ARRIVED", "RECEIPT"].includes(event.event_type)); // 分派只能关联异常而不是基础计划或轨迹。
  byId("assignment-event").innerHTML = eventOptions.map((event) => `<option value="${escapeHtml(event.id)}">${escapeHtml(shipment.event_labels[event.event_type])} · ${escapeHtml(event.id)}</option>`).join(""); // 填充可关联异常事件。
  byId("assignment-due").value = toLocalInput(new Date(Date.now() + 60 * 60 * 1000)); // 默认建议一小时后作为人工可修改的截止时间。
  byId("takeover-reason").value = shipment.manual_takeover_reason || ""; // 将已有风险原因作为人工接管默认值。
  byId("takeover-assignee").value = shipment.manual_takeover_assignee || "傅景"; // 将已有接手人作为默认值。
  byId("reply-draft").value = ""; // 切换运单时清空草稿以避免误用到其他运单。
  renderHistory(); // 渲染当前运单已确认回复和分派。
  renderPermissions(); // 根据角色、接口和只读状态更新操作权限。
  renderShipmentList(); // 更新列表中的当前选中状态。
} // 结束运单详情渲染函数。

function renderHistory() { // 渲染人工确认后的回复和分派记录。
  const shipment = state.current; // 读取当前运单。
  const replies = shipment.replies.map((item) => `<article class="history-item"><strong>客户回复 · ${escapeHtml(item.status)}</strong><p>${escapeHtml(item.draft)}</p><small>${escapeHtml(item.confirmed_by)} · ${escapeHtml(formatTime(item.confirmed_at))} · V${item.version} · 未自动外发</small></article>`); // 将回复记录转换为安全 HTML。
  const assignments = shipment.assignments.map((item) => `<article class="history-item"><strong>异常分派 · ${escapeHtml(item.status)}</strong><p>处理人：${escapeHtml(item.assignee)}<br>截止：${escapeHtml(formatTime(item.due_at))}<br>退回原因：${escapeHtml(item.return_reason)}</p><small>${escapeHtml(item.confirmed_by)} · ${escapeHtml(formatTime(item.confirmed_at))} · V${item.version} · 事件 ${escapeHtml(item.event_id)}</small></article>`); // 将完整分派字段转换为安全 HTML。
  byId("confirmation-history").innerHTML = [...replies, ...assignments].join("") || '<p class="panel-footnote">暂无人工确认记录。</p>'; // 无记录时显示明确空状态。
} // 结束确认历史渲染函数。

function renderPermissions() { // 根据角色和只读状态控制页面操作入口。
  const shipment = state.current; // 读取当前运单状态。
  if (!shipment) return; // 未选择运单时无需设置详情权限。
  byId("event-open").classList.toggle("hidden", state.role !== "dispatcher" || shipment.read_only); // 只有调度员能在非只读状态登记异常。
  byId("draft-generate").classList.toggle("hidden", !["service", "dispatcher"].includes(state.role) || shipment.read_only); // 草稿生成受角色与接口状态限制。
  byId("reply-confirm").classList.toggle("hidden", state.role !== "service" || shipment.read_only); // 只有客服主管能签核回复。
  byId("assignment-form").querySelectorAll("input, select, textarea, button").forEach((control) => { control.disabled = !["dispatcher", "service"].includes(state.role) || shipment.read_only; }); // 分派表单遵循角色和只读限制。
  byId("takeover-form").querySelectorAll("input, select, textarea, button").forEach((control) => { control.disabled = !["dispatcher", "service", "compliance"].includes(state.role); }); // 接管只允许调度、客服和合规角色。
} // 结束操作权限渲染函数。

async function selectShipment(id) { // 查询并渲染一条授权运单详情。
  try { // 捕获未授权、不存在或接口故障等错误。
    state.current = await api(`/api/shipments/${encodeURIComponent(id)}`); // 从后端获取实时聚合或只读快照。
    renderDetail(); // 渲染完整运单详情。
  } catch (error) { // 处理详情查询失败。
    showError(error); // 显示稳定业务错误。
  } // 结束详情查询异常处理。
} // 结束运单选择函数。

async function loadBootstrap(preferredId) { // 重新加载角色、运单、指标和系统状态。
  const previousId = preferredId || (state.current && state.current.id); // 保存刷新前的选中运单。
  state.bootstrap = await api("/api/bootstrap"); // 获取页面初始化数据。
  state.current = null; // 刷新期间清空旧详情以避免展示过期数据。
  renderRoles(); // 更新角色相关入口。
  renderSystem(); // 更新 TMS 和智能体模式。
  renderMetrics(); // 更新分离指标。
  renderShipmentList(); // 更新授权运单列表。
  renderAuditOptions(); // 更新审计运单选项。
  if (previousId && state.bootstrap.shipments.some((item) => item.id === previousId)) await selectShipment(previousId); // 优先恢复之前选中的运单。
  else if (state.bootstrap.shipments.length) await selectShipment(state.bootstrap.shipments[0].id); // 否则默认选中第一条授权运单。
  else { // 没有任何授权运单时恢复空状态。
    byId("detail-empty").classList.remove("hidden"); // 显示选择运单空状态。
    byId("detail-content").classList.add("hidden"); // 隐藏旧运单详情。
  } // 结束无授权运单处理。
} // 结束初始化数据加载函数。

async function loadAudits() { // 加载审计筛选器当前运单的审计记录。
  if (!["manager", "compliance"].includes(state.role)) return; // 无权限角色不发送审计请求。
  const shipmentId = byId("audit-shipment").value; // 获取当前审计运单号。
  if (!shipmentId) { // 无授权运单时显示空状态。
    byId("audit-list").innerHTML = '<p class="panel-footnote">暂无授权运单审计记录。</p>'; // 渲染安全空状态文本。
    return; // 结束无运单分支。
  } // 结束空运单检查。
  try { // 捕获审计权限和查询错误。
    const audits = await api(`/api/shipments/${encodeURIComponent(shipmentId)}/audits`); // 调用受权限保护的审计接口。
    byId("audit-list").innerHTML = audits.map((item) => `<article class="audit-item"><div class="audit-meta"><strong>${escapeHtml(item.action)}</strong><span>${escapeHtml(item.actor)} · ${escapeHtml(item.role)}</span><br><span>${escapeHtml(formatTime(item.created_at))}</span><br><span>版本 V${item.version} · 记录 #${item.id}</span></div><div class="audit-body"><p><strong>建议：</strong>${escapeHtml(item.suggestion)}</p><p><strong>人工修正：</strong>${escapeHtml(item.correction)}</p></div></article>`).join("") || '<p class="panel-footnote">该运单暂无审计记录，请先登记异常、生成草稿或确认接管。</p>'; // 渲染版本、建议、修正和签核人。
  } catch (error) { // 处理审计查询失败。
    showError(error); // 显示后端业务错误。
  } // 结束审计查询异常处理。
} // 结束审计加载函数。

function appendMessage(text, kind, citations = [], trace = [], runId = "") { // 向智能体消息列表追加安全文本、证据引用和真实执行轨迹。
  const message = document.createElement("div"); // 创建消息容器。
  message.className = `message ${kind}`; // 设置用户、助手或错误消息样式。
  const paragraph = document.createElement("p"); // 创建消息文本段落。
  paragraph.textContent = text; // 使用 textContent 防止智能体输出注入 HTML。
  message.appendChild(paragraph); // 将文本加入消息容器。
  if (citations.length) { // 有工具或运单引用时显示来源。
    const citation = document.createElement("span"); // 创建引用容器。
    citation.className = "message-citation"; // 应用引用文本样式。
    citation.textContent = citations.map((item) => item.type === "knowledge" ? `知识：${item.id}（${(item.evidence || []).join("、")}）` : `${item.type === "tool" ? "工具" : "运单"}：${item.id}`).join("\n"); // 区分工具、运单和知识证据，保留原始证据编号。
    citation.title = citations.filter((item) => item.source).map((item) => `${item.id}：${item.source}`).join("\n"); // 鼠标悬停可核对知识来源文件。
    message.appendChild(citation); // 将引用加入消息。
  } // 结束引用渲染。
  if (trace.length) { // 有执行轨迹时提供可展开的诊断信息。
    const details = document.createElement("details"); // 使用原生折叠控件避免默认占用过多对话空间。
    details.className = "execution-trace"; // 应用执行轨迹专用样式。
    const summary = document.createElement("summary"); // 创建轨迹标题。
    summary.textContent = `执行轨迹 · ${runId ? runId.slice(0, 8) : "本次运行"}`; // 显示运行编号短码以关联同一次任务。
    details.appendChild(summary); // 将标题加入折叠控件。
    const list = document.createElement("ol"); // 按实际执行顺序展示步骤。
    for (const item of trace) { // 逐步写入后端返回的真实轨迹。
      const entry = document.createElement("li"); // 创建单个步骤。
      entry.textContent = `${item.step} · ${item.status} · ${item.detail}`; // 使用 textContent 防止模型错误详情注入 HTML。
      list.appendChild(entry); // 将步骤加入轨迹列表。
    } // 结束轨迹步骤遍历。
    details.appendChild(list); // 将步骤列表加入折叠控件。
    message.appendChild(details); // 将轨迹加入当前助手消息。
  } // 结束执行轨迹渲染。
  byId("chat-messages").appendChild(message); // 将消息加入对话列表。
  byId("chat-messages").scrollTop = byId("chat-messages").scrollHeight; // 自动滚动到最新消息。
  return message; // 返回消息元素供加载状态移除。
} // 结束消息追加函数。

function addAssignmentButton(message, proposal) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "button primary";
  button.textContent = "带入工作台核对";
  button.addEventListener("click", async () => {
    button.disabled = true;
    try {
      const shipment = await api("/api/shipments/" + encodeURIComponent(proposal.shipment_id));
      if (shipment.read_only || shipment.is_stale || shipment.manual_takeover_reason ||
          shipment.assignments.some(item => item.event_id === proposal.event_id) ||
          !shipment.events.some(item => item.id === proposal.event_id) ||
          Date.parse(proposal.due_at) <= Date.now()) {
        showToast("建议已失效，请刷新运单并重新核对异常。", true);
        return;
      }
      state.current = shipment;
      renderDetail();
      byId("assignment-event").value = proposal.event_id;
      byId("assignment-assignee").value = proposal.assignee;
      byId("assignment-due").value = toLocalInput(new Date(proposal.due_at));
      byId("assignment-return").value = proposal.return_reason;
      byId("assignment-suggestion").value = proposal.suggestion;
      switchView("workspace");
      switchDetailTab("collaboration");
      byId("assignment-assignee").focus();
    } catch (error) {
      showError(error);
    } finally {
      button.disabled = false;
    }
  });
  message.appendChild(button);
  byId("chat-messages").scrollTop = byId("chat-messages").scrollHeight;
}

async function submitAgentTask() { // 提交自然语言物流任务并展示工具型智能体答复。
  const input = byId("agent-input"); // 获取任务输入框。
  const text = input.value.trim(); // 去除任务文本首尾空格。
  if (!text) return; // 空任务不发送请求。
  appendMessage(text, "user-message"); // 先回显用户任务。
  input.value = ""; // 清空输入框便于下一项任务。
  byId("agent-send").disabled = true; // 请求期间禁止重复提交。
  const loading = appendMessage("正在识别意图并调用业务工具…", "assistant-message typing-dots"); // 显示真实工具执行等待状态。
  try { // 捕获权限、合规和模型调用错误。
    const result = await api("/api/agent/chat", { method: "POST", body: { message: text } }); // 调用任务型智能体后端。
    loading.remove(); // 移除等待状态消息。
    const reply = appendMessage(result.answer, "assistant-message", result.citations, result.trace, result.run_id); // 展示智能体答复、工具与知识引用以及执行轨迹。
    if (result.assignment) addAssignmentButton(reply, result.assignment);
    byId("agent-mode").textContent = result.mode_label; // 根据实际执行结果更新运行模式。
  } catch (error) { // 处理智能体任务失败。
    loading.remove(); // 移除等待状态消息。
    appendMessage(`${error.code || "REQUEST_FAILED"}：${error.message}`, "assistant-message error-message"); // 在对话中显示可追溯错误。
  } finally { // 无论成功失败都恢复输入状态。
    byId("agent-send").disabled = false; // 重新启用发送按钮。
    input.focus(); // 将焦点交还任务输入框。
  } // 结束请求状态恢复。
} // 结束智能体任务提交函数。

function openEventDialog() { // 打开异常登记对话框并填充默认值。
  byId("event-id").value = `WEB-${Date.now()}`; // 生成唯一业务编号用于去重。
  byId("event-time").value = toLocalInput(new Date()); // 默认发生时间为当前本地时间。
  byId("event-type").innerHTML = state.bootstrap.event_types.filter((item) => !["PLAN", "LOCATION", "ARRIVED", "RECEIPT"].includes(item.id)).map((item) => `<option value="${item.id}">${escapeHtml(item.label)}</option>`).join(""); // 仅允许人工登记异常类型。
  byId("event-dialog").showModal(); // 使用原生对话框显示异常表单。
} // 结束异常对话框打开函数。

async function submitEvent(event) { // 提交结构化异常并处理去重或接管结果。
  event.preventDefault(); // 阻止对话框表单默认关闭和页面跳转。
  try { // 捕获参数、权限和系统状态错误。
    const result = await api(`/api/shipments/${encodeURIComponent(state.current.id)}/events`, { method: "POST", body: { event_id: byId("event-id").value, event_type: byId("event-type").value, occurred_at: new Date(byId("event-time").value).toISOString(), source: byId("event-source").value, description: byId("event-description").value, evidence_complete: byId("event-complete").checked } }); // 提交完整异常证据和业务去重键。
    byId("event-dialog").close(); // 保存成功后关闭对话框。
    byId("event-form").reset(); // 清除上一次异常输入。
    showToast(result.duplicate ? "相同业务编号已存在，未重复创建待办" : result.manual_takeover_reason ? "事件已登记，并已停止自动建议、等待人工接管" : "异常事件已登记"); // 明确反馈去重和人工接管结果。
    await loadBootstrap(state.current.id); // 刷新事件时间线和运单状态。
  } catch (error) { // 处理异常登记失败。
    showError(error); // 显示后端业务错误。
  } // 结束异常登记异常处理。
} // 结束异常事件提交函数。

async function generateDraft() { // 请求后端生成可追溯回复草稿。
  try { // 捕获过期、证据缺失和合规拦截。
    const result = await api(`/api/shipments/${encodeURIComponent(state.current.id)}/draft`, { method: "POST", body: {} }); // 调用带硬约束的草稿工具。
    byId("reply-draft").value = result.draft; // 将草稿放入可编辑文本框。
    showToast("草稿已生成，尚未确认、未外发"); // 明确草稿边界。
  } catch (error) { // 处理草稿生成失败。
    showError(error); // 显示数据过期或人工接管原因。
  } // 结束草稿生成异常处理。
} // 结束草稿生成函数。

async function confirmReply() { // 提交客服主管人工签核回复。
  try { // 捕获未确认、未接管和过期披露错误。
    const result = await api(`/api/shipments/${encodeURIComponent(state.current.id)}/replies`, { method: "POST", body: { draft: byId("reply-draft").value, confirmed: true } }); // 明确传递人工确认标志。
    showToast(`回复已确认为“${result.status}”，系统未自动外发`); // 再次明确未自动外发。
    await loadBootstrap(state.current.id); // 刷新已确认记录。
    switchDetailTab("collaboration"); // 保持用户位于协作分区。
  } catch (error) { // 处理回复签核失败。
    showError(error); // 显示后端业务错误。
  } // 结束回复签核异常处理。
} // 结束回复签核函数。

async function submitAssignment(event) { // 提交结构化异常分派人工签核。
  event.preventDefault(); // 阻止表单默认页面跳转。
  try { // 捕获字段缺失、未接管和权限错误。
    await api(`/api/shipments/${encodeURIComponent(state.current.id)}/assignments`, { method: "POST", body: { event_id: byId("assignment-event").value, assignee: byId("assignment-assignee").value, due_at: new Date(byId("assignment-due").value).toISOString(), return_reason: byId("assignment-return").value, suggestion: byId("assignment-suggestion").value, confirmed: true } }); // 提交处理人、截止时间、退回原因和人工确认。
    showToast("结构化分派已人工确认并写入审计"); // 明确分派已生效且可追溯。
    await loadBootstrap(state.current.id); // 刷新分派历史。
    switchDetailTab("collaboration"); // 保持用户位于协作分区。
  } catch (error) { // 处理分派签核失败。
    showError(error); // 显示后端业务错误。
  } // 结束分派签核异常处理。
} // 结束分派提交函数。

async function submitTakeover(event) { // 提交人工接管原因和接手人。
  event.preventDefault(); // 阻止表单默认页面跳转。
  try { // 捕获权限和必填字段错误。
    const result = await api(`/api/shipments/${encodeURIComponent(state.current.id)}/takeover`, { method: "POST", body: { reason: byId("takeover-reason").value, assignee: byId("takeover-assignee").value } }); // 由服务端补充真实确认时间。
    showToast(`已由 ${result.confirmed_by} 记录人工接管，接手人：${result.assignee}`); // 显示接管签核结果。
    await loadBootstrap(state.current.id); // 刷新接管警示和审计状态。
    switchDetailTab("takeover"); // 保持用户位于接管分区。
  } catch (error) { // 处理人工接管失败。
    showError(error); // 显示后端业务错误。
  } // 结束人工接管异常处理。
} // 结束人工接管提交函数。

async function toggleSystem() { // 切换 TMS 中断和恢复以验证只读快照。
  try { // 捕获权限和网络错误。
    const result = await api("/api/system/tms", { method: "POST", body: { available: !state.bootstrap.system_available } }); // 请求与当前状态相反的目标状态。
    showToast(result.available ? "TMS 已恢复，可按业务事件编号去重补齐" : "TMS 已中断，运单切换为只读快照"); // 显示当前接口与快照状态。
    await loadBootstrap(state.current && state.current.id); // 刷新列表和当前运单快照。
  } catch (error) { // 处理接口状态切换失败。
    showError(error); // 显示后端业务错误。
  } // 结束接口切换异常处理。
} // 结束 TMS 状态切换函数。

function bindEvents() { // 集中绑定所有静态页面交互，避免重复绑定。
  document.querySelectorAll(".login-tab").forEach((tab) => tab.addEventListener("click", () => setLoginType(tab.dataset.loginType))); // 绑定管理员和普通用户入口切换。
  byId("login-form").addEventListener("submit", submitLogin); // 绑定登录表单账号校验提交。
  byId("logout-button").addEventListener("click", logout); // 绑定退出登录操作。
  document.querySelectorAll(".nav-item").forEach((item) => item.addEventListener("click", () => switchView(item.dataset.view))); // 绑定主导航视图切换。
  document.querySelectorAll(".detail-tab").forEach((tab) => tab.addEventListener("click", () => switchDetailTab(tab.dataset.detailTab))); // 绑定详情标签切换。
  byId("shipment-search").addEventListener("input", renderShipmentList); // 输入搜索词时即时过滤运单。
  byId("event-open").addEventListener("click", openEventDialog); // 绑定异常登记对话框打开操作。
  byId("event-close").addEventListener("click", () => byId("event-dialog").close()); // 绑定异常对话框关闭操作。
  byId("event-form").addEventListener("submit", submitEvent); // 绑定结构化异常保存操作。
  byId("draft-generate").addEventListener("click", generateDraft); // 绑定回复草稿生成操作。
  byId("reply-confirm").addEventListener("click", confirmReply); // 绑定回复人工签核操作。
  byId("assignment-form").addEventListener("submit", submitAssignment); // 绑定分派人工签核操作。
  byId("takeover-form").addEventListener("submit", submitTakeover); // 绑定人工接管签核操作。
  byId("tms-toggle").addEventListener("click", toggleSystem); // 绑定 TMS 状态模拟操作。
  byId("audit-shipment").addEventListener("change", loadAudits); // 绑定审计运单筛选操作。
  byId("agent-form").addEventListener("submit", (event) => { event.preventDefault(); submitAgentTask(); }); // 绑定智能体任务提交并阻止页面跳转。
  document.querySelectorAll("[data-prompt]").forEach((button) => button.addEventListener("click", () => { byId("agent-input").value = button.dataset.prompt; byId("agent-form").requestSubmit(); })); // 绑定快捷任务自动填入并提交。
  byId("agent-input").addEventListener("keydown", (event) => { if (event.key === "Enter" && !event.shiftKey && !event.isComposing) { event.preventDefault(); byId("agent-form").requestSubmit(); } }); // 支持 Enter 发送、Shift+Enter 换行并兼容中文输入法。
} // 结束事件绑定函数。

async function init() { // 初始化页面事件、会话恢复和首屏数据。
  bindEvents(); // 先绑定静态控件交互。
  setLoginType("user"); // 初始化登录入口文案和默认选中态。
  if (state.token) { // 浏览器会话中存在令牌时尝试恢复登录状态。
    try { // 捕获令牌过期、注销或签名错误。
      const user = await api("/api/auth/me"); // 向后端校验令牌并获取当前用户信息。
      await enterApp(user); // 校验通过后直接进入工作台。
      return; // 已完成会话恢复，结束初始化。
    } catch (error) { // 令牌无效时清理会话并显示登录页。
      clearSession(); // 清除失效令牌。
      showLogin(error && error.message ? error.message : ""); // 显示登录页并保留失效原因提示。
      return; // 已回到登录页，结束初始化。
    } // 结束会话恢复异常处理。
  } // 结束令牌恢复分支。
  showLogin(""); // 没有有效会话时显示双入口登录页。
} // 结束页面初始化函数。

init(); // defer 脚本在 DOM 就绪后执行页面初始化。
