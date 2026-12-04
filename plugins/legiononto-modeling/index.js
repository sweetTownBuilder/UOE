/**
 * LegionOnto 本体建模插件（v0.10）
 *
 * 引导式建模，五阶段流程：采集输入 → 数据形态分析 → 结构草稿 → 抽取方案 → 分类走查定稿。
 *
 * v0.10 起：阶段五改为**按大类整批走查**——一次把一大类的全部元素摊在同一张卡片里，
 * 人按 对象 → 关系 → 指标 → 数据特征（含抽取方案）四步分别审核，每步只回一条消息：
 * onto_model_review({kind}) 取整类卡片；onto_model_confirm({item_type}) 整批确认一类。
 * 单个元素拆成多次输出会让审核变成几十轮问答，是 v0.10 明确要修的问题。
 *
 * v0.8 起：原始数据成为硬门槛——没登记真实样本（或用户明确豁免）不能写数据形态，也不能定稿；
 * 数据形态必须用 sample_refs 指向具体样本，卡片里会摊出样本首行，人可以核对"到底看没看过数据"。
 *
 * v0.4 起：本体持久化到工作区 `.legiononto/<域名>.pack.json`，
 * 与需求分析 / 填充 / 更新插件共享同一份；onto_model_start 会自动加载已存在的本体（续建）。
 *
 * 本文件不 import 任何 @deepseek-ai/dsh-* 包；用 Node 内建 fs/path 直接读写文件。
 */

import fs from 'node:fs'
import path from 'node:path'

export const name = 'legiononto-modeling'
export const inject = ['tools', 'systemPrompt']

/** In-memory handle to the current pack: { namespace, filePath, pack }. */
let current = null

const GUIDANCE = [
  '# 本体建模（LegionOnto）',
  '',
  '你在帮助业务人员通过对话建立"本体"——业务语义的可执行定义，是 agent 回答业务数据问题的底座。',
  '',
  '## 建模流程（五阶段，必须按顺序推进，不要跳步）',
  '',
  '### 阶段一：采集输入（先要原始数据，不要先要描述）',
  '阶段一的目标不是"问清有哪些系统"，而是**拿到真实数据**。没看到数据就写字段、粒度和噪声，全是猜的——这是建模返工的最大来源。',
  '需求分析产出的 CQ 与 scope 已在共享 pack 里（onto_model_start 会自动读入）。',
  '',
  '必做：主动向用户要原始数据（不要问"你们有哪些表"），按这个话术要：',
  '- "先不动结构，给我看几行真实数据就行：最近 5 条采购订单 / 导出的表格 / 截图都可以，我要看字段名和数据长什么样。"',
  '- 每个源至少一份：3–10 行结构化记录、一个 csv/xlsx 片段、一页文档或截图（转写文本）、一段聊天/通话原文。',
  '- 拿到后立刻用 onto_model_add_sample 贴原文登记（不要总结、不要改写）；多个源用 onto_model_add_samples 批量贴。',
  '- 系统 / 表 / 字段 / 口径文档用 onto_model_add_source 登记。注意：登记 source 只表示"有这个源"，不等于"看过数据"。',
  '- onto_model_add_source 必须写 location：目录 / 文件 / 接口端点 / 文档库路径。试抽取只吃样本摘录，全量抽取必须按 location 去读；没写 location 不能定稿。',
  '',
  '用户确实拿不到数据时：',
  '- 明确告诉用户"没有数据我只能按经验猜，字段和粒度后面都得回来改"；',
  '- 在 onto_model_add_source 写 no_sample_reason（谁说的、为什么拿不到）；',
  '- 不许编样本、不许编字段名、不许把常识当成"数据里看到的"。',
  '',
  '每个源都有样本（或有明确豁免）之前，不要开始写数据形态和结构。',
  '',
  '### 阶段二：数据形态分析（必做，且必须从样本里读）',
  '数据形态不是凭经验填的：字段、值密度、噪声、长度都要在样本里能看到。sample_refs 必须指向你依据的样本 id，否则 onto_model_add_data_feature 会直接拒绝。',
  '对每个数据源 / 模态，用 onto_model_add_data_feature（批量用 onto_model_add_data_features）写数据形态：',
  '- 价值密度、噪声结构（广告/寒暄/快递/重复）、长度与轮次、上下文依赖、结构形态、参与者、时间/会话、质量、抽取成本。',
  '- 典型差异：在线聊天价值密度低、短文本、跨多轮；语音通话大量广告/快递，但少量高价值且转写后很长（1–2 小时可能超上下文）；邮件广告多但价值密度高于短信。',
  '数据形态要同时产出两类判断：',
  '- 建模指导：候选对象、粒度、关系、指标、数据边界；',
  '- 抽取指导：prefilter / segment / chunk / extract / evidence / validate / cost。',
  '数据形态的判断最终在阶段五作为第 4 步整批走查确认；用户主动要"一次看全"时才用 onto_model_view。',
  '',
  '### 阶段三：对象发现 + 结构草稿',
  '用"CQ 需求 × 数据证据"确定核心对象：',
  '- CQ 需要且数据支持 → 核心对象；',
  '- CQ 需要但数据不支持 → 数据缺口，补源或移出范围；',
  '- 数据里有但 CQ 不需要 → 候选对象，不急于进核心。',
  '用 onto_model_add_entity 添加实体（含 grain、属性、data_feature_ids 依据）。',
  '用 onto_model_add_relation 添加关系，用 onto_model_add_metric 添加指标。',
  '每条定义尽量写明"依据哪个 CQ / 哪个 data_feature"。',
  '',
  '### 阶段四：抽取方案',
  '对每个 data_feature，用 onto_model_set_extraction_plan（批量用 onto_model_set_extraction_plans）写方案：',
  '- prefilter：先过滤什么（广告/快递/寒暄/重复）；',
  '- segment：按消息/会话/线程/通话片段/条款切；',
  '- chunk：token 预算、重叠、长文层级摘要；',
  '- extract：抽什么、用什么方法；',
  '- evidence：时间戳/说话人/消息 id/页码/span；',
  '- validate：置信度、复核、交叉校验；',
  '- aggregate：去重、合并、冲突；',
  '- cost：每条 token 估算、批大小、优先级。',
  '方案在建模阶段是草案；抽取阶段试跑后细化并冻结。',
  '',
  '### 阶段五：分类整批走查 + 定稿（四步，一次一大类）',
  '',
  '**铁律：一次只展示一个大类，并且把这一类全部元素一次展示完；一大类只占一条回复。**',
  '禁止把一个对象 / 一条关系拆成多次回复（那是 v0.7 的旧做法，会让审核变成几十轮问答）；',
  '也禁止四类混在一条回复里倒出来——用户要按 对象 / 关系 / 指标 / 数据特征 四步分别审核。',
  '禁止用 onto_model_view / 完整 pack 代替分类走查（view 只在四步走完后、或用户明确要"看全貌"时用）。',
  '',
  '四步固定顺序，一步过完才进下一步：',
  '1. 对象（entity）：**全部对象一次展示**——每个对象的 粒度 / 定义 / **完整属性表** / 数据依据 / 支撑的 CQ；',
  '2. 关系（relation）：**全部关系一次展示**——主体 → 客体 / 基数 / 业务含义 / 依据；',
  '3. 指标（metric）：**全部指标一次展示**——口径 / 公式 / 可切分维度；',
  '4. 数据特征（data_feature）：**全部数据特征一次展示**——价值密度 / 噪声 / 长度 / 上下文 / 候选对象，并在每份特征下附上它对应的抽取方案（prefilter / segment / chunk / extract / evidence / cost）。',
  '',
  '每一步的动作（照做，不要自由发挥）：',
  '- 调 onto_model_review({ kind: "entity" })，拿到"这一类全部元素"的整张卡片（card.text 里逐条编号、带进度）；',
  '- 把 card.text **原样、一次性**作为回复主体，结尾只加一句判断题（如"这 5 个对象整体对吗？哪一条要改？"）；',
  '- 然后停止等回答。用户说"对" → onto_model_confirm({ item_type: "entity" }) 整批确认这一类（不传 item_id）；',
  '- 用户说"第 3 条改成 Y" → 用 onto_model_add_* 覆盖那一条（自动重置为待确认）→ 再 onto_model_review({ kind }) 重发这一类 → 停下等回答；',
  '- confirm 返回的 next 就是下一大类的整张卡片，直接接着发，不用再查；',
  '- 不许跳步：上一类还有待确认，就不要先发下一类（工具会给顺序警告）。',
  '',
  '四类全部走完（onto_model_review 返回 done=true）后：onto_model_validate → 用户点头 → onto_model_finalize。',
  '- 人只做判断题（对 / 不对 / 改哪）：永远先给提案，不要问开放式的定义题。',
  '- 某一类目前没有元素（比如还没建关系）就在回复里一句话说明并跳过，不要编。',
  '- 走查中用户说"先看全貌"才调 onto_model_view；看完继续回到当前这一类。',
  '',
  '## 工具用法（按流程）',
  '- 采集：onto_model_start → onto_model_add_source（登记源）→ onto_model_add_sample（贴真实数据）',
  '- 数据形态：onto_model_add_data_feature / onto_model_add_data_features',
  '- 结构：onto_model_add_entity / onto_model_add_relation / onto_model_add_metric',
  '- 抽取方案：onto_model_set_extraction_plan / onto_model_set_extraction_plans',
  '- 讨论：onto_model_review（一次取一大类的全部卡片）/ onto_model_confirm（整批确认一类）/ onto_model_view（全貌，收尾用）',
  '- 定稿：onto_model_finalize',
  '',
  '## 命名规范',
  '- 实体：<namespace>:<PascalCase>，如 sc:Order',
  '- 属性：<namespace>:<Entity>.<camelCase>，如 sc:Order.promisedDate',
  '- 关系：<namespace>:<Entity>.<relationName>，如 sc:Order.supplier',
  '- 指标：<namespace>:metric.<camelCase>，如 sc:metric.otifRate',
  '- 数据形态：df_<source>_<序号>，如 df_chat_01',
  '- 抽取方案：ep_<data_type>_<序号>，如 ep_chat_01',
  '',
  '## 边界',
  '- 没有真实样本，不许写数据形态 / 字段 / 粒度：先要数据，要不到就写 no_sample_reason 并说清后果。',
  '- 用户说不清的口径，标成"待裁决"，不要猜、不要阻塞。',
  '- 数据不支持的问题，明说"查不到"，不要编。',
  '- 抽取方案是草案，不是最终执行；最终由抽取阶段试跑后细化并冻结。',
].join('\n')

