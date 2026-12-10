# 远川物流智能体架构说明

本文描述仓库中 [`logistics-agent/`](../logistics-agent/) 的**当前实际实现**，不是未来生产架构或技术选型建议。核对日期：2026-12-10。

## 1. 范围与运行基线

这是一个面向合成案例的单进程、单实例 MVP，提供同源 Web 页面和 JSON API。

| 项目 | 当前实现 |
|---|---|
| 运行时 | Node.js 20+，CommonJS，原生 `node:http` |
| Web 框架 | 无；不是 FastAPI、Express 或其他 Web 框架 |
| 数据库 | `sql.js 1.13.0` 提供的 WebAssembly SQLite，持久化为 SQLite 文件 |
| 浏览器端 | 原生 HTML / CSS / JavaScript，无构建步骤、无前端框架 |
| 知识检索 | 8 篇本地 JSON 文档；关键词加权与中文二元词元匹配 |
| 模型 | 本地 Ollama 原生 `/api/chat`（`think:false`）或云端 OpenAI 兼容 `/chat/completions`；Ollama 无需 API key |
| 测试 | Node.js 原生 `node:test`；当前 14 项全部通过 |
| 部署 | 本地 Node 进程或单个 `node:20-alpine` Docker 容器 |
| 数据边界 | 4 条合成运单；没有真实 TMS、GPS、客户或承运商连接 |

应用明确不实现生产身份认证、自动外发、车辆路线控制、自动结算扣罚或赔付承诺，也不使用向量数据库。

## 2. 总体结构与模块

```mermaid
flowchart TB
    subgraph Browser[浏览器]
        UI[index.html / app.js / styles.css]
    end

    subgraph Node[单个 Node.js 20 进程]
        Server[server.js：启动与端口校验]
        HTTP[app.js：静态资源、路由、统一响应]
        Agent[agent.js：意图、工具编排、模型与降级]
        Store[store.js：授权、业务规则、聚合与持久化]
        KB[knowledge.js：词法检索]
        Server --> HTTP
        HTTP --> Agent
        HTTP --> Store
        Agent --> Store
        Agent --> KB
    end

    UI -->|同源 HTTP / JSON| HTTP
    KB --> Docs[(knowledge/documents.json)]
    Store --> DB[(DATA_DIR/logistics.sqlite)]
    Agent -->|可选，默认 90 秒超时| Model[Ollama 原生 / OpenAI 兼容服务]
```

### 2.1 模块职责

| 文件 | 职责 | 关键边界 |
|---|---|---|
| `src/server.js` | 读取 `PORT`，创建应用，监听 `0.0.0.0`，记录启动错误 | 端口须为 1～65535 的整数；初始化失败以非零状态退出 |
| `src/app.js` | 静态文件白名单、API 路由、JSON 解析、统一成功/错误信封 | JSON 请求体最大 1 MB；未知异常只返回通用 500，不外泄堆栈 |
| `src/agent.js` | 角色预检、意图选择、运单号提取、检索、工具编排、可选模型增强、安全审查 | 工具先于模型执行；模型不能自行选择 SQL、调用写接口或绕过业务规则 |
| `src/store.js` | 建表、种子数据、按运单授权、事件去重、草稿/分派/回复/接管、指标、快照、审计、落盘 | 所有关键权限和业务约束在服务端执行；当前为演示级单进程持久化 |
| `src/knowledge.js` | 启动时读取知识 JSON，生成检索字段，计算透明词法得分并返回证据 | 没有 Embedding、向量索引或外部检索服务；无命中时不生成自由答案 |
| `knowledge/documents.json` | 8 篇合成业务知识，含 `id`、`title`、`content`、`source`、`evidence`、`keywords` | `source` 和 `logistics-fXX` 指向本仓库合成调研资料 |
| `public/index.html` | 智能体、工作台、指标、审计四个视图及业务表单 | 仅提供交互和入口控制，不能替代后端鉴权 |
| `public/app.js` | 同源 API 请求、角色切换、渲染、表单提交、引用和轨迹展示 | 动态文本进行 HTML 转义或使用 `textContent`；角色保存在 `localStorage` |
| `public/styles.css` | 页面样式 | 无外部前端资源依赖 |
| `tests/app.test.js` | 使用真实 HTTP 应用和临时 SQLite 数据库执行业务测试 | 模型测试使用本地模拟 HTTP 服务，覆盖 Ollama 原生与 OpenAI 兼容协议 |
| `Dockerfile` | 安装锁定生产依赖，复制源码、前端和知识库，启动单进程 | 默认数据目录在 `/tmp/logistics-agent-data`，持久化需挂载卷 |

