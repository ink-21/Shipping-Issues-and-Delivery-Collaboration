const initSqlJs = require("sql.js"); // 加载纯 WebAssembly 的 SQLite 实现，避免原生模块跨平台编译问题。
const fs = require("node:fs"); // 加载文件系统模块，用于创建目录和持久化 SQLite 文件。
const path = require("node:path"); // 加载路径模块，用于生成跨平台数据库文件路径。

const ROLES = { // 定义演示角色及其界面显示名称，真实环境应替换为统一身份认证。
  dispatcher: { name: "林亦舟", title: "现场调度员" }, // 调度员可以登记异常、确认分派和发起人工接管。
  service: { name: "唐映秋", title: "客服主管" }, // 客服主管可以生成回复草稿、确认回复和确认分派。
  manager: { name: "顾明岚", title: "运输负责人" }, // 运输负责人可以查看指标和审计记录。
  compliance: { name: "傅景", title: "安全与合规主管" }, // 合规主管可以确认人工接管并查看审计记录。
  engineer: { name: "秦芮", title: "TMS 工程师" }, // 工程师可以模拟接口中断与恢复，但不能查看明文联系方式。
  carrier: { name: "叶书", title: "承运商经理" } // 承运商经理只能查看被授权运单和分离指标。
}; // 结束角色权限基础定义。

const EVENT_LABELS = { // 定义事件类型与中文名称的映射，供接口和页面统一使用。
  QUEUE: "卸货排队", // 普通排队事件可以在证据完整时生成辅助建议。
  ROAD_BLOCK: "道路封闭", // 普通封路事件需要人工确认分派但不强制合规接管。
  GPS_WEAK: "GPS 弱网", // GPS 弱网属于必须停止自动建议的风险事件。
  ADDRESS_CHANGE: "客户改地址", // 改地址属于必须停止自动建议的风险事件。
  RECEIPT_DELAY: "回执延迟", // 回执延迟属于必须停止自动建议的风险事件。
  COMPENSATION: "赔付诉求", // 赔付诉求必须转主管人工处理。
  DANGEROUS_GOODS: "危险品处置", // 危险品处置必须转合规人工处理。
  EMERGENCY: "紧急事故", // 紧急事故必须转合规人工处理。
  MISSING_EVIDENCE: "依据缺失", // 关键依据缺失时禁止系统猜测补齐。
  LOCATION: "车辆轨迹", // 车辆轨迹是查单回复所需的基础证据。
  PLAN: "运输计划", // 运输计划是异常预警所需的基础证据。
  ARRIVED: "车辆到货", // 到货时间与回执时间分开保存。
  RECEIPT: "签收回执" // 签收回执只记录实际上传时间，不等同于到货。
}; // 结束事件类型定义。

const MANUAL_REASONS = { // 定义风险事件对应的人工接管原因，确保后端规则可审计。
  GPS_WEAK: "GPS 弱网，位置可能不是当前状态", // 弱网时不能自动生成当前位置答复。
  ADDRESS_CHANGE: "客户改地址，须人工核对新地址与运输计划", // 改地址时不能自动覆盖原计划。
  RECEIPT_DELAY: "签收回执延迟，须人工区分到货与签收", // 回执延迟时不能把到货冒充签收。
  COMPENSATION: "涉及赔付，系统不得承诺金额或责任", // 赔付只能由有权人员处理。
  DANGEROUS_GOODS: "涉及危险品处置，必须执行安全流程", // 危险品流程不可被自动化绕过。
  EMERGENCY: "涉及紧急事故，必须立即人工接管", // 紧急事故不允许自动答复。
  MISSING_EVIDENCE: "轨迹、计划或异常依据缺失，禁止猜测补齐" // 证据不足时必须进入人工修复队列。
}; // 结束人工接管原因定义。

class BusinessError extends Error { // 定义带稳定业务错误码的异常，供 HTTP 层统一序列化。
  constructor(code, message, status = 400) { // 接收错误码、用户提示和 HTTP 状态码。
    super(message); // 将用户提示交给原生 Error 保存。
    this.code = code; // 保存可供前端判断的稳定错误码。
    this.status = status; // 保存对应的 HTTP 状态码。
  } // 结束业务异常构造函数。
} // 结束业务异常类定义。

function fail(code, message, status = 400) { // 提供抛出业务异常的简短入口。
  throw new BusinessError(code, message, status); // 抛出包含稳定错误码的异常。
} // 结束异常辅助函数。

function requireText(value, label) { // 校验用户输入中的必填字符串。
  if (typeof value !== "string" || !value.trim()) fail("VALIDATION_ERROR", `${label}不能为空`); // 空值直接进入统一参数错误响应。
  return value.trim(); // 返回去除首尾空格后的安全文本。
} // 结束必填文本校验函数。

function minutesAgo(minutes) { // 生成相对当前时间的 ISO 时间，便于每次启动获得可演示的新鲜度。
  return new Date(Date.now() - minutes * 60 * 1000).toISOString(); // 将分钟偏移转换为 UTC ISO 字符串。
} // 结束相对时间生成函数。