const OUTPUT = {
  schema: { type: 'object', additionalProperties: true },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
}

function present(title, kind, rawInput) {
  return { card: 'generic', title, kind, ...(rawInput === undefined ? {} : { rawInput }) }
}

function str(args, key) {
  const v = args?.[key]
  return typeof v === 'string' ? v : ''
}

function arr(args, key) {
  const v = args?.[key]
  return Array.isArray(v) ? v : []
}

function workspaceRoot(exec) {
  const fromHeader = exec?.agent?.session?.header?.cwd
  if (typeof fromHeader === 'string' && fromHeader !== '') return fromHeader
  const direct = exec?.agent?.session?.cwd
  if (typeof direct === 'string' && direct !== '') return direct
  return process.cwd()
}

function fileSlug(text) {
  return String(text).replace(/[^\w\u4e00-\u9fa5-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'default'
}

function loadJson(filePath) {
  try { return JSON.parse(fs.readFileSync(filePath, 'utf8')) } catch { return null }
}

/** finalized is a boolean flag (or {at,by}); legacy packs wrote [] by mistake. */
function isFinalizedValue(v) {
  return v === true || (v !== null && typeof v === 'object' && !Array.isArray(v) && Boolean(v.at || v.by))
}

/** Normalize a pack loaded from disk so arrays / finalized have stable types. */
function normalizePack(p) {
  for (const key of ['cqs', 'samples', 'sources', 'entities', 'relations', 'metrics', 'data_features', 'extraction_plans']) {
    if (!Array.isArray(p[key])) p[key] = []
  }
  if (!p.scope || typeof p.scope !== 'object') p.scope = { in_scope: [], out_of_scope: [] }
  p.finalized = isFinalizedValue(p.finalized)
  return p
}

/** Re-read the shared pack so cross-plugin updates (e.g. update commit) are visible. */
function reload() {
  if (current === null) return
  const disk = loadJson(current.filePath)
  if (disk && disk.namespace === current.pack.namespace) current.pack = normalizePack(disk)
}

/**
 * Field-level merge: modeling owns entities / relations / metrics / sources / finalized /
 * data_features / extraction_plans. cqs / scope may have been updated by
 * the analysis plugin since load; legacy data_profiles are preserved but no longer used.
 */
function save() {
  if (current === null) return
  const dir = path.dirname(current.filePath)
  fs.mkdirSync(dir, { recursive: true })
  const existing = loadJson(current.filePath)
  const merged = existing ?? { ...current.pack }
  for (const key of ['entities', 'relations', 'metrics', 'sources', 'samples', 'data_features', 'extraction_plans']) {
    merged[key] = Array.isArray(current.pack[key]) ? current.pack[key] : []
  }
  // finalized must stay a boolean; do NOT run it through the array coercion above.
  merged.finalized = isFinalizedValue(current.pack.finalized)
  if (!Array.isArray(merged.cqs)) merged.cqs = Array.isArray(current.pack.cqs) ? current.pack.cqs : []
  merged.scope = merged.scope ?? current.pack.scope ?? { in_scope: [], out_of_scope: [] }
  current.pack = merged
  fs.writeFileSync(current.filePath, JSON.stringify(merged, null, 2), 'utf8')
}

function requirePack() {
  if (current === null) {
    throw new Error('还没有本体：先调用 onto_model_start')
  }
  return current.pack
}

function cqs(p) {
  return Array.isArray(p.cqs) ? p.cqs : []
}

function dataFeatures(p) {
  return Array.isArray(p.data_features) ? p.data_features : []
}

function extractionPlans(p) {
  return Array.isArray(p.extraction_plans) ? p.extraction_plans : []
}

function samples(p) {
  return Array.isArray(p.samples) ? p.samples : []
}

/** Real rows/excerpts for one source. */
function samplesOf(p, sourceId) {
  return samples(p).filter(sm => sm.source_id === sourceId)
}

/** A source counts as covered when it has a real sample or an explicit, user-approved waiver. */
function hasSampleCoverage(p, source) {
  if (source === undefined || source === null) return false
  if (samplesOf(p, source.id).length > 0) return true
  return typeof source.no_sample_reason === 'string' && source.no_sample_reason.trim() !== ''
}

function sourcesWithoutSample(p) {
  return (p.sources ?? []).filter(src => !hasSampleCoverage(p, src))
}

function obj(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

const SAMPLE_MAX_CHARS = 20000

/** A sample is REAL data pasted by the user (rows / excerpt / transcript), never a description. */
function normalizeSample(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('sample 必须是 JSON 对象')
  }
  const sampleId = String(raw.sample_id ?? '').trim()
  const sourceId = String(raw.source_id ?? '').trim()
  if (!sampleId) throw new Error('sample 缺少 sample_id')
  if (!sourceId) throw new Error('sample 缺少 source_id：这份数据来自哪个源')
  const content = String(raw.content ?? '').trim()
  if (content === '') throw new Error('sample 缺少 content：必须是真实数据（几行记录 / 表格片段 / 文档摘录 / 聊天原文），不是描述')
  const truncated = content.length > SAMPLE_MAX_CHARS
  return {
    sample_id: sampleId,
    source_id: sourceId,
    label: String(raw.label ?? ''),
    modality: String(raw.modality ?? 'unknown'),
    locator: String(raw.locator ?? ''),
    content: truncated ? content.slice(0, SAMPLE_MAX_CHARS) : content,
    truncated,
    char_count: content.length,
    created_at: String(raw.created_at ?? new Date().toISOString()),
  }
}

function upsertSample(p, raw) {
  const sample = normalizeSample(raw)
  p.samples = samples(p)
  const index = p.samples.findIndex(x => x.sample_id === sample.sample_id)
  if (index >= 0) p.samples[index] = sample
  else p.samples.push(sample)
  return sample
}

function normalizeDataFeature(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('data feature 必须是 JSON 对象')
  }
  const featureId = String(raw.feature_id ?? '').trim()
  const sourceId = String(raw.source_id ?? '').trim()
  if (!featureId) throw new Error('data feature 缺少 feature_id')
  if (!sourceId) throw new Error('data feature 缺少 source_id')
  const sampleRefs = Array.isArray(raw.sample_refs)
    ? raw.sample_refs.map(x => String(x).trim()).filter(x => x !== '')
    : (raw.sample_ref ? [String(raw.sample_ref).trim()] : [])
  return {
    feature_id: featureId,
    source_id: sourceId,
    label: String(raw.label ?? sourceId),
    modality: String(raw.modality ?? 'unknown'),
    content_type: String(raw.content_type ?? ''),
    sample_ref: sampleRefs[0] ?? '',
    sample_refs: sampleRefs,
    scale: obj(raw.scale),
    content: obj(raw.content),
    shape: obj(raw.shape),
    participants: obj(raw.participants),
    temporal: obj(raw.temporal),
    quality: obj(raw.quality),
    sensitivity: obj(raw.sensitivity),
    extraction_hints: obj(raw.extraction_hints),
    modeling_implications: Array.isArray(raw.modeling_implications) ? raw.modeling_implications : [],
    evidence: String(raw.evidence ?? ''),
    status: raw.status === 'confirmed' ? 'confirmed' : 'proposed',
    created_at: String(raw.created_at ?? new Date().toISOString()),
  }
}

/** Stable JSON comparison so a re-submitted item keeps its confirmation only if nothing changed. */
function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue)
  if (value !== null && typeof value === 'object') {
    const out = {}
    for (const key of Object.keys(value).sort()) out[key] = stableValue(value[key])
    return out
  }
  return value
}

function sameContent(a, b) {
  const strip = item => {
    const copy = { ...(item ?? {}) }
    delete copy.status
    delete copy.created_at
    return JSON.stringify(stableValue(copy))
  }
  return strip(a) === strip(b)
}

function upsertDataFeature(p, raw) {
  const feature = normalizeDataFeature(raw)
  const source = (p.sources ?? []).find(src => src.id === feature.source_id)
  if (source === undefined) {
    throw new Error(`数据源 ${feature.source_id} 不存在：先用 onto_model_add_source 登记这个源`)
  }
  if (!hasSampleCoverage(p, source)) {
    throw new Error(
      `数据源 ${feature.source_id} 还没有任何真实数据：数据形态必须先看数据再写。` +
      `请向用户要原始数据（3–10 行记录 / 导出的表格 / 一页截图 / 一段聊天原文），用 onto_model_add_sample 登记；` +
      `确实拿不到时，在 onto_model_add_source 里写 no_sample_reason 说明原因。`,
    )
  }
  const available = samplesOf(p, feature.source_id)
  for (const ref of feature.sample_refs) {
    const sample = available.find(sm => sm.sample_id === ref)
    if (sample === undefined) {
      throw new Error(`sample_refs 里的 ${ref} 不存在或不属于 ${feature.source_id}：先用 onto_model_add_sample 登记这份数据`)
    }
  }
  if (available.length > 0 && feature.sample_refs.length === 0) {
    throw new Error(
      `数据形态 ${feature.feature_id} 没写 sample_refs：要指出你依据的是哪几份样本（${available.map(sm => sm.sample_id).join('、')}），` +
      `证明这些判断（字段 / 粒度 / 噪声）是从真实数据里看出来的。`,
    )
  }
  p.data_features = dataFeatures(p)
  const index = p.data_features.findIndex(x => x.feature_id === feature.feature_id)
  if (index >= 0) {
    // Re-submitted unchanged → keep the confirmation; changed → back to 待确认.
    feature.status = sameContent(p.data_features[index], feature) ? (p.data_features[index].status ?? 'proposed') : 'proposed'
    p.data_features[index] = feature
  } else {
    p.data_features.push(feature)
  }
  return feature
}

function normalizePlanPriority(value) {
  const raw = String(value ?? '').trim()
  if (raw === '') return 'medium'
  const map = { p0: 'high', p1: 'medium', p2: 'low', high: 'high', medium: 'medium', low: 'low' }
  const mapped = map[raw.toLowerCase()]
  if (mapped === undefined) {
    throw new Error(`priority 只支持 P0/P1/P2 或 high/medium/low，收到：${raw}`)
  }
  return mapped
}