### 2.2 六项 Agent 能力的真实映射

“工具”是 `agent.js` 对后端方法的受限编排，不是模型通过 function calling 自主发起的调用。

| 能力名 | 实际后端行为 | 是否写入业务表 |
|---|---|---|
| `list_shipments` | `Store.listShipments(role)`，联查 `grants` | 否 |
| `get_shipment` | `Store.getShipment(id, role)`，返回当前聚合或只读快照 | 否 |
| `get_metrics` | `Store.metrics(role)`，仅统计当前角色授权样本 | 否 |
| `draft_reply` | `Store.draftReply(id, role)`，执行新鲜度、证据和接管校验 | 写审计；不写入已确认回复，不外发 |
| `suggest_assignment` | 先调用 `get_shipment`，正常时构造内存建议；异常/过期/只读时停止建议 | 否；只有独立的分派确认 API 才写入 |
| `search_knowledge` | 使用本次 `KnowledgeBase.search` 的召回结果作为工具结果 | 否 |

缺少运单号时，轨迹中的 `clarify_shipment` 只是澄清标记，不是新增业务工具，也不会猜测一条运单。

## 3. 数据与持久化

### 3.1 初始化与文件生命周期

1. `createApplication` 按 `options.dataDir`、环境变量 `DATA_DIR`、当前工作目录下 `data` 的优先级确定目录。
2. `Store.create` 创建目录并初始化 sql.js WASM 运行时。
3. 若 `logistics.sqlite` 存在则读取；否则创建空数据库。
4. `CREATE TABLE IF NOT EXISTS` 幂等建表，开启外键，并初始化 `meta.tms_available=true`。
5. 只有运单表为空时才写入 4 条合成运单、12 条事件、授权和初始快照；已有数据不会被种子覆盖。
6. 每次 `persist()` 将内存数据库完整导出并覆盖写入同一个 SQLite 文件。

本地默认从 `logistics-agent/` 启动，因此文件通常位于 `logistics-agent/data/logistics.sqlite`。Docker 中默认位于 `/tmp/logistics-agent-data/logistics.sqlite`。

这不是生产级存储方案：当前实现为单进程，使用同步整库导出覆盖文件，没有 WAL、迁移框架、备份策略或多实例写入协调；多步写入也没有显式事务包裹，进程异常可能留下部分完成状态。

### 3.2 数据表

| 表 | 主键 / 约束 | 主要内容与用途 |
|---|---|---|
| `shipments` | `id` 主键 | 客户、线路、起讫点、承运商及子单、状态、计划到达、ETA、实际到货、回执上传、脱敏位置和电话、数据更新时间、置信度、版本、人工接管原因/接手人/时间 |
| `events` | `id` 主键；`shipment_id` 外键引用 `shipments` | 业务事件编号、类型、来源、原始描述、发生/更新时间、版本、置信度、证据完整性；以业务事件编号幂等去重 |
| `grants` | `(role, shipment_id)` 复合主键；运单外键 | 角色到运单的最小授权；列表、详情、指标和操作均据此限制数据范围 |
| `assignments` | 自增 `id` | 运单、关联事件、处理人、截止时间、退回原因、建议、状态、确认人/时间和版本；确认前由代码核对事件属于该运单 |
| `replies` | 自增 `id` | 运单、人工回复全文、状态、确认人/时间和版本；确认状态为“已确认未发送” |
| `audits` | 自增 `id`；`shipment_id` 可空 | 动作、操作者、角色、建议、人工修正、版本和服务端时间；TMS 状态切换等全局动作可没有运单号 |
| `snapshots` | `shipment_id` 主键 | 聚合运单 JSON 与快照采集时间；同一运单覆盖更新，不保留无限历史版本 |
| `meta` | `key` 主键 | 当前仅保存 `tms_available`，用于模拟接口中断与恢复 |

只有 `events` 和 `grants` 在 schema 中声明了到 `shipments` 的外键；其他协作记录主要依靠应用层校验，不应把当前 schema 描述为完整的生产引用完整性设计。

### 3.3 初始合成数据