class Store { // 封装 SQLite 持久化、权限、业务规则和演示数据。
  static async create(dataDir) { // 异步初始化 WASM SQLite 并返回可用数据仓库。
    fs.mkdirSync(dataDir, { recursive: true }); // 在首次读写前显式创建数据库父目录。
    const SQL = await initSqlJs(); // 初始化 WASM 运行时，Node.js 20 无需任何原生扩展。
    const file = path.join(dataDir, "logistics.sqlite"); // 计算 SQLite 数据库文件位置。
    const db = fs.existsSync(file) ? new SQL.Database(fs.readFileSync(file)) : new SQL.Database(); // 有文件则恢复，否则创建空库。
    const store = new Store(db, file); // 创建数据仓库实例并保存数据库句柄。
    store.initialize(); // 创建缺失的数据表和元数据。
    store.seed(); // 空数据库首次启动时写入明确标注的合成演示数据。
    return store; // 返回已完成初始化的数据仓库。
  } // 结束数据仓库工厂方法。

  constructor(db, file) { // 接收底层数据库句柄和持久化文件路径。
    this.db = db; // 保存 sql.js 数据库句柄。
    this.file = file; // 保存 SQLite 文件路径。
    this.refreshMs = 5 * 60 * 1000; // 按访谈证据将演示刷新周期固定为五分钟。
  } // 结束数据仓库构造函数。

  initialize() { // 使用幂等 SQL 创建应用所需的全部数据表。
    this.db.run("PRAGMA foreign_keys = ON"); // 开启外键约束，避免产生无运单的孤立事件。
    this.db.run("CREATE TABLE IF NOT EXISTS shipments (id TEXT PRIMARY KEY, customer TEXT NOT NULL, route TEXT NOT NULL, origin TEXT NOT NULL, destination TEXT NOT NULL, carrier TEXT NOT NULL, carrier_sub_id TEXT NOT NULL, status TEXT NOT NULL, planned_arrival_at TEXT NOT NULL, eta TEXT NOT NULL, arrived_at TEXT, receipt_uploaded_at TEXT, driver_location_masked TEXT NOT NULL, receiver_phone_masked TEXT NOT NULL, data_updated_at TEXT NOT NULL, confidence REAL NOT NULL, version INTEGER NOT NULL, manual_takeover_reason TEXT, manual_takeover_assignee TEXT, manual_takeover_at TEXT)"); // 创建运单主表并分别保存计划、到货、回执和人工接管字段。
    this.db.run("CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY, shipment_id TEXT NOT NULL, event_type TEXT NOT NULL, source TEXT NOT NULL, description TEXT NOT NULL, occurred_at TEXT NOT NULL, updated_at TEXT NOT NULL, version INTEGER NOT NULL, confidence REAL NOT NULL, evidence_complete INTEGER NOT NULL, FOREIGN KEY(shipment_id) REFERENCES shipments(id))"); // 创建事件表并按业务事件编号实现幂等去重。
    this.db.run("CREATE TABLE IF NOT EXISTS grants (role TEXT NOT NULL, shipment_id TEXT NOT NULL, PRIMARY KEY(role, shipment_id), FOREIGN KEY(shipment_id) REFERENCES shipments(id))"); // 创建角色到运单的授权表，落实按运单最小授权。
    this.db.run("CREATE TABLE IF NOT EXISTS assignments (id INTEGER PRIMARY KEY AUTOINCREMENT, shipment_id TEXT NOT NULL, event_id TEXT NOT NULL, assignee TEXT NOT NULL, due_at TEXT NOT NULL, return_reason TEXT NOT NULL, suggestion TEXT NOT NULL, status TEXT NOT NULL, confirmed_by TEXT NOT NULL, confirmed_at TEXT NOT NULL, version INTEGER NOT NULL)"); // 创建分派表并强制保存处理人、截止时间和退回原因。
    this.db.run("CREATE TABLE IF NOT EXISTS replies (id INTEGER PRIMARY KEY AUTOINCREMENT, shipment_id TEXT NOT NULL, draft TEXT NOT NULL, status TEXT NOT NULL, confirmed_by TEXT NOT NULL, confirmed_at TEXT NOT NULL, version INTEGER NOT NULL)"); // 创建回复表，已确认也不代表自动对外发送。
    this.db.run("CREATE TABLE IF NOT EXISTS audits (id INTEGER PRIMARY KEY AUTOINCREMENT, shipment_id TEXT, action TEXT NOT NULL, actor TEXT NOT NULL, role TEXT NOT NULL, suggestion TEXT NOT NULL, correction TEXT NOT NULL, version INTEGER NOT NULL, created_at TEXT NOT NULL)"); // 创建审计表以记录版本、建议、人工修正和签核人。
    this.db.run("CREATE TABLE IF NOT EXISTS snapshots (shipment_id TEXT PRIMARY KEY, payload TEXT NOT NULL, captured_at TEXT NOT NULL)"); // 创建只读快照表，接口故障时保留历史状态与时间戳。
    this.db.run("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)"); // 创建元数据表以保存模拟 TMS 可用状态。
    this.db.run("INSERT OR IGNORE INTO meta(key, value) VALUES('tms_available', 'true')"); // 首次启动时默认 TMS 接口可用。
    this.persist(); // 将表结构变更写入 SQLite 文件。
  } // 结束数据库初始化方法。

