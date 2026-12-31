# 远川物流：查单与异常响应智能体

> 一票货的最后一公里——可运行的合成案例 MVP，以及运输异常与签收协作的业务调研资料。

![Status](https://img.shields.io/badge/status-synthetic%20MVP-yellow) ![Python](https://img.shields.io/badge/Python-3.11%2B-3776AB?logo=python&logoColor=white) ![FastAPI](https://img.shields.io/badge/FastAPI-main%20backend-009688) ![Harness](https://img.shields.io/badge/quality-Harness-blue) ![License](https://img.shields.io/badge/license-MIT-green)

## 可运行 MVP

动态应用位于 [`logistics-agent/`](logistics-agent/)。主后端采用 **Python + FastAPI**，使用 Pydantic 校验请求，并通过统一信封返回业务结果；前端无需构建，数据库无需独立服务。

- **运行时**：Python 3.11 / 3.12、FastAPI、Uvicorn；入口为 `python -m uvicorn app.main:app --host 0.0.0.0 --port 8000`。
- **前端**：原生 HTML / CSS / JavaScript，提供智能体助手、运营工作台、分离指标和审计日志四个视图。
- **数据**：Python 标准库 `sqlite3` 直接操作 `data/logistics.sqlite`；首次启动生成 **4 条合成运单**及其计划、轨迹、异常、到货或回执事件。
- **智能体**：按规则选择受限意图并调用 `list_shipments`、`get_shipment`、`get_metrics`、`draft_reply`、`suggest_assignment`、`search_knowledge` 六项后端能力；返回 `run_id`、`trace`、`citations` 和真实的 `model_status`。
- **知识检索（RAG）**：启动时加载 [`knowledge/documents.json`](logistics-agent/knowledge/documents.json) 中的 **8 篇**合成知识文档，使用关键词与中文二元词元检索，保留 `logistics-fXX` 证据编号；**没有向量数据库、Embedding 或语义向量检索**。
- **可选模型增强**：本地 Ollama 使用原生 `/api/chat` 并设置 `think:false`，云端可使用 OpenAI 兼容 `/chat/completions`。未配置模型时可完整使用规则模式；模型故障或输出虚构外发、赔付等越界内容时，明确降级为规则答复。
- **质量验证**：Harness 统一执行环境自检、接口与检索、业务红线、模型协议与安全验证，并生成 JSON 和 Markdown 实测报告。
- **业务硬约束**：按角色和运单授权、超过 5 分钟标记待刷新、高风险事件人工接管、分派与回复人工签核；系统不自动外发、不控制车辆、不结算或承诺赔付。

详细模块、数据表、时序、权限和故障恢复见 [`docs/architecture.md`](docs/architecture.md)，技术选型与工程组织见 [`docs/技术方案.md`](docs/技术方案.md)。

## Agent 与 Skill 清单

[远川物流查单与异常响应 Agent](logistics-agent/app/agent.py) 通过 `run_agent` 处理 `POST /api/agent/chat`。登录账号决定操作权限。下表列出六项业务 Skill 和一个补问分支，名称与接口返回的 `data.skill` 一致。

| Skill 名称 | 调用 Agent | 输入 | 输出 |
| --- | --- | --- | --- |
| `get_shipment` 查单 | 远川物流 Agent | 运单号、角色 | 当前状态、最新事件、预计到达时间、数据时效与置信度 |
| `list_shipments` 授权列表 | 远川物流 Agent | 角色 | 可见运单号、状态和待刷新提示 |
| `search_knowledge` 制度检索 | 远川物流 Agent | 问题文本、检索条数 | 规则摘要、知识编号和证据来源，未命中时提示补充信息 |
| `get_metrics` 运营指标 | 远川物流 Agent | 角色 | 授权样本数、到货准时率与回执及时率及各自分子、分母 |
| `draft_reply` 回复草稿 | 远川物流 Agent | 运单号、角色 | 待确认的客户回复、未外发标记 |
| `suggest_assignment` 异常分派 | 远川物流 Agent | 授权运单详情、角色 | 事件号、处理人、截止时间、退回原因及建议，无法分派时说明原因 |
| `clarify_shipment` 补问 | 远川物流 Agent | 缺少运单号的任务 | 补充运单号的提示和示例 |

[独立 Skill 说明与验证步骤](logistics-agent/SKILL.md) · [分派实现](logistics-agent/app/skills.py) · [自动化测试](logistics-agent/tests/test_assignment_skill.py)

## 快速启动

### 1. 本地启动

前置条件：Python **3.11 或更高版本**。在仓库根目录打开 PowerShell，执行：

```powershell
Set-Location .\logistics-agent
python -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install -r requirements.txt
python -m uvicorn app.main:app --host 0.0.0.0 --port 8000
```

浏览器打开 **http://localhost:8000**。服务监听 `0.0.0.0:8000`，首次启动会在当前应用目录创建 `data/logistics.sqlite`。未配置模型时，页面会如实显示“规则演示模式（未配置模型）”，无需 API key。

开发时安装开发依赖并启用自动重载：

```powershell
python -m pip install -r requirements-dev.txt
python -m uvicorn app.main:app --host 0.0.0.0 --port 8000 --reload
```

如需修改数据库目录，可在启动前设置 `$env:DATA_DIR = ".\data"`；环境变量应在启动应用的同一个 PowerShell 会话中设置。

### 2. 可选：接入本地 Ollama

先确保 Ollama 已运行且模型可用，然后在**启动应用的同一个 PowerShell 会话**中执行：

```powershell
ollama pull qwen3.5:4b
$env:MODEL_PROVIDER = "ollama"
$env:MODEL_BASE_URL = "http://127.0.0.1:11434"
$env:MODEL_NAME = "qwen3.5:4b"
$env:MODEL_TIMEOUT_MS = "90000"
Remove-Item Env:MODEL_API_KEY -ErrorAction SilentlyContinue
python -m uvicorn app.main:app --host 0.0.0.0 --port 8000
```

本地 Ollama 使用服务根地址，**不要在 `MODEL_BASE_URL` 后添加 `/v1`**。应用调用原生 `/api/chat`，请求使用 `stream:false`、`think:false`，并将 `num_predict` 限制为 360，避免长推理耗尽输出预算。默认超时为 90000 毫秒（90 秒），可通过 `MODEL_TIMEOUT_MS` 设置为 1000～180000 毫秒；非法值回退到 90000。

本地 Ollama 的 `MODEL_API_KEY` 可以为空；只有显式设置该变量时，应用才发送 `Authorization: Bearer ...` 请求头。云端 OpenAI 兼容服务使用 `MODEL_PROVIDER=openai`，`MODEL_BASE_URL` 按服务商要求包含兼容接口前缀，并根据需要配置 API key。

**应用不会自动读取 `.env`。** [`logistics-agent/.env.example`](logistics-agent/.env.example) 仅是配置示例；复制该文件不等于完成配置，必须在进程环境中设置变量。上述 `$env:` 设置只对当前 PowerShell 会话生效。首页的“大模型已配置”只表示地址和模型名齐全，实际调用结果以每次答复的 `model_status` 与执行轨迹为准。

### 3. 运行 Harness

在 `logistics-agent/` 目录、已激活的虚拟环境中执行：

```powershell
python -m pip install -r requirements.txt
python -m pip install -r requirements-dev.txt
python scripts/run_harness.py
```

Harness 包含：

1. **环境自检**：检查运行环境、依赖和应用所需本地资源；
2. **阶段 1——接口与检索**：执行 `tests/test_stage1.py`；
3. **阶段 2——业务红线**：执行 `tests/test_stage2.py`；
4. **阶段 3——模型协议与安全**：执行 `tests/test_stage3.py`。

运行后生成：

- `reports/harness-latest.json`：供程序和 CI 读取的结构化结果；
- `reports/harness-latest.md`：供人工核对的实测摘要。

**测试数量、通过情况和失败详情以 `reports/harness-latest.md` 的实测结果为准。** CI 在 Python 3.11 和 3.12 环境执行 Harness；静态文档不预先声明测试通过结论。

## 系统架构

```mermaid
flowchart LR
    U[浏览器用户] --> B[原生 HTML / CSS / JavaScript]
    B -->|同源 HTTP / JSON| F[FastAPI / Uvicorn]
    F --> M[app/main.py：Pydantic 与统一信封]
    M --> A[app/agent.py：受限 Agent 编排]
    M --> S[app/store.py：业务规则与授权]
    A -->|查单、列表、指标、草稿| S
    A --> T[app/skills.py：异常分派建议]
    A --> K[app/knowledge.py：关键词与中文二元词元检索]
    K --> D[knowledge/documents.json：8 篇证据文档]
    A -->|可选模型请求| L[Ollama 原生 / OpenAI 兼容模型]
    S --> Q[(标准库 sqlite3 / SQLite 文件)]
    S --> P[快照 / 审计 / 人工签核]
    H[Harness] --> F
    H --> R[reports/harness-latest.json / .md]
```

模型只在确定性工具执行后增强表达，不自主调用工具，也不能绕过 `app/store.py` 中的权限、数据新鲜度和人工接管规则。

## 演示路径

以下路径均使用合成数据。默认登录模式中，普通用户对应调度员，管理员对应运输负责人。涉及其余角色的步骤适用于关闭鉴权的本地测试环境。高风险事件会改变后续草稿和分派结果。

1. **可追溯查单**：默认角色为“林亦舟 · 现场调度员”，在智能体助手输入 `YC-DEMO-001 到哪里？`。核对答复中的状态、最新事件、预计到达、数据更新时间和置信度，并展开执行轨迹。
2. **授权列表**：输入 `我有哪些运单？`，观察 `list_shipments` 引用。切换为“叶书 · 承运商经理”后再次查询，初始授权仅包含 `YC-DEMO-001` 和 `YC-DEMO-004`。
3. **带来源的知识问答**：输入 `GPS 弱网为什么必须人工接管？`。结果应引用 `KB-TAKEOVER-001`，并保留 `logistics-f41`、`logistics-f44` 证据编号。
4. **回复草稿与签核**：切换为“唐映秋 · 客服主管”，请求 `为 YC-DEMO-001 生成客户回复草稿`，或在运营工作台生成草稿。人工编辑并确认后，状态为“已确认未发送”，`external_sent` 始终为 `false`。
5. **分派建议不自动生效**：请求 `为 YC-DEMO-001 生成分派建议`。点击“带入工作台核对”，核对关联异常、处理人、截止时间、退回原因和建议，点击“确认分派”后查看历史记录。若示例数据已过期，请先在工作台登记一条新的卸货排队异常。
6. **风险与过期拦截**：对 `YC-DEMO-002` 请求草稿会因其数据超过一个刷新周期而返回 `DATA_STALE`；该运单同时具有 GPS 弱网人工接管原因，不能用历史位置冒充当前状态。
7. **故障快照**：切换为“秦芮 · TMS 工程师”，在运营工作台点击“模拟 TMS 中断”。详情变为带采集时间的只读快照，新事件和实时建议被拒绝；恢复后可按相同业务事件编号去重补齐。
8. **高风险接管与审计**：最后由调度员登记危险品、赔付或紧急事故等事件，再由客服、调度或合规角色记录人工接管。切换为“顾明岚 · 运输负责人”或“傅景 · 安全与合规主管”查看版本、建议、人工修正和签核人。
9. **分离指标**：在“指标与口径”查看到货准时率与回执及时率。初始 4 条运单中只有 2 条已到货；这些样本只用于演示计算，不用于验收判定。

如需重置本地演示，可停止服务后删除 `logistics-agent/data/logistics.sqlite` 再重启；这会删除该本地文件中的全部演示变更。

## API 概览

所有业务响应采用统一信封：成功为 `{ "ok": true, "data": ..., "error": null }`，失败为 `{ "ok": false, "data": null, "error": { "code": "...", "msg": "..." } }`。

GET 请求通过 `?role=<角色>` 传递演示身份，POST 请求在 JSON body 中传递 `role`；省略时 GET 默认使用 `dispatcher`。**这只是演示身份切换，不是生产认证。**

| 方法 | 路径 | 用途 |
|---|---|---|
| GET | `/api/health` | 服务、Python、数据库、模型配置、知识文档数量和真实 Harness 摘要 |
| GET | `/api/bootstrap` | 当前角色的授权运单、指标、事件类型、系统状态、Agent 能力和真实 Harness 摘要 |
| GET | `/api/harness/status` | 查询当前 Harness 状态与实测摘要 |
| GET | `/api/knowledge/search?q=...` | 返回最多 3 条知识匹配、透明得分、命中词元和证据 |
| POST | `/api/agent/chat` | 执行单轮受限物流任务；body 至少含 `role`、`message` |
| POST | `/api/system/tms` | 工程师模拟 TMS 中断或恢复；body 含布尔值 `available` |
| GET | `/api/shipments/{id}` | 查询授权运单聚合详情或故障只读快照 |
| GET | `/api/shipments/{id}/audits` | 负责人或合规主管查询运单审计 |
| POST | `/api/shipments/{id}/events` | 调度员登记结构化事件并按 `event_id` 去重 |
| POST | `/api/shipments/{id}/draft` | 调度员或客服生成未确认、未外发草稿 |
| POST | `/api/shipments/{id}/replies` | 客服主管签核回复；保存后仍不外发 |
| POST | `/api/shipments/{id}/assignments` | 调度员或客服签核完整结构化分派 |
| POST | `/api/shipments/{id}/takeover` | 调度、客服或合规记录接管原因、接手人和服务端确认时间 |

PowerShell 调用示例：

```powershell
Invoke-RestMethod "http://localhost:8000/api/health"
Invoke-RestMethod "http://localhost:8000/api/harness/status"

$body = @{ role = "dispatcher"; message = "YC-DEMO-001 到哪里？" } | ConvertTo-Json
Invoke-RestMethod -Uri "http://localhost:8000/api/agent/chat" -Method Post -ContentType "application/json" -Body $body
```

请求体上限为 1 MB；Agent 单条任务最多 1000 字，知识检索词最多 200 字。完整字段、错误码和权限约束见[架构文档](docs/architecture.md#7-接口契约)。

## 六角色与权限

| 应用角色 ID | 合成人物 / 岗位 | 主要权限 |
|---|---|---|
| `dispatcher` | 林亦舟 · 现场调度员 | 授权运单查询、登记异常、生成草稿、确认分派、确认人工接管 |
| `service` | 唐映秋 · 客服主管 | 授权运单查询、生成草稿、签核回复、确认分派、确认人工接管 |
| `manager` | 顾明岚 · 运输负责人 | 授权运单与分离指标查询、查看审计 |
| `compliance` | 傅景 · 安全与合规主管 | 授权运单查询、确认人工接管、查看审计 |
| `engineer` | 秦芮 · TMS 工程师 | 授权运单查询、模拟 TMS 中断与恢复 |
| `carrier` | 叶书 · 承运商经理 | 仅查询被授予的运单及其分离指标 |

所有运单操作还会在服务端检查 `grants` 表，前端隐藏按钮不是权限边界。初始数据中，承运商经理只获得两条运单授权，其余五个应用角色获得四条运单授权。业务调研中的“司机”是一线受访群体，不是可登录本 MVP 的第七个应用角色。

## Docker

在仓库根目录执行：

```powershell
docker build -t yuanchuan-logistics-agent .\logistics-agent
docker run --rm -p 8000:8000 -v logistics-agent-data:/tmp/logistics-agent-data yuanchuan-logistics-agent
```

镜像基于 **`python:3.11-slim`**，通过 Uvicorn 启动 FastAPI 应用。默认数据目录为 `/tmp/logistics-agent-data`；不挂载卷时，删除容器会丢失其中的演示变更。

容器默认使用规则模式。Windows Docker Desktop 如需连接宿主机 Ollama，可运行完整命令：

```powershell
docker run --rm -p 8000:8000 `
  -e MODEL_PROVIDER=ollama `
  -e MODEL_BASE_URL=http://host.docker.internal:11434 `
  -e MODEL_NAME=qwen3.5:4b `
  -e MODEL_TIMEOUT_MS=90000 `
  -v logistics-agent-data:/tmp/logistics-agent-data `
  yuanchuan-logistics-agent
```

容器内的 `127.0.0.1` 指向容器自身；使用 `host.docker.internal` 时仍需确保宿主机 Ollama 监听并允许容器连接。模型未连通会在实际任务中明确降级，不影响已执行的规则工具结果。

## 核心目录

```text
.
├── logistics-agent/                         # 可运行动态 MVP
│   ├── app/
│   │   ├── main.py                          # FastAPI、Pydantic、路由、静态资源与统一信封
│   │   ├── agent.py                         # 意图、工具编排、模型调用、降级与轨迹
│   │   ├── store.py                         # sqlite3、授权、业务规则、快照与审计
│   │   └── knowledge.py                     # 本地词法检索与引用
│   ├── public/                              # 原生 HTML / CSS / JavaScript
│   ├── knowledge/documents.json             # 8 篇带 logistics-fXX 证据的知识文档
│   ├── scripts/run_harness.py               # 环境自检与三阶段 Harness 入口
│   ├── tests/
│   │   ├── test_stage1.py                   # 接口与检索
│   │   ├── test_stage2.py                   # 业务红线
│   │   └── test_stage3.py                   # 模型协议与安全
│   ├── reports/                             # Harness JSON / Markdown 实测报告
│   ├── requirements.txt                     # 运行依赖
│   ├── requirements-dev.txt                 # 开发与验证依赖
│   ├── Dockerfile                           # python:3.11-slim + Uvicorn
│   └── .env.example                         # 环境变量示例，不会被自动加载
├── docs/
│   ├── architecture.md                      # 当前实现架构说明
│   ├── 技术方案.md                           # 技术选型、工程组织与验证方案
│   └── 提示词.md                            # 作业提交版智能体开发提示词
├── discovery-report.md                      # 业务需求发现报告与 logistics-fXX 证据
├── 运输异常与签收协作-业务挖掘报告.md
├── 运输异常与签收协作-现场调研报告.md
├── 远川物流-三任务交付物.md
├── 远川物流-现场调研三任务交付物.md
├── 智能体系统开发提示词-v2.md               # 通用提示词模板
├── 访谈记录.docx                            # 36 张合成访谈证据卡
├── 流程图.html                              # 静态 SVG 流程图
├── 远川物流-一票货的最后一公里-四份可核对资料 02.html
├── 各类成本、报价与 ROI 测算材料             # 保留原有 CSV / XLSX 文件
├── render.yaml                             # Render 免费一键部署蓝图
├── README.md
└── LICENSE
```

## 业务调研与需求发现

本仓库同时保留“远川物流 · 一票货的最后一公里”合成训练案例的业务调研。MVP 是对部分调研结论的可运行验证，不代表其余需求已经实现或验收。

**客户初始诉求：**

> 客户天天催物流进度，调度不断查群消息。希望 AI 自动回答并预警运输异常，你来帮我们梳理一下。

**核心结论：** 客户要的是“自动”，但业务首先需要的是**结构化 + 可追溯**。直接自动答复可能把旧快照当现状（合成访谈设定为 GPS 每 5 分钟更新、回执可晚 24 小时上传），因此应先做事件归一、数据新鲜度披露和可追溯查单，再扩大自动化范围。

### 合成业务基线与目标

下表是访谈材料中的现状陈述与目标假设，不是实际生产测量结果。

| 维度 | 合成现状陈述 | 目标 / 约束 |
|---|---|---|
| 业务量级 | 每天 1800 票，异常件占 9%（约 162 件/天） | 待真实数据核实 |
| 异常首次响应 | 90 分钟 | 目标压到 15 分钟，起算点待固定 |
| 催单构成 | 60% 只是问“到哪里” | 降低人工查单、查群耗时 |
| 预警误报率 | 无基线 | 目标不高于 10%，口径固定后方可验收 |
| 到货 / 回执 | 到货准时率 88%，回执及时率 63% | 分开监控并统一口径 |
| 数据新鲜度 | GPS 每 5 分钟更新；回执可晚上传 24 小时 | 答复标注更新时间与置信度 |

现场主要断点是：司机报异常、调度找承运商、客服联系客户的过程依赖微信群传话，交接容易遗漏；关键原因未作为结构化字段随业务交接；分派只改“已转交”会丢失处理人、截止时间与退回原因。

### 五项业务机会

统一试点假设：一条干线、四周、不过度增加司机操作负担、并行保留人工流程且可切回；“15 分钟”和“不高于 10% 误报率”仍是待固定口径的目标。

| # | 机会 | 优先级 | 核心要点 |
|---|---|---|---|
| 1 | 事件归一与可追溯查单回复 | P0 | 按运单聚合轨迹、计划、异常并标注更新时间与置信度；未确认结果不覆盖原记录 |
| 2 | 异常分类与升级路由结构化 | P0 | 分派必须包含处理人、截止时间和退回原因，不能只改“已转交” |
| 3 | 按运单授权与人工接管前置 | P0 | 受限数据按运单授权；赔付、危险品和紧急事故等必须人工接管 |
| 4 | 到货与回执分离监控 | P1 | 分别保存到货与回执时间，独立计算而非互相替代 |
| 5 | 接口故障快照与去重补齐 | P1 | 中断时保留带时间戳的只读快照；恢复后按业务事件编号去重 |

### 已保留的调研交付物

1. **业务机会、指标基线与项目章程**：五项机会、三项核心指标的分子/分母/时间窗/样本来源/责任人，以及 RACI 和调查边界。
2. **访谈记录与角色地图**：最近一单流程、岗位地图、相互矛盾的陈述；矛盾只记录，不被擅自调和。
3. **现状流程与异常路径**：理想流程和现场做法差异、只能由人完成的判断，以及 `流程图.html` 静态 SVG 版本。
4. **四来源收敛与材料核对**：证据合账、缺口与问题清单；缺失来源不能包装成已验证事实。
5. **配套资料**：客户简报、信息请求表、访谈问题库、利益相关者资料，以及通用和已填实的智能体开发提示词。

### 业务利益相关者

| 角色 | 岗位 | 调研定位 | 关键关切 |
|---|---|---|---|
| 顾明岚 | 运输负责人 | 发起人 / 牵头，指标口径固定权 | 立项、口径与改进责任 |
| 傅景 | 安全与合规主管 | 审批者，风险否决权 | 人工接管、授权、审计与风险边界 |
| 叶书 | 承运商经理 | 协作与反馈 | 交接验收、到货/回执口径 |
| 秦芮 | TMS 工程师 | 系统实现 | 事件映射、接口边界、快照与去重 |
| 林亦舟 | 现场调度员 | 异常采集与升级执行 | 减少重复登录与漏交接 |
| 唐映秋 | 客服主管 | 查单回复与分派执行 | 草稿签核、完整字段与原记录保护 |
| 司机 | 一线群体 | 信息提供者 | 安全停车后低负担反馈 |

## 业务证据与诚实限制

- 全部业务内容和应用数据均为**合成场景**。调研材料包含 6 个具名角色、司机一线群体、36 张证据卡；原文记录调查覆盖率为 35/36。这些内容是待验证假设，不是真实组织确认或验收结论。
- 知识文档的 `source` 指向 `discovery-report.md`，并携带 `logistics-fXX`；更细的 `物流-XXX` 卡可追溯到 `访谈记录.docx`。证据编号用于定位合成材料，不等于外部事实证明。
- 四来源收敛中，Brief 仅有场景开场白原文，书面 Brief 与版本待补；Industry（行业可比实践）缺失。目前实际主要由 Buyer 与 Operator 两侧材料支撑。
- “15 分钟响应”“不高于 10% 误报率”是目标，不是已达成的验收结果。正式分母、时间窗、排除规则、授权粒度、接管阈值与留存期限仍需责任人确认。
- MVP 的角色参数只是演示机制，**没有生产认证、账号体系或安全会话**；不应直接暴露到公网承载真实业务。
- 当前没有真实 TMS/GPS 对接、自动外发、车辆控制、结算扣罚、向量数据库、高可用或生产级审计保留策略。模型输出审查是有限规则兜底，不等同于完整安全保证。
- Harness 报告反映当次技术验证结果，不等于真实业务验收；测试数量和结果以 `reports/harness-latest.md` 的实测结果为准。
- 在线演示地址（Render 免费档，FastAPI + Harness 版）：**https://shipping-issues-and-delivery.onrender.com**

## 部署（FastAPI + Harness）

动态应用 `logistics-agent/` 是 **FastAPI + Uvicorn** 服务，质量由 **Harness** 三阶段验证保证；本机 / Docker 启动见上文「快速启动」与「Docker」。部署后可用 `GET /api/health`（返回服务、数据库、模型配置、知识文档数量与真实 Harness 摘要）和 `GET /api/harness/status` 自检。

### 免费公网部署

- **已部署（Render 免费档，Docker）**：**https://shipping-issues-and-delivery.onrender.com**，Root Directory 为 `logistics-agent/`，Dockerfile 为 `./Dockerfile`。免费实例空闲后会休眠，首次访问需等待唤醒。
- **Render Blueprint**：仓库根目录已提供 [`render.yaml`](render.yaml)，可在 Render 控制台选择「New + → Blueprint」指向本仓库重建服务。
- **Hugging Face Spaces（Docker SDK，免费）**：新建 Space 选择 `Docker`，关联本仓库的 `logistics-agent/`（其下已提供 Dockerfile），部署后得到 `https://<用户名>-<空间名>.hf.space`。

线上自检（2026-12-10 实测）：`/api/health` 返回 `framework=FastAPI`、`python=3.11.18`、`knowledge_documents=8`，`harness=passed 15/15`（阶段 5/6/4 全通过）；`/`、`/api/shipments/YC-DEMO-001`、`/api/knowledge/search`、`/api/agent/chat` 均返回 200。线上未配置本地大模型，Agent 以规则演示模式运行。

### 静态资料归档（与动态应用无关）

调研材料的静态归档站仍保留：**https://37lavmu0hnn7fn3vhzt.traesite.cn** —— 它只托管 HTML 调研资料，不具备本 MVP 的 API、SQLite、Agent 或模型能力，也不作为 FastAPI 应用的部署地址。

## License

代码与本文档仓库采用 [MIT License](LICENSE)，Copyright (c) 2026 ink-21。合成案例不代表真实客户、运输记录或业务承诺。