| 运单 | 初始场景 | 演示目的 |
|---|---|---|
| `YC-DEMO-001` | 新鲜在途；计划、轨迹、卸货排队异常完整 | 查单、正常草稿、分派建议 |
| `YC-DEMO-002` | 数据过期；GPS 弱网且证据不完整；已有接管原因 | 待刷新、停止建议、人工接管 |
| `YC-DEMO-003` | 客户改地址；已到货但未上传回执 | 原计划保护、到货与回执分离 |
| `YC-DEMO-004` | 已到货且已上传回执 | 完整到货/签收证据与指标 |

初始授权中，`carrier` 只能访问 `YC-DEMO-001`、`YC-DEMO-004`；其余五个应用角色均可访问四条运单。位置和电话字段只保存脱敏合成值。

### 3.4 新鲜度与指标计算

- 刷新周期固定为 **5 分钟**。`Date.now() - data_updated_at > 5 分钟` 时，`is_stale=true`。
- 待刷新状态不妨碍带警示查询，但自动草稿返回 `DATA_STALE`；人工确认使用过期数据的回复时，文本必须包含“待刷新”或“可能滞后”。
- 到货指标只统计授权范围内有 `arrived_at` 的运单；`arrived_at <= planned_arrival_at` 计为到货准时。
- 回执指标使用相同的已到货样本作为分母；有回执且 `receipt_uploaded_at - arrived_at <= 24 小时` 计为及时。
- 比率为四舍五入整数；无已到货样本时返回 `null`。24 小时只是演示窗口，接口注释明确不据此判定验收。

## 4. Agent 与 RAG 时序

### 4.1 单轮任务执行

```mermaid
sequenceDiagram
    actor U as 用户
    participant B as 浏览器 app.js
    participant H as app.js HTTP 路由
    participant A as agent.js
    participant S as Store
    participant K as KnowledgeBase
    participant M as Ollama / OpenAI 兼容模型（可选）

    U->>B: 输入 role + message
    B->>H: POST /api/agent/chat
    H->>A: runAgent(store, body, knowledge)
    A->>S: assertRole(role)
    A->>A: 创建 run_id，选择 intent，提取 YC 运单号
    A->>K: search(message, 知识问题取 3，其余取 2)
    K-->>A: 文档、得分、命中词元、source、evidence

    alt 列表 / 指标 / 有运单号的查单或草稿
        A->>S: 调用对应授权方法
        S-->>A: 结构化工具结果或业务错误
    else 分派建议
        A->>S: get_shipment(shipmentId, role)
        S-->>A: 当前聚合或只读快照
        A->>A: 满足条件时仅构造建议，不写分派
    else 知识问答
        A->>A: 将检索结果作为 search_knowledge 工具结果
    else 缺少运单号
        A->>A: 返回澄清，跳过模型
    end

    A->>A: 生成确定性基础答复、citations 和 trace
    alt 有依据且 MODEL_BASE_URL、MODEL_NAME 均已配置
        A->>A: MODEL_PROVIDER 选择 ollama 或 openai
        alt Ollama 原生协议
            A->>M: POST {origin}/api/chat（think:false，默认 90 秒）
        else OpenAI 兼容协议
            A->>M: POST {MODEL_BASE_URL}/chat/completions（默认 90 秒）
        end
        M-->>A: message.content 或 choices[0].message.content，或错误
        alt 内容有效且通过规则审查
            A->>A: model_status=used，采用模型文本
        else 故障、空内容或输出越界
            A->>A: model_status=fallback，保留基础答复并披露原因
        end
    else 未配置或任务无需生成
        A->>A: model_status=not_configured 或 skipped
    end

    A-->>H: run_id / answer / citations / trace / model_status 等
    H-->>B: 统一成功信封
    B-->>U: 展示答复、证据、模式与可展开执行轨迹
```

每次请求只使用当前 `message`，没有多轮对话历史。`run_id` 和 `trace` 随响应返回，但没有单独持久化为 Agent 运行表；它们不能与 `audits` 中的人工业务操作审计混为一谈。

### 4.2 意图与工具选择

`selectIntent` 是确定性的关键词规则，优先级如下：