  persist() { // 将内存中的 SQLite 内容同步到文件。
    fs.writeFileSync(this.file, Buffer.from(this.db.export())); // 导出完整数据库并覆盖写入演示数据文件。
  } // 结束持久化方法。

  all(sql, params = []) { // 执行查询并返回全部行对象。
    const statement = this.db.prepare(sql); // 编译 SQL 语句以避免字符串拼接。
    statement.bind(params); // 绑定参数以防止 SQL 注入。
    const rows = []; // 创建结果数组。
    while (statement.step()) rows.push(statement.getAsObject()); // 逐行读取查询结果。
    statement.free(); // 释放预处理语句占用的 WASM 内存。
    return rows; // 返回全部查询行。
  } // 结束多行查询方法。

  get(sql, params = []) { // 执行查询并返回第一行。
    return this.all(sql, params)[0] || null; // 没有记录时统一返回空值。
  } // 结束单行查询方法。

  isStale(shipment) { // 判断运单数据是否超过一个刷新周期。
    return Date.now() - new Date(shipment.data_updated_at).getTime() > this.refreshMs; // 超过五分钟即标记待刷新。
  } // 结束数据新鲜度判断方法。

  assertRole(role) { // 校验请求角色是否属于已知角色。
    if (!ROLES[role]) fail("AUTH_DENIED", "未知角色或角色未授权", 403); // 未知角色不能获得任何数据。
  } // 结束角色校验方法。

  assertAnyRole(role, allowed) { // 校验当前角色是否具备指定操作权限。
    this.assertRole(role); // 先确认角色本身有效。
    if (!allowed.includes(role)) fail("AUTH_DENIED", "当前角色无权执行此操作", 403); // 越权操作必须被后端拒绝。
  } // 结束操作权限校验方法。

  assertAccess(shipmentId, role) { // 校验当前角色是否获得指定运单授权。
    this.assertRole(role); // 先确认角色本身有效。
    const grant = this.get("SELECT 1 AS allowed FROM grants WHERE shipment_id = ? AND role = ?", [shipmentId, role]); // 查询最小粒度授权记录。
    if (!grant) fail("AUTH_DENIED", "当前角色未获得该运单授权", 403); // 未授权运单不得返回任何业务详情。
  } // 结束运单授权校验方法。

  systemAvailable() { // 读取当前模拟 TMS 接口状态。
    return this.get("SELECT value FROM meta WHERE key = 'tms_available'").value === "true"; // 仅字符串 true 表示接口可用。
  } // 结束接口状态读取方法。

  listShipments(role) { // 返回当前角色被授权查看的运单摘要。
    this.assertRole(role); // 拒绝未知角色查询列表。
    const rows = this.all("SELECT s.* FROM shipments s JOIN grants g ON g.shipment_id = s.id WHERE g.role = ? ORDER BY s.data_updated_at DESC", [role]); // 仅连接授权范围内的运单。
    const available = this.systemAvailable(); // 在列表中同步展示接口状态。
    return rows.map((row) => ({ ...row, is_stale: this.isStale(row), system_available: available, read_only: !available })); // 为每个摘要添加待刷新和只读标记。
  } // 结束运单列表查询方法。

  buildShipment(id) { // 按运单聚合计划、轨迹、异常、回执、分派和回复版本。
    const shipment = this.get("SELECT * FROM shipments WHERE id = ?", [id]); // 查询运单主记录。
    if (!shipment) fail("NOT_FOUND", "运单不存在", 404); // 不存在的运单返回明确错误。
    const events = this.all("SELECT * FROM events WHERE shipment_id = ? ORDER BY occurred_at DESC, version DESC", [id]); // 按事件时间倒序返回证据链。
    const assignments = this.all("SELECT * FROM assignments WHERE shipment_id = ? ORDER BY id DESC", [id]); // 返回人工确认后的分派记录。
    const replies = this.all("SELECT * FROM replies WHERE shipment_id = ? ORDER BY id DESC", [id]); // 返回人工确认但未自动发送的回复记录。
    return { ...shipment, event_labels: EVENT_LABELS, events, assignments, replies, is_stale: this.isStale(shipment), manual_takeover: { reason: shipment.manual_takeover_reason, assignee: shipment.manual_takeover_assignee, confirmed_at: shipment.manual_takeover_at } }; // 返回完整可追溯聚合结果。
  } // 结束运单聚合方法。

  getShipment(id, role) { // 在权限和接口状态约束下返回运单详情。
    this.assertAccess(id, role); // 详情查询必须通过按运单授权。
    if (!this.systemAvailable()) { // 接口故障时只返回历史快照。
      const snapshot = this.get("SELECT * FROM snapshots WHERE shipment_id = ?", [id]); // 读取故障前保存的只读快照。
      if (!snapshot) fail("SYSTEM_UNAVAILABLE", "TMS 不可用且没有历史快照，请继续人工流程", 503); // 无快照时明确停止查询。
      return { ...JSON.parse(snapshot.payload), snapshot_captured_at: snapshot.captured_at, system_available: false, read_only: true, is_stale: true }; // 历史快照必须标注快照时间和待刷新。
    } // 结束接口故障分支。
    return { ...this.buildShipment(id), system_available: true, read_only: false }; // 正常状态返回当前数据库聚合结果。
  } // 结束运单详情查询方法。

