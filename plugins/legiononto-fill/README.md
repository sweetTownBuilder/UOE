# @local/legiononto-fill

本体抽取插件（v0.6）：**直接继承建模阶段已经提交的数据集与样本**，按 `data_feature` 校验覆盖，设计按 feature 的抽取方法，执行试抽，输出结果卡让用户判断是否跑全量。

## 定位

建模阶段负责“数据长什么样、该抽什么、怎么抽”，并且已经强制每个源提交真实样本、写 `location`；抽取阶段负责“继承、校验、试抽、决策、全量、固化”。

- **输入**：共享 pack 的 `entities`、`data_features`、`extraction_plans`、`sources`（含 `location`）、`samples`。
- **不二次上传**：样本直接继承；只有覆盖缺口才补采。
- **输出**：独立状态文件 `.legiononto/fill-<域>.json`（dataset、trial、方法、实例、关系、冲突、断点、任务）。
- **不改本体结构**，不改指标口径。

## 试抽流程

1. **继承数据集**
   `onto_fill_start` 自动读 pack，生成 `dataset.entries`（按 source）与继承样本（`source = modeling`）；
   pack 变化后用 `onto_fill_sync_dataset` 幂等同步。
2. **覆盖校验**
   覆盖单位 = `data_feature`，三态：`covered` / `waived`（建模写了 `no_sample_reason`）/ `missing`。
   `missing` 用 `onto_fill_add_sample`（`purpose=supplement`）补采；不重传整份数据。
3. **设计方法**（必须在样本之后）
   `onto_fill_set_method` 按 feature 写 prefilter / segment / chunk / extract / evidence / validate / aggregate，记录 `validated_on`；`missing` 未清零直接拒绝。
4. **执行试抽**
   `onto_fill_add_instances` / `onto_fill_add_edges` 批量写入；每条实例强制 `sample_id + evidence_span + confidence`。
5. **结果卡 + 决策**
   `onto_fill_trial_result` 输出：用了哪些样本、抽出哪些本体数据、覆盖率、全量预估、A/B/C 决策项；
   `onto_fill_decide(continue / adjust / stop)`。
6. **全量**（用户 continue 之后）
   `onto_fill_begin_full` 按 `sources[].location` 生成批次；缺 location 阻断，回建模补。
   `onto_fill_advance_cursor` 推进断点（没有定时任务也允许记录）。
7. **固化 + 自动化**
   `onto_fill_approve`（要求 continue + 无 missing + 方法已设计）→ `onto_fill_build_task` 建增量任务。

## 覆盖与门控

| 动作 | 前置条件 |
|---|---|
| `set_method` | `coverage.missing` 为空 |
| `trial_result` | 有样本、方法已设计、至少 1 个实例、无 missing |
| `decide(continue)` | 已出结果卡 |
| `begin_full` | 已 continue，且待跑源都有 `location` |
| `approve` | 已 continue、无 missing、方法已设计 |

## 工具（23）

- 继承：`onto_fill_start`、`onto_fill_sync_dataset`
- 接入与映射：`onto_fill_add_source`、`onto_fill_add_mapping`
- 样本：`onto_fill_sample_plan`（补采建议）、`onto_fill_add_sample` / `onto_fill_pick_samples`（补采）
- 方法：`onto_fill_set_method`、`onto_fill_refine_plan`
- 试抽：`onto_fill_add_instance` / `onto_fill_add_instances`、`onto_fill_add_edge` / `onto_fill_add_edges`
- 冲突：`onto_fill_add_conflict`、`onto_fill_resolve_conflict`、`onto_fill_add_feedback`
- 结果与决策：`onto_fill_trial_result`、`onto_fill_decide`、`onto_fill_view`
- 全量：`onto_fill_begin_full`、`onto_fill_advance_cursor`
- 固化与任务：`onto_fill_approve`、`onto_fill_build_task`

## 自动化任务

`onto_fill_build_task` 通过 Host 的 Schedule 服务创建任务，出现在侧栏「自动化任务」页。

- 接口型：定时拉取 cursor 之后的新增 / 变更记录。
- 文档型：监听目录，只处理新增 / 变更文件（路径 + mtime / size / hash）。
- 任务说明自包含：数据来源、实体、数据形态、抽取方案、状态文件、断点、去重键、单次上限。
- 全量重跑必须写 `full_reason`；默认增量。

## 限制

- 不内置 JDBC / PDF 版面解析等适配器；文件读取由 agent / 输入插件执行，插件负责契约、状态、门控与调度。
- 旧 pack 的源没有 `location`：试抽可跑，全量会被拦，需回建模补。
- 没有挂载 `schedule` 服务时，`onto_fill_build_task` 明确失败，不假装成功。
- 低置信度结果标“待确认”，不静默入库。
- 敏感字段先原样展示，自动脱敏留给后续版本。