1. 不含运单号且含指标、准时率、及时率或回执率：`metrics`。
2. 含列表、哪些运单或全部运单：`list`。
3. 不含运单号且含制度、权限、接管、审计、快照、口径等知识词：`knowledge`。
4. 含草稿、回复、答复客户或话术：`draft`。
5. 含分派、升级、处理人或路由：`assignment`。
6. 其余默认按 `shipment` 查单处理；没有运单号则澄清。

运单号通过 `YC-[A-Z0-9-]+` 提取并转为大写。当前不是通用对话规划器，也不开放闲聊或任意工具调用。

### 4.3 词法检索算法

`knowledge.js` 的检索过程完全在本地完成：

1. 转小写、合并空白，并移除固定提问停用词。
2. 提取英文、数字和带连接符的词元，例如 `GPS`、`TMS`、`f44`。
3. 对连续中文片段生成二元词元；长度不超过 4 的片段还保留完整词元；过滤单字词元。
4. 查询完整包含某篇文档的人工关键词时，按关键词长度给予较高权重。
5. 查询词元命中标题、正文、关键词或证据编号组成的 `searchable` 字段时累加透明得分。
6. 仅保留得分大于 0 的结果，按得分降序、文档 ID 升序排列；再以 `max(2, 最高分 × 0.2)` 为动态阈值过滤低分碰撞，最终数量限制在 1～5。
7. 返回 `score`、最多 12 个 `matched_terms`、原始 `source` 和 `evidence`；无命中时返回空数组。

独立知识搜索 API 最多返回 3 条；Agent 的知识问题召回 3 条，其他任务召回 2 条。规则知识答复最多拼接前 2 条正文，引用中仍列出本次召回的知识来源。无召回时明确说没有依据并跳过模型，避免自由补写。

### 4.4 知识文档与证据

| 文档 ID | 主题 | 合成证据编号 |
|---|---|---|
| `KB-FRESHNESS-001` | 数据新鲜度与只读快照 | `logistics-f30`、`f31`、`f34` |
| `KB-TAKEOVER-001` | 人工接管红线 | `logistics-f41`、`f44` |
| `KB-ASSIGNMENT-001` | 异常分派硬要求 | `logistics-f25`、`f54` |
| `KB-AUTH-001` | 按运单最小授权 | `logistics-f40` |
| `KB-AUDIT-001` | 审计重建与资料留存 | `logistics-f43`、`f45` |
| `KB-RECOVERY-001` | 接口中断与去重补齐 | `logistics-f35` |
| `KB-METRICS-001` | 到货回执分离与指标口径 | `logistics-f21`、`f42`、`f51`、`f53`、`f55` |
| `KB-PILOT-001` | 试点范围与系统边界 | `logistics-f05`、`f32`、`f52` |

表中为简洁起见，后续编号省略重复的 `logistics-` 前缀；JSON 中保存的是完整编号。所有证据都指向合成调研，不是外部行业事实。

### 4.5 模型接入与输出状态

模型通过以下**进程环境变量**配置；应用没有 `.env` 加载器：

| 变量 | 当前行为 |
|---|---|
| `MODEL_PROVIDER` | 支持 `ollama`、`openai`，省略时默认为 `openai`；本地推荐显式使用 `ollama`，其他值会在调用时报错并进入规则降级 |
| `MODEL_BASE_URL` | 启用模型所需。本地推荐 `http://127.0.0.1:11434`，不带 `/v1`；OpenAI 兼容服务按服务商要求填写包含协议前缀的基址 |
| `MODEL_NAME` | 启用模型所需，本地推荐 `qwen3.5:4b` |
| `MODEL_TIMEOUT_MS` | 可选，默认 `90000`；允许 1000～180000 毫秒，非数字或越界值回退到 90000 |
| `MODEL_API_KEY` | 可选，本地 Ollama 留空；只有显式设置时才发送 Bearer 请求头 |

两种协议复用同一组受约束消息，上下文包含用户问题、已执行工具及结果、基础边界答复和检索知识，温度均为 0.1，正式答案最多 360 个输出 token：

| Provider | 端点与请求体 | 响应读取 |
|---|---|---|
| `ollama` | 从基址的 URL origin 构造 `/api/chat`；`stream:false`、`think:false`，`options:{ temperature:0.1, num_predict:360 }` | `message.content` |
| `openai` | `{MODEL_BASE_URL}/chat/completions`；`temperature:0.1`、`max_tokens:360` | `choices[0].message.content` |