  saveSnapshot(id) { // 保存指定运单的最新只读快照。
    const payload = JSON.stringify(this.buildShipment(id)); // 将完整证据链序列化为快照内容。
    this.db.run("INSERT OR REPLACE INTO snapshots(shipment_id, payload, captured_at) VALUES(?, ?, ?)", [id, payload, new Date().toISOString()]); // 按运单号覆盖快照，避免无限重复。
  } // 结束单运单快照保存方法。

  snapshotAll() { // 在接口中断前保存所有运单快照。
    const rows = this.all("SELECT id FROM shipments"); // 获取全部运单编号。
    for (const row of rows) this.saveSnapshot(row.id); // 逐单保存可追溯快照。
  } // 结束全量快照保存方法。

  saveAudit(shipmentId, action, actor, role, suggestion, correction, version = 1) { // 写入可重建当次处理过程的审计记录。
    this.db.run("INSERT INTO audits(shipment_id, action, actor, role, suggestion, correction, version, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?)", [shipmentId, action, actor, role, suggestion, correction, version, new Date().toISOString()]); // 不记录口令或非必要个人信息。
  } // 结束审计记录方法。

  manualReason(shipment, latestEvent) { // 根据运单和最新异常判断是否必须人工接管。
    if (latestEvent && MANUAL_REASONS[latestEvent.event_type]) return MANUAL_REASONS[latestEvent.event_type]; // 风险事件直接返回对应接管原因。
    if (latestEvent && !latestEvent.evidence_complete) return MANUAL_REASONS.MISSING_EVIDENCE; // 关键字段不完整时禁止自动补齐。
    return shipment.manual_takeover_reason || ""; // 已登记的人工接管原因持续阻止自动建议。
  } // 结束人工接管判断方法。

  addEvent(shipmentId, body) { // 登记结构化异常并按业务编号幂等去重。
    this.assertAnyRole(body.role, ["dispatcher"]); // 只有现场调度员可以登记异常事件。
    this.assertAccess(shipmentId, body.role); // 调度员也只能操作被授权运单。
    if (!this.systemAvailable()) fail("SYSTEM_UNAVAILABLE", "TMS 中断期间仅允许只读快照和原人工流程", 503); // 故障期间不写入伪实时事件。
    const eventId = requireText(body.event_id, "业务事件编号"); // 业务编号是恢复补齐时的去重键。
    const eventType = requireText(body.event_type, "异常类型"); // 异常类型必须结构化。
    if (!EVENT_LABELS[eventType]) fail("VALIDATION_ERROR", "不支持的异常类型"); // 拒绝未定义的事件类型。
    const description = requireText(body.description, "异常描述"); // 原始描述必须保留供人工复核。
    const source = requireText(body.source || "调度补录", "数据来源"); // 每条证据必须标明来源。
    const occurredAt = requireText(body.occurred_at || new Date().toISOString(), "发生时间"); // 发生时间用于构建事件链。
    if (Number.isNaN(new Date(occurredAt).getTime())) fail("VALIDATION_ERROR", "发生时间格式无效"); // 非法时间不得进入数据库。
    const shipment = this.buildShipment(shipmentId); // 写入前读取原记录，未确认建议不会覆盖它。
    this.db.run("INSERT OR IGNORE INTO events(id, shipment_id, event_type, source, description, occurred_at, updated_at, version, confidence, evidence_complete) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", [eventId, shipmentId, eventType, source, description, occurredAt, new Date().toISOString(), 1, 0.9, body.evidence_complete === false ? 0 : 1]); // 相同业务编号只插入一次。
    const inserted = this.db.getRowsModified() > 0; // 通过影响行数识别是否为重复补齐。
    if (!inserted) return { duplicate: true, event_id: eventId, shipment: this.buildShipment(shipmentId) }; // 重复事件不生成第二条待办。
    const latestEvent = { event_type: eventType, evidence_complete: body.evidence_complete === false ? 0 : 1 }; // 构造最新事件供规则判断。
    const reason = this.manualReason(shipment, latestEvent); // 计算是否触发人工接管。
    const assignee = ["COMPENSATION", "DANGEROUS_GOODS", "EMERGENCY"].includes(eventType) ? "傅景" : reason ? "唐映秋" : shipment.manual_takeover_assignee; // 高风险事件优先交由合规主管接管。
    this.db.run("UPDATE shipments SET status = ?, data_updated_at = ?, version = version + 1, manual_takeover_reason = ?, manual_takeover_assignee = ?, manual_takeover_at = ? WHERE id = ?", ["异常处理中", new Date().toISOString(), reason || null, assignee || null, reason ? null : shipment.manual_takeover_at, shipmentId]); // 只更新事件归一结果，不自动生成或外发客户承诺。
    this.saveAudit(shipmentId, "登记异常事件", ROLES[body.role].name, body.role, reason || "事件已登记，等待人工分派", description, shipment.version + 1); // 留存事件建议、原始修正和登记人。
    this.saveSnapshot(shipmentId); // 更新该运单的故障只读快照。
    this.persist(); // 将事件、运单版本、审计和快照一并落盘。
    return { duplicate: false, event_id: eventId, manual_takeover_reason: reason, manual_takeover_assignee: assignee, shipment: this.buildShipment(shipmentId) }; // 返回去重结果和人工接管提示。
  } // 结束异常登记方法。