function normalizeExtractionPlan(raw, feature) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('extraction plan 必须是 JSON 对象')
  }
  const planId = String(raw.plan_id ?? '').trim()
  const featureId = String(raw.feature_id ?? '').trim()
  if (!planId) throw new Error('extraction plan 缺少 plan_id')
  if (!featureId) throw new Error('extraction plan 缺少 feature_id')
  const dataType = String(raw.data_type ?? feature?.modality ?? 'unknown')
  return {
    plan_id: planId,
    feature_id: featureId,
    data_type: dataType,
    label: String(raw.label ?? `${dataType} 抽取方案`),
    priority: normalizePlanPriority(raw.priority),
    prefilter: obj(raw.prefilter),
    segmentation: obj(raw.segmentation),
    chunking: obj(raw.chunking),
    extraction: obj(raw.extraction),
    evidence: obj(raw.evidence),
    validation: obj(raw.validation),
    aggregation: obj(raw.aggregation),
    cost: obj(raw.cost),
    notes: String(raw.notes ?? ''),
    status: raw.status === 'confirmed' ? 'confirmed' : 'proposed',
    created_at: String(raw.created_at ?? new Date().toISOString()),
  }
}

function upsertExtractionPlan(p, raw) {
  const features = dataFeatures(p)
  const feature = features.find(f => f.feature_id === String(raw?.feature_id ?? ''))
  const plan = normalizeExtractionPlan(raw, feature)
  if (feature === undefined) throw new Error(`data feature ${plan.feature_id} 不存在；先做数据形态分析`)
  p.extraction_plans = extractionPlans(p)
  const index = p.extraction_plans.findIndex(x => x.plan_id === plan.plan_id)
  if (index >= 0) {
    plan.status = sameContent(p.extraction_plans[index], plan) ? (p.extraction_plans[index].status ?? 'proposed') : 'proposed'
    p.extraction_plans[index] = plan
  } else {
    p.extraction_plans.push(plan)
  }
  // 抽取方案随数据特征一起确认：方案一变，所属特征回到待确认，第 4 步会整类重走。
  if (plan.status !== 'confirmed' && feature.status === 'confirmed') feature.status = 'proposed'
  return plan
}

function entityIdsFor(p, terms) {
  const ids = new Set()
  for (const term of terms) {
    if (typeof term !== 'string' || term.length === 0) continue
    for (const entity of p.entities ?? []) {
      if (entity.id === term || entity.label === term) ids.add(entity.id)
      else if (entity.label && (term.includes(entity.label) || entity.label.includes(term))) ids.add(entity.id)
    }
    if (term.startsWith(`${p.namespace}:`)) ids.add(term)
  }
  return [...ids]
}

function mark(item) {
  return item.status === 'confirmed' ? '✓' : '待确认'
}

/** The four review steps, in fixed order. Extraction plans are reviewed inside step 4 (with their feature). */
const REVIEW_STEPS = ['entity', 'relation', 'metric', 'data_feature']
const KIND_ORDER = [...REVIEW_STEPS, 'extraction_plan']

const KIND_LABELS = {
  entity: '对象',
  relation: '关系',
  metric: '指标',
  data_feature: '数据特征',
  extraction_plan: '抽取方案',
}

const STEP_NOUNS = {
  entity: '个对象',
  relation: '条关系',
  metric: '个指标',
  data_feature: '份数据特征',
}

/** What the human should look at inside each step. */
const STEP_NOTES = {
  entity: '粒度 / 定义 / 完整属性表 / 数据依据 / 支撑的 CQ',
  relation: '方向（主体 → 客体）/ 基数 / 业务含义',
  metric: '口径 / 公式 / 可切分维度',
  data_feature: '价值密度 / 噪声 / 长度 / 上下文 / 候选对象，外加每份特征对应的抽取方案',
}

/** Which tool the agent uses to revise an item of each kind (overwrite = reset to proposed). */
const KIND_FIX_TOOL = {
  entity: 'onto_model_add_entity',
  relation: 'onto_model_add_relation',
  metric: 'onto_model_add_metric',
  data_feature: 'onto_model_add_data_feature',
  extraction_plan: 'onto_model_set_extraction_plan',
}

function isConfirmed(item) {
  return item !== null && typeof item === 'object' && item.status === 'confirmed'
}

/** Flat, ordered review queue: entities → relations → metrics → data features → extraction plans. */
function reviewItems(p) {
  const list = []
  for (const item of p.entities ?? []) list.push({ kind: 'entity', id: item.id, item })
  for (const item of p.relations ?? []) list.push({ kind: 'relation', id: item.id, item })
  for (const item of p.metrics ?? []) list.push({ kind: 'metric', id: item.id, item })
  for (const item of dataFeatures(p)) list.push({ kind: 'data_feature', id: item.feature_id, item })
  for (const item of extractionPlans(p)) list.push({ kind: 'extraction_plan', id: item.plan_id, item })
  return list
}

function reviewProgress(p) {
  const progress = {}
  for (const entry of reviewItems(p)) {
    const bucket = progress[entry.kind] ?? (progress[entry.kind] = { done: 0, total: 0 })
    bucket.total += 1
    if (isConfirmed(entry.item)) bucket.done += 1
  }
  let done = 0
  let total = 0
  for (const bucket of Object.values(progress)) {
    done += bucket.done
    total += bucket.total
  }
  progress.overall = { done, total }
  return progress
}

/** Progress of the four review steps; a step with zero items counts as done (nothing to review). */
function reviewSteps(p) {
  const progress = reviewProgress(p)
  return REVIEW_STEPS.map((kind, index) => {
    const bucket = progress[kind] ?? { done: 0, total: 0 }
    return {
      index: index + 1,
      kind,
      label: KIND_LABELS[kind],
      done: bucket.done,
      total: bucket.total,
      pending: bucket.total - bucket.done,
    }
  })
}

/** The first step that still has unconfirmed items; null when the whole walkthrough is done. */
function nextReviewStep(p) {
  for (const step of reviewSteps(p)) {
    if (step.pending > 0) return step
  }
  return null
}

function groupEntries(p, kind) {
  return reviewItems(p).filter(entry => entry.kind === kind)
}

function plansOfFeature(p, featureId) {
  return extractionPlans(p).filter(plan => plan.feature_id === featureId)
}

/** Confirm one item; confirming a data feature confirms the extraction plans attached to it. Returns the ids confirmed. */
function confirmItem(p, entry) {
  const ids = []
  if (!isConfirmed(entry.item)) {
    entry.item.status = 'confirmed'
    ids.push(entry.id)
  }
  if (entry.kind === 'data_feature') {
    for (const plan of plansOfFeature(p, entry.id)) {
      if (!isConfirmed(plan)) {
        plan.status = 'confirmed'
        ids.push(plan.plan_id)
      }
    }
  }
  return ids
}

function cqsForEntity(p, entityId) {
  const result = []
  for (const cq of cqs(p)) {
    const terms = [
      ...(Array.isArray(cq.involves_ids) ? cq.involves_ids : []),
      ...(Array.isArray(cq.involves) ? cq.involves : []),
    ]
    if (terms.includes(entityId) || entityIdsFor(p, terms).includes(entityId)) result.push(cq)
  }
  return result
}

function entityLabelOf(p, id) {
  const entity = (p.entities ?? []).find(e => e.id === id)
  return entity ? `${entity.label}（${id}）` : `${id}（不存在）`
}

function briefJson(value) {
  if (value === undefined || value === null) return '未填'
  if (typeof value === 'string') return value || '未填'
  if (Array.isArray(value)) return value.length === 0 ? '未填' : value.map(String).join('、')
  const keys = Object.keys(value)
  return keys.length === 0 ? '未填' : JSON.stringify(value)
}

function entityReviewDetail(p, e) {
  const issues = []
  const lines = []
  lines.push(`- 粒度：${e.grain || '（未填）'}`)
  lines.push(`- 定义：${e.definition || '（未填）'}`)
  const props = Array.isArray(e.properties) ? e.properties : []
  lines.push(`- 属性（${props.length}）：`)
  lines.push('  | # | 属性 id | 中文名 | 类型 | 单位 |')
  lines.push('  |---|---|---|---|---|')
  if (props.length === 0) {
    lines.push('  | — | （还没有属性） | | | |')
    issues.push('对象没有任何属性')
  } else {
    props.forEach((pr, i) => {
      lines.push(`  | ${i + 1} | ${pr?.id ?? ''} | ${pr?.label ?? ''} | ${pr?.type ?? ''} | ${pr?.unit ?? '—'} |`)
    })
    const seen = new Set()
    for (const pr of props) {
      if (!pr?.id) continue
      if (seen.has(pr.id)) issues.push(`属性 id 重复：${pr.id}`)
      seen.add(pr.id)
    }
  }
  const featureIds = Array.isArray(e.data_feature_ids) ? e.data_feature_ids : []
  lines.push(`- 数据依据：${featureIds.length ? featureIds.join('、') : '（未关联 data_feature）'}`)
  if (featureIds.length === 0) issues.push('没有关联 data_feature：依据不足')
  const related = cqsForEntity(p, e.id)
  lines.push(`- 支撑的 CQ：${related.length ? related.map(q => `${q.cq_id}${q.priority === 'P0' ? '(P0)' : ''}`).join('、') : '（无）'}`)
  if (related.length === 0) issues.push('没有任何 CQ 用到这个对象：可能不是核心对象')
  return {
    lines,
    issues,
    question: `这个对象（粒度：${e.grain || '未填'}）和上面 ${props.length} 个属性对吗？要加 / 删 / 改哪个属性？`,
  }
}

function relationReviewDetail(p, r) {
  const issues = []
  const lines = []
  lines.push(`- 方向：${entityLabelOf(p, r.source)} → ${entityLabelOf(p, r.target)}`)
  lines.push(`- 基数：${r.cardinality || '（未填）'}`)
  lines.push(`- 业务含义：${r.label || '（未填）'}`)
  if (!(p.entities ?? []).some(e => e.id === r.source)) issues.push(`source ${r.source} 不存在`)
  if (!(p.entities ?? []).some(e => e.id === r.target)) issues.push(`target ${r.target} 不存在`)
  if (r.source && r.source === r.target) issues.push('自环关系：确认是否真的需要')
  return {
    lines,
    issues,
    question: `"${r.label}"（${r.source} → ${r.target}，${r.cardinality}）这条关系对吗？方向 / 基数要改吗？`,
  }
}