Ollama 的 `think:false` 用于关闭长推理，避免推理耗尽 token 预算而没有正式答案；当前使用一次性 JSON 响应，不实现流式输出。模型不能触发外发或数据库写入。

| `model_status` | 含义 | 最终 `mode` |
|---|---|---|
| `used` | 模型实际返回有效内容并通过审查 | `model` |
| `fallback` | 已配置模型，但 Provider 非法、请求失败、超时、响应无效或输出被拦截 | `rules` |
| `not_configured` | 任务本可增强，但地址或模型名未配置 | `rules` |
| `skipped` | 缺运单号需澄清，或知识无召回，无需调用模型 | `rules` |

`model_name` 仅在 `used` 时返回。降级时，答复以“模型未采用”说明原因，轨迹追加 `model_fallback`；越界模型原文不会作为最终答案返回。

当前输出审查只覆盖特定正则规则：赔付/赔偿金额承诺，以及声称已发送、外发、结算、扣罚、控制车辆或修改路线等文本。它是演示用确定性兜底，不是覆盖所有提示注入、隐私泄露或违规表达的生产安全系统。

## 5. 权限与人工控制

### 5.1 权限矩阵

下表中的运单读取和操作都以 `grants` 中存在对应 `(role, shipment_id)` 为前提；知识检索只要求角色合法。

| 能力 | `dispatcher` 调度 | `service` 客服 | `manager` 负责人 | `compliance` 合规 | `engineer` 工程师 | `carrier` 承运商 |
|---|:---:|:---:|:---:|:---:|:---:|:---:|
| 授权运单列表、详情、分离指标 | 是 | 是 | 是 | 是 | 是 | 是 |
| 知识检索及知识型 Agent | 是 | 是 | 是 | 是 | 是 | 是 |
| 登记结构化事件 | 是 | 否 | 否 | 否 | 否 | 否 |
| 生成回复草稿 | 是 | 是 | 否 | 否 | 否 | 否 |
| 签核客户回复 | 否 | 是 | 否 | 否 | 否 | 否 |
| 签核结构化分派 | 是 | 是 | 否 | 否 | 否 | 否 |
| 确认人工接管 | 是 | 是 | 否 | 是 | 否 | 否 |
| 查看运单审计 | 否 | 否 | 是 | 是 | 否 | 否 |
| 模拟 TMS 中断 / 恢复 | 否 | 否 | 否 | 否 | 是 | 否 |

有运单权限的角色可以请求查单或分派**建议**，但这不等于获得草稿、回复或分派写入权限。实际写操作仍由 `Store.assertAnyRole` 和 `Store.assertAccess` 双重校验。

### 5.2 人工接管与签核

以下事件类型或状态触发硬约束：

- `GPS_WEAK`：位置可能不是当前状态；
- `ADDRESS_CHANGE`：新地址与计划须人工核对；
- `RECEIPT_DELAY`：不能把到货当成签收；
- `COMPENSATION`：不得承诺金额或责任；
- `DANGEROUS_GOODS`、`EMERGENCY`：必须按安全流程人工处理；
- `MISSING_EVIDENCE` 或 `evidence_complete=false`：禁止猜测补齐；
- 已有人工接管原因：持续阻止自动建议。

人工接管记录原因、接手人和服务端确认时间。风险事件未接管前，分派确认返回 `COMPLIANCE_BLOCKED`；草稿在通过 TMS 可用性和数据新鲜度等前置检查后，也会以该错误码阻止生成，回复签核同样要求先完成接管。普通草稿还必须同时存在轨迹、运输计划和异常事件，并满足数据新鲜度。

回复确认只保存“已确认未发送”，没有通知、短信、邮件或客户门户集成。分派确认必须保存处理人、截止时间、退回原因、关联事件和人工建议，未确认时返回 `CONFIRM_REQUIRED`。

### 5.3 演示身份不是认证

GET 的 `role` 查询参数和 POST body 中的 `role` 仅用于切换合成人物。系统没有登录、密码、令牌校验、会话、CSRF 防护、用户管理或真实组织授权同步。不能把这一机制描述为生产认证，也不应直接以当前形态处理真实数据或暴露为公网服务。

## 6. 故障处理与恢复