  draftReply(shipmentId, role) { // 生成仅供人工编辑的查单回复草稿。
    this.assertAnyRole(role, ["service", "dispatcher"]); // 仅客服和调度可以请求辅助草稿。
    this.assertAccess(shipmentId, role); // 草稿请求也必须通过按运单授权。
    if (!this.systemAvailable()) fail("SYSTEM_UNAVAILABLE", "TMS 中断，停止自动建议并显示只读快照", 503); // 系统不可用时不得生成当前状态建议。
    const shipment = this.buildShipment(shipmentId); // 聚合当前原始证据。
    if (this.isStale(shipment)) fail("DATA_STALE", "数据超过一个刷新周期，请人工核对后再回复", 409); // 过期快照不得伪装成实时答复。
    const latestEvent = shipment.events[0]; // 获取最新事件作为草稿关联异常。
    if (!latestEvent) fail("MISSING_EVIDENCE", "缺少异常事件，无法生成可追溯回复", 409); // 无事件时不生成空话草稿。
    const reason = this.manualReason(shipment, latestEvent); // 判断风险事件是否要求人工接管。
    if (reason) fail("COMPLIANCE_BLOCKED", `${reason}，请完成人工接管`, 409); // 任何自动建议都不能绕过人工接管。
    const hasLocation = shipment.events.some((event) => event.event_type === "LOCATION"); // 检查草稿是否关联车辆轨迹。
    const hasPlan = shipment.events.some((event) => event.event_type === "PLAN"); // 检查草稿是否关联运输计划。
    if (!hasLocation || !hasPlan) fail("MISSING_EVIDENCE", "草稿必须同时关联轨迹、运输计划和异常记录", 409); // 三类依据缺一不可。
    const draft = `【草稿，未发送】运单 ${shipment.id} 当前状态为${shipment.status}，最新记录：${latestEvent.description}。预计到达时间 ${shipment.eta}；数据更新于 ${shipment.data_updated_at}，置信度 ${(shipment.confidence * 100).toFixed(0)}%。请人工核对后使用。`; // 草稿明确标注更新时间、置信度和未发送状态。
    this.saveAudit(shipmentId, "生成回复草稿", ROLES[role].name, role, draft, "尚未人工确认", shipment.version); // 草稿本身也进入审计链。
    this.persist(); // 保存草稿审计记录。
    return { draft, version: shipment.version, confirmed: false, external_sent: false }; // 返回未确认且未外发的草稿。
  } // 结束回复草稿生成方法。

  confirmReply(shipmentId, body) { // 保存人工确认后的回复，但不执行任何自动外发。
    this.assertAnyRole(body.role, ["service"]); // 只有客服主管可以签核客户回复。
    this.assertAccess(shipmentId, body.role); // 签核仍受运单授权限制。
    if (body.confirmed !== true) fail("CONFIRM_REQUIRED", "回复必须经客服主管明确确认"); // 未确认结果不能覆盖原记录。
    const draft = requireText(body.draft, "回复内容"); // 人工修正后的回复必须非空。
    if (!this.systemAvailable()) fail("SYSTEM_UNAVAILABLE", "TMS 中断期间请继续原人工回复流程", 503); // 故障期间不在系统中确认实时回复。
    const shipment = this.buildShipment(shipmentId); // 读取签核时的原始版本。
    const latestEvent = shipment.events[0]; // 获取最新异常用于风险校验。
    const reason = this.manualReason(shipment, latestEvent); // 计算是否存在强制接管原因。
    if (reason && !shipment.manual_takeover_at) fail("COMPLIANCE_BLOCKED", "请先记录人工接管人及确认时间", 409); // 未接管前禁止确认风险回复。
    if (this.isStale(shipment) && !draft.includes("待刷新") && !draft.includes("可能滞后")) fail("DATA_STALE", "过期数据回复必须明确标注待刷新或可能滞后", 409); // 人工使用过期数据时必须披露滞后。
    const confirmedAt = new Date().toISOString(); // 记录实际签核时间。
    this.db.run("INSERT INTO replies(shipment_id, draft, status, confirmed_by, confirmed_at, version) VALUES(?, ?, ?, ?, ?, ?)", [shipmentId, draft, "已确认未发送", ROLES[body.role].name, confirmedAt, shipment.version]); // 状态明确表示没有自动外发。
    this.saveAudit(shipmentId, "确认客户回复", ROLES[body.role].name, body.role, "人工确认回复草稿", draft, shipment.version); // 保存人工修正全文和签核人。
    this.saveSnapshot(shipmentId); // 更新签核后的只读快照。
    this.persist(); // 持久化回复与审计记录。
    return { status: "已确认未发送", confirmed_by: ROLES[body.role].name, confirmed_at: confirmedAt, external_sent: false }; // 明确告知调用方没有对外发送。
  } // 结束回复签核方法。