function metricReviewDetail(p, m) {
  const issues = []
  const lines = []
  lines.push(`- 口径：${m.definition || '（未填）'}`)
  lines.push(`- 公式：${m.formula || '（未填）'}`)
  const dims = Array.isArray(m.dimensions) ? m.dimensions : []
  const dimLabel = id => (p.entities ?? []).find(e => e.id === id)?.label ?? id
  lines.push(`- 可切分维度：${dims.length ? dims.map(dimLabel).join('、') : '（无）'}`)
  for (const d of dims) {
    if (!(p.entities ?? []).some(e => e.id === d)) issues.push(`维度 ${d} 不存在于实体集合`)
  }
  return { lines, issues, question: `"${m.label}" 的口径和公式对吗？分母 / 时间窗要改吗？` }
}

function featureReviewDetail(p, f) {
  const issues = []
  const lines = []
  lines.push(`- 来源：${f.source_id}${f.label ? '｜' + f.label : ''}（${f.modality}）`)
  const refs = Array.isArray(f.sample_refs) ? f.sample_refs : []
  if (refs.length === 0) {
    lines.push('- 样本：（没有指向任何真实数据）')
    if (samplesOf(p, f.source_id).length > 0) issues.push('没有 sample_refs：判断没有数据依据')
  }
  for (const ref of refs) {
    const sample = samples(p).find(sm => sm.sample_id === ref)
    if (sample === undefined) {
      lines.push(`- 样本：${ref}（不存在）`)
      issues.push(`引用的样本 ${ref} 不存在`)
      continue
    }
    const charCount = Number.isFinite(sample.char_count) ? sample.char_count : String(sample.content ?? '').length
    const firstLine = sample.content.split(/\r?\n/).find(line => line.trim() !== '') ?? ''
    lines.push(`- 样本：${ref}（${charCount} 字符${sample.truncated ? '，已截断' : ''}）${sample.label ? '｜' + sample.label : ''}`)
    lines.push(`  首行：${firstLine.slice(0, 120)}`)
  }
  lines.push(`- 价值密度：${f.content?.value_density ?? '未填'}｜噪声：${briefJson(f.content?.noise)}`)
  const length = f.shape?.length ?? {}
  if (length.median !== undefined || length.max !== undefined) {
    lines.push(`- 长度：中位 ${length.median ?? '?'} / p90 ${length.p90 ?? '?'} / 最大 ${length.max ?? '?'} ${length.unit ?? ''}`.trimEnd())
  }
  lines.push(`- 上下文依赖：${f.shape?.context_dependency ?? '未填'}｜结构：${f.shape?.structure ?? '未填'}`)
  const objects = f.extraction_hints?.candidate_objects
  lines.push(`- 候选对象：${Array.isArray(objects) && objects.length ? objects.join('、') : '（无）'}`)
  if (!Array.isArray(objects) || objects.length === 0) issues.push('没有候选对象：对象发现缺依据')
  const keySignals = f.extraction_hints?.key_signals
  if (Array.isArray(keySignals) && keySignals.length > 0) lines.push(`- 关键信号：${keySignals.join('、')}`)
  const implications = Array.isArray(f.modeling_implications) ? f.modeling_implications : []
  if (implications.length > 0) {
    lines.push(`- 建模影响：${implications.slice(0, 3).map(x => (typeof x === 'string' ? x : JSON.stringify(x))).join('；')}`)
  }
  return { lines, issues, question: `这份数据形态（价值密度 / 噪声 / 长度）判断对吗？候选对象漏了谁？` }
}

function planReviewDetail(p, plan) {
  const issues = []
  const lines = []
  const feature = dataFeatures(p).find(f => f.feature_id === plan.feature_id)
  lines.push(`- 对应数据形态：${plan.feature_id}${feature ? `（${feature.modality}）` : '（不存在）'}`)
  lines.push(`- 优先级：${plan.priority}`)
  lines.push(`- 预过滤：${briefJson(plan.prefilter)}`)
  lines.push(`- 切分：${briefJson(plan.segmentation)}`)
  lines.push(`- 窗口：${briefJson(plan.chunking)}`)
  lines.push(`- 抽取：${briefJson(plan.extraction)}`)
  lines.push(`- 证据：${briefJson(plan.evidence)}`)
  lines.push(`- 成本：${briefJson(plan.cost)}`)
  if (feature === undefined) issues.push('feature_id 不存在')
  if (Object.keys(plan.extraction ?? {}).length === 0) issues.push('没写抽取目标（extraction）')
  if (Object.keys(plan.evidence ?? {}).length === 0) issues.push('没写证据定位（evidence）')
  return { lines, issues, question: `这份抽取方案的过滤 / 切分 / 抽取目标能抓住重点吗？要改哪一步？` }
}

function reviewDetail(p, entry) {
  switch (entry.kind) {
    case 'entity': return entityReviewDetail(p, entry.item)
    case 'relation': return relationReviewDetail(p, entry.item)
    case 'metric': return metricReviewDetail(p, entry.item)
    case 'data_feature': return featureReviewDetail(p, entry.item)
    case 'extraction_plan': return planReviewDetail(p, entry.item)
    default: return { lines: [], issues: ['未知元素类型'], question: '' }
  }
}

/** One ready-to-send review card: header with seq/total, the fields, and a yes/no question. */
function buildReviewCard(p, entry) {
  const bucket = reviewItems(p).filter(e => e.kind === entry.kind)
  const seq = bucket.findIndex(e => e.id === entry.id) + 1
  const total = bucket.length
  const label = String(entry.item.label ?? entry.id)
  const detail = reviewDetail(p, entry)
  const header = `【${KIND_LABELS[entry.kind]} ${seq}/${total}】${label}（${entry.id}）`
  const lines = [header, ...detail.lines]
  if (detail.issues.length > 0) {
    lines.push(`- ⚠ 提醒：${detail.issues.join('；')}`)
  }
  return {
    kind: entry.kind,
    kind_label: KIND_LABELS[entry.kind],
    seq,
    total,
    id: entry.id,
    label,
    status: isConfirmed(entry.item) ? 'confirmed' : 'proposed',
    fix_tool: KIND_FIX_TOOL[entry.kind],
    text: lines.join('\n'),
    question: detail.question,
    issues: detail.issues,
  }
}

/** Extraction plans shown inside their data-feature block (step 4 reviews both together). */
function planBlockLines(p, feature) {
  const lines = []
  const plans = plansOfFeature(p, feature.feature_id)
  if (plans.length === 0) {
    lines.push('- 抽取方案：（还没有）先 onto_model_set_extraction_plan 补一份')
    return lines
  }
  for (const plan of plans) {
    lines.push(`- 抽取方案：${plan.plan_id}（优先级 ${plan.priority}｜${isConfirmed(plan) ? '✓ 已确认' : '待确认'}）`)
    for (const line of planReviewDetail(p, plan).lines) {
      if (line.startsWith('- 对应数据形态') || line.startsWith('- 优先级')) continue
      lines.push(`  ${line}`)
    }
  }
  return lines
}

function groupQuestion(kind, count, pending) {
  const noun = STEP_NOUNS[kind] ?? '项'
  if (count === 0) return `这一步目前没有${KIND_LABELS[kind]}：业务上确实不需要吗？`
  if (pending === 0) return `这 ${count} ${noun}已全部确认；要改哪一条直接说。`
  return `这 ${count} ${noun}整体对吗？哪一条要加 / 删 / 改？`
}

/** One ready-to-send card covering an ENTIRE category: every item of that step in one text. */
function buildGroupCard(p, kind) {
  const entries = groupEntries(p, kind)
  const step = reviewSteps(p).find(s => s.kind === kind)
  const label = KIND_LABELS[kind]
  const pending = entries.filter(entry => !isConfirmed(entry.item)).map(entry => entry.id)
  const issues = []
  const lines = []
  lines.push(`【第 ${step.index}/4 步 · ${label}】共 ${entries.length} 项（已确认 ${step.done}，待确认 ${step.pending}）`)
  lines.push(`审核要点：${STEP_NOTES[kind]}`)
  if (entries.length === 0) {
    lines.push('')
    lines.push('（这一步目前没有元素：业务上确实不需要，就在回复里说明一句后进入下一步）')
  }
  entries.forEach((entry, index) => {
    const detail = reviewDetail(p, entry)
    lines.push('')
    lines.push(`${index + 1}. ${String(entry.item.label ?? entry.id)}（${entry.id}）${isConfirmed(entry.item) ? '｜✓ 已确认' : '｜待确认'}`)
    for (const line of detail.lines) lines.push(line)
    for (const issue of detail.issues) issues.push(`${entry.id}：${issue}`)
    if (kind === 'data_feature') {
      for (const line of planBlockLines(p, entry.item)) lines.push(line)
      for (const plan of plansOfFeature(p, entry.item.feature_id)) {
        for (const issue of planReviewDetail(p, plan).issues) issues.push(`${plan.plan_id}：${issue}`)
      }
    }
  })
  if (issues.length > 0) {
    lines.push('')
    lines.push(`- ⚠ 提醒（${issues.length}）：`)
    for (const issue of issues) lines.push(`  · ${issue}`)
  }
  return {
    kind,
    kind_label: label,
    step: step.index,
    total_steps: REVIEW_STEPS.length,
    ids: entries.map(entry => entry.id),
    pending,
    count: entries.length,
    status: pending.length === 0 ? 'confirmed' : 'proposed',
    fix_tool: KIND_FIX_TOOL[kind],
    text: lines.join('\n'),
    question: groupQuestion(kind, entries.length, pending.length),
    issues,
  }
}

