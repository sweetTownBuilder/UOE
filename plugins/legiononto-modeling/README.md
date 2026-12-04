# @local/legiononto-modeling

本体建模插件（v0.11）：引导式本体建模，五阶段流程；**阶段一必须拿到真实原始数据**，再做数据形态分析、生成结构、写抽取方案，最后**按对象 / 关系 / 指标 / 数据特征四大类整批走查**定稿。

## 建模流程

1. **采集输入（先要原始数据）**：读入 CQ 与 scope；登记数据源（**必须写 `location`**：目录 / 文件 / 接口端点），并**向用户要 3–10 行真实记录 / 导出表格 / 截图 / 聊天原文**，用 `onto_model_add_sample` 贴原文登记。
2. **数据形态分析**：对每个数据源 / 模态写 `data_features`，看价值密度、噪声、长度、上下文、结构、质量、成本；`sample_refs` 必须指向依据的样本，否则工具直接拒绝。
3. **对象发现 + 结构草稿**：用“CQ 需求 × 数据证据”确定核心对象、粒度、关系、指标；实体可带 `data_feature_ids`。
4. **抽取方案**：为每个 `data_feature` 写 `extraction_plans`（prefilter / segment / chunk / extract / evidence / validate / cost）。
5. **分类整批走查 + 定稿（四步，一次一大类）**：`onto_model_review({ kind })` 一次取“这一类的全部元素”（一张卡，逐条编号）→ 用户答“对” → `onto_model_confirm({ item_type })` 整批确认这一类（返回值 `next` 就是下一类的整张卡）→ 四类走完 `onto_model_validate` → `onto_model_finalize`。

## 原始数据是硬门槛

| 规则 | 表现 |
|---|---|
| 没样本不能写数据形态 | `onto_model_add_data_feature` 直接报错，提示先 `onto_model_add_sample`；阶段推进到 `sample` 而不是 `data` |
| 数据形态必须带依据 | `sample_refs` 必须指向该源真实存在的样本，写不出依据就不许下结论 |
| 源必须有样本或豁免 | 用户明确说拿不到时，在 `onto_model_add_source` 写 `no_sample_reason`（谁说的、为什么）；没样本也没豁免 = 定稿被拦 |
| 源必须有 location | `onto_model_add_source` 必填 `location`，空值直接拒绝；`onto_model_validate` 会点名缺 location 的源，缺失不能定稿。试抽只用样本摘录，全量抽取按 location 取数 |
| 卡片摊样本 | 数据形态走查卡片会显示样本 id、字符数、**首行原文**，人能核对 agent 到底看没看过数据 |
| 概览可审计 | `onto_model_view` 的「原始数据样本」一节逐个源显示：几份样本 / 无样本豁免原因 / ⚠ 还没有真实数据 |

## 分类整批走查规则（四步）

阶段五按固定顺序**一次输出一整类**，一大类只占一条回复，不再把一个对象 / 一条关系拆成多次问答：

| 步骤 | 一次摊开的内容 |
|---|---|
| 第 1 步 对象 | 全部对象：每个对象的 粒度 / 定义 / **完整属性表** / 数据依据 / 支撑的 CQ |
| 第 2 步 关系 | 全部关系：主体 → 客体 / 基数 / 业务含义 / 依据 |
| 第 3 步 指标 | 全部指标：口径 / 公式 / 可切分维度 |
| 第 4 步 数据特征 | 全部数据特征：价值密度 / 噪声 / 长度 / 上下文 / 候选对象，**外加每份特征对应的抽取方案** |

- `onto_model_review({ kind })` 返回整类一张卡：`card.text` 里逐条编号、带 `第 N/4 步` 进度、末尾汇总 `⚠ 提醒`（按元素 id 点名）；不传 `kind` 时取下一个还有待确认元素的步骤。
- `onto_model_confirm({ item_type })` **不传 `item_id` 就是整批确认这一类**，返回值 `next` 直接是下一类的整张卡；传 `item_id` 只确认单条（修正后复查用）。
- 抽取方案不单独走一类：它随第 4 步的数据特征一起展示、一起确认；方案内容一改，所属数据特征自动回到待确认。
- 改写已确认元素（`onto_model_add_entity` 等覆盖）内容有变化时会自动重置为“待确认”，该类重新进入待确认状态，下次整类重走。
- 跨类顺序确认（前面还有待确认就先确认后面一类）工具会返回 `warning`，但仍执行，避免卡死。
- `onto_model_view` 只在四步走完后（或用户主动要求看全貌）使用，默认不再回吐完整 pack（需要时传 `include_pack: true`）。

## 门禁

`onto_model_validate` 检查：

- 有 CQ、有数据源；
- 每个源至少一份 `data_feature`；
- 每个 `data_feature` 至少一份 `extraction_plan`；
- 实体 / 关系 / 指标结构完整、全部已确认；
- 每个源都有真实样本，或有明确的 `no_sample_reason`；
- 每个 `data_feature` 的 `sample_refs` 指向真实存在的样本。

数据特征 / 抽取方案未按类确认只是 warning，不阻塞定稿；实体 / 关系 / 指标未确认会阻塞定稿。

P0 CQ 没有落到实体、实体没有关联 `data_feature` 等是 warning，不阻塞定稿。

## 注册的工具

- `onto_model_start`：开始建模（自动加载已有 pack、CQ、scope）
- `onto_model_add_source`：登记原始数据源（必须写 `location`；可写 `no_sample_reason` 做无样本豁免）
- `onto_model_add_sample` / `onto_model_add_samples`：贴真实数据原文（单个 / 批量）
- `onto_model_add_data_feature` / `onto_model_add_data_features`：写数据形态
- `onto_model_set_extraction_plan` / `onto_model_set_extraction_plans`：写抽取方案
- `onto_model_add_entity` / `onto_model_add_relation` / `onto_model_add_metric`：添加实体 / 关系 / 指标
- `onto_model_review`：取一整类全部元素（一次一张整类卡片；`item_id` 可单看一条）
- `onto_model_confirm`：整批确认一类（不传 `item_id`），并返回下一类的整张卡片；传 `item_id` 只确认单条
- `onto_model_view`：收尾全貌（默认不含原始 pack）
- `onto_model_validate`：结构 + 数据形态 + 抽取方案校验
- `onto_model_finalize`：定稿

## 持久化

本体持久化到工作区 `.legiononto/<域名>.pack.json`，与需求分析 / 抽取 / 升级插件共享；`onto_model_start` 会自动加载已存在本体续建。

字段级合并：建模只覆盖自己拥有的 `entities / relations / metrics / sources / samples / finalized / data_features / extraction_plans`，不覆盖 analysis 的 CQ / scope。