  confirmAssignment(shipmentId, body) { // 保存人工确认的结构化分派。
    this.assertAnyRole(body.role, ["dispatcher", "service"]); // 调度和客服主管可以确认分派。
    this.assertAccess(shipmentId, body.role); // 分派操作仍按运单授权。
    if (body.confirmed !== true) fail("CONFIRM_REQUIRED", "分派建议必须经人工明确确认"); // 防止建议未确认即生效。
    const eventId = requireText(body.event_id, "关联异常事件"); // 分派必须关联原异常编号。
    const assignee = requireText(body.assignee, "处理人"); // 处理人不能缺失。
    const dueAt = requireText(body.due_at, "截止时间"); // 截止时间不能缺失。
    const returnReason = requireText(body.return_reason, "退回原因"); // 即使无退回也必须明确填写“无”。
    const suggestion = requireText(body.suggestion || "人工确认异常分派", "分派建议"); // 保存当次建议内容供审计重建。
    if (Number.isNaN(new Date(dueAt).getTime())) fail("VALIDATION_ERROR", "截止时间格式无效"); // 非法截止时间不得生效。
    if (!this.systemAvailable()) fail("SYSTEM_UNAVAILABLE", "TMS 中断期间仅允许只读快照和原人工流程", 503); // 故障期间不创建伪实时待办。
    const shipment = this.buildShipment(shipmentId); // 获取当前版本和异常证据。
    const event = shipment.events.find((item) => item.id === eventId); // 查找被分派的原始异常。
    if (!event) fail("NOT_FOUND", "关联异常事件不存在", 404); // 不允许分派到其他或不存在的异常。
    const reason = this.manualReason(shipment, event); // 判断该异常是否需要先接管。
    if (reason && !shipment.manual_takeover_at) fail("COMPLIANCE_BLOCKED", "请先完成人工接管再确认分派", 409); // 高风险异常不得直接自动路由。
    const confirmedAt = new Date().toISOString(); // 记录人工确认时间。
    this.db.run("INSERT INTO assignments(shipment_id, event_id, assignee, due_at, return_reason, suggestion, status, confirmed_by, confirmed_at, version) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", [shipmentId, eventId, assignee, dueAt, returnReason, suggestion, "已确认", ROLES[body.role].name, confirmedAt, shipment.version]); // 写入完整分派字段而非只改状态。
    this.saveAudit(shipmentId, "确认异常分派", ROLES[body.role].name, body.role, suggestion, `处理人：${assignee}；截止时间：${dueAt}；退回原因：${returnReason}`, shipment.version); // 审计中保存全部分派硬要求。
    this.saveSnapshot(shipmentId); // 更新分派后的只读快照。
    this.persist(); // 持久化分派与审计记录。
    return { status: "已确认", assignee, due_at: dueAt, return_reason: returnReason, confirmed_by: ROLES[body.role].name, confirmed_at: confirmedAt }; // 返回已生效分派摘要。
  } // 结束分派确认方法。

  takeover(shipmentId, body) { // 记录人工接管原因、接手人和确认时间。
    this.assertAnyRole(body.role, ["dispatcher", "service", "compliance"]); // 三类现场与合规角色可以确认接管。
    this.assertAccess(shipmentId, body.role); // 接管操作不能绕过运单授权。
    const reason = requireText(body.reason, "接管原因"); // 接管必须说明触发风险。
    const assignee = requireText(body.assignee, "接手人"); // 接管必须落实到具体责任人。
    const confirmedAt = new Date().toISOString(); // 使用服务端时间避免客户端伪造确认时间。
    const shipment = this.buildShipment(shipmentId); // 读取接管前版本。
    this.db.run("UPDATE shipments SET manual_takeover_reason = ?, manual_takeover_assignee = ?, manual_takeover_at = ?, version = version + 1 WHERE id = ?", [reason, assignee, confirmedAt, shipmentId]); // 保留接管原因并记录接手人与时间。
    this.saveAudit(shipmentId, "确认人工接管", ROLES[body.role].name, body.role, "停止自动建议", `接手人：${assignee}；原因：${reason}`, shipment.version + 1); // 审计中明确自动建议已停止。
    this.saveSnapshot(shipmentId); // 更新接管后的只读快照。
    this.persist(); // 持久化接管与审计记录。
    return { reason, assignee, confirmed_at: confirmedAt, confirmed_by: ROLES[body.role].name }; // 返回完整接管结果。
  } // 结束人工接管方法。

  listAudits(shipmentId, role) { // 返回指定运单的审计记录。
    this.assertAnyRole(role, ["manager", "compliance"]); // 审计仅向运输负责人和合规主管开放。
    this.assertAccess(shipmentId, role); // 审计查询仍遵守按运单授权。
    return this.all("SELECT * FROM audits WHERE shipment_id = ? ORDER BY id DESC", [shipmentId]); // 按时间倒序返回处理轨迹。
  } // 结束审计查询方法。