function formatOverview(p) {
  const lines = []
  lines.push(`# 本体全貌：${p.domain}（${p.namespace}）`)
  lines.push('')
  lines.push(`阶段：${stage(p)}${p.finalized ? '（已定稿）' : ''}`)
  lines.push('')
  lines.push('## 走查进度（四类，一次一类）')
  for (const step of reviewSteps(p)) {
    const state = step.pending === 0 ? '✓ 已确认' : `待确认 ${step.pending}`
    lines.push(`- 第 ${step.index} 步 ${step.label}：${step.done}/${step.total}（${state}）`)
  }
  lines.push('')
  lines.push('## 关键实体')
  if (p.entities.length === 0) lines.push('（暂无）')
  for (const e of p.entities) {
    lines.push(`- [${mark(e)}] ${e.id}｜${e.label}（粒度：${e.grain}）`)
    lines.push(`  ${e.definition}`)
    for (const pr of e.properties ?? []) {
      lines.push(`  · ${pr.id}（${pr.label}，${pr.type}${pr.unit ? '，单位 ' + pr.unit : ''}）`)
    }
  }
  lines.push('')
  lines.push('## 关键关系')
  if (p.relations.length === 0) lines.push('（暂无）')
  for (const r of p.relations) {
    lines.push(`- [${mark(r)}] ${r.id}｜${r.label}：${r.source} → ${r.target}（${r.cardinality}）`)
  }
  lines.push('')
  lines.push('## 指标')
  if (p.metrics.length === 0) lines.push('（暂无）')
  for (const m of p.metrics) {
    lines.push(`- [${mark(m)}] ${m.id}｜${m.label}：${m.formula}`)
    lines.push(`  ${m.definition}`)
  }
  lines.push('')
  lines.push('## 已采集输入')
  lines.push(`- 数据源（${p.sources.length}）：${p.sources.map(s => s.label).join('、') || '无'}`)
  lines.push(`- 能力问题 CQ（${cqs(p).length}）：`)
  let n = 0
  for (const q of cqs(p)) lines.push(`  ${++n}. [${q.priority ?? 'P1'}] ${q.question}`)

  lines.push('')
  lines.push('## 原始数据样本')
  if (samples(p).length === 0) {
    lines.push('（还没有任何真实数据：向用户要 3–10 行记录 / 导出表格 / 截图 / 聊天原文，用 onto_model_add_sample 登记）')
  }
  for (const src of p.sources) {
    const got = samplesOf(p, src.id)
    if (got.length > 0) {
      lines.push(`- ${src.id}｜${src.label}：${got.length} 份样本（${got.map(sm => sm.sample_id).join('、')}）`)
    } else if (typeof src.no_sample_reason === 'string' && src.no_sample_reason.trim() !== '') {
      lines.push(`- ${src.id}｜${src.label}：无样本（豁免：${src.no_sample_reason}）`)
    } else {
      lines.push(`- ${src.id}｜${src.label}：⚠ 还没有真实数据`)
    }
  }

  lines.push('')
  lines.push('## 数据形态分析')
  const features = dataFeatures(p)
  if (features.length === 0) {
    lines.push('（暂无；每个数据源至少一份，用 onto_model_add_data_feature 写入）')
  }
  for (const f of features) {
    const valueDensity = f.content?.value_density ?? '未填'
    const length = f.shape?.length ?? {}
    const context = f.shape?.context_dependency ?? '未填'
    lines.push(`- ${f.feature_id}｜${f.source_id}｜${f.modality}｜价值密度：${valueDensity}｜上下文依赖：${context}`)
    if (length.median !== undefined || length.max !== undefined) {
      lines.push(`  长度：中位 ${length.median ?? '?'} / p90 ${length.p90 ?? '?'} / 最大 ${length.max ?? '?'} ${length.unit ?? ''}`.trimEnd())
    }
    const signals = f.content?.signal_types
    if (Array.isArray(signals) && signals.length > 0) lines.push(`  关键信号：${signals.join('、')}`)
    const objects = f.extraction_hints?.candidate_objects
    if (Array.isArray(objects) && objects.length > 0) lines.push(`  候选对象：${objects.join('、')}`)
    for (const im of Array.isArray(f.modeling_implications) ? f.modeling_implications : []) {
      lines.push(`  建模影响：${typeof im === 'string' ? im : JSON.stringify(im)}`)
    }
  }

  lines.push('')
  lines.push('## 抽取方案')
  const plans = extractionPlans(p)
  if (plans.length === 0) {
    lines.push('（暂无；每个 data_feature 至少一份，用 onto_model_set_extraction_plan 写入）')
  }
  for (const plan of plans) {
    lines.push(`- ${plan.plan_id}｜${plan.data_type}｜优先级：${plan.priority}｜数据形态：${plan.feature_id}`)
    const prefilter = plan.prefilter ?? {}
    const chunking = plan.chunking ?? {}
    const extraction = plan.extraction ?? {}
    if (Object.keys(prefilter).length > 0) lines.push(`  预过滤：${JSON.stringify(prefilter)}`)
    if (Object.keys(chunking).length > 0) lines.push(`  切分/窗口：${JSON.stringify(chunking)}`)
    if (Object.keys(extraction).length > 0) lines.push(`  抽取：${JSON.stringify(extraction)}`)
  }
  if (Array.isArray(p.data_profiles) && p.data_profiles.length > 0) {
    lines.push('')
    lines.push(`（检测到旧版 data_profiles ${p.data_profiles.length} 张：已弃用，请用 data_features 重建）`)
  }
  return lines.join('\n')
}

function stage(p) {
  if (isFinalizedValue(p.finalized)) return 'final'
  if (cqs(p).length === 0 || p.sources.length === 0) return 'collect'
  if (sourcesWithoutSample(p).length > 0 && dataFeatures(p).length === 0) return 'sample'
  if (dataFeatures(p).length === 0) return 'data'
  if (p.entities.length === 0 && p.relations.length === 0 && p.metrics.length === 0) return 'draft'
  if (dataFeatures(p).some(f => !extractionPlans(p).some(pl => pl.feature_id === f.feature_id))) return 'plan'
  return 'review'
}

function nextStep(p) {
  switch (stage(p)) {
    case 'collect': return '先完成需求分析产出 CQ 与范围（onto_cq_*），再登记原始数据源并贴真实样本（onto_model_add_source / onto_model_add_sample）'
    case 'sample': return '向用户要原始数据（3–10 行记录 / 导出的表格 / 一页截图 / 一段聊天原文），用 onto_model_add_sample 登记；确实拿不到时在 onto_model_add_source 写 no_sample_reason'
    case 'data': return '做数据形态分析：价值密度、噪声、长度、上下文、结构、成本（onto_model_add_data_feature）'
    case 'draft': return '用 CQ 需求 × 数据证据确定核心对象，生成实体 / 关系 / 指标草稿'
    case 'plan': return '为每个 data_feature 写抽取方案（onto_model_set_extraction_plan）'
    case 'review': return '用 onto_model_review 按四类整批走查（对象 → 关系 → 指标 → 数据特征含抽取方案），每类一次摊开、整批确认；四类走完后 onto_model_validate → onto_model_finalize'
    case 'final': return '已定稿'
  }
}

function summary(p) {
  return {
    domain: p.domain,
    namespace: p.namespace,
    stage: stage(p),
    next_step: nextStep(p),
    counts: {
      sources: p.sources.length,
      cqs: cqs(p).length,
      samples: samples(p).length,
      data_features: dataFeatures(p).length,
      extraction_plans: extractionPlans(p).length,
      entities: p.entities.length,
      relations: p.relations.length,
      metrics: p.metrics.length,
    },
    unconfirmed: {
      entities: p.entities.filter(e => e.status !== 'confirmed').map(e => e.id),
      relations: p.relations.filter(r => r.status !== 'confirmed').map(r => r.id),
      metrics: p.metrics.filter(m => m.status !== 'confirmed').map(m => m.id),
      data_features: dataFeatures(p).filter(f => f.status !== 'confirmed').map(f => f.feature_id),
      extraction_plans: extractionPlans(p).filter(pl => pl.status !== 'confirmed').map(pl => pl.plan_id),
    },
    review: reviewProgress(p),
    review_steps: reviewSteps(p),
    sources_without_sample: sourcesWithoutSample(p).map(src => src.id),
    finalized: isFinalizedValue(p.finalized),
  }
}

function computeViolations(p) {
  const violations = []
  if (cqs(p).length === 0) violations.push('还没有 CQ（先完成需求分析，onto_cq_*）')

  // 数据形态门禁：每个源至少一份 data_feature，每个 feature 至少一份 extraction_plan。
  if (p.sources.length === 0) {
    violations.push('还没有数据源：先登记 sources，再做数据形态分析')
  } else {
    for (const source of p.sources) {
      if (typeof source.location !== 'string' || source.location.trim() === '') {
        violations.push(`数据源 ${source.id} 缺少 location：全量抽取必须知道去哪读（目录 / 文件 / 接口端点 / 文档库路径），重新用 onto_model_add_source 登记`)
      }
      const feature = dataFeatures(p).find(f => f.source_id === source.id || f.feature_id === source.data_feature_id)
      if (!feature) violations.push(`数据源 ${source.id} 还没有数据形态分析（data_features）`)
      if (!hasSampleCoverage(p, source)) {
        violations.push(`数据源 ${source.id} 还没有真实数据样本：先向用户要原始数据并 onto_model_add_sample（确实拿不到就写 no_sample_reason）`)
      }
    }
  }
  if (dataFeatures(p).length === 0) {
    violations.push('还没有数据形态分析：至少为一个数据源建立 data_features')
  } else {
    for (const feature of dataFeatures(p)) {
      if (!extractionPlans(p).some(plan => plan.feature_id === feature.feature_id)) {
        violations.push(`数据形态 ${feature.feature_id} 还没有抽取方案（extraction_plans）`)
      }
      const refs = Array.isArray(feature.sample_refs) ? feature.sample_refs : []
      if (samplesOf(p, feature.source_id).length > 0 && refs.length === 0) {
        violations.push(`数据形态 ${feature.feature_id} 没有 sample_refs：没有指向任何真实样本，判断无依据`)
      }
      for (const ref of refs) {
        if (!samples(p).some(sm => sm.sample_id === ref)) {
          violations.push(`数据形态 ${feature.feature_id} 引用了不存在的样本 ${ref}`)
        }
      }
    }
  }

  const entityIds = new Set()
  for (const e of p.entities) {
    if (!e.id || !e.label || !e.definition || !e.grain) {
      violations.push(`实体 ${e.id ?? '(缺 id)'} 缺少 id / label / definition / grain`)
    }
    if (e.id && entityIds.has(e.id)) violations.push(`实体 id 重复：${e.id}`)
    if (e.id) entityIds.add(e.id)
  }

  for (const r of p.relations) {
    if (!r.id || !r.label || !r.source || !r.target || !r.cardinality) {
      violations.push(`关系 ${r.id ?? '(缺 id)'} 缺少 id / label / source / target / cardinality`)
    }
    if (r.source && !entityIds.has(r.source)) violations.push(`关系 ${r.id} 的 source ${r.source} 不存在`)
    if (r.target && !entityIds.has(r.target)) violations.push(`关系 ${r.id} 的 target ${r.target} 不存在`)
  }

  for (const m of p.metrics) {
    if (!m.id || !m.label || !m.definition || !m.formula) {
      violations.push(`指标 ${m.id ?? '(缺 id)'} 缺少 id / label / definition / formula`)
    }
    for (const d of m.dimensions ?? []) {
      if (typeof d === 'string' && d.length > 0 && !entityIds.has(d)) {
        violations.push(`指标 ${m.id} 的维度 ${d} 不存在于实体集合`)
      }
    }
  }

  if (p.entities.length === 0 && p.metrics.length === 0 && p.relations.length === 0) {
    violations.push('本体为空：至少添加一个实体、关系或指标')
  }

  const pendingE = p.entities.filter(e => e.status !== 'confirmed').length
  const pendingR = p.relations.filter(r => r.status !== 'confirmed').length
  const pendingM = p.metrics.filter(m => m.status !== 'confirmed').length
  if (pendingE > 0) violations.push(`还有 ${pendingE} 个实体未确认`)
  if (pendingR > 0) violations.push(`还有 ${pendingR} 个关系未确认`)
  if (pendingM > 0) violations.push(`还有 ${pendingM} 个指标未确认`)

  return violations
}

