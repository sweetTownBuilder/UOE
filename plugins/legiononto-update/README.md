# @local/legiononto-update

本体升级插件（v0.3）：对已定稿本体做**人工增量升级**与**自进化**，不重跑建模。

## 两条路径

### A. 人工增量

四类操作，写入 `staging` 暂存区：

| 操作 | 工具 |
|---|---|
| 新增对象 | `onto_update_add_entity` |
| 给已有对象增属性 | `onto_update_add_property` |
| 补充对象间关系 | `onto_update_add_relation` |
| 补充原始数据源 | `onto_update_add_source` |

流程：`onto_update_start` → `add_*` → `onto_update_impact` → `onto_update_commit`。

### B. 自进化

四环：**缺口发现 → 变更建议 → 影响评估 → 受控演进**。

1. **缺口发现**
   - `onto_evo_add_signal`：录入 CQ 缺口、答错/拒答、低置信度、覆盖缺口、schema drift、新数据源、模型缺口。
   - `onto_evo_scan`：扫描 pack，发现 CQ 未落到实体、实体无属性、指标维度缺失、源无描述/无数据形态、数据形态无抽取方案。
2. **变更建议**
   - `onto_evo_propose`：从信号生成候选，或接收 agent 细化后的 `proposals_json`。
   - 支持 add_entity / add_property / add_relation / add_metric / add_mapping / add_source。
3. **影响评估**
   - `onto_evo_simulate`：用元素 id 引用图计算受影响的 CQ / 指标 / 关系 / 数据源 / 数据形态 / 抽取方案，并给出风险等级。
4. **受控演进**
   - 先把建议落成 `onto_update_add_*` 暂存；
   - `onto_evo_commit`：写快照、按风险升版本、写 changelog、关闭信号/建议；
   - `onto_evo_rollback`：按版本或快照路径回滚；
   - `onto_evo_view`：查看信号、建议、快照、策略与暂存审阅。

## 版本与快照

- additive / behavior-changing → minor 递增（`0.1.0 → 0.2.0`）。
- breaking → major 递增（`0.1.0 → 1.0.0`）。
- 每次 commit 前写快照：`.legiononto/snapshots/<域>-<版本>-<时间>.json`。
- changelog 记录：改动、影响 CQ/指标、风险、快照、信号/建议、验证结论。

## 注册的工具

**人工增量**

- `onto_update_start` / `onto_update_view`
- `onto_update_add_entity` / `add_property` / `add_relation` / `add_source`
- `onto_update_impact`
- `onto_update_commit`

**自进化**

- `onto_evo_add_signal` / `onto_evo_scan`
- `onto_evo_propose`
- `onto_evo_simulate`
- `onto_evo_commit` / `onto_evo_rollback`
- `onto_evo_view`

## 边界

- 自进化首版只自动到“发现 / 建议 / 评估”，变更仍人审；`auto_apply` 默认 `off`。
- 不执行自动回归、灰度、变更后监控或自动回滚；`validation` 只是记录结论。
- 不支持删除对象 / 删除属性 / 改指标口径；需要单独的废弃流程。
- 数据形态 / 抽取方案的编辑仍在建模或抽取插件，升级插件只负责发现、建议、影响与提交。