  metrics(role) { // 分别计算到货与回执指标，不输出未固定口径的验收结论。
    this.assertRole(role); // 所有已知角色只能查看自己授权范围内的指标。
    const shipments = this.all("SELECT s.* FROM shipments s JOIN grants g ON g.shipment_id = s.id WHERE g.role = ?", [role]); // 指标样本限定为当前角色授权运单。
    const arrived = shipments.filter((item) => item.arrived_at); // 到货指标只统计已有到货时间的运单。
    const arrivalOnTime = arrived.filter((item) => new Date(item.arrived_at) <= new Date(item.planned_arrival_at)).length; // 按演示计划时间计算到货准时数。
    const receiptOnTime = arrived.filter((item) => item.receipt_uploaded_at && new Date(item.receipt_uploaded_at) - new Date(item.arrived_at) <= 24 * 60 * 60 * 1000).length; // 回执及时数与到货准时数独立计算。
    return { sample_size: shipments.length, arrival: { on_time: arrivalOnTime, total: arrived.length, rate: arrived.length ? Math.round(arrivalOnTime / arrived.length * 100) : null }, receipt: { on_time: receiptOnTime, total: arrived.length, rate: arrived.length ? Math.round(receiptOnTime / arrived.length * 100) : null }, note: "仅统计已到货运单；24 小时为演示计算窗口，正式分母、时间窗和排除规则待业务固定，不据此判定验收。" }; // 明确样本口径和未决限制。
  } // 结束分离指标统计方法。

  setSystem(available, role) { // 模拟 TMS 接口中断或恢复，用于验证快照和去重补齐。
    this.assertAnyRole(role, ["engineer"]); // 只有 TMS 工程师可以改变接口模拟状态。
    if (!available) this.snapshotAll(); // 中断前保存全部运单只读快照。
    this.db.run("INSERT OR REPLACE INTO meta(key, value) VALUES('tms_available', ?)", [available ? "true" : "false"]); // 持久化当前接口状态。
    this.saveAudit(null, available ? "恢复 TMS 接口" : "模拟 TMS 中断", ROLES[role].name, role, available ? "恢复后按业务编号去重补齐" : "切换只读快照", "人工模拟", 1); // 接口状态变化也保留审计记录。
    this.persist(); // 保存快照、状态和审计。
    return { available, read_only: !available, changed_at: new Date().toISOString() }; // 返回最新接口状态。
  } // 结束接口状态设置方法。