| 场景 | 当前行为 | 恢复 / 限制 |
|---|---|---|
| 未配置模型 | 使用确定性工具和规则答复，显示未配置状态 | 配置进程环境变量并重启；无需模型也可演示主要业务 |
| 模型超时、非 2xx、无效 JSON 结构或空回答 | 保留工具结果和基础答复，明确 `fallback` | 下一次任务可重新尝试；当前没有自动重试或备用模型链 |
| 模型输出虚构外发、车辆控制或赔付金额 | 安全审查拒绝该文本并降级 | 轨迹保留降级原因；有限正则不能替代完整内容安全方案 |
| 数据超过 5 分钟 | 查询标记 `is_stale`；自动草稿拒绝 | 人工核对；人工过期回复必须披露待刷新或可能滞后 |
| 高风险事件或证据缺失 | 记录接管原因，停止自动草稿/分派建议 | 有权限角色记录接手人和确认时间后，再按权限人工处理 |
| 模拟 TMS 中断 | 工程师切换前先保存全部运单快照；详情只返回带采集时间的只读快照 | 原人工流程继续；恢复开关只改变模拟状态，不代表真实接口重连 |
| 中断且无对应快照 | 详情返回 `SYSTEM_UNAVAILABLE` | 继续人工流程，不伪造当前状态 |
| 中断期间写事件、草稿、回复或分派 | 返回 `SYSTEM_UNAVAILABLE`，不写伪实时数据 | 恢复后补录；人工接管和审计查询仍按自身权限可用 |
| 恢复后重复补录 | `events.id` 使用 `INSERT OR IGNORE`，返回 `duplicate=true` | 同一业务事件编号只保留一条，不重复生成待办 |
| 非法 JSON / 参数 / 越权 / 不存在资源 | 返回稳定业务错误码和对应 HTTP 状态 | 客户端可根据 `error.code` 展示可诊断提示 |
| 未知服务端异常 | 返回通用 `INTERNAL_ERROR`，不向客户端泄露堆栈 | 启动错误打印简要消息；当前没有结构化生产日志与告警系统 |

TMS 中断是完全本地的故障模拟，不会向真实 TMS 发请求。恢复后也没有自动从外部拉取遗漏事件的操作；去重补齐通过调用事件 API 重放相同业务编号来验证。

## 7. 接口契约

### 7.1 通用约定

- API 基址为同源 `/api`；静态资源只接受 GET。
- 成功：`{ ok: true, data: <结果>, error: null }`。
- 失败：`{ ok: false, data: null, error: { code: <稳定错误码>, msg: <用户提示> } }`。
- JSON 响应设置 `Cache-Control: no-store`；静态文件仅允许白名单中的 `/`、`/index.html`、`/app.js`、`/styles.css`。
- GET 角色来自 `?role=`，省略为 `dispatcher`；POST 角色来自 JSON body。
- 请求体最大 1 MB；非法 JSON 为 `INVALID_JSON`，超限为 `PAYLOAD_TOO_LARGE`。

### 7.2 路由与字段

| 方法与路径 | 主要输入 | 输出 / 权限要点 |
|---|---|---|
| `GET /api/health` | 无 | `status`、服务名、数据库、Node 版本、模型是否已配置、知识文档数、时间；不验证模型连通性 |
| `GET /api/bootstrap` | `role` | 合法角色；返回角色字典、授权运单、指标、事件类型、TMS 状态、Agent 模式、知识统计和六项能力 |
| `GET /api/knowledge/search` | `role`、非空 `q`，最长 200 字 | 合法角色；最多 3 条匹配、得分、命中词元、证据及知识统计 |
| `POST /api/agent/chat` | `role`、非空 `message`，最长 1000 字 | 按意图执行；返回 `run_id`、`intent`、`answer`、`citations`、`trace`、`model_status`、`requires_confirmation`、`external_sent=false` 等 |
| `POST /api/system/tms` | `role=engineer`、布尔 `available` | 模拟中断/恢复，返回状态、只读标记和切换时间 |
| `GET /api/shipments/{id}` | `role`、路径运单号 | 运单授权；返回事件、分派、回复、风险、新鲜度，或只读快照 |
| `GET /api/shipments/{id}/audits` | `role=manager/compliance` | 同时要求运单授权；按审计 ID 倒序返回 |
| `POST /api/shipments/{id}/events` | `role=dispatcher`；必填 `event_id`、`event_type`、`description`；可选 `source`、`occurred_at`、`evidence_complete` | 运单授权且 TMS 可用；首次返回 201，重复事件返回 `duplicate=true` |
| `POST /api/shipments/{id}/draft` | `role=dispatcher/service` | 运单授权、TMS 可用、数据新鲜、三类证据齐全且无未处理接管红线；返回未确认草稿 |
| `POST /api/shipments/{id}/replies` | `role=service`；`confirmed=true`、非空 `draft` | 运单授权、TMS 可用；风险须先接管，过期内容须披露；201 保存“已确认未发送” |
| `POST /api/shipments/{id}/assignments` | `role=dispatcher/service`；`confirmed=true`、`event_id`、`assignee`、`due_at`、`return_reason`，可选 `suggestion` | 运单授权、TMS 可用、事件存在且属于该单、风险须先接管；201 保存完整分派 |
| `POST /api/shipments/{id}/takeover` | `role=dispatcher/service/compliance`；非空 `reason`、`assignee` | 运单授权；201 保存原因、接手人和服务端确认时间 |

