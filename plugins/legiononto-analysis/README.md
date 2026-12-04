# @local/legiononto-analysis

本体需求分析插件（v0.4）：在建模之前，通过对话产出能力问题（CQ）与范围边界。

## 定位

只产 CQ 与 scope，不产本体结构，也不列数据源清单；歧义只记录、不裁决（裁决留给建模）。

数据来源、数据形态分析与抽取方案都不在本插件做：建模阶段会先向用户要每个源的真实样本，再产出 `data_features` 与 `extraction_plans`。

## 注册的工具

- `onto_cq_start`：开始需求分析（创建 / 加载共享本体 pack）
- `onto_cq_add_cqs`：**批量**产出 CQ（JSON 数组一次写入，主路径）
- `onto_cq_add_cq`：单条产出 / 覆盖（局部修正）
- `onto_cq_set_scope`：记录范围（覆盖什么 / 明确不做什么）
- `onto_cq_view`：查看 CQ 集、范围与交接单

## 工作方式

默认**批量优先**：一次收 10–20 个问题 → 一次性起草 → 一次性审核。每条 CQ 必须有 `answer_shape`；`involves` / `involves_ids` / `ambiguities` / `priority(P0|P1|P2)` 用提案默认值，用户只改错的。

## 为什么没有数据线索（v0.4 移除）

v0.3 曾有 `onto_cq_add_data_lead(s)`，让分析阶段先记"可能有哪些数据源"。已移除，原因：

1. **产出后无人消费**：建模阶段只把它当展示项，从未驱动"按源要样本"；真正决定数据来源的是建模阶段的样本采集。
2. **必然被编造**：分析阶段手上没有任何真实数据，所谓"可能的数据源"只能来自行业先验（如"财务常见系统"），而它会写进共享 pack，到交接单上变成"已采集输入"。
3. **和 `sources` 重复**：真正记录"有哪些源"的是建模阶段的 `sources` + `samples`，那里有真实样本作依据。

若某个数据源缺失是**业务已知的**，应在建模阶段用 `onto_model_add_source` 的 `no_sample_reason` 记录，而不是在需求分析阶段猜。

## 持久化

CQ 与范围写入工作区 `.legiononto/<域名>.pack.json` 的 `cqs` / `scope` 字段，与建模插件共享。旧 pack 里的 `data_leads` 字段会被原样保留（不删数据），但不再读取、不再展示。