  seed() { // 在空库中写入合成演示数据，不冒充真实业务记录。
    if (this.get("SELECT COUNT(*) AS count FROM shipments").count > 0) return; // 已有数据时不覆盖用户操作。
    const shipments = [ // 定义四条覆盖正常、过期、改地址和已签收场景的合成运单。
      { id: "YC-DEMO-001", customer: "合成客户 A", route: "上海—苏州演示干线", origin: "上海青浦仓", destination: "苏州工业园仓", carrier: "远川合成承运商", sub: "CARRIER-DEMO-001-A", status: "在途", plan: minutesAgo(-60), eta: minutesAgo(-45), arrived: null, receipt: null, location: "苏州市·**物流园", phone: "138****2101", updated: minutesAgo(2), confidence: 0.96, reason: null, assignee: null, takeover: null }, // 正常新鲜运单用于演示可追溯草稿和分派。
      { id: "YC-DEMO-002", customer: "合成客户 B", route: "上海—杭州演示干线", origin: "上海青浦仓", destination: "杭州余杭仓", carrier: "远川合成承运商", sub: "CARRIER-DEMO-002-A", status: "异常处理中", plan: minutesAgo(30), eta: minutesAgo(-20), arrived: null, receipt: null, location: "杭州市·**服务区", phone: "139****3202", updated: minutesAgo(12), confidence: 0.58, reason: MANUAL_REASONS.GPS_WEAK, assignee: "唐映秋", takeover: null }, // 过期且弱网运单用于验证待刷新和人工接管。
      { id: "YC-DEMO-003", customer: "合成客户 C", route: "上海—南京演示干线", origin: "上海青浦仓", destination: "南京江宁仓", carrier: "远川合成承运商", sub: "CARRIER-DEMO-003-A", status: "已到货", plan: minutesAgo(180), eta: minutesAgo(150), arrived: minutesAgo(120), receipt: null, location: "南京市·**收货仓", phone: "137****4303", updated: minutesAgo(10), confidence: 0.72, reason: MANUAL_REASONS.ADDRESS_CHANGE, assignee: "唐映秋", takeover: null }, // 已到货未回执运单用于验证两类指标分离。
      { id: "YC-DEMO-004", customer: "合成客户 D", route: "上海—无锡演示干线", origin: "上海青浦仓", destination: "无锡新吴仓", carrier: "远川合成承运商", sub: "CARRIER-DEMO-004-A", status: "已签收", plan: minutesAgo(300), eta: minutesAgo(300), arrived: minutesAgo(330), receipt: minutesAgo(300), location: "无锡市·**收货仓", phone: "136****5404", updated: minutesAgo(30), confidence: 0.99, reason: null, assignee: null, takeover: null } // 已签收运单用于演示完整到货与回执证据。
    ]; // 结束合成运单定义。
    for (const item of shipments) { // 逐条写入运单主表。
      this.db.run("INSERT INTO shipments(id, customer, route, origin, destination, carrier, carrier_sub_id, status, planned_arrival_at, eta, arrived_at, receipt_uploaded_at, driver_location_masked, receiver_phone_masked, data_updated_at, confidence, version, manual_takeover_reason, manual_takeover_assignee, manual_takeover_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", [item.id, item.customer, item.route, item.origin, item.destination, item.carrier, item.sub, item.status, item.plan, item.eta, item.arrived, item.receipt, item.location, item.phone, item.updated, item.confidence, 1, item.reason, item.assignee, item.takeover]); // 联系方式和位置只保存脱敏演示值。
    } // 结束运单种子写入循环。
    const events = [ // 定义与运单关联的计划、轨迹、异常和回执证据。
      ["PLAN-DEMO-001", "YC-DEMO-001", "PLAN", "TMS 计划接口", "计划从上海青浦仓发往苏州工业园仓", minutesAgo(80), 1, 0.99, 1], // 正常运单运输计划。
      ["LOC-DEMO-001", "YC-DEMO-001", "LOCATION", "GPS 合成回传", "车辆位于苏州市·**物流园附近", minutesAgo(3), 1, 0.96, 1], // 正常运单最新轨迹。
      ["EXP-DEMO-001", "YC-DEMO-001", "QUEUE", "司机安全停车后反馈", "卸货排队，预计等待 30 分钟", minutesAgo(4), 1, 0.9, 1], // 正常运单结构化排队异常。
      ["PLAN-DEMO-002", "YC-DEMO-002", "PLAN", "TMS 计划接口", "计划从上海青浦仓发往杭州余杭仓", minutesAgo(100), 1, 0.99, 1], // 弱网运单运输计划。
      ["LOC-DEMO-002", "YC-DEMO-002", "LOCATION", "GPS 合成回传", "最后已知位置为杭州市·**服务区", minutesAgo(15), 1, 0.55, 0], // 弱网运单最后已知轨迹不是当前位置。
      ["EXP-DEMO-002", "YC-DEMO-002", "GPS_WEAK", "司机安全停车后反馈", "堵了，进不去；GPS 弱网导致位置未更新", minutesAgo(12), 1, 0.58, 0], // 弱网异常必须停止自动建议。
      ["PLAN-DEMO-003", "YC-DEMO-003", "PLAN", "TMS 计划接口", "原计划送往南京江宁仓", minutesAgo(240), 1, 0.99, 1], // 改地址运单原计划。
      ["EXP-DEMO-003", "YC-DEMO-003", "ADDRESS_CHANGE", "客服补录", "客户临时改地址，新地址待人工核对", minutesAgo(150), 1, 0.7, 0], // 改地址异常不得自动覆盖原计划。
      ["ARR-DEMO-003", "YC-DEMO-003", "ARRIVED", "TMS 到货接口", "车辆已到货，签收回执尚未上传", minutesAgo(120), 1, 0.9, 1], // 到货不能被视为签收。
      ["PLAN-DEMO-004", "YC-DEMO-004", "PLAN", "TMS 计划接口", "计划从上海青浦仓发往无锡新吴仓", minutesAgo(400), 1, 0.99, 1], // 已签收运单运输计划。
      ["ARR-DEMO-004", "YC-DEMO-004", "ARRIVED", "TMS 到货接口", "车辆按计划前到达收货仓", minutesAgo(330), 1, 0.98, 1], // 已签收运单到货证据。
      ["RCP-DEMO-004", "YC-DEMO-004", "RECEIPT", "回执合成上传", "签收回执已关联运单并上传", minutesAgo(300), 1, 0.99, 1] // 已签收运单回执证据。
    ]; // 结束合成事件定义。
    for (const item of events) { // 逐条写入事件证据表。
      this.db.run("INSERT INTO events(id, shipment_id, event_type, source, description, occurred_at, updated_at, version, confidence, evidence_complete) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", [item[0], item[1], item[2], item[3], item[4], item[5], item[5], item[6], item[7], item[8]]); // 保存来源、版本、置信度和证据完整性。
    } // 结束事件种子写入循环。
    for (const shipment of shipments) { // 为每条合成运单配置最小角色授权。
      for (const role of Object.keys(ROLES)) { // 遍历所有演示角色。
        if (role !== "carrier" || ["YC-DEMO-001", "YC-DEMO-004"].includes(shipment.id)) this.db.run("INSERT INTO grants(role, shipment_id) VALUES(?, ?)", [role, shipment.id]); // 承运商经理只获得两条指定运单授权。
      } // 结束单运单角色授权循环。
    } // 结束全部授权配置。
    this.snapshotAll(); // 为所有种子运单创建初始只读快照。
    this.persist(); // 将完整种子数据和快照写入 SQLite 文件。
  } // 结束演示数据初始化方法。
} // 结束数据仓库类定义。

module.exports = { Store, BusinessError, ROLES, EVENT_LABELS }; // 导出数据仓库和业务常量供 HTTP 层及测试复用。