事件类型字典包含 `QUEUE`、`ROAD_BLOCK`、`GPS_WEAK`、`ADDRESS_CHANGE`、`RECEIPT_DELAY`、`COMPENSATION`、`DANGEROUS_GOODS`、`EMERGENCY`、`MISSING_EVIDENCE`、`LOCATION`、`PLAN`、`ARRIVED`、`RECEIPT`。UI 的“登记异常”只列出异常类型，但后端事件 API 本身也会接受字典中的基础事件类型。

### 7.3 常见错误码

| HTTP | 错误码 | 含义 |
|---:|---|---|
| 400 | `VALIDATION_ERROR` | 必填、类型、长度或时间格式不符合要求 |
| 400 | `INVALID_JSON` | 请求体不是有效 JSON |
| 400 | `CONFIRM_REQUIRED` | 回复或分派没有明确人工确认 |
| 403 | `AUTH_DENIED` | 未知角色、角色无操作权限或没有该运单授权 |
| 404 | `NOT_FOUND` | API、运单或关联事件不存在 |
| 405 | `METHOD_NOT_ALLOWED` | 对静态资源使用非 GET 方法 |
| 409 | `DATA_STALE` | 数据待刷新，或人工过期回复未披露滞后 |
| 409 | `COMPLIANCE_BLOCKED` | 风险事件需要先完成人工接管 |
| 409 | `MISSING_EVIDENCE` | 草稿缺少异常、轨迹或计划等必要依据 |
| 413 | `PAYLOAD_TOO_LARGE` | 请求体超过 1 MB |
| 503 | `SYSTEM_UNAVAILABLE` | 模拟 TMS 中断，或中断时无可用历史快照 |
| 500 | `INTERNAL_ERROR` | 未预期的服务端失败，内部细节不返回客户端 |

## 8. 部署

### 8.1 本地 Node 进程

```powershell
Set-Location .\logistics-agent
npm ci
$env:PORT = "8000"                 # 可选，默认即为 8000
$env:DATA_DIR = ".\data"          # 可选，默认也是当前工作目录下 data
npm start
```

可选模型变量必须在同一进程环境中设置：

```powershell
$env:MODEL_PROVIDER = "ollama"
$env:MODEL_BASE_URL = "http://127.0.0.1:11434"
$env:MODEL_NAME = "qwen3.5:4b"
$env:MODEL_TIMEOUT_MS = "90000"
Remove-Item Env:MODEL_API_KEY -ErrorAction SilentlyContinue
npm start
```

`.env.example` 是说明文件，应用不会自动加载 `.env`。健康检查为 `GET /api/health`；它报告配置是否齐全，不证明模型实际可用。

### 8.2 Docker

从仓库根目录构建并启动：

```powershell
docker build -t yuanchuan-logistics-agent .\logistics-agent
docker run --rm -p 8000:8000 -v logistics-agent-data:/tmp/logistics-agent-data yuanchuan-logistics-agent
```

构建上下文只需 `logistics-agent/`。镜像复制 `src`、`public`、`knowledge` 和依赖锁文件；**知识文档已经进入镜像**。`.dockerignore` 排除本地 `node_modules`、`data`、`.env` 和覆盖率产物。

Windows Docker Desktop 连接宿主机 Ollama 的完整示例：