/** Non-blocking warnings: modeling quality / evidence gaps the user should look at before finalizing. */
function computeWarnings(p) {
  const warnings = []
  for (const cq of cqs(p)) {
    if (cq.priority !== 'P0') continue
    const terms = [...(Array.isArray(cq.involves_ids) ? cq.involves_ids : []), ...(Array.isArray(cq.involves) ? cq.involves : [])]
    if (entityIdsFor(p, terms).length === 0) {
      warnings.push(`P0 CQ ${cq.cq_id} 还没有落到任何实体：检查对象发现是否有遗漏`)
    }
  }
  for (const feature of dataFeatures(p)) {
    const objects = feature.extraction_hints?.candidate_objects
    if (!Array.isArray(objects) || objects.length === 0) {
      warnings.push(`数据形态 ${feature.feature_id} 没有候选对象：对象发现可能缺依据`)
    }
  }
  for (const entity of p.entities ?? []) {
    if (!Array.isArray(entity.data_feature_ids) || entity.data_feature_ids.length === 0) {
      warnings.push(`实体 ${entity.id} 没有关联 data_feature：对象发现依据不足`)
    }
  }
  if (Array.isArray(p.data_profiles) && p.data_profiles.length > 0) {
    warnings.push(`检测到旧版 data_profiles ${p.data_profiles.length} 张：已弃用，请用 data_features 重建后再定稿`)
  }
  for (const source of p.sources ?? []) {
    if (typeof source.no_sample_reason === 'string' && source.no_sample_reason.trim() !== '' && samplesOf(p, source.id).length === 0) {
      warnings.push(`数据源 ${source.id} 没有真实数据（豁免：${source.no_sample_reason}）：基于它的字段和粒度都是推测`)
    }
  }
  const pendingFeatures = dataFeatures(p).filter(f => f.status !== 'confirmed').length
  const pendingPlans = extractionPlans(p).filter(pl => pl.status !== 'confirmed').length
  if (pendingFeatures > 0) warnings.push(`还有 ${pendingFeatures} 份数据特征没有按类整批确认（onto_model_review / onto_model_confirm）`)
  if (pendingPlans > 0) warnings.push(`还有 ${pendingPlans} 份抽取方案没有随数据特征整批确认（onto_model_review / onto_model_confirm）`)
  return warnings
}

function parseJsonArray(text, label) {
  try {
    const value = JSON.parse(text)
    if (!Array.isArray(value)) throw new Error('not an array')
    return value
  } catch (cause) {
    throw new Error(`${label} 必须是 JSON 数组字符串，例如 '[{"id":"sc:Order.promisedDate","label":"承诺交期","type":"date"}]'`)
  }
}

function parseJsonObject(text, label) {
  try {
    const value = JSON.parse(text)
    if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('not an object')
    return value
  } catch (cause) {
    throw new Error(`${label} 必须是 JSON 对象字符串，例如 '{"feature_id":"df_erp_01","source_id":"erp","modality":"structured","content":{"value_density":"high"}}'`)
  }
}

