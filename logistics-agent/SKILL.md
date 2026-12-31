# 远川物流 Agent 的 Skill 调用说明

[入口与意图选择](app/agent.py) · [授权和签核](app/store.py) · [检索](app/knowledge.py) · [分派规则](app/skills.py)

## 如何核对一次调用

登录后在助手中输入下表的问题，展开“执行轨迹”。`intent_selected` 显示意图，`tool_executed` 显示本次主 Skill。每次任务还会检索本地知识库，命中依据显示在引用区。

| 输入示例 | 主 Skill | 可核对的结果 |
| --- | --- | --- |
| 我有哪些运单？ | `list_shipments` | 列表只包含当前账号有权查看的运单 |
| YC-DEMO-001 到哪里？ | `get_shipment` | 新建数据库的最新事件为车辆定位 |
| GPS 弱网为什么必须人工接管？ | `search_knowledge` | 引用包含 KB-TAKEOVER-001 |
| 查看到货和回执指标 | `get_metrics` | 分别展示到货与回执，初始已到货样本为 2 |
| 为 YC-DEMO-001 生成客户回复草稿 | `draft_reply` | 提示人工确认，不向客户发送 |
| 为 YC-DEMO-001 生成分派建议 | `suggest_assignment` | 初始关联排队事件 EXP-DEMO-001，跳过较新的定位记录 |
| 请帮我分派 | `clarify_shipment` | 提示提供运单号 |

## 从建议到签核

以普通用户登录，在新建演示库中点击“异常分派建议”。若运单已超过五分钟未更新，可先在运营工作台为 YC-DEMO-001 登记一条证据完整、编号唯一的排队事件。

1. `POST /api/agent/chat` 接收 `{"message":"为 YC-DEMO-001 生成分派建议"}`。调度员或客服主管可获取建议。系统从尚未分派的排队、封路事件中按发生时间选最新一条。排队建议承运商经理在 60 分钟内跟进，封路建议现场调度员在 30 分钟内复核。这是可调整的演示规则。
2. 返回的 `data.assignment` 包含 `shipment_id`、`event_id`、`assignee`、`due_at`、`return_reason`、`suggestion`。快照、数据过期、人工接管、证据不全或没有合适事件时，该字段为 `null`，原因见 `data.answer`。分派结果不经过模型改写。
3. 点击“带入工作台核对”会重新读取运单并填表。此时尚未创建分派。人工修改并确认后，页面将运单号放入 `/api/shipments/{shipment_id}/assignments` 路径，其余字段连同 `confirmed: true` 一起提交。
4. 在“回复与分派”查看确认记录，管理员可查审计日志。重复确认同一事件返回 HTTP 409 和 `ALREADY_ASSIGNED`。系统不向承运商自动发消息。

在 `logistics-agent` 目录运行以下命令。每个用例使用独立临时数据库。

```bash
python -m unittest discover -s tests -p test_assignment_skill.py -v
```