```powershell
docker run --rm -p 8000:8000 `
  -e MODEL_PROVIDER=ollama `
  -e MODEL_BASE_URL=http://host.docker.internal:11434 `
  -e MODEL_NAME=qwen3.5:4b `
  -e MODEL_TIMEOUT_MS=90000 `
  -v logistics-agent-data:/tmp/logistics-agent-data `
  yuanchuan-logistics-agent
```

`host.docker.internal` 不是应用自动发现机制；宿主机 Ollama 必须监听并允许容器网络连接。容器内的 `127.0.0.1` 只指向容器自身。未配置模型时容器运行规则模式；配置后无法连通时会按任务明确降级。

当前 Dockerfile 没有生产编排、副本、TLS、认证、备份、迁移或 `HEALTHCHECK` 定义。挂载卷只解决文件随容器删除而丢失的问题，不会把单文件存储升级为高可用数据库。

## 9. 测试与可验证行为

```powershell
Set-Location .\logistics-agent
npm test
npm run test:coverage
```

当前 `npm test` 为 **14/14 通过**：1 个顺序执行的父测试和 13 个子测试。覆盖：

1. 健康检查与首页；
2. 授权列表和运单聚合工具；
3. 本地知识检索、原始证据和 RAG 轨迹；
4. 正常草稿与禁止自动外发；
5. 过期数据拒绝建议；
6. 角色和运单越权；
7. 高风险接管与事件去重；
8. 分派字段和人工确认；
9. 接管后的回复签核仍不外发；
10. TMS 中断只读快照、拒绝写入和恢复；
11. 到货/回执分离统计且不判定验收；
12. 审计中的版本、建议、修正和签核人；
13. 真实本地 HTTP OpenAI 兼容协议、Ollama 原生 `/api/chat`、`think:false`、输出上限、知识上下文及违规模型输出降级。

测试数据库位于系统临时目录并在结束后清理，测试服务使用随机空闲端口。测试会隔离并恢复调用者的模型环境变量，避免基础用例意外调用真实模型。

最新 `npm run test:coverage` 实测 **14/14 通过**，总体**行覆盖率 97.13%**、**函数覆盖率 100%**。真实本地 `qwen3.5:4b` 联调和浏览器 UI 验证也均已通过。以上是本地自动化、真实模型联调与人工 UI 验证记录，**不代表 CI 已运行**，也不构成业务验收达标。

## 10. 设计取舍与后续边界

| 取舍 | 当前收益 | 明确代价 / 不应误读为 |
|---|---|---|
| Node 原生 HTTP | 依赖少、部署直接、与现有实现一致 | 没有框架级认证、校验、OpenAPI、中间件和生产治理能力 |
| sql.js / SQLite 文件 | 无原生编译依赖，跨平台演示方便，数据可落盘 | 整库同步覆盖写入，不适合多实例、高并发或生产容灾 |
| 原生 HTML/CSS/JS | 无前端构建链，克隆后即可运行 | 状态与组件能力较简单，不是大型前端工程方案 |
| 规则意图 + 确定性工具 | 行为可解释、易测试，权限和风险规则不会被模型绕过 | 不理解任意表达，不支持开放式规划、多轮记忆或自主工具调用 |
| 本地关键词 + 中文二元词元 RAG | 小规模语料下透明、零外部服务、可展示得分和证据 | 不是语义向量检索；同义表达、召回质量和大规模语料能力有限 |
| 可选模型只做表达增强 | 无模型仍可运行；失败时有可追溯规则答复 | 模型配置不等于成功，有限文本审查不等于完整安全 |
| 角色参数 + `grants` | 能真实演示后端角色检查和按运单数据过滤 | 不是认证系统，调用者可以伪造演示角色参数 |
| 只读快照 + 业务编号去重 | 可演示故障披露和恢复补录的基本机制 | 没有真实 TMS 连接、自动补拉、完整冲突解决或多版本快照历史 |
| 人工确认后仍不外发 | 清晰控制合成 MVP 的副作用 | 不包含真实客户通知闭环，不能声称已自动回复客户 |
| 分离指标但不做验收 | 避免把到货、回执和目标口径混为一谈 | 4 条样本不构成业务基线，15 分钟和误报率目标没有被验证 |

生产化前至少需要真实身份认证与授权同步、传输安全、真实 TMS/GPS 接口、事务和迁移、备份恢复、结构化日志、模型与提示注入防护、隐私与留存策略、外发审批/通道、可固定指标口径及业务验收。这些均是待办边界，不是当前已实现能力。