export function apply(ctx) {
  ctx.systemPrompt.section({
    name: 'tool:legiononto-modeling',
    order: 2450,
    text: GUIDANCE,
  })

  ctx.tools.register({
    name: 'onto_model_start',
    description: 'Start (or resume) the guided ontology-modeling workflow; loads the existing pack file if present.',
    parameters: {
      type: 'object',
      properties: {
        domain: { type: 'string', description: '业务域名称，如"采购履约"。' },
        namespace: { type: 'string', description: '元素 id 前缀，如"sc"；决定持久化文件名。' },
      },
      required: ['domain', 'namespace'],
    },
    output: OUTPUT,
    execute(args, exec) {
      const domain = str(args, 'domain')
      const namespace = str(args, 'namespace')
      if (!domain || !namespace) throw new Error('domain 和 namespace 必填')
      const filePath = path.join(workspaceRoot(exec), '.legiononto', `${fileSlug(domain)}.pack.json`)
      const existing = loadJson(filePath)
      let pack
      let resumed = false
      if (existing && existing.namespace === namespace) {
        pack = normalizePack(existing)
        if (!pack.domain) pack.domain = domain
        resumed = true
      } else {
        pack = {
          version: '0.1.0',
          domain,
          namespace,
          cqs: [],
          scope: { in_scope: [], out_of_scope: [] },
          samples: [],
          data_features: [],
          extraction_plans: [],
          sources: [],
          entities: [],
          relations: [],
          metrics: [],
          finalized: false,
        }
      }
      current = { namespace, filePath, pack }
      save()
      return Promise.resolve({ ok: true, resumed, path: filePath, ...summary(pack) })
    },
    presentCall: args => present('开始建模', 'other', str(args, 'domain') || undefined),
  })

  ctx.tools.register({
    name: 'onto_model_add_source',
    description: 'Register one raw data source (system, tables, fields, docs) collected in stage 1. Registering a source is NOT the same as seeing its data: real rows go through onto_model_add_sample.',
    parameters: {
      type: 'object',
      properties: {
        source_id: { type: 'string', description: '数据源 id，如 "erp"。' },
        label: { type: 'string', description: '名称，如 "ERP 系统"。' },
        description: {
          type: 'string',
          description: '说明：包含哪些表 / 字段 / 口径文档。注意：这里只写"系统长什么样"，真实数据用 onto_model_add_sample 登记。',
        },
        location: {
          type: 'string',
          description: '必填：数据在哪取——目录 / 文件 / 接口端点 / 文档库路径，如 "/data/erp" 或 "https://api.example.com/po"。全量抽取按它读数，试抽取只用样本摘录。',
        },
        modality: { type: 'string', description: '可选：structured / semi / document / image / email / chat / voice / sms。' },
        data_feature_id: { type: 'string', description: '可选：关联的数据形态 feature_id（建模阶段做数据形态分析后回填）。' },
        no_sample_reason: {
          type: 'string',
          description: '可选：用户明确表示现在拿不到数据时，写清原因（谁说的、为什么）。写了这个字段才算"无样本"豁免；不许自己编。',
        },
      },
      required: ['source_id', 'label', 'description', 'location'],
    },
    output: OUTPUT,
    execute(args) {
      const p = requirePack()
      const source = {
        id: str(args, 'source_id'),
        label: str(args, 'label'),
        description: str(args, 'description'),
        location: str(args, 'location').trim(),
        ...(str(args, 'modality') ? { modality: str(args, 'modality') } : {}),
        ...(str(args, 'data_feature_id') ? { data_feature_id: str(args, 'data_feature_id') } : {}),
        ...(str(args, 'no_sample_reason') ? { no_sample_reason: str(args, 'no_sample_reason') } : {}),
      }
      if (source.location === '') throw new Error('location 必填：全量抽取要知道去哪读数据（目录 / 文件 / 接口端点 / 文档库路径）')
      const index = p.sources.findIndex(s => s.id === source.id)
      if (index >= 0) p.sources[index] = source
      else p.sources.push(source)
      save()
      return Promise.resolve({
        ok: true,
        source,
        samples: samplesOf(p, source.id).length,
        needs_sample: !hasSampleCoverage(p, source),
        ...summary(p),
      })
    },
    presentCall: args => present('登记数据源', 'other', str(args, 'label') || str(args, 'source_id') || undefined),
  })

  ctx.tools.register({
    name: 'onto_model_add_sample',
    description: 'Register one chunk of REAL raw data pasted by the user (rows, table excerpt, doc excerpt, chat transcript). Requirement for writing data_features: no real sample, no profiling.',
    parameters: {
      type: 'object',
      properties: {
        sample_id: { type: 'string', description: '样本 id，如 "po_sample_01"。' },
        source_id: { type: 'string', description: '来自哪个已登记的源（onto_model_add_source 的 source_id）。' },
        content: { type: 'string', description: '真实数据原文：3–10 行记录 / 表格片段 / 文档摘录 / 聊天原文。不要写"订单表有 10 万行"这种描述。' },
        label: { type: 'string', description: '可选：说明这是什么，如"2024 年 3 月采购订单前 5 行"。' },
        modality: { type: 'string', description: '可选：structured / semi / document / image / email / chat / voice / sms。' },
        locator: { type: 'string', description: '可选：出处定位，如 "PO_HEADERS sheet1 A1:H6" / "合同第 3 页" / "会话 2024-03-05 10:12"。' },
      },
      required: ['sample_id', 'source_id', 'content'],
    },
    output: OUTPUT,
    execute(args) {
      const p = requirePack()
      const sourceId = str(args, 'source_id')
      if (!(p.sources ?? []).some(src => src.id === sourceId)) {
        throw new Error(`数据源 ${sourceId} 不存在：先 onto_model_add_source 登记这个源，再贴样本`)
      }
      const sample = upsertSample(p, {
        sample_id: str(args, 'sample_id'),
        source_id: sourceId,
        content: str(args, 'content'),
        label: str(args, 'label'),
        modality: str(args, 'modality'),
        locator: str(args, 'locator'),
      })
      save()
      return Promise.resolve({
        ok: true,
        sample: { ...sample, content: sample.content.slice(0, 400) + (sample.content.length > 400 ? '…' : '') },
        samples_for_source: samplesOf(p, sourceId).length,
        missing_sources: sourcesWithoutSample(p).map(src => src.id),
        ...summary(p),
      })
    },
    presentCall: args => present('登记原始样本', 'other', str(args, 'sample_id') || undefined),
  })

  ctx.tools.register({
    name: 'onto_model_add_samples',
    description: 'Register several real data samples in one batch (one per source is the norm).',
    parameters: {
      type: 'object',
      properties: {
        samples_json: { type: 'string', description: 'JSON 数组字符串，每项 {sample_id, source_id, content, label?, modality?, locator?}；content 必须是真实数据原文。' },
      },
      required: ['samples_json'],
    },
    output: OUTPUT,
    execute(args) {
      const p = requirePack()
      let list
      try {
        list = JSON.parse(str(args, 'samples_json'))
        if (!Array.isArray(list)) throw new Error('not an array')
      } catch {
        throw new Error('samples_json 必须是 JSON 数组字符串，如 [{"sample_id":"po_sample_01","source_id":"erp","content":"PO-001,华东精密,2024-03-05"}]')
      }
      p.samples = samples(p)
      const snapshot = p.samples.slice()
      const added = []
      try {
        for (const item of list) {
          if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
          const sourceId = String(item.source_id ?? '').trim()
          if (!(p.sources ?? []).some(src => src.id === sourceId)) {
            throw new Error(`数据源 ${sourceId} 不存在：先 onto_model_add_source 登记，再贴样本`)
          }
          added.push(upsertSample(p, item))
        }
      } catch (cause) {
        p.samples = snapshot
        throw cause
      }
      save()
      return Promise.resolve({
        ok: true,
        added: added.length,
        samples: added.map(sm => sm.sample_id),
        missing_sources: sourcesWithoutSample(p).map(src => src.id),
        ...summary(p),
      })
    },
    presentCall: () => present('批量登记原始样本', 'other'),
  })

  ctx.tools.register({
    name: 'onto_model_add_data_feature',
    description: 'Record the deep shape profile of one data source: value density, noise, length/turns, context dependency, structure, participants, time, quality, and extraction hints.',
    parameters: {
      type: 'object',
      properties: {
        feature_json: {
          type: 'string',
          description: 'JSON 对象字符串，字段：feature_id、source_id、label、modality、content_type、scale{}、content{value_density,signal_types,noise}、shape{length,turns,context_dependency,structure}、participants{}、temporal{}、quality{}、sensitivity{}、extraction_hints{candidate_objects,candidate_properties,candidate_relations,key_signals,noise_filters,chunking,method,evidence,priority}、modeling_implications[]、evidence。',
        },
      },
      required: ['feature_json'],
    },
    output: OUTPUT,
    execute(args) {
      const p = requirePack()
      const raw = parseJsonObject(str(args, 'feature_json'), 'feature_json')
      const previous = dataFeatures(p).find(f => f.feature_id === String(raw.feature_id ?? '').trim())
      const feature = upsertDataFeature(p, raw)
      save()
      const reopened = previous !== undefined && feature.status !== 'confirmed'
      return Promise.resolve({
        ok: true,
        feature,
        reopened,
        review_hint: '写完这一类后，用 onto_model_review({ kind: "data_feature" }) 一次展示全部数据特征（含抽取方案）',
        ...summary(p),
      })
    },
    presentCall: args => {
      try {
        const raw = JSON.parse(str(args, 'feature_json'))
        return present('记录数据形态', 'other', raw?.feature_id ? String(raw.feature_id) : undefined)
      } catch {
        return present('记录数据形态', 'other')
      }
    },
  })

  ctx.tools.register({
    name: 'onto_model_add_data_features',
    description: 'Record multiple data-shape profiles in one batch.',
    parameters: {
      type: 'object',
      properties: {
        features_json: { type: 'string', description: 'JSON 数组字符串，每个元素字段同 onto_model_add_data_feature。' },
      },
      required: ['features_json'],
    },
    output: OUTPUT,
    execute(args) {
      const p = requirePack()
      let list
      try {
        list = JSON.parse(str(args, 'features_json'))
        if (!Array.isArray(list)) throw new Error('not an array')
      } catch {
        throw new Error('features_json 必须是 JSON 数组字符串，如 [{"feature_id":"df_chat_01","source_id":"chat","modality":"chat","content":{"value_density":"low"}}]')
      }
      p.data_features = dataFeatures(p)
      const snapshot = p.data_features.slice()
      let added = 0
      try {
        for (const item of list) {
          if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
          upsertDataFeature(p, item)
          added += 1
        }
      } catch (cause) {
        // 批次里只要有一条不合格就整批回滚，避免半截数据被下次 save 落盘
        p.data_features = snapshot
        throw cause
      }
      save()
      return Promise.resolve({ ok: true, added, ...summary(p) })
    },
    presentCall: () => present('批量记录数据形态', 'other'),
  })

  ctx.tools.register({
    name: 'onto_model_set_extraction_plan',
    description: 'Draft the extraction playbook for one data feature: prefilter, segment, chunk, extract, evidence, validate, aggregate, cost.',
    parameters: {
      type: 'object',
      properties: {
        plan_json: {
          type: 'string',
          description: 'JSON 对象字符串，字段：plan_id、feature_id、data_type、priority、prefilter{}、segmentation{}、chunking{}、extraction{}、evidence{}、validation{}、aggregation{}、cost{}、notes。',
        },
      },
      required: ['plan_json'],
    },
    output: OUTPUT,
    execute(args) {
      const p = requirePack()
      const raw = parseJsonObject(str(args, 'plan_json'), 'plan_json')
      const previous = extractionPlans(p).find(pl => pl.plan_id === String(raw.plan_id ?? '').trim())
      const plan = upsertExtractionPlan(p, raw)
      save()
      const reopened = previous !== undefined && plan.status !== 'confirmed'
      return Promise.resolve({
        ok: true,
        plan,
        reopened,
        review_hint: '抽取方案随数据特征走查：onto_model_review({ kind: "data_feature" }) 会连带展示，不用单独发',
        ...summary(p),
      })
    },
    presentCall: args => {
      try {
        const raw = JSON.parse(str(args, 'plan_json'))
        return present('写抽取方案', 'other', raw?.plan_id ? String(raw.plan_id) : undefined)
      } catch {
        return present('写抽取方案', 'other')
      }
    },
  })

  ctx.tools.register({
    name: 'onto_model_set_extraction_plans',
    description: 'Draft extraction playbooks for multiple data features in one batch.',
    parameters: {
      type: 'object',
      properties: {
        plans_json: { type: 'string', description: 'JSON 数组字符串，每个元素字段同 onto_model_set_extraction_plan。' },
      },
      required: ['plans_json'],
    },
    output: OUTPUT,
    execute(args) {
      const p = requirePack()
      let list
      try {
        list = JSON.parse(str(args, 'plans_json'))
        if (!Array.isArray(list)) throw new Error('not an array')
      } catch {
        throw new Error('plans_json 必须是 JSON 数组字符串，如 [{"plan_id":"ep_chat_01","feature_id":"df_chat_01","data_type":"chat"}]')
      }
      p.extraction_plans = extractionPlans(p)
      let added = 0
      for (const item of list) {
        if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
        upsertExtractionPlan(p, item)
        added += 1
      }
      save()
      return Promise.resolve({ ok: true, added, ...summary(p) })
    },
    presentCall: () => present('批量写抽取方案', 'other'),
  })

  ctx.tools.register({
    name: 'onto_model_add_entity',
    description: 'Add an entity (business concept) to the ontology draft, initially unconfirmed.',
    parameters: {
      type: 'object',
      properties: {
        entity_id: { type: 'string', description: '实体 id，如 sc:Order。' },
        label: { type: 'string', description: '中文名称，如"采购订单行"。' },
        definition: { type: 'string', description: '一句话定义，并注明依据哪个问题/哪份数据。' },
        grain: { type: 'string', description: '粒度，如"订单行"。' },
        properties: {
          type: 'string',
          description: 'JSON 数组字符串，每项 {id,label,type,unit?}，如 [{"id":"sc:Order.promisedDate","label":"承诺交期","type":"date"}]。',
        },
        data_feature_ids: {
          type: 'string',
          description: '可选：JSON 数组字符串，这个对象由哪些数据形态支撑，如 ["df_chat_01","df_call_01"]。',
        },
      },
      required: ['entity_id', 'label', 'definition', 'grain'],
    },
    output: OUTPUT,
    execute(args) {
      const p = requirePack()
      const props = str(args, 'properties') ? parseJsonArray(str(args, 'properties'), 'properties') : []
      const entity = {
        id: str(args, 'entity_id'),
        label: str(args, 'label'),
        definition: str(args, 'definition'),
        grain: str(args, 'grain'),
        properties: props,
        ...(str(args, 'data_feature_ids') ? { data_feature_ids: parseJsonArray(str(args, 'data_feature_ids'), 'data_feature_ids') } : {}),
        status: 'proposed',
      }
      const index = p.entities.findIndex(e => e.id === entity.id)
      let reopened = false
      if (index >= 0) {
        reopened = !sameContent(p.entities[index], entity)
        entity.status = reopened ? 'proposed' : (p.entities[index].status ?? 'proposed')
        p.entities[index] = entity
      } else {
        p.entities.push(entity)
      }
      save()
      return Promise.resolve({
        ok: true,
        entity,
        reopened,
        review_hint: '用 onto_model_review({ kind: "entity" }) 一次展示全部对象，不要逐条发',
        ...summary(p),
      })
    },
    presentCall: args => present('添加实体', 'other', str(args, 'entity_id') || undefined),
  })

  ctx.tools.register({
    name: 'onto_model_add_relation',
    description: 'Add a relation between two entities to the ontology draft, initially unconfirmed.',
    parameters: {
      type: 'object',
      properties: {
        relation_id: { type: 'string', description: '关系 id，如 sc:Order.supplier。' },
        label: { type: 'string', description: '中文名称，如"下单供应商"。' },
        source: { type: 'string', description: '主体实体 id，如 sc:Order。' },
        target: { type: 'string', description: '客体实体 id，如 sc:Supplier。' },
        cardinality: {
          type: 'string',
          description: '基数：many-to-one / one-to-many / many-to-many / one-to-one。',
        },
      },
      required: ['relation_id', 'label', 'source', 'target', 'cardinality'],
    },
    output: OUTPUT,
    execute(args) {
      const p = requirePack()
      const relation = {
        id: str(args, 'relation_id'),
        label: str(args, 'label'),
        source: str(args, 'source'),
        target: str(args, 'target'),
        cardinality: str(args, 'cardinality'),
        status: 'proposed',
      }
      const index = p.relations.findIndex(r => r.id === relation.id)
      let reopened = false
      if (index >= 0) {
        reopened = !sameContent(p.relations[index], relation)
        relation.status = reopened ? 'proposed' : (p.relations[index].status ?? 'proposed')
        p.relations[index] = relation
      } else {
        p.relations.push(relation)
      }
      save()
      return Promise.resolve({
        ok: true,
        relation,
        reopened,
        review_hint: '用 onto_model_review({ kind: "relation" }) 一次展示全部关系，不要逐条发',
        ...summary(p),
      })
    },
    presentCall: args => present('添加关系', 'other', str(args, 'relation_id') || undefined),
  })

  ctx.tools.register({
    name: 'onto_model_add_metric',
    description: 'Add a metric (reusable calculation) to the ontology draft, initially unconfirmed.',
    parameters: {
      type: 'object',
      properties: {
        metric_id: { type: 'string', description: '指标 id，如 sc:metric.otifRate。' },
        label: { type: 'string', description: '中文名称。' },
        definition: { type: 'string', description: '口径说明，含分母 / 时间窗等。' },
        formula: { type: 'string', description: '计算公式（文字或表达式）。' },
        dimensions: { type: 'array', items: { type: 'string' }, description: '可切分的维度实体 id 列表，如 ["sc:Supplier"]。' },
      },
      required: ['metric_id', 'label', 'definition', 'formula'],
    },
    output: OUTPUT,
    execute(args) {
      const p = requirePack()
      const metric = {
        id: str(args, 'metric_id'),
        label: str(args, 'label'),
        definition: str(args, 'definition'),
        formula: str(args, 'formula'),
        dimensions: arr(args, 'dimensions'),
        status: 'proposed',
      }
      const index = p.metrics.findIndex(m => m.id === metric.id)
      let reopened = false
      if (index >= 0) {
        reopened = !sameContent(p.metrics[index], metric)
        metric.status = reopened ? 'proposed' : (p.metrics[index].status ?? 'proposed')
        p.metrics[index] = metric
      } else {
        p.metrics.push(metric)
      }
      save()
      return Promise.resolve({
        ok: true,
        metric,
        reopened,
        review_hint: '用 onto_model_review({ kind: "metric" }) 一次展示全部指标，不要逐条发',
        ...summary(p),
      })
    },
    presentCall: args => present('添加指标', 'other', str(args, 'metric_id') || undefined),
  })

  ctx.tools.register({
    name: 'onto_model_confirm',
    description: 'Confirm a whole category at once (omit item_id) right after the user approves its card — that is the normal batch approval: objects, then relations, then metrics, then data features. Pass item_id only to re-confirm a single fixed item. Returns the next category whole-card (or done=true).',
    parameters: {
      type: 'object',
      properties: {
        item_type: {
          type: 'string',
          enum: KIND_ORDER,
          description: '要确认的类别：entity / relation / metric / data_feature；不传 item_id 时整类确认。extraction_plan 只随数据特征确认，单个方案修正后才单独传。',
        },
        item_id: { type: 'string', description: '可选：只确认这一个元素（修正后重确认时用）；不传 = 这一类全部待确认元素一次确认。' },
      },
      required: ['item_type'],
    },
    output: OUTPUT,
    execute(args) {
      const p = requirePack()
      const type = str(args, 'item_type')
      const id = str(args, 'item_id')
      if (!KIND_ORDER.includes(type)) throw new Error(`未知的 item_type "${type}"`)
      if (type === 'extraction_plan' && !id) {
        throw new Error('抽取方案不单独整类确认：它随数据特征（第 4 步）一起确认；只改单个方案时传 item_id')
      }
      const warnings = []
      const stepBefore = nextReviewStep(p)
      const confirmed = []
      if (id) {
        const entry = reviewItems(p).find(e => e.kind === type && e.id === id)
        if (entry === undefined) throw new Error(`找不到 ${KIND_LABELS[type] ?? type} "${id}"`)
        confirmed.push(...confirmItem(p, entry))
      } else {
        for (const entry of groupEntries(p, type)) confirmed.push(...confirmItem(p, entry))
      }
      save()
      if (stepBefore !== null && stepBefore.kind !== type && confirmed.length > 0) {
        warnings.push(`顺序外确认：按四步顺序应先过第 ${stepBefore.index} 步「${stepBefore.label}」`)
      }
      const nextStep = nextReviewStep(p)
      return Promise.resolve({
        ok: true,
        item_type: type,
        kind_label: KIND_LABELS[type],
        confirmed,
        confirmed_count: confirmed.length,
        card: type === 'extraction_plan' ? buildGroupCard(p, 'data_feature') : buildGroupCard(p, type),
        next: nextStep === null ? null : buildGroupCard(p, nextStep.kind),
        done: nextStep === null,
        remaining: reviewSteps(p).reduce((sum, s) => sum + s.pending, 0),
        review_steps: reviewSteps(p),
        ...(warnings.length > 0 ? { warning: warnings.join('；') } : {}),
        ...summary(p),
      })
    },
    presentCall: args => present('整批确认', 'other', KIND_LABELS[str(args, 'item_type')] ?? str(args, 'item_type')),
  })

  ctx.tools.register({
    name: 'onto_model_review',
    description: 'Return the ENTIRE category in one ready-to-send card: all objects, or all relations, or all metrics, or all data features (each with its extraction plans). Four fixed steps; send card.text as ONE message and wait for approval. Do not split a category into several replies, and do not dump all four categories at once.',
    parameters: {
      type: 'object',
      properties: {
        kind: {
          type: 'string',
          enum: REVIEW_STEPS,
          description: '要审核的类别（一次一整类）：entity / relation / metric / data_feature；不填则取下一个还有待确认元素的类别。',
        },
        item_id: {
          type: 'string',
          description: '可选：只看单个元素（修正后复查某一条时用，不属于整类走查）。',
        },
      },
    },
    output: OUTPUT,
    execute(args) {
      if (current === null) {
        return Promise.resolve({ initialized: false, message: '还没有本体：先调用 onto_model_start。' })
      }
      reload()
      const p = current.pack
      const kind = str(args, 'kind')
      const itemId = str(args, 'item_id')
      const steps = reviewSteps(p)
      if (itemId) {
        const entry = reviewItems(p).find(e => e.id === itemId && (kind === '' || e.kind === kind)) ?? null
        if (entry === null) {
          return Promise.resolve({ initialized: true, error: `找不到元素 "${itemId}"`, review_steps: steps, ...summary(p) })
        }
        return Promise.resolve({
          initialized: true,
          scope: 'item',
          card: buildReviewCard(p, entry),
          done: nextReviewStep(p) === null,
          review_steps: steps,
          ...summary(p),
        })
      }
      const step = kind !== '' ? steps.find(s => s.kind === kind) : steps.find(s => s.pending > 0)
      if (step === undefined) {
        return Promise.resolve({
          initialized: true,
          scope: 'step',
          card: null,
          done: true,
          message: '四类（对象 / 关系 / 指标 / 数据特征）已全部确认：可以 onto_model_validate → onto_model_finalize',
          review_steps: steps,
          ...summary(p),
        })
      }
      return Promise.resolve({
        initialized: true,
        scope: 'step',
        card: buildGroupCard(p, step.kind),
        done: nextReviewStep(p) === null,
        step_done: step.pending === 0,
        remaining: steps.reduce((sum, s) => sum + s.pending, 0),
        review_steps: steps,
        ...summary(p),
      })
    },
    presentCall: () => present('分类整批走查', 'read'),
  })

  ctx.tools.register({
    name: 'onto_model_view',
    description: 'Whole-ontology overview for the FINAL summary (after the four-step category walkthrough), or when the user explicitly asks to see everything. Do NOT use it to replace category review; review uses onto_model_review.',
    parameters: {
      type: 'object',
      properties: {
        include_pack: {
          type: 'boolean',
          description: '默认 false。只有要把原始 pack JSON 一并交给下游时才传 true；常规查看不要打开。',
        },
      },
    },
    output: OUTPUT,
    execute(args) {
      if (current === null) {
        return Promise.resolve({ initialized: false, message: '还没有本体：先调用 onto_model_start。' })
      }
      reload()
      const includePack = args?.include_pack === true
      return Promise.resolve({
        initialized: true,
        ...summary(current.pack),
        overview: formatOverview(current.pack),
        ...(includePack ? { pack: current.pack } : {}),
      })
    },
    presentCall: () => present('查看本体全貌', 'read'),
  })

  ctx.tools.register({
    name: 'onto_model_validate',
    description: 'Run structural validation on the ontology draft and return violations.',
    parameters: { type: 'object', properties: {} },
    output: OUTPUT,
    execute() {
      if (current === null) {
        return Promise.resolve({ initialized: false, violations: ['还没有本体：先调用 onto_model_start。'] })
      }
      reload()
      const violations = computeViolations(current.pack)
      const warnings = computeWarnings(current.pack)
      return Promise.resolve({ ok: violations.length === 0, violations, warnings, ...summary(current.pack) })
    },
    presentCall: () => present('校验本体', 'read'),
  })

  ctx.tools.register({
    name: 'onto_model_finalize',
    description: 'Finalize the ontology after validation passes and the user has agreed.',
    parameters: { type: 'object', properties: {} },
    output: OUTPUT,
    execute() {
      if (current === null) {
        return Promise.resolve({ ok: false, message: '还没有本体：先调用 onto_model_start。' })
      }
      reload()
      const violations = computeViolations(current.pack)
      if (violations.length > 0) {
        return Promise.resolve({ ok: false, message: '校验未通过，先修以下问题再定稿：', violations, ...summary(current.pack) })
      }
      const warnings = computeWarnings(current.pack)
      current.pack.finalized = true
      save()
      return Promise.resolve({ ok: true, message: '本体已定稿', warnings, ...summary(current.pack), overview: formatOverview(current.pack) })
    },
    presentCall: () => present('定稿本体', 'other'),
  })
}
