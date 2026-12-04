/**
 * LegionOnto 本体抽取插件（v0.6）
 *
 * 试抽取五步（严格按顺序）：
 *   1. 继承：从建模 pack 直接载入 sources / samples / data_features，不让用户二次上传。
 *   2. 覆盖：按 data_feature 逐类校验（covered / waived / missing），只对 missing 补采。
 *   3. 方法：基于继承 + 补采样本设计按 feature 的抽取方法，missing 未清零不许写。
 *   4. 试抽：对少量样本执行抽取，实例/关系必须带 sample_id + evidence + confidence。
 *   5. 结果卡 + 决策：输出采了什么、抽出什么、覆盖与成本；用户 continue / adjust / stop。
 *
 * 全量：continue 之后按 sources[].location 取数，分批执行并推进断点。
 * 认可固化与增量任务在 continue 之后：approve → build_task。
 *
 * 抽取动作由 agent 执行；插件负责继承、门控、状态与呈现，不解析原始文件。
 *
 * 本文件不 import 任何 @deepseek-ai/dsh-* 包；状态落盘到
 * <工作区>/.legiononto/fill-<域>.json，使定时任务唤醒的新会话仍能续上断点。
 */

import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const name = 'legiononto-fill'
export const inject = ['tools', 'systemPrompt']

/** In-memory extraction session; mirrored to the state file after each mutation. */
let session = null

const GUIDANCE = [
  '# 本体抽取（LegionOnto）',
  '',
  '你在帮助客户把本体接到真实数据上：继承建模阶段已提交的样本，验证抽取方法，',
  '再让用户判断是否值得跑全量数据。每条结果必须带证据与置信度。',
  '',
  '## 试抽取（严格按这个顺序，不要跳步）',
  '',
  '### 第一步：启动并从建模 pack 继承数据集',
  '- onto_fill_start 自动读取共享 pack 的 sources / samples / data_features / extraction_plans；',
  '  数据集直接继承，**不要要求用户重新上传或重新贴样本**。',
  '- 继承样本标记 source=modeling，按 data_feature.sample_refs 映射到每类数据；pack 有变化用 onto_fill_sync_dataset 重新同步（幂等）。',
  '- 每个 source 在建模阶段必须写 location（目录 / 文件 / 接口端点）；缺 location 的旧 pack 试抽可跑、全量不能跑。',
  '',
  '### 第二步：覆盖校验与补采',
  '- 覆盖单位 = data_feature，三态：covered / waived（建模已写 no_sample_reason）/ missing。',
  '- 只有 missing 才补采：onto_fill_add_sample（purpose=supplement），每条带 feature_id / entry_id / locator / 原文；不重传整份数据。',
  '- waived 不额外设门槛，结果卡单列即可；多个 feature 共用样本只在卡上提示代表性风险。',
  '',
  '### 第三步：设计抽取方法（必须在样本之后）',
  '- onto_fill_set_method 写按 feature 的方法（prefilter / segment / chunk / extract / evidence / validate / aggregate）；',
  '  必须 missing 为空，并记录 validated_on（用了哪几条样本）。',
  '- 建模 extraction_plan 是基线，方法要写清改了什么；差异大用 onto_fill_refine_plan 回写。',
  '',
  '### 第四步：执行试抽',
  '- onto_fill_add_instances / onto_fill_add_edges 批量写入；每条实例必须带 sample_id + evidence_span + confidence。',
  '- 冲突用 onto_fill_add_conflict 保留 claims；低置信度标 low，不硬填。',
  '',
  '### 第五步：结果卡 + 用户决策',
  '- onto_fill_trial_result 输出：用了哪些样本、抽出哪些本体数据、覆盖率、全量成本预估、决策项。',
  '- onto_fill_decide：continue 才可跑全量 / 固化；adjust 回方法或补采；stop 收尾。',
  '- continue 之后用 onto_fill_approve 固化方法，再用 onto_fill_build_task 建增量任务。',
  '',
  '## 全量（用户点 continue 之后）',
  '- onto_fill_begin_full 按 sources[].location 生成批次（feature × source），带 batch_id / cursor / dedupe；',
  '  缺 location 就阻断，回建模补，不接受"临时路径"旁路。',
  '- agent 逐批执行，用 onto_fill_advance_cursor 推进断点；全量不重跑已完成批次。',
  '',
  '## 冲突与自动化',
  '- 多源同一实体的值 / 粒度 / 时间 / 身份冲突，用 onto_fill_add_conflict 记录 claims；',
  '- 用 onto_fill_resolve_conflict 裁决（权威源优先 / 时效优先 / 保留多 claim），不静默覆盖。',
  '- 客户反馈哪块识别不准，用 onto_fill_add_feedback 记录，更新方法后重抽。',
  '- 自动化任务默认增量：断点 cursor + 去重 dedupe + 单次上限；全量重跑必须给 full_reason。',
  '',
  '## 多源异构的五层模型',
  '1. 接入：按模态适配（结构化 / 半结构化 / 文档 / 图片 / 邮件 / 聊天），声明 schema、主键、游标与定位器。',
  '2. 规范化：统一成 Document / Page / Block / Table / Record / Span，每个节点带 source_id、locator、content_hash。',
  '3. 语义抽取：mention → concept link → attribute → relation → event，输出 SemanticRecord（含 evidence_span 与 confidence）。',
  '4. 融合：实体解析（blocking → 确定性 → 模糊 → 复核）、冲突处理（值 / 粒度 / 时间 / 身份）、survivorship。',
  '5. 服务：映射、物化、覆盖报告、增量游标。',
  '',
  '## 铁律',
  '- 每条抽取结果必须带 evidence（出处）与 confidence（置信度）；低置信度标"待确认"，不硬填。',
  '- 同一实体跨源必须走实体解析，不能靠名称直接合并。',
  '- 冲突保留 claims，不静默覆盖；grain 不一致时先拆粒度，不要聚合。',
  '- 数据不支持的概念，明说"抽不到"，不要编。',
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

/** Working directory of the calling Agent's Session, falling back to the Host process cwd. */
function workspaceRoot(exec) {
  const fromSession = exec?.agent?.session?.header?.cwd
  if (typeof fromSession === 'string' && fromSession !== '') return fromSession
  const direct = exec?.agent?.session?.cwd
  if (typeof direct === 'string' && direct !== '') return direct
  return process.cwd()
}

function fileSlug(text) {
  return String(text).replace(/[^\w\u4e00-\u9fa5-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'default'
}

/** Durable state file for this fill session: keeps method, cursor and dedupe across restarts. */
const STATE_DIR = '.legiononto'

function stateDir(exec) {
  return join(workspaceRoot(exec), STATE_DIR)
}

function statePath(exec, s = session) {
  if (!s) return null
  return join(stateDir(exec), `fill-${fileSlug(s.domain)}.json`)
}

/** Shared ontology pack written by analysis / modeling / update. */
function packPath(exec, domain) {
  return join(stateDir(exec), `${fileSlug(domain)}.pack.json`)
}

function loadPack(exec, domain) {
  const file = packPath(exec, domain)
  try {
    const pack = JSON.parse(readFileSync(file, 'utf8'))
    return { file, pack: pack !== null && typeof pack === 'object' ? pack : null }
  } catch {
    return { file, pack: null }
  }
}

function persist(exec) {
  const file = statePath(exec)
  if (file === null) return { file: null }
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify(session, null, 2) + '\n')
    return { file }
  } catch (error) {
    return { file: null, error: error?.message ?? String(error) }
  }
}

/** Spreadable persistence outcome for tool results. */
function saved(exec) {
  const outcome = persist(exec)
  return {
    ...(outcome.file ? { state_file: outcome.file } : {}),
    ...(outcome.error ? { state_error: outcome.error } : {}),
  }
}

/**
 * Restore the newest fill state under the workspace. The domain is unknown before loading,
 * so the file is discovered rather than derived; the scheduled instruction names the exact path.
 */
function loadState(exec) {
  const dir = stateDir(exec)
  let names = []
  try {
    names = readdirSync(dir).filter(name => /^fill-.+\.json$/.test(name))
  } catch {
    return null
  }
  if (names.length === 0) return null
  const ranked = names
    .map(name => {
      const full = join(dir, name)
      let mtime = 0
      try { mtime = statSync(full).mtimeMs } catch { /* keep 0 */ }
      return { full, mtime }
    })
    .sort((left, right) => right.mtime - left.mtime)
  for (const candidate of ranked) {
    try {
      const parsed = JSON.parse(readFileSync(candidate.full, 'utf8'))
      if (parsed !== null && typeof parsed === 'object') {
        return { state: parsed, file: candidate.full, candidates: names.length }
      }
    } catch { /* try the next candidate */ }
  }
  return null
}

/** Backfill fields introduced after a state file was written, so old sessions keep working. */
function ensureSession(s) {
  if (s === null || typeof s !== 'object') return s
  for (const key of ['entities', 'samples', 'instances', 'edges', 'feedback', 'sources', 'mappings', 'conflicts', 'data_features', 'extraction_plans', 'plan_overrides']) {
    if (!Array.isArray(s[key])) s[key] = []
  }
  if (!s.method || typeof s.method !== 'object') s.method = { version: 0, description: '' }
  if (!s.method.features || typeof s.method.features !== 'object' || Array.isArray(s.method.features)) s.method.features = {}
  if (!s.sample_policy || typeof s.sample_policy !== 'object') {
    s.sample_policy = { per_feature: 3, total_token_budget: 20000, strategy: 'stratified', seed: 0 }
  }
  if (!s.dataset || typeof s.dataset !== 'object') s.dataset = null
  if (!s.full || typeof s.full !== 'object') s.full = null
  if (!s.trial || typeof s.trial !== 'object') {
    s.trial = { batch_id: null, status: 'idle', coverage: null, result: null, decision: null }
  }
  if (typeof s.approved !== 'boolean') s.approved = false
  if (!s.task) s.task = null
  return s
}

function asArray(value) {
  return Array.isArray(value) ? value : []
}

function samplesOfFeature(s, feature) {
  const refs = asArray(feature?.sample_refs)
  return asArray(s.samples).filter(sm => refs.includes(sm.id) || asArray(sm.feature_ids).includes(feature.feature_id))
}

function tokenEstimateOf(samples) {
  return samples.reduce(
    (sum, sm) => sum + (Number(sm.token_estimate) || Math.ceil(String(sm.content ?? '').length / 4)),
    0,
  )
}

/** Coverage unit = data_feature: covered / waived (modeling waived) / missing (needs supplement). */
function coverageOf(s) {
  const features = asArray(s.data_features)
  const required = features.map(f => f.feature_id)
  const covered = []
  const waived = []
  const missing = []
  const groups = new Map()
  for (const feature of features) {
    const matched = samplesOfFeature(s, feature)
    if (matched.length > 0) {
      covered.push(feature.feature_id)
      const key = matched.map(sm => sm.id).sort().join('|')
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key).push(feature.feature_id)
    } else {
      const source = asArray(s.sources).find(x => x.id === feature.source_id)
      if (source && typeof source.no_sample_reason === 'string' && source.no_sample_reason.trim() !== '') waived.push(feature.feature_id)
      else missing.push(feature.feature_id)
    }
  }
  return {
    unit: 'data_feature',
    required,
    covered,
    waived,
    missing,
    shared_samples: [...groups.values()].filter(ids => ids.length > 1),
    token_used: tokenEstimateOf(asArray(s.samples)),
    token_budget: Number(s.sample_policy?.total_token_budget) || 20000,
  }
}

function hasMethod(s) {
  return (typeof s.method?.description === 'string' && s.method.description.trim() !== '') ||
    Object.keys(s.method?.features ?? {}).length > 0
}

const TERMINAL_TRIAL_STATUS = ['pending_decision', 'continue', 'adjust', 'stop']

/** Recompute coverage and advance the trial status when it is still on an early step. */
function refreshCoverage(s) {
  const coverage = coverageOf(s)
  s.trial.coverage = coverage
  if (coverage.missing.length > 0) {
    if (!TERMINAL_TRIAL_STATUS.includes(s.trial.status)) s.trial.status = 'coverage_gap'
  } else if (!TERMINAL_TRIAL_STATUS.includes(s.trial.status)) {
    s.trial.status = hasMethod(s) ? 'method_ready' : 'coverage_ok'
  }
  return coverage
}

/** Pack sources become fill adapter manifests; location is mandatory upstream, kept here for full runs. */
function adaptersFromPack(pack) {
  return asArray(pack?.sources).map(src => {
    const waiver = typeof src.no_sample_reason === 'string' && src.no_sample_reason.trim() !== ''
    return {
      id: src.id,
      label: src.label ?? src.id,
      modality: src.modality ?? 'unknown',
      object: src.description ?? '',
      ...(typeof src.location === 'string' && src.location.trim() !== '' ? { location: src.location.trim() } : {}),
      authority: waiver ? 'waived' : 'system_of_record',
      ...(waiver ? { no_sample_reason: src.no_sample_reason } : {}),
    }
  })
}

/** The dataset is inherited from the modeling pack, never uploaded again. */
function datasetFromPack(s, pack) {
  const features = asArray(pack?.data_features)
  return {
    origin: 'modeling_pack',
    pack_path: s.pack_path ?? null,
    inherited_at: new Date().toISOString(),
    entries: asArray(pack?.sources).map(src => {
      const location = typeof src.location === 'string' ? src.location.trim() : ''
      return {
        entry_id: `e_${src.id}`,
        source_id: src.id,
        label: src.label ?? src.id,
        modality: src.modality ?? 'unknown',
        location,
        location_missing: location === '',
        feature_ids: features.filter(f => f.source_id === src.id).map(f => f.feature_id),
      }
    }),
    unmapped_samples: [],
  }
}

/** Modeling samples are imported as trial samples; supplements already in the fill state are preserved. */
function inheritPackSamples(s, pack) {
  const refsBySample = new Map()
  for (const feature of asArray(s.data_features)) {
    for (const ref of asArray(feature.sample_refs)) {
      if (!refsBySample.has(ref)) refsBySample.set(ref, [])
      refsBySample.get(ref).push(feature.feature_id)
    }
  }
  const entryOf = sourceId => asArray(s.dataset?.entries).find(e => e.source_id === sourceId)?.entry_id ?? `e_${sourceId}`
  const inherited = asArray(pack?.samples).map(sm => ({
    id: sm.sample_id,
    content: sm.content,
    source_id: sm.source_id,
    ...(sm.modality ? { modality: sm.modality } : {}),
    ...(sm.locator ? { locator: sm.locator } : {}),
    feature_ids: refsBySample.get(sm.sample_id) ?? [],
    entry_id: entryOf(sm.source_id),
    phase: 'trial',
    source: 'modeling',
    ...(sm.truncated ? { truncated: true } : {}),
  }))
  const supplements = asArray(s.samples).filter(sm => sm.source === 'supplement')
  const supplementIds = new Set(supplements.map(sm => sm.id))
  s.samples = [...inherited.filter(sm => !supplementIds.has(sm.id)), ...supplements]
  if (s.dataset) s.dataset.unmapped_samples = inherited.filter(sm => sm.feature_ids.length === 0).map(sm => sm.id)
}

/** Build one supplemental sample; shared by onto_fill_add_sample and onto_fill_pick_samples. */
function buildSupplementSample(s, item) {
  const featureId = String(item.feature_id ?? '').trim()
  const feature = asArray(s.data_features).find(f => f.feature_id === featureId)
  if (!feature) throw new Error(`找不到数据特征 ${featureId}：先让建模阶段用 onto_model_add_data_feature 写入`)
  const entry = asArray(s.dataset?.entries).find(e => e.source_id === feature.source_id)
  const entryId = String(item.entry_id ?? '').trim() || entry?.entry_id
  const modality = String(item.modality ?? '').trim() || feature.modality
  return {
    id: String(item.sample_id ?? '').trim(),
    content: String(item.content ?? ''),
    source_id: String(item.source_id ?? '').trim() || feature.source_id,
    feature_ids: [featureId],
    ...(entryId ? { entry_id: entryId } : {}),
    phase: 'trial',
    source: 'supplement',
    purpose: 'supplement',
    ...(item.reason ? { reason: String(item.reason) } : {}),
    ...(item.source_ref ? { source_ref: String(item.source_ref) } : {}),
    ...(item.plan_id ? { plan_id: String(item.plan_id) } : {}),
    ...(modality ? { modality } : {}),
    ...(item.locator ? { locator: String(item.locator) } : {}),
    ...(item.selection ? { selection: item.selection } : {}),
    ...(item.token_estimate ? { token_estimate: Number(item.token_estimate) } : {}),
  }
}

function requireSession(exec) {
  if (session === null) {
    const restored = loadState(exec)
    if (restored) session = restored.state
  }
  if (session === null) {
    throw new Error('还没有开始抽取：先调用 onto_fill_start')
  }
  return ensureSession(session)
}

function stage(s) {
  if (!s) return 'unstarted'
  if (s.task) return 'tasked'
  if (s.approved) return 'approved'
  if (s.trial?.decision?.value === 'continue') return 'full_ready'
  if (s.trial?.status === 'pending_decision') return 'trial_review'
  if (s.trial?.status === 'adjust') return 'feedback'
  if (s.trial?.status === 'stop') return 'closed'
  if (s.instances.length > 0) return 'review'
  if (s.trial?.status === 'method_ready') return 'method_ready'
  if (s.trial?.status === 'coverage_gap') return 'coverage_gap'
  if (s.dataset) return 'dataset_loaded'
  return 'sample'
}

function nextStep(s) {
  switch (stage(s)) {
    case 'unstarted': return '调用 onto_fill_start 开始试抽取'
    case 'dataset_loaded': return '校验覆盖（data_feature 三态）；有 missing 就 onto_fill_add_sample 补采（purpose=supplement）'
    case 'coverage_gap': return `还缺 ${s.trial?.coverage?.missing?.join('、') || '若干类'} 未覆盖：补采或回建模补样本，不重传整份数据`
    case 'method_ready': return '按 feature 设计抽取方法（onto_fill_set_method），再对试抽样本执行抽取'
    case 'review': return '用 onto_fill_add_instances / add_edges 批量写入，然后 onto_fill_trial_result 出结果卡'
    case 'trial_review': return '把结果卡给用户做判断：onto_fill_decide(continue / adjust / stop)'
    case 'full_ready': return '用户已选继续：用 onto_fill_begin_full 按 location 跑全量，逐批 advance_cursor'
    case 'feedback': return '按客户反馈补采 / 改方法并重抽'
    case 'closed': return '本次试抽已停止；保留结果与原因，不再继续'
    case 'approved': return '抽取方法已固化，用 onto_fill_build_task 构建自动化任务'
    case 'tasked': return s.task?.schedule_id
      ? `自动化任务${s.task.schedule_updated ? '已更新' : '已创建'}（DSH 调度 ${s.task.schedule_id}），到点会唤醒会话执行增量抽取`
      : '自动化任务只在本地记录了计划，尚未注册到 DSH 调度'
  }
}

function summary(s) {
  return {
    domain: s.domain,
    source_type: s.source_type,
    stage: stage(s),
    next: nextStep(s),
    counts: {
      data_features: s.data_features.length,
      extraction_plans: s.extraction_plans.length,
      plan_overrides: s.plan_overrides.length,
      sources: s.sources.length,
      mappings: s.mappings.length,
      samples: s.samples.length,
      samples_inherited: s.samples.filter(sm => sm.source === 'modeling').length,
      samples_supplemented: s.samples.filter(sm => sm.source === 'supplement').length,
      instances: s.instances.length,
      edges: s.edges.length,
      conflicts: s.conflicts.length,
      open_conflicts: s.conflicts.filter(c => c.status !== 'resolved').length,
      feedback: s.feedback.length,
    },
    ...(s.dataset
      ? {
        dataset_summary: {
          origin: s.dataset.origin,
          entries: asArray(s.dataset.entries).length,
          location_missing: asArray(s.dataset.entries).filter(e => e.location_missing).map(e => e.source_id),
          unmapped_samples: asArray(s.dataset.unmapped_samples).length,
        },
      }
      : {}),
    trial: {
      status: s.trial?.status ?? 'idle',
      decision: s.trial?.decision?.value ?? null,
      ...(s.trial?.coverage
        ? {
          coverage: {
            unit: s.trial.coverage.unit,
            required: s.trial.coverage.required.length,
            covered: s.trial.coverage.covered.length,
            waived: s.trial.coverage.waived.length,
            missing: s.trial.coverage.missing.length,
            shared: s.trial.coverage.shared_samples.length,
            token_used: s.trial.coverage.token_used,
            token_budget: s.trial.coverage.token_budget,
          },
        }
        : {}),
    },
    ...(s.pack_path ? { pack_path: s.pack_path } : {}),
    method_status: s.approved ? 'approved' : 'draft',
    approved: s.approved,
    has_task: !!s.task,
    ...(s.task
      ? {
        task: {
          type: s.task.type,
          mode: s.task.mode,
          cursor: s.task.cursor || null,
          dedupe: s.task.dedupe || null,
          schedule_id: s.task.schedule_id ?? null,
          schedule_updated: s.task.schedule_updated ?? null,
          schedule_rrule: s.task.schedule_rrule ?? null,
          scheduled_at: s.task.scheduled_at ?? null,
          state_file: s.task.state_file ?? null,
          last_run_at: s.task.last_run_at,
          last_processed: s.task.last_processed,
        },
      }
      : {}),
  }
}

function clip(text, n = 120) {
  const t = text.replace(/\s+/g, ' ').trim()
  return t.length > n ? t.slice(0, n) + '…' : t
}

/** Fill-stage refinement wins over the modeling draft. */
function effectivePlan(s, plan) {
  return s.plan_overrides.find(x => x.plan_id === plan.plan_id) ?? plan
}

/** Render the complete extraction pipeline: data shape/plan → sources → instances → edges. */
function report(s) {
  const lines = []
  lines.push(`# 数据抽取管线：${s.domain}（试抽取）`)
  lines.push('')
  lines.push(`阶段：${stage(s)}`)
  lines.push('')

  lines.push('## 数据集（继承自建模 pack，非二次上传）')
  if (!s.dataset) {
    lines.push('（尚未同步：调用 onto_fill_start 或 onto_fill_sync_dataset）')
  } else {
    lines.push(`来源：${s.dataset.origin}｜pack：${s.pack_path ?? '未记录'}｜同步于 ${s.dataset.inherited_at ?? '未知'}`)
    for (const entry of asArray(s.dataset.entries)) {
      lines.push(`- ${entry.entry_id}｜${entry.source_id}｜${entry.modality}｜${entry.location || '⚠ 缺 location'}｜${entry.feature_ids.join('、') || '无关联 feature'}`)
    }
    if (asArray(s.dataset.unmapped_samples).length > 0) {
      lines.push(`- ⚠ 未映射到 feature 的样本：${asArray(s.dataset.unmapped_samples).join('、')}（检查建模 sample_refs）`)
    }
  }
  lines.push('')

  lines.push('## 覆盖（单位：data_feature）')
  const coverage = s.trial?.coverage ?? coverageOf(s)
  lines.push(`- required：${coverage.required.length}｜covered：${coverage.covered.length}｜waived：${coverage.waived.length}｜missing：${coverage.missing.length}`)
  if (coverage.missing.length > 0) lines.push(`- ⚠ 未覆盖：${coverage.missing.join('、')}（补采或回建模补样本）`)
  if (coverage.waived.length > 0) lines.push(`- 建模已豁免：${coverage.waived.join('、')}（方法里应写 skip）`)
  if (coverage.shared_samples.length > 0) {
    lines.push(`- ⚠ 多类共用同一组样本：${coverage.shared_samples.map(ids => ids.join(' / ')).join('；')}（仅提示代表性风险）`)
  }
  lines.push(`- token：${coverage.token_used} / ${coverage.token_budget}`)
  lines.push('')

  lines.push('## 试抽决策')
  lines.push(`- 状态：${s.trial?.status ?? 'idle'}｜决策：${s.trial?.decision?.value ?? '（未决定）'}`)
  if (s.trial?.result) {
    lines.push(`- 结果：实例 ${s.trial.result.instances}｜关系 ${s.trial.result.edges}｜低置信 ${s.trial.result.low_confidence}｜证据回指 ${Math.round((s.trial.result.evidence_rate ?? 0) * 100)}%`)
  }
  lines.push('')

  lines.push('## 数据形态与抽取方案（建模输入）')
  if (s.data_features.length === 0) {
    lines.push('（未从共享 pack 读到 data_features；建议先在建模阶段完成数据形态分析）')
  }
  for (const f of s.data_features) {
    lines.push(`- ${f.feature_id}｜${f.source_id}｜${f.modality}｜价值密度：${f.content?.value_density ?? '未填'}｜上下文依赖：${f.shape?.context_dependency ?? '未填'}`)
    const signals = f.content?.signal_types
    if (Array.isArray(signals) && signals.length > 0) lines.push(`    关键信号：${signals.join('、')}`)
    const objects = f.extraction_hints?.candidate_objects
    if (Array.isArray(objects) && objects.length > 0) lines.push(`    候选对象：${objects.join('、')}`)
  }
  if (s.extraction_plans.length === 0) {
    lines.push('（未读到 extraction_plans；可在建模阶段补，或先按来源 manifest 抽）')
  }
  for (const plan of s.extraction_plans) {
    const effective = effectivePlan(s, plan)
    const refined = effective !== plan
    lines.push(`- ${effective.plan_id}｜${effective.data_type}｜优先级：${effective.priority}${refined ? '｜fill 已细化' : '｜建模草案'}`)
    if (Object.keys(effective.prefilter ?? {}).length > 0) lines.push(`    预过滤：${JSON.stringify(effective.prefilter)}`)
    if (Object.keys(effective.chunking ?? {}).length > 0) lines.push(`    切分/窗口：${JSON.stringify(effective.chunking)}`)
    if (Object.keys(effective.extraction ?? {}).length > 0) lines.push(`    抽取：${JSON.stringify(effective.extraction)}`)
    const count = s.instances.filter(i => i.plan_id === effective.plan_id).length
    const low = s.instances.filter(i => i.plan_id === effective.plan_id && i.confidence === 'low').length
    lines.push(`    已抽实例：${count}｜低置信度：${low}`)
  }
  lines.push('')

  lines.push('## ① 多源接入（适配器 manifest）')
  if (s.sources.length === 0) lines.push('（暂无；用 onto_fill_add_source 登记 source_id / modality / object / keys / cursor / locator）')
  for (const src of s.sources) {
    lines.push(`- ${src.id}｜${src.label}｜模态：${src.modality}｜对象：${src.object || '未填'}`)
    if (src.keys && Object.keys(src.keys).length > 0) lines.push(`    键：${JSON.stringify(src.keys)}`)
    if (src.cursor) lines.push(`    游标：${src.cursor}`)
    if (src.locator) lines.push(`    定位器：${src.locator}`)
    if (src.authority) lines.push(`    权威度：${src.authority}`)
    if (src.schema && Object.keys(src.schema).length > 0) lines.push(`    schema：${clip(JSON.stringify(src.schema), 160)}`)
  }
  lines.push('')

  lines.push('## ② 映射契约')
  if (s.mappings.length === 0) lines.push('（暂无；用 onto_fill_add_mapping 写 concept.property → source.field / path / expr）')
  for (const m of s.mappings) {
    lines.push(`- ${m.concept_id}${m.property ? '.' + m.property : ''} ← ${m.source_id}.${m.field}`)
    const bits = []
    if (m.grain) bits.push(`grain=${m.grain}`)
    if (m.join) bits.push(`join=${m.join}`)
    if (m.unit) bits.push(`unit=${m.unit}`)
    if (m.time) bits.push(`time=${m.time}`)
    if (m.filter) bits.push(`filter=${m.filter}`)
    if (bits.length > 0) lines.push(`    ${bits.join('｜')}`)
  }
  lines.push('')

  lines.push('## ③ 原始数据')
  if (s.samples.length === 0) lines.push('（暂无样本）')
  for (const sm of s.samples) {
    const provenance = sm.source === 'modeling' ? '｜建模继承' : sm.source === 'supplement' ? '｜补采' : ''
    const features = asArray(sm.feature_ids).length > 0 ? `｜${asArray(sm.feature_ids).join('、')}` : ''
    lines.push(`- ${sm.id}${provenance}${sm.source_id ? '｜源 ' + sm.source_id : ''}${sm.modality ? '｜' + sm.modality : ''}${features}`)
    if (sm.locator) lines.push(`    定位：${sm.locator}`)
    lines.push(`    ${clip(sm.content)}`)
  }
  lines.push('')

  lines.push('## ④ 抽取对象（实例及其属性）')
  if (s.instances.length === 0) lines.push('（暂无）')
  for (const it of s.instances) {
    const conf = it.confidence ? `｜置信度 ${it.confidence}` : ''
    lines.push(`- [${it.entity_id}] ${it.id}「${it.label}」${it.evidence ? ' ← ' + it.evidence : ''}${conf}`)
    if (it.evidence_span) lines.push(`    证据：${it.evidence_span}`)
    for (const [k, v] of Object.entries(it.properties ?? {})) {
      lines.push(`    · ${k} = ${v}`)
    }
  }
  lines.push('')

  lines.push('## ⑤ 对象关系')
  if (s.edges.length === 0) lines.push('（暂无）')
  for (const e of s.edges) {
    lines.push(`- ${e.from} ──[${e.relation_id}]──▶ ${e.to}${e.evidence ? '（' + e.evidence + '）' : ''}`)
  }
  lines.push('')

  lines.push('## ⑥ 冲突与裁决')
  if (s.conflicts.length === 0) lines.push('（暂无；多源值 / 粒度 / 时间 / 身份冲突用 onto_fill_add_conflict 记录）')
  for (const c of s.conflicts) {
    lines.push(`- [${c.status}] ${c.id}｜${c.entity_id}${c.property ? '.' + c.property : ''}`)
    for (const claim of c.claims ?? []) {
      lines.push(`    · ${claim.source_id ?? '未知源'}：${claim.value}（置信度 ${claim.confidence ?? '未填'}；${claim.evidence ?? '无出处'}）`)
    }
    if (c.resolution) {
      lines.push(`    裁决：${c.resolution.chosen_source_id ?? ''} ${c.resolution.chosen_value ?? ''}｜${c.resolution.rationale ?? ''}`.trimEnd())
    }
  }
  lines.push('')

  lines.push('## ⑦ 数据处理路径')
  lines.push(`${s.sources.length} 个源 / ${s.mappings.length} 条映射 → ${s.samples.length} 份原始数据 → 抽出 ${s.instances.length} 个对象实例 → 建立 ${s.edges.length} 条关系 → ${s.conflicts.length} 条冲突`)
  for (const sm of s.samples) {
    const from = s.instances.filter(i => i.evidence === sm.id).map(i => i.id)
    lines.push(`  ${sm.id} → ${from.length > 0 ? from.join(', ') : '(未抽出对象)'}`)
  }
  for (const e of s.edges) {
    lines.push(`  ${e.from} → ${e.to}`)
  }
  lines.push('')

  lines.push('## 抽取方法（' + (s.approved ? '已固化' : '草稿') + '）')
  lines.push(s.method.description || '（尚未写明）')
  lines.push('')

  lines.push(`## 客户反馈（${s.feedback.length} 条）`)
  if (s.feedback.length === 0) lines.push('（暂无）')
  let n = 0
  for (const f of s.feedback) lines.push(`  ${++n}. ${f.note}`)
  lines.push('')

  lines.push('## 自动化任务')
  if (s.task) {
    if (s.task.schedule_id) {
      lines.push(`- DSH 调度任务：${s.task.schedule_id}`)
      lines.push(`- 调度规则：${s.task.schedule_rrule ? s.task.schedule_rrule.replace(/\n/g, ' ｜ ') : '未记录'}`)
      if (s.task.scheduled_at) lines.push(`- 下次触发：${s.task.scheduled_at}`)
      lines.push('- 位置：侧栏「自动化任务」页可查看 / 暂停 / 删除')
    } else {
      lines.push('- 注意：当前只在本地记录了计划，尚未注册到 DSH 调度（不会自动运行）')
    }
    if (s.task.state_file) lines.push(`- 状态文件：${s.task.state_file}（断点、去重键、抽取方法）`)
    if (s.task.type === 'interface') {
      lines.push(`- 类型：定时调用接口｜频率：${s.task.cadence}｜端点：${s.task.endpoint}`)
    } else {
      lines.push(`- 类型：监听目录｜目录：${s.task.directory}`)
    }
    lines.push(`- 更新方式：${s.task.mode === 'full' ? '全量重跑（高成本，需显式声明）' : '增量更新（只处理新增 / 变更）'}`)
    if (s.task.mode !== 'full') {
      lines.push(`- 断点（cursor）：${s.task.cursor || '未设置（首次运行从最早或最新开始）'}`)
      lines.push(`- 去重键（dedupe）：${s.task.dedupe || '未设置'}`)
      if (s.task.batch_size) lines.push(`- 单次上限：${s.task.batch_size}`)
      if (s.task.last_run_at) lines.push(`- 上次运行：${s.task.last_run_at}（本次处理 ${s.task.last_processed ?? 0} 条）`)
      lines.push('- 跳过规则：')
      if (s.task.type === 'interface') {
        lines.push('  · 只拉 cursor 之后的记录；相同 dedupe 键的跳过')
      } else {
        lines.push('  · 已处理过的文件（路径 + mtime / size / hash 未变）直接跳过')
      }
    }
    lines.push(`- 说明：${s.task.note}`)
    if (s.task.mode !== 'full') {
      lines.push('- Token 说明：每次只抽取增量，成本随"新增数据量"增长，不随"历史总量"增长。')
    } else {
      lines.push(`- Token 说明：全量模式每次重抽全部历史，成本随数据总量线性增长。理由：${s.task.full_reason || '未填写'}`)
    }
  } else {
    lines.push('（尚未构建）')
  }
  return lines.join('\n')
}

/** Compact trial numbers used by the result card and state. */
function summarizeTrial(s, coverage) {
  const instances = asArray(s.instances)
  const byEntity = {}
  for (const it of instances) {
    if (!byEntity[it.entity_id]) byEntity[it.entity_id] = { instances: 0, properties: 0, low: 0, evidence: 0 }
    const row = byEntity[it.entity_id]
    row.instances += 1
    row.properties += Object.keys(it.properties ?? {}).length
    if (it.confidence === 'low') row.low += 1
    if (it.evidence_span) row.evidence += 1
  }
  const evidence = instances.filter(it => it.evidence_span).length
  const samples = asArray(s.samples)
  return {
    samples_inherited: samples.filter(sm => sm.source === 'modeling').length,
    samples_supplemented: samples.filter(sm => sm.source === 'supplement').length,
    instances: instances.length,
    edges: asArray(s.edges).length,
    conflicts: asArray(s.conflicts).length,
    low_confidence: instances.filter(it => it.confidence === 'low').length,
    unconfirmed: instances.filter(it => it.confidence !== 'high').length,
    evidence_rate: instances.length > 0 ? evidence / instances.length : 0,
    by_entity: byEntity,
    coverage: {
      required: coverage.required.length,
      covered: coverage.covered.length,
      waived: coverage.waived.length,
      missing: coverage.missing.length,
    },
  }
}

/** Rough full-run estimate from data_feature.scale when present; null when the pack has no scale. */
function estimateFullRun(s, coverage) {
  let records = 0
  let hasRecords = false
  for (const feature of asArray(s.data_features)) {
    const scale = feature.scale ?? {}
    const value = Number(scale.records ?? scale.total ?? scale.rows ?? scale.count ?? scale.files)
    if (Number.isFinite(value) && value > 0) {
      records += value
      hasRecords = true
    }
  }
  if (!hasRecords) return null
  const samples = asArray(s.samples).length
  const perSample = samples > 0 ? coverage.token_used / samples : 0
  return {
    total_records: records,
    estimated_tokens: Math.ceil(records * perSample),
    batch_size: 500,
    batches: Math.ceil(records / 500),
    basis: '按 data_feature.scale 与试抽 token/样本 外推，仅供参考',
  }
}

/** The decision card the user judges: what was sampled, what was extracted, coverage, cost, next actions. */
function trialCard(s, coverage, result) {
  const lines = []
  const total = coverage.required.length
  const locationMap = asArray(s.dataset?.entries).map(entry => `${entry.source_id} ${entry.location_missing ? '✗' : '✓'}`).join('、')
  lines.push(`【试抽结果 · ${s.domain}】数据集：继承建模 ${asArray(s.sources).length} 个源 / ${total} 类数据`)
  lines.push(`样本：继承 ${result.samples_inherited} 条 + 补采 ${result.samples_supplemented} 条｜token ${coverage.token_used} / ${coverage.token_budget}`)
  lines.push('')
  lines.push('■ 用了哪些样本')
  for (const feature of asArray(s.data_features)) {
    const matched = samplesOfFeature(s, feature)
    if (matched.length === 0) {
      const waived = coverage.waived.includes(feature.feature_id)
      lines.push(`  ${feature.feature_id}｜${feature.modality ?? 'unknown'}｜${waived ? '⚠ 未覆盖（建模已豁免 / 方法 skip）' : '⚠ 未覆盖'}`)
      continue
    }
    const provenance = matched.some(sm => sm.source === 'supplement') ? '建模 + 补采' : '建模'
    const ids = matched.slice(0, 3).map(sm => sm.id).join(' / ')
    const locator = matched[0]?.locator ? `｜${matched[0].locator}` : ''
    lines.push(`  ${feature.feature_id}｜${feature.modality ?? 'unknown'}｜${matched.length} 条（${provenance}）｜${ids}${locator}`)
  }
  lines.push('')
  lines.push('■ 抽出了什么')
  for (const [entityId, row] of Object.entries(result.by_entity)) {
    lines.push(`  ${entityId}　${row.instances} 个实例｜属性 ${row.properties} 项｜低置信 ${row.low}｜带证据 ${row.evidence}/${row.instances}`)
  }
  lines.push(`  关系 ${result.edges} 条｜冲突 ${result.conflicts} 条｜低置信 ${result.low_confidence} 条（待确认）`)
  lines.push('')
  lines.push(`■ 证据回指：${Math.round(result.evidence_rate * 100)}%（${asArray(s.instances).filter(it => it.evidence_span).length}/${result.instances}）`)
  if (coverage.waived.length > 0) {
    lines.push(`■ 覆盖：${coverage.covered.length}/${total} 覆盖，${coverage.waived.length} 类豁免（${coverage.waived.join('、')}）`)
  } else {
    lines.push(`■ 覆盖：${coverage.covered.length}/${total} 全部覆盖`)
  }
  if (coverage.shared_samples.length > 0) lines.push('  ⚠ 多类共用同一组样本：代表性可能不足（仅提示）')
  lines.push('')
  const estimate = estimateFullRun(s, coverage)
  lines.push('■ 跑全量的预估')
  if (estimate) {
    lines.push(`  ${estimate.total_records} 条 → 约 ${estimate.batches} 批 × ${estimate.batch_size} 条 → 约 ${estimate.estimated_tokens} token（外推）`)
  } else {
    lines.push('  （建模数据特征未写 scale，无法估算总量；按取数位置直接分批）')
  }
  lines.push(`  取数位置：${locationMap || '（未登记源）'}`)
  const missingLocation = asArray(s.dataset?.entries).filter(entry => entry.location_missing).map(entry => entry.source_id)
  if (missingLocation.length > 0) lines.push(`  ⚠ 缺 location：${missingLocation.join('、')}（全量将阻断，回建模补）`)
  lines.push('')
  lines.push('■ 判断')
  lines.push('  A. 继续跑全量（onto_fill_decide decision=continue）')
  lines.push('  B. 先调整方法（decision=adjust：补采 / 改 prefilter / 改字段映射）')
  lines.push('  C. 停止（decision=stop）')
  return lines.join('\n')
}

/** Format one instant as a DTSTART local-time stamp in the given IANA zone. */
function formatDtstart(date, timeZone) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    })
      .formatToParts(date)
      .map(part => [part.type, part.value]),
  )
  const hour = parts.hour === '24' ? '00' : parts.hour
  return `${parts.year}${parts.month}${parts.day}T${hour}${parts.minute}${parts.second}`
}

/**
 * Translate a human cadence into an RFC 5545 rule the Host Schedule service accepts.
 * Throws when the cadence is ambiguous so the caller can pass an explicit rrule instead of guessing.
 */
function cadenceToRrule(cadence, timeZone) {
  const text = String(cadence).replace(/\s+/g, '')
  const rule = body => `DTSTART;TZID=${timeZone}:${formatDtstart(new Date(), timeZone)}\nRRULE:${body}`
  let match
  if ((match = /每(\d+)分钟/.exec(text))) return rule(`FREQ=MINUTELY;INTERVAL=${Math.max(1, Number(match[1]))}`)
  if (/每(半|\d+个?半)小时/.test(text) || /半小时/.test(text)) return rule('FREQ=MINUTELY;INTERVAL=30')
  if ((match = /每(\d+)(小时|钟头)/.exec(text))) {
    const hours = Math.max(1, Number(match[1]))
    return hours % 24 === 0 ? rule(`FREQ=DAILY;INTERVAL=${hours / 24}`) : rule(`FREQ=HOURLY;INTERVAL=${hours}`)
  }
  if ((match = /每(\d+)天/.exec(text))) return rule(`FREQ=DAILY;INTERVAL=${Math.max(1, Number(match[1]))}`)
  if ((match = /每(\d+)(周|星期)/.exec(text))) return rule(`FREQ=WEEKLY;INTERVAL=${Math.max(1, Number(match[1]))}`)
  if (/每天|每日|每24小时|一天一次/.test(text)) return rule('FREQ=DAILY')
  if (/每周|每星期/.test(text)) return rule('FREQ=WEEKLY')
  if (/每小时|每钟头/.test(text)) return rule('FREQ=HOURLY')
  if (/每30分钟|半小时/.test(text)) return rule('FREQ=MINUTELY;INTERVAL=30')
  throw new Error(
    `无法把 cadence「${cadence}」解析成调度规则；请改用标准写法（每 30 分钟 / 每 2 小时 / 每天 / 每周），或直接传 rrule（一行 DTSTART + 一行 RRULE）。`,
  )
}

function resolveTiming(args, s) {
  const timeZone = str(args, 'timezone').trim() || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  const explicit = str(args, 'rrule').trim()
  if (explicit) {
    if (!/DTSTART/.test(explicit) || !/RRULE/.test(explicit)) {
      throw new Error('rrule 必须是一行 DTSTART + 一行 RRULE，例如 "DTSTART;TZID=Asia/Shanghai:20261127T090000\\nRRULE:FREQ=DAILY"。')
    }
    return { timing: { kind: 'rrule', rrule: explicit }, rrule: explicit, timeZone }
  }
  const cadence = str(args, 'cadence').trim() || (s.source_type === 'interface' ? '每小时' : '每天')
  const rrule = cadenceToRrule(cadence, timeZone)
  return { timing: { kind: 'rrule', rrule }, rrule, timeZone }
}

/**
 * Build the instruction the Host delivers when the task fires. It must stand alone:
 * a delivered turn may start in a fresh Session whose plugin memory is empty.
 */
function taskPrompt(s, task, stateFile) {
  const batch = task.batch_size ? `单次最多处理 ${task.batch_size} 条 / 份。` : ''
  const entities = s.entities.length > 0
    ? s.entities.map(entity => `${entity.id}（${entity.label ?? entity.id}）`).join('、')
    : '（未登记，按状态文件里的 method 与本体定义）'
  const lines = [
    `[LegionOnto 自动抽取] 业务域：${s.domain}`,
    s.source_type === 'document'
      ? `数据来源：文档目录 ${task.directory}。只处理该目录下新增或变更的文件（按路径 + mtime / size / hash 比对），处理过的跳过。`
      : `数据来源：接口 ${task.endpoint}。只拉取断点之后的新增 / 变更记录（按 event_time、更新时间或自增 id）。`,
    `目标本体实体：${entities}`,
    `已登记源：${s.sources.length > 0 ? s.sources.map(x => `${x.id}（${x.modality}）`).join('、') : '（未登记）'}；映射契约：${s.mappings.length} 条`,
    `数据形态：${s.data_features.length > 0 ? s.data_features.map(f => `${f.feature_id}(${f.modality})`).join('、') : '（未读到）'}；抽取方案：${s.extraction_plans.length > 0 ? s.extraction_plans.map(p => `${p.plan_id}(${p.data_type})`).join('、') : '（未读到）'}`,
    '',
    '执行步骤：',
    `1. 先读取状态文件 ${stateFile}：里面保存了已固化的抽取方法、断点 cursor${task.dedupe ? `、去重键 ${task.dedupe}` : ''} 与上次运行信息；文件不存在时按首次运行处理，并在回复中说明。`,
    '2. 用 onto_fill_view 确认抽取状态、数据形态、抽取方案、适配器 manifest 与映射契约（会话状态为空时，插件会从状态文件自动载入）。',
    `3. 按数据形态对应的抽取方案执行 prefilter / segment / chunk / extract，再按适配器 manifest 与映射契约抽取新增数据的对象实例、属性与关系${task.mode === 'full' ? `（本次为全量重跑，理由：${task.full_reason || '未填写'}）` : '，只处理增量'}；冲突保留 claims，不静默覆盖。${batch}`,
    '4. 处理完成后调用 onto_fill_advance_cursor 推进断点，并把本次处理条数与时间写回状态文件。',
    '5. 在回复里报告：新增 / 变更多少、抽出多少实例与关系、哪些低置信度或待确认。',
    '',
    '约束：禁止重跑全量（除非本条明确标注全量）；相同去重键不得重复抽取；数据不支持的概念明说抽不到，不要编。',
  ]
  return lines.join('\n')
}

function parseEntities(text) {
  if (!text) return []
  try {
    const value = JSON.parse(text)
    if (!Array.isArray(value)) throw new Error('not an array')
    return value
  } catch (cause) {
    throw new Error('entities 必须是 JSON 数组字符串，例如 [{"id":"sc:Order","label":"采购订单行"}]')
  }
}

function parseProps(text) {
  if (!text) return {}
  try {
    const value = JSON.parse(text)
    if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('not an object')
    return value
  } catch (cause) {
    throw new Error('properties 必须是 JSON 对象字符串，例如 {"名称":"华东精密","地区":"华东"}')
  }
}

function parseJsonObject(text, label) {
  if (!text) return {}
  try {
    const value = JSON.parse(text)
    if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('not an object')
    return value
  } catch (cause) {
    throw new Error(`${label} 必须是 JSON 对象字符串，例如 {"primary":"po_id"}`)
  }
}

export function apply(ctx) {
  ctx.systemPrompt.section({
    name: 'tool:legiononto-fill',
    order: 2460,
    text: GUIDANCE,
  })

  ctx.tools.register({
    name: 'onto_fill_start',
    description: 'Start the trial extraction: inherit the dataset (sources / samples / data_features) from the shared ontology pack. No re-upload is needed.',
    parameters: {
      type: 'object',
      properties: {
        domain: { type: 'string', description: '业务域名称，如"采购履约"。' },
        source_type: { type: 'string', enum: ['interface', 'document'], description: '数据来源类型：接口数据流 / 文档数据。' },
        source_desc: { type: 'string', description: '来源描述：接口端点或文档目录。' },
        entities: {
          type: 'string',
          description: '可选：JSON 数组字符串，目标本体实体清单；不填则从共享 pack 读取，如 [{"id":"sc:Order","label":"采购订单行"}]。',
        },
        sample_policy: {
          type: 'string',
          description: '可选：JSON 对象字符串，如 {"per_feature":3,"total_token_budget":20000,"strategy":"stratified"}；默认每类 3 条 / 20k token。',
        },
      },
      required: ['domain', 'source_type', 'source_desc'],
    },
    output: OUTPUT,
    execute(args, exec) {
      const domain = str(args, 'domain')
      const source_type = str(args, 'source_type')
      const source_desc = str(args, 'source_desc')
      if (!domain || !source_desc) throw new Error('domain 和 source_desc 必填')
      if (source_type !== 'interface' && source_type !== 'document') throw new Error('source_type 必须是 interface 或 document')

      const loaded = loadPack(exec, domain)
      const pack = loaded.pack
      const argEntities = str(args, 'entities') ? parseEntities(str(args, 'entities')) : []
      const packEntities = asArray(pack?.entities).map(e => ({ id: e.id, label: e.label, grain: e.grain }))
      const policyArg = str(args, 'sample_policy') ? parseJsonObject(str(args, 'sample_policy'), 'sample_policy') : {}
      const now = new Date()
      session = ensureSession({
        domain,
        source_type,
        source_desc,
        pack_path: loaded.file,
        entities: argEntities.length > 0 ? argEntities : packEntities,
        data_features: asArray(pack?.data_features),
        extraction_plans: asArray(pack?.extraction_plans),
        plan_overrides: [],
        sources: adaptersFromPack(pack),
        mappings: [],
        samples: [],
        dataset: null,
        sample_policy: {
          per_feature: 3,
          total_token_budget: 20000,
          strategy: 'stratified',
          seed: Number(String(now.getTime()).slice(-8)),
          ...policyArg,
        },
        trial: {
          batch_id: `trial_${now.toISOString().replace(/[-:TZ.]/g, '').slice(0, 14)}`,
          status: 'idle',
          coverage: null,
          result: null,
          decision: null,
        },
        method: { version: 0, description: '', features: {} },
        instances: [],
        edges: [],
        conflicts: [],
        feedback: [],
        approved: false,
        task: null,
      })
      if (pack === null) {
        return Promise.resolve({
          ok: true,
          pack_loaded: false,
          warning: '共享 pack 不存在：先完成建模定稿（sources / samples / data_features），再来试抽取。',
          ...summary(session),
          ...saved(exec),
        })
      }
      session.dataset = datasetFromPack(session, pack)
      inheritPackSamples(session, pack)
      refreshCoverage(session)
      return Promise.resolve({
        ok: true,
        pack_loaded: true,
        dataset: session.dataset,
        ...summary(session),
        ...saved(exec),
      })
    },
    presentCall: args => present('开始抽取', 'other', str(args, 'domain') || undefined),
  })

  ctx.tools.register({
    name: 'onto_fill_sync_dataset',
    description: 'Re-sync the dataset from the shared ontology pack (sources / samples / data_features), keeping supplemental samples. Idempotent; never asks the user to re-upload.',
    parameters: { type: 'object', properties: {} },
    output: OUTPUT,
    execute(_args, exec) {
      const s = requireSession(exec)
      const loaded = loadPack(exec, s.domain)
      if (loaded.pack === null) {
        return Promise.resolve({
          ok: false,
          message: `共享 pack 不存在（${loaded.file}）：先完成建模定稿，或检查 domain 是否一致。`,
          ...summary(s),
        })
      }
      const pack = loaded.pack
      s.pack_path = loaded.file
      s.data_features = asArray(pack.data_features)
      s.extraction_plans = asArray(pack.extraction_plans)
      if (s.entities.length === 0) {
        s.entities = asArray(pack.entities).map(e => ({ id: e.id, label: e.label, grain: e.grain }))
      }
      const packSourceIds = new Set(asArray(pack.sources).map(src => src.id))
      const extras = asArray(s.sources).filter(src => !packSourceIds.has(src.id))
      s.sources = [...adaptersFromPack(pack), ...extras]
      s.dataset = datasetFromPack(s, pack)
      inheritPackSamples(s, pack)
      const coverage = refreshCoverage(s)
      return Promise.resolve({ ok: true, dataset: s.dataset, coverage, ...summary(s), ...saved(exec) })
    },
    presentCall: () => present('同步数据集', 'read'),
  })

  ctx.tools.register({
    name: 'onto_fill_add_source',
    description: 'Register one source adapter manifest: modality, object, schema, keys, cursor, locator, and authority. The extractor reads by this manifest instead of guessing fields.',
    parameters: {
      type: 'object',
      properties: {
        source_id: { type: 'string', description: '源 id，如 "erp" / "srm" / "contracts"。' },
        label: { type: 'string', description: '名称，如 "ERP 采购订单"。' },
        modality: { type: 'string', enum: ['structured', 'semi', 'document', 'image', 'email', 'chat'], description: '数据模态。' },
        object: { type: 'string', description: '对象 / 表 / 文档集合，如 "purchase_orders" / "采购合同目录"。' },
        location: { type: 'string', description: '可选：数据位置（目录 / 文件 / 接口端点）；重新登记 pack 源时保留原 location。' },
        schema: { type: 'string', description: '可选：JSON 对象字符串，字段与类型，如 {"po_id":"string","promised_date":"date"}。' },
        keys: { type: 'string', description: '可选：JSON 对象字符串，主键 / 关联键，如 {"primary":"po_id","join":["vendor_id"]}。' },
        cursor: { type: 'string', description: '可选：增量游标字段，如 "updated_at" / "etag" / "mtime"。' },
        locator: { type: 'string', description: '可选：证据定位器，如 "row/jsonpath" / "page/bbox" / "sheet/cell"。' },
        authority: { type: 'string', description: '可选：权威度，如 system_of_record / high / medium / low。' },
        notes: { type: 'string', description: '可选：适配说明、分页、限流、权限、抽取难点。' },
      },
      required: ['source_id', 'label', 'modality'],
    },
    output: OUTPUT,
    execute(args, exec) {
      const s = requireSession(exec)
      const existing = s.sources.find(x => x.id === str(args, 'source_id'))
      const location = str(args, 'location').trim() || existing?.location || ''
      const source = {
        id: str(args, 'source_id'),
        label: str(args, 'label'),
        modality: str(args, 'modality'),
        object: str(args, 'object'),
        schema: parseJsonObject(str(args, 'schema'), 'schema'),
        keys: parseJsonObject(str(args, 'keys'), 'keys'),
        ...(location ? { location } : {}),
        ...(existing?.no_sample_reason ? { no_sample_reason: existing.no_sample_reason } : {}),
        ...(str(args, 'cursor') ? { cursor: str(args, 'cursor') } : {}),
        ...(str(args, 'locator') ? { locator: str(args, 'locator') } : {}),
        ...(str(args, 'authority') ? { authority: str(args, 'authority') } : {}),
        ...(str(args, 'notes') ? { notes: str(args, 'notes') } : {}),
      }
      const index = s.sources.findIndex(x => x.id === source.id)
      if (index >= 0) s.sources[index] = source
      else s.sources.push(source)
      return Promise.resolve({ ok: true, source, ...summary(s), ...saved(exec) })
    },
    presentCall: args => present('登记数据源', 'other', str(args, 'source_id') || undefined),
  })

  ctx.tools.register({
    name: 'onto_fill_add_mapping',
    description: 'Write one mapping contract: concept.property → source.field / path / expr, with grain, join, filter, unit, time, and quality.',
    parameters: {
      type: 'object',
      properties: {
        concept_id: { type: 'string', description: '本体概念 id，如 "sc:Order"。' },
        property: { type: 'string', description: '可选：属性名，如 "promisedDate"；不填表示整个对象。' },
        source_id: { type: 'string', description: '来自哪个源，如 "erp"。' },
        field: { type: 'string', description: '字段 / 路径 / 表达式，如 "PO_HEADERS.promised_delivery_date"。' },
        grain: { type: 'string', description: '粒度，如 "订单行"；必须显式，禁止静默聚合。' },
        join: { type: 'string', description: '可选：关联条件，如 "po_id = PO_LINES.po_id"。' },
        filter: { type: 'string', description: '可选：过滤条件，如 "status <> cancelled"。' },
        unit: { type: 'string', description: '可选：单位，如 CNY / day。' },
        time: { type: 'string', description: '可选：时间语义，如 event_time / ingest_time / valid_from。' },
        quality: { type: 'string', description: '可选：JSON 对象字符串，质量约束，如 {"null_rate_max":0.1}。' },
      },
      required: ['concept_id', 'source_id', 'field'],
    },
    output: OUTPUT,
    execute(args, exec) {
      const s = requireSession(exec)
      const mapping = {
        concept_id: str(args, 'concept_id'),
        ...(str(args, 'property') ? { property: str(args, 'property') } : {}),
        source_id: str(args, 'source_id'),
        field: str(args, 'field'),
        ...(str(args, 'grain') ? { grain: str(args, 'grain') } : {}),
        ...(str(args, 'join') ? { join: str(args, 'join') } : {}),
        ...(str(args, 'filter') ? { filter: str(args, 'filter') } : {}),
        ...(str(args, 'unit') ? { unit: str(args, 'unit') } : {}),
        ...(str(args, 'time') ? { time: str(args, 'time') } : {}),
        ...(str(args, 'quality') ? { quality: parseJsonObject(str(args, 'quality'), 'quality') } : {}),
      }
      const index = s.mappings.findIndex(m => m.concept_id === mapping.concept_id && (m.property ?? '') === (mapping.property ?? '') && m.source_id === mapping.source_id)
      if (index >= 0) s.mappings[index] = mapping
      else s.mappings.push(mapping)
      return Promise.resolve({ ok: true, mapping, ...summary(s), ...saved(exec) })
    },
    presentCall: args => present('写映射契约', 'other', str(args, 'concept_id') || undefined),
  })

  ctx.tools.register({
    name: 'onto_fill_add_sample',
    description: 'Register a supplemental trial sample for a data type still marked missing. Inherited modeling samples need no re-upload.',
    parameters: {
      type: 'object',
      properties: {
        sample_id: { type: 'string', description: '样本标识，如"po_sample_01"。' },
        content: { type: 'string', description: '实际数据内容（接口返回片段 JSON / 文档摘录）。' },
        feature_id: { type: 'string', description: '必填：这条补采样本覆盖哪个 data_feature。' },
        entry_id: { type: 'string', description: '可选：属于数据集哪个条目，如 e_erp。' },
        source_ref: { type: 'string', description: '出处（可选），如某接口 / 某文件。' },
        source_id: { type: 'string', description: '可选：来自哪个已登记源；默认取 feature 的 source_id。' },
        purpose: { type: 'string', enum: ['supplement'], description: '补采目的；继承样本不需要调用本工具。' },
        reason: { type: 'string', description: '为什么补采：缺覆盖 / 分层验证 / 用户要求。' },
        plan_id: { type: 'string', description: '可选：按哪个抽取方案抽的（来自建模阶段或 fill 细化）。' },
        modality: { type: 'string', description: '可选：structured / semi / document / image / email / chat / voice / sms。' },
        locator: { type: 'string', description: '可选：证据定位器，如 page=3&bbox=… / sheet=Sheet1!A2:D10 / jsonPath=$.data[0]。' },
      },
      required: ['sample_id', 'content', 'feature_id'],
    },
    output: OUTPUT,
    execute(args, exec) {
      const s = requireSession(exec)
      const sample = buildSupplementSample(s, {
        sample_id: str(args, 'sample_id'),
        content: str(args, 'content'),
        feature_id: str(args, 'feature_id'),
        entry_id: str(args, 'entry_id'),
        source_id: str(args, 'source_id'),
        reason: str(args, 'reason'),
        source_ref: str(args, 'source_ref'),
        plan_id: str(args, 'plan_id'),
        modality: str(args, 'modality'),
        locator: str(args, 'locator'),
      })
      if (!sample.id) throw new Error('sample_id 必填')
      const index = s.samples.findIndex(x => x.id === sample.id)
      if (index >= 0) s.samples[index] = sample
      else s.samples.push(sample)
      const coverage = refreshCoverage(s)
      return Promise.resolve({ ok: true, sample_id: sample.id, coverage, ...summary(s), ...saved(exec) })
    },
    presentCall: args => present('补采样本', 'other', str(args, 'sample_id') || undefined),
  })

  ctx.tools.register({
    name: 'onto_fill_sample_plan',
    description: 'Read-only: suggest supplemental samples for data features that are still missing coverage.',
    parameters: { type: 'object', properties: {} },
    output: OUTPUT,
    execute(_args, exec) {
      const s = requireSession(exec)
      const coverage = refreshCoverage(s)
      if (coverage.missing.length === 0) {
        return Promise.resolve({ ok: true, need_supplement: false, message: '覆盖已齐（missing 为空），无需补采。', coverage, ...summary(s) })
      }
      const base = Number(s.sample_policy?.per_feature) || 3
      const budget = Number(s.sample_policy?.total_token_budget) || 20000
      const plan = coverage.missing.map(featureId => {
        const feature = asArray(s.data_features).find(f => f.feature_id === featureId)
        const entry = asArray(s.dataset?.entries).find(e => e.source_id === feature?.source_id)
        const lowDensity = String(feature?.content?.value_density ?? '').toLowerCase() === 'low'
        return {
          feature_id: featureId,
          source_id: feature?.source_id ?? null,
          modality: feature?.modality ?? 'unknown',
          entry_id: entry?.entry_id ?? null,
          location: entry?.location || null,
          suggested: lowDensity ? base + 2 : base,
          unit: feature?.modality === 'document' ? 'page' : (feature?.modality === 'chat' ? 'conversation' : 'record'),
          reason: lowDensity ? '低价值密度：多采噪声样本' : '缺覆盖',
        }
      })
      return Promise.resolve({
        ok: true,
        need_supplement: true,
        plan,
        budget: { used: coverage.token_used, remaining: Math.max(0, budget - coverage.token_used), total: budget },
        coverage,
        ...summary(s),
      })
    },
    presentCall: () => present('补采建议', 'read'),
  })

  ctx.tools.register({
    name: 'onto_fill_pick_samples',
    description: 'Register several supplemental samples in one call (only for data features still missing coverage). Never re-uploads the dataset.',
    parameters: {
      type: 'object',
      properties: {
        samples_json: { type: 'string', description: 'JSON 数组字符串，每项 {sample_id, feature_id, content, entry_id?, locator?, reason, source_id?, modality?, token_estimate?}' },
      },
      required: ['samples_json'],
    },
    output: OUTPUT,
    execute(args, exec) {
      const s = requireSession(exec)
      let list
      try {
        list = JSON.parse(str(args, 'samples_json'))
        if (!Array.isArray(list)) throw new Error('not an array')
      } catch {
        throw new Error('samples_json 必须是 JSON 数组字符串，例如 [{"sample_id":"sm_02","feature_id":"df_chat_01","content":"客户：什么时候到货","locator":"chat.jsonl:conv=3","reason":"缺覆盖"}]')
      }
      const prepared = []
      for (const item of list) {
        if (item === null || typeof item !== 'object' || Array.isArray(item)) throw new Error('samples_json 的每一项必须是对象')
        const sample = buildSupplementSample(s, item)
        if (!sample.id) throw new Error('每条样本必须有 sample_id')
        if (sample.content.trim() === '') throw new Error(`样本 ${sample.id} 缺少 content：必须是真实数据原文`)
        prepared.push(sample)
      }
      for (const sample of prepared) {
        const index = s.samples.findIndex(x => x.id === sample.id)
        if (index >= 0) s.samples[index] = sample
        else s.samples.push(sample)
      }
      const added = prepared.map(sample => sample.id)
      const coverage = refreshCoverage(s)
      return Promise.resolve({ ok: true, added: added.length, samples: added, coverage, ...summary(s), ...saved(exec) })
    },
    presentCall: () => present('批量补采样本', 'other'),
  })

  ctx.tools.register({
    name: 'onto_fill_set_method',
    description: 'Design the per-feature extraction method after samples are in place. Requires coverage.missing to be empty; records which samples validated the method.',
    parameters: {
      type: 'object',
      properties: {
        description: { type: 'string', description: '方法总述：字段→概念映射、规则、转换；可只写总述。' },
        method_json: {
          type: 'string',
          description: 'JSON 对象字符串，按 feature 写：{"features":{"df_contract_01":{"prefilter":"…","segment":"…","chunk":{...},"extract":{...},"evidence":"…","validate":"…","aggregate":"…","validated_on":["sm_01"]}},"notes":"…"}',
        },
      },
      required: [],
    },
    output: OUTPUT,
    execute(args, exec) {
      const s = requireSession(exec)
      const coverage = refreshCoverage(s)
      if (asArray(s.samples).length === 0) {
        return Promise.resolve({
          ok: false,
          message: '还没有样本：先继承建模样本（onto_fill_start / sync_dataset）或补采（onto_fill_add_sample）。',
          coverage,
          ...summary(s),
        })
      }
      if (coverage.missing.length > 0) {
        return Promise.resolve({
          ok: false,
          message: `还有 ${coverage.missing.length} 类数据没覆盖（${coverage.missing.join('、')}）：先补采或回建模补样本，再设计方法。`,
          coverage,
          ...summary(s),
        })
      }
      const description = str(args, 'description').trim()
      const raw = str(args, 'method_json').trim()
      if (!description && !raw) {
        return Promise.resolve({ ok: false, message: '至少给 description 或 method_json。', coverage, ...summary(s) })
      }
      const warnings = []
      if (raw) {
        const parsed = parseJsonObject(raw, 'method_json')
        if (parsed.features && typeof parsed.features === 'object' && !Array.isArray(parsed.features)) {
          for (const featureId of Object.keys(parsed.features)) {
            if (!asArray(s.data_features).some(f => f.feature_id === featureId)) warnings.push(`method_json 里的 ${featureId} 不是已登记的数据特征`)
          }
          s.method.features = parsed.features
        }
        if (parsed.notes && typeof parsed.notes === 'string' && !description) s.method.description = parsed.notes
      }
      if (description) s.method.description = description
      if (!s.method.description) s.method.description = `按 feature 的抽取方法（${Object.keys(s.method.features).length} 类）`
      s.method.version += 1
      s.method.updated_at = new Date().toISOString()
      s.trial.status = 'method_ready'
      return Promise.resolve({
        ok: true,
        method_version: s.method.version,
        method: s.method,
        coverage,
        ...(warnings.length > 0 ? { warnings } : {}),
        ...summary(s),
        ...saved(exec),
      })
    },
    presentCall: () => present('设计抽取方法', 'other'),
  })

  ctx.tools.register({
    name: 'onto_fill_refine_plan',
    description: 'Refine an extraction plan drafted in modeling after a trial run: adjust prefilter / segment / chunk / extract / evidence / cost. The refined plan is stored in fill state and used by the task.',
    parameters: {
      type: 'object',
      properties: {
        plan_id: { type: 'string', description: '要细化的抽取方案 id，如 "ep_chat_01"。' },
        plan_json: { type: 'string', description: 'JSON 对象字符串，只写要覆盖的字段，如 {"chunking":{"max_tokens":1500},"extraction":{"targets":["承诺","投诉"]}}。' },
        note: { type: 'string', description: '可选：为什么这样改，或试抽后发现的问题。' },
      },
      required: ['plan_id', 'plan_json'],
    },
    output: OUTPUT,
    execute(args, exec) {
      const s = requireSession(exec)
      const planId = str(args, 'plan_id')
      const base = s.extraction_plans.find(p => p.plan_id === planId)
      if (!base) throw new Error(`找不到抽取方案 ${planId}；先让建模阶段用 onto_model_set_extraction_plan 写入`)
      const patch = parseJsonObject(str(args, 'plan_json'), 'plan_json')
      const refined = {
        ...base,
        ...patch,
        plan_id: planId,
        refined_at: new Date().toISOString(),
        ...(str(args, 'note') ? { refinement_note: str(args, 'note') } : {}),
      }
      const index = s.plan_overrides.findIndex(p => p.plan_id === planId)
      if (index >= 0) s.plan_overrides[index] = refined
      else s.plan_overrides.push(refined)
      return Promise.resolve({ ok: true, plan: refined, ...summary(s), ...saved(exec) })
    },
    presentCall: args => present('细化抽取方案', 'other', str(args, 'plan_id') || undefined),
  })

  ctx.tools.register({
    name: 'onto_fill_add_instance',
    description: 'Record one extracted object instance: which concept, which label, what properties, from which sample.',
    parameters: {
      type: 'object',
      properties: {
        instance_id: { type: 'string', description: '实例 id，如"inst_01"。' },
        entity_id: { type: 'string', description: '映射到的本体概念 id，如 sc:Supplier。' },
        label: { type: 'string', description: '实例名，如"华东精密"。' },
        properties: { type: 'string', description: 'JSON 对象字符串，属性键值，如 {"名称":"华东精密","地区":"华东"}。' },
        evidence: { type: 'string', description: '来自哪个样本，如"po_sample_01"。' },
        source_id: { type: 'string', description: '可选：来自哪个已登记源。' },
        feature_id: { type: 'string', description: '可选：来自哪个数据形态。' },
        plan_id: { type: 'string', description: '可选：按哪个抽取方案抽的。' },
        evidence_span: { type: 'string', description: '可选：原文回指，如"合同第3页第2条" / "ERP.PO_LINES.row=42"。' },
        confidence: { type: 'string', description: '置信度：high / medium / low。' },
      },
      required: ['instance_id', 'entity_id', 'label'],
    },
    output: OUTPUT,
    execute(args, exec) {
      const s = requireSession(exec)
      const coverage = refreshCoverage(s)
      if (coverage.missing.length > 0) {
        return Promise.resolve({ ok: false, message: `还有 ${coverage.missing.length} 类数据未覆盖，先补采再抽取。`, coverage, ...summary(s) })
      }
      if (!hasMethod(s)) {
        return Promise.resolve({ ok: false, message: '还没有设计抽取方法：先 onto_fill_set_method。', coverage, ...summary(s) })
      }
      const instance = {
        id: str(args, 'instance_id'),
        entity_id: str(args, 'entity_id'),
        label: str(args, 'label'),
        properties: str(args, 'properties') ? parseProps(str(args, 'properties')) : {},
        ...(str(args, 'evidence') ? { evidence: str(args, 'evidence') } : {}),
        ...(str(args, 'source_id') ? { source_id: str(args, 'source_id') } : {}),
        ...(str(args, 'feature_id') ? { feature_id: str(args, 'feature_id') } : {}),
        ...(str(args, 'plan_id') ? { plan_id: str(args, 'plan_id') } : {}),
        ...(str(args, 'evidence_span') ? { evidence_span: str(args, 'evidence_span') } : {}),
        ...(str(args, 'confidence') ? { confidence: str(args, 'confidence') } : {}),
      }
      const index = s.instances.findIndex(x => x.id === instance.id)
      if (index >= 0) s.instances[index] = instance
      else s.instances.push(instance)
      return Promise.resolve({ ok: true, instance, ...summary(s), ...saved(exec) })
    },
    presentCall: args => present('记录对象实例', 'other', str(args, 'label') || str(args, 'instance_id') || undefined),
  })

  ctx.tools.register({
    name: 'onto_fill_add_instances',
    description: 'Record several extracted instances in one call. Each instance must carry sample_id, evidence_span and confidence.',
    parameters: {
      type: 'object',
      properties: {
        instances_json: {
          type: 'string',
          description: 'JSON 数组字符串，每项 {instance_id, entity_id, label, properties?, sample_id, evidence_span, confidence, source_id?, feature_id?, plan_id?}',
        },
      },
      required: ['instances_json'],
    },
    output: OUTPUT,
    execute(args, exec) {
      const s = requireSession(exec)
      const coverage = refreshCoverage(s)
      if (coverage.missing.length > 0) {
        return Promise.resolve({ ok: false, message: `还有 ${coverage.missing.length} 类数据未覆盖，先补采再抽取。`, coverage, ...summary(s) })
      }
      if (!hasMethod(s)) {
        return Promise.resolve({ ok: false, message: '还没有设计抽取方法：先 onto_fill_set_method。', coverage, ...summary(s) })
      }
      let list
      try {
        list = JSON.parse(str(args, 'instances_json'))
        if (!Array.isArray(list)) throw new Error('not an array')
      } catch {
        throw new Error('instances_json 必须是 JSON 数组字符串，例如 [{"instance_id":"inst_01","entity_id":"sc:Supplier","label":"华东精密","sample_id":"sm_01","evidence_span":"po_01.csv:row=2","confidence":"high"}]')
      }
      const sampleIds = new Set(asArray(s.samples).map(x => x.id))
      const prepared = []
      for (const item of list) {
        if (item === null || typeof item !== 'object' || Array.isArray(item)) throw new Error('instances_json 的每一项必须是对象')
        const id = String(item.instance_id ?? '').trim()
        const entityId = String(item.entity_id ?? '').trim()
        const label = String(item.label ?? '').trim()
        const sampleId = String(item.sample_id ?? '').trim()
        const evidenceSpan = String(item.evidence_span ?? '').trim()
        const confidence = String(item.confidence ?? '').trim()
        if (!id || !entityId || !label) throw new Error('每个实例必须有 instance_id / entity_id / label')
        if (!sampleIds.has(sampleId)) throw new Error(`实例 ${id} 的 sample_id「${sampleId || '(空)'}」不是已登记样本：先继承建模样本或补采`)
        if (evidenceSpan === '') throw new Error(`实例 ${id} 缺少 evidence_span：必须能回指原文（文件:行 / 页 / 消息 id）`)
        if (!['high', 'medium', 'low'].includes(confidence)) throw new Error(`实例 ${id} 的 confidence 必须是 high / medium / low`)
        const sample = asArray(s.samples).find(x => x.id === sampleId)
        prepared.push({
          id,
          entity_id: entityId,
          label,
          properties: item.properties !== null && typeof item.properties === 'object' && !Array.isArray(item.properties) ? item.properties : {},
          sample_id: sampleId,
          evidence: sampleId,
          evidence_span: evidenceSpan,
          confidence,
          trial: true,
          ...(s.trial?.batch_id ? { batch_id: s.trial.batch_id } : {}),
          ...(item.source_id || sample?.source_id ? { source_id: String(item.source_id || sample.source_id) } : {}),
          ...(item.feature_id || asArray(sample?.feature_ids).length > 0 ? { feature_id: String(item.feature_id || asArray(sample.feature_ids)[0]) } : {}),
          ...(item.plan_id ? { plan_id: String(item.plan_id) } : {}),
        })
      }
      for (const instance of prepared) {
        const index = s.instances.findIndex(x => x.id === instance.id)
        if (index >= 0) s.instances[index] = instance
        else s.instances.push(instance)
      }
      return Promise.resolve({ ok: true, added: prepared.length, instances: prepared.map(item => item.id), ...summary(s), ...saved(exec) })
    },
    presentCall: () => present('批量记录实例', 'other'),
  })

  ctx.tools.register({
    name: 'onto_fill_add_edge',
    description: 'Record one relation between two extracted object instances.',
    parameters: {
      type: 'object',
      properties: {
        relation_id: { type: 'string', description: '关系 id，如 sc:Order.supplier。' },
        from: { type: 'string', description: '起点实例 id。' },
        to: { type: 'string', description: '终点实例 id。' },
        evidence: { type: 'string', description: '来自哪个样本，可选。' },
      },
      required: ['relation_id', 'from', 'to'],
    },
    output: OUTPUT,
    execute(args, exec) {
      const s = requireSession(exec)
      const edge = {
        relation_id: str(args, 'relation_id'),
        from: str(args, 'from'),
        to: str(args, 'to'),
        ...(str(args, 'evidence') ? { evidence: str(args, 'evidence') } : {}),
      }
      s.edges.push(edge)
      return Promise.resolve({ ok: true, edge, ...summary(s), ...saved(exec) })
    },
    presentCall: args => present('记录对象关系', 'other', `${str(args, 'from')}→${str(args, 'to')}`),
  })

  ctx.tools.register({
    name: 'onto_fill_add_edges',
    description: 'Record several object relations in one call. Each edge must carry evidence and reference existing instances.',
    parameters: {
      type: 'object',
      properties: {
        edges_json: {
          type: 'string',
          description: 'JSON 数组字符串，每项 {relation_id, from, to, evidence, sample_id?}',
        },
      },
      required: ['edges_json'],
    },
    output: OUTPUT,
    execute(args, exec) {
      const s = requireSession(exec)
      let list
      try {
        list = JSON.parse(str(args, 'edges_json'))
        if (!Array.isArray(list)) throw new Error('not an array')
      } catch {
        throw new Error('edges_json 必须是 JSON 数组字符串，例如 [{"relation_id":"sc:Order.supplier","from":"inst_01","to":"inst_02","evidence":"sm_01"}]')
      }
      const instanceIds = new Set(asArray(s.instances).map(x => x.id))
      const prepared = []
      for (const item of list) {
        if (item === null || typeof item !== 'object' || Array.isArray(item)) throw new Error('edges_json 的每一项必须是对象')
        const relationId = String(item.relation_id ?? '').trim()
        const from = String(item.from ?? '').trim()
        const to = String(item.to ?? '').trim()
        const evidence = String(item.evidence ?? '').trim()
        if (!relationId || !from || !to) throw new Error('每条关系必须有 relation_id / from / to')
        if (!instanceIds.has(from) || !instanceIds.has(to)) throw new Error(`关系 ${relationId} 的端点 ${from}→${to} 不存在于已抽实例`)
        if (evidence === '') throw new Error(`关系 ${relationId} 缺少 evidence：必须说明来自哪条样本`)
        prepared.push({
          relation_id: relationId,
          from,
          to,
          evidence,
          trial: true,
          ...(s.trial?.batch_id ? { batch_id: s.trial.batch_id } : {}),
          ...(item.sample_id ? { sample_id: String(item.sample_id) } : {}),
        })
      }
      s.edges.push(...prepared)
      return Promise.resolve({ ok: true, added: prepared.length, edges: prepared.map(item => item.relation_id), ...summary(s), ...saved(exec) })
    },
    presentCall: () => present('批量记录关系', 'other'),
  })

  ctx.tools.register({
    name: 'onto_fill_add_conflict',
    description: 'Record a multi-source conflict (value / grain / time / identity) with competing claims; keep all claims instead of silently overwriting.',
    parameters: {
      type: 'object',
      properties: {
        conflict_id: { type: 'string', description: '冲突 id，如 "cf_supplier_name_01"。' },
        entity_id: { type: 'string', description: '涉及的实体 / 实例 id，如 "sc:Supplier:华东精密"。' },
        property: { type: 'string', description: '可选：冲突属性，如 "supplierName" / "contractDate"。' },
        claims: { type: 'string', description: 'JSON 数组字符串，每项 {source_id,value,confidence,evidence}。' },
        note: { type: 'string', description: '可选：冲突类型与说明，如 "值冲突：ERP 与合同名称不一致"。' },
      },
      required: ['conflict_id', 'entity_id', 'claims'],
    },
    output: OUTPUT,
    execute(args, exec) {
      const s = requireSession(exec)
      let claims
      try {
        claims = JSON.parse(str(args, 'claims'))
        if (!Array.isArray(claims)) throw new Error('not an array')
      } catch {
        throw new Error('claims 必须是 JSON 数组字符串，如 [{"source_id":"erp","value":"华东精密","confidence":"high"}]')
      }
      const conflict = {
        id: str(args, 'conflict_id'),
        entity_id: str(args, 'entity_id'),
        ...(str(args, 'property') ? { property: str(args, 'property') } : {}),
        claims: claims.map(c => ({
          source_id: String(c?.source_id ?? ''),
          value: c?.value ?? null,
          ...(c?.confidence ? { confidence: String(c.confidence) } : {}),
          ...(c?.evidence ? { evidence: String(c.evidence) } : {}),
        })),
        status: 'open',
        ...(str(args, 'note') ? { note: str(args, 'note') } : {}),
        created_at: new Date().toISOString(),
      }
      const index = s.conflicts.findIndex(c => c.id === conflict.id)
      if (index >= 0) s.conflicts[index] = conflict
      else s.conflicts.push(conflict)
      return Promise.resolve({ ok: true, conflict, ...summary(s), ...saved(exec) })
    },
    presentCall: args => present('记录冲突', 'other', str(args, 'conflict_id') || undefined),
  })

  ctx.tools.register({
    name: 'onto_fill_resolve_conflict',
    description: 'Resolve one recorded conflict with an explicit decision (source authority / recency / keep multiple claims).',
    parameters: {
      type: 'object',
      properties: {
        conflict_id: { type: 'string', description: '冲突 id。' },
        chosen_source_id: { type: 'string', description: '可选：选中的源 id。' },
        chosen_value: { type: 'string', description: '可选：选中的值。' },
        rationale: { type: 'string', description: '裁决理由，如 "SRM 是供应商主数据权威源"。' },
      },
      required: ['conflict_id'],
    },
    output: OUTPUT,
    execute(args, exec) {
      const s = requireSession(exec)
      const conflict = s.conflicts.find(c => c.id === str(args, 'conflict_id'))
      if (!conflict) throw new Error(`找不到冲突 ${str(args, 'conflict_id')}`)
      conflict.status = 'resolved'
      conflict.resolution = {
        ...(str(args, 'chosen_source_id') ? { chosen_source_id: str(args, 'chosen_source_id') } : {}),
        ...(str(args, 'chosen_value') ? { chosen_value: str(args, 'chosen_value') } : {}),
        rationale: str(args, 'rationale'),
        at: new Date().toISOString(),
      }
      return Promise.resolve({ ok: true, conflict, ...summary(s), ...saved(exec) })
    },
    presentCall: args => present('裁决冲突', 'other', str(args, 'conflict_id') || undefined),
  })

  ctx.tools.register({
    name: 'onto_fill_add_feedback',
    description: 'Record customer feedback describing which part of the extraction needs improvement.',
    parameters: {
      type: 'object',
      properties: {
        note: { type: 'string', description: '客户反馈：哪一块需要增强识别。' },
      },
      required: ['note'],
    },
    output: OUTPUT,
    execute(args, exec) {
      const s = requireSession(exec)
      s.feedback.push({ note: str(args, 'note') })
      return Promise.resolve({ ok: true, feedback_count: s.feedback.length, ...summary(s), ...saved(exec) })
    },
    presentCall: args => present('记录反馈', 'other', str(args, 'note') || undefined),
  })

  ctx.tools.register({
    name: 'onto_fill_view',
    description: 'Show the current fill stage, the full extraction pipeline (raw data → instances → relations), and the state.',
    parameters: { type: 'object', properties: {} },
    output: OUTPUT,
    execute(_args, exec) {
      let restored = null
      if (session === null) {
        restored = loadState(exec)
        if (restored) session = restored.state
      }
      if (session === null) {
        return Promise.resolve({ initialized: false, message: '还没有开始抽取：先调用 onto_fill_start。' })
      }
      ensureSession(session)
      const coverage = refreshCoverage(session)
      return Promise.resolve({
        initialized: true,
        ...summary(session),
        state_file: restored?.file ?? statePath(exec),
        ...(restored && restored.candidates > 1 ? { state_candidates: restored.candidates } : {}),
        coverage,
        ...(session.trial?.result ? { trial_card: trialCard(session, coverage, session.trial.result) } : {}),
        report: report(session),
        session,
      })
    },
    presentCall: () => present('查看抽取管线', 'read'),
  })

  ctx.tools.register({
    name: 'onto_fill_trial_result',
    description: 'Produce the trial result card: sampled data, extracted ontology data, coverage, full-run estimate, and the continue / adjust / stop decision.',
    parameters: { type: 'object', properties: {} },
    output: OUTPUT,
    execute(_args, exec) {
      const s = requireSession(exec)
      const coverage = refreshCoverage(s)
      const problems = []
      if (asArray(s.samples).length === 0) problems.push('没有任何试抽样本：先继承建模样本或补采')
      if (coverage.missing.length > 0) problems.push(`还有 ${coverage.missing.length} 类数据未覆盖：${coverage.missing.join('、')}`)
      if (!hasMethod(s)) problems.push('还没有设计抽取方法（onto_fill_set_method）')
      if (asArray(s.instances).length === 0) problems.push('还没有抽取任何实例（onto_fill_add_instances）')
      if (problems.length > 0) {
        return Promise.resolve({ ok: false, message: '还不能出试抽结果：', problems, coverage, ...summary(s) })
      }
      const result = summarizeTrial(s, coverage)
      s.trial.result = result
      s.trial.status = 'pending_decision'
      s.trial.finished_at = new Date().toISOString()
      return Promise.resolve({
        ok: true,
        card: trialCard(s, coverage, result),
        result,
        coverage,
        ...summary(s),
        ...saved(exec),
      })
    },
    presentCall: () => present('试抽结果', 'read'),
  })

  ctx.tools.register({
    name: 'onto_fill_decide',
    description: 'Record the user decision on the trial result: continue (run full data), adjust (change method / supplement), or stop.',
    parameters: {
      type: 'object',
      properties: {
        decision: { type: 'string', enum: ['continue', 'adjust', 'stop'], description: 'continue = 跑全量；adjust = 先改方法 / 补采；stop = 停止' },
        note: { type: 'string', description: '可选：判断理由或调整项' },
      },
      required: ['decision'],
    },
    output: OUTPUT,
    execute(args, exec) {
      const s = requireSession(exec)
      const value = str(args, 'decision')
      if (!['continue', 'adjust', 'stop'].includes(value)) throw new Error('decision 必须是 continue / adjust / stop')
      if (!s.trial?.result) {
        return Promise.resolve({ ok: false, message: '还没有试抽结果：先调用 onto_fill_trial_result。', ...summary(s) })
      }
      const note = str(args, 'note')
      s.trial.decision = { value, at: new Date().toISOString(), ...(note ? { note } : {}) }
      s.trial.status = value
      if (value === 'adjust' && note) s.feedback.push({ note: `试抽调整：${note}` })
      const next = value === 'continue'
        ? '可以跑全量（onto_fill_begin_full）；跑完或确认后可 onto_fill_approve 固化方法'
        : value === 'adjust'
          ? '按 note 补采 / 改方法后重抽，再出一次结果卡'
          : '本次试抽结束；保留结果与原因'
      return Promise.resolve({ ok: true, decision: s.trial.decision, next, ...summary(s), ...saved(exec) })
    },
    presentCall: args => present('试抽决策', 'other', str(args, 'decision') || undefined),
  })

  ctx.tools.register({
    name: 'onto_fill_begin_full',
    description: 'After the user chooses continue: build full-run batches from the modeling dataset locations. Blocks when a source has no location.',
    parameters: {
      type: 'object',
      properties: {
        batch_size: { type: 'number', description: '每批记录数，默认 500' },
        feature_ids: { type: 'string', description: '可选：JSON 数组字符串，只跑这些 data_feature，如 ["df_po_01"]。' },
      },
    },
    output: OUTPUT,
    execute(args, exec) {
      const s = requireSession(exec)
      if (s.trial?.decision?.value !== 'continue') {
        return Promise.resolve({ ok: false, message: '还没有试抽决策 continue：先让用户判断（onto_fill_decide）。', ...summary(s) })
      }
      const entries = asArray(s.dataset?.entries)
      if (entries.length === 0) {
        return Promise.resolve({ ok: false, message: '没有数据集：先 onto_fill_start 继承建模 pack。', ...summary(s) })
      }
      const missing = entries.filter(entry => entry.location_missing).map(entry => entry.source_id)
      if (missing.length > 0) {
        return Promise.resolve({
          ok: false,
          message: `以下源缺 location：${missing.join('、')}。回建模重新登记源补 location（不是重传数据）。`,
          ...summary(s),
        })
      }
      let filter = null
      if (str(args, 'feature_ids')) {
        try {
          filter = JSON.parse(str(args, 'feature_ids'))
          if (!Array.isArray(filter)) throw new Error('not an array')
        } catch {
          throw new Error('feature_ids 必须是 JSON 数组字符串，如 ["df_po_01"]')
        }
      }
      const coverage = refreshCoverage(s)
      const waived = new Set(coverage.waived)
      const features = asArray(s.data_features).filter(feature =>
        (filter === null || filter.includes(feature.feature_id)) && !waived.has(feature.feature_id))
      if (features.length === 0) {
        return Promise.resolve({
          ok: false,
          message: '没有可跑全量的 data_feature（都可能未覆盖或已豁免），检查覆盖与 feature_ids。',
          coverage,
          ...summary(s),
        })
      }
      const batchSize = Number(args?.batch_size) > 0 ? Number(args.batch_size) : 500
      const batches = []
      let seq = 0
      for (const feature of features) {
        const entry = entries.find(item => item.source_id === feature.source_id)
        if (!entry) continue
        const scale = feature.scale ?? {}
        const records = Number(scale.records ?? scale.total ?? scale.rows ?? scale.count ?? 0)
        const count = Number.isFinite(records) && records > 0 ? Math.ceil(records / batchSize) : 1
        for (let index = 0; index < count; index += 1) {
          seq += 1
          batches.push({
            batch_id: `b_${String(seq).padStart(3, '0')}`,
            feature_id: feature.feature_id,
            source_id: feature.source_id,
            location: entry.location,
            offset: index * batchSize,
            limit: batchSize,
            ...(records > 0 ? { estimated_tokens: Math.ceil(batchSize * 4) } : {}),
            status: 'pending',
          })
        }
      }
      s.full = {
        batches,
        cursor: null,
        started_at: new Date().toISOString(),
        batch_size: batchSize,
      }
      return Promise.resolve({ ok: true, batches: batches.length, full: s.full, ...summary(s), ...saved(exec) })
    },
    presentCall: () => present('开始全量', 'other'),
  })

  ctx.tools.register({
    name: 'onto_fill_approve',
    description: 'Freeze the extraction method. Only after the user chose continue and the trial has no missing coverage.',
    parameters: { type: 'object', properties: {} },
    output: OUTPUT,
    execute(_args, exec) {
      if (session === null) {
        return Promise.resolve({ ok: false, message: '还没有开始抽取：先调用 onto_fill_start。' })
      }
      const s = ensureSession(session)
      const coverage = refreshCoverage(s)
      const problems = []
      if (s.trial?.decision?.value !== 'continue') problems.push('用户还没有选择 continue（onto_fill_decide）')
      if (coverage.missing.length > 0) problems.push(`还有 ${coverage.missing.length} 类数据未覆盖：${coverage.missing.join('、')}`)
      if (!hasMethod(s)) problems.push('还没有设计抽取方法（onto_fill_set_method）')
      if (s.instances.length === 0) problems.push('还没有抽取任何实例')
      if (problems.length > 0) {
        return Promise.resolve({ ok: false, message: '还不能固化抽取方法：', problems, coverage, ...summary(s) })
      }
      s.approved = true
      return Promise.resolve({ ok: true, message: '抽取方法已固化', coverage, ...summary(s), ...saved(exec) })
    },
    presentCall: () => present('认可并固化方法', 'other'),
  })

  ctx.tools.register({
    name: 'onto_fill_build_task',
    description: 'Create a real DSH scheduled task through the Host Schedule service (it then appears on the Automation tasks page): interface = scheduled API pulls after a cursor; document = watch a directory and process only new or changed files. The task carries a self-contained incremental instruction and the fill state file path.',
    parameters: {
      type: 'object',
      properties: {
        cadence: { type: 'string', description: '调用频率，如"每 30 分钟""每 2 小时""每天""每周"；解析不了时请直接传 rrule。' },
        rrule: { type: 'string', description: '可选：直接给 RFC 5545 规则（一行 DTSTART + 一行 RRULE），优先于 cadence。' },
        timezone: { type: 'string', description: '可选：IANA 时区，默认取本机时区。' },
        directory: { type: 'string', description: '文档型：监听目录，如 /data/contracts。' },
        mode: { type: 'string', enum: ['incremental', 'full'], description: '更新方式，默认 incremental（只处理新增 / 变更）。full 会全量重跑，随数据量消耗 Token，必须给 full_reason。' },
        cursor: { type: 'string', description: '初始断点：接口型为上次拉取的时间戳 / 偏移，文档型为已处理文件的记录。' },
        dedupe: { type: 'string', description: '去重键，如订单号、文件路径 + hash；相同键的记录不重复抽取。' },
        batch_size: { type: 'number', description: '单次运行最多处理多少条 / 份，避免一次拉爆。' },
        full_reason: { type: 'string', description: '仅 mode=full 时必填：为什么必须全量重跑。' },
      },
    },
    output: OUTPUT,
    async execute(args, exec) {
      const s = requireSession(exec)
      if (!s.approved) {
        return { ok: false, message: '先通过 onto_fill_approve 固化抽取方法，再构建自动化任务。', ...summary(s) }
      }
      const mode = str(args, 'mode') || 'incremental'
      if (mode !== 'incremental' && mode !== 'full') throw new Error('mode 必须是 incremental 或 full')
      if (mode === 'full' && !str(args, 'full_reason')) {
        return { ok: false, message: '全量重跑会随数据量线性消耗 Token，必须用 full_reason 说明理由；默认请用增量。', ...summary(s) }
      }

      const schedule = ctx.get('schedule')
      if (typeof schedule?.create !== 'function') {
        return {
          ok: false,
          message: '当前运行环境没有挂载 DSH 的 Schedule 服务，无法创建定时任务；请改用 schedule_create 工具，或在「自动化任务」页面手动新建。',
          ...summary(s),
        }
      }
      const sessionId = exec?.agent?.session?.id
      if (typeof sessionId !== 'string' || sessionId === '') {
        return { ok: false, message: '无法确定当前会话，不能把定时任务投递回来。', ...summary(s) }
      }

      let timing
      try {
        timing = resolveTiming(args, s)
      } catch (error) {
        return { ok: false, message: error.message, ...summary(s) }
      }

      const stateFile = statePath(exec)
      const base = {
        mode,
        cursor: str(args, 'cursor'),
        dedupe: str(args, 'dedupe'),
        ...(typeof args?.batch_size === 'number' ? { batch_size: args.batch_size } : {}),
        last_run_at: null,
        last_processed: 0,
        ...(mode === 'full' ? { full_reason: str(args, 'full_reason') } : {}),
      }
      const draft = s.source_type === 'interface'
        ? {
          type: 'interface',
          cadence: str(args, 'cadence') || '每小时',
          endpoint: s.source_desc,
          ...base,
          note: '定时调用接口，只拉断点之后的新增 / 变更记录，按去重键跳过已处理项，抽取后推进断点。',
        }
        : {
          type: 'document',
          directory: str(args, 'directory') || s.source_desc,
          ...base,
          note: '客户在指定目录下更新文档即可；任务只处理新增或变更的文件，已处理过的文件跳过，不重跑全量。',
        }
      const prompt = taskPrompt(s, draft, stateFile)
      const title = `LegionOnto 抽取 · ${s.domain}（${s.source_type === 'document' ? '文档增量' : '接口增量'}）`.slice(0, 120)

      try {
        let entry = null
        let reused = false
        if (s.task?.schedule_id) {
          const current = await schedule.view({ id: s.task.schedule_id }).catch(() => null)
          if (current && typeof current.id === 'string' && current.code === undefined) {
            const edited = await schedule.edit(
              { id: s.task.schedule_id, action: 'update', patch: { title, prompt, timing: timing.timing } },
              sessionId,
            )
            if (edited && typeof edited.id === 'string' && edited.code === undefined) {
              entry = edited
              reused = true
            }
          }
        }
        if (entry === null) {
          entry = await schedule.create({ title, prompt, timing: timing.timing, target: { kind: 'session', sessionId } }, sessionId, exec?.signal)
        }
        s.task = {
          ...draft,
          schedule_id: entry.id,
          schedule_updated: reused,
          schedule_title: entry.title ?? title,
          schedule_rrule: timing.rrule,
          scheduled_at: entry.scheduledAt ?? null,
          state_file: stateFile,
          prompt,
        }
        return { ok: true, task: s.task, ...summary(s), report: report(s), ...saved(exec) }
      } catch (error) {
        return { ok: false, message: `创建定时任务失败：${error?.message ?? error}`, ...summary(s) }
      }
    },
    presentCall: args => present('构建自动化任务', 'other', str(args, 'mode') === 'full' ? '全量' : '增量'),
  })

  ctx.tools.register({
    name: 'onto_fill_advance_cursor',
    description: 'Advance the automation task cursor after a run so the next run resumes instead of re-processing.',
    parameters: {
      type: 'object',
      properties: {
        cursor: { type: 'string', description: '新的断点：接口型为本次处理到的最大时间戳 / 偏移，文档型为已处理文件的记录（路径 + mtime / hash）。' },
        processed: { type: 'number', description: '本次实际处理的条数 / 文件数。' },
        run_at: { type: 'string', description: '运行时间，可选；默认取当前时间。' },
      },
      required: ['cursor'],
    },
    output: OUTPUT,
    execute(args, exec) {
      const s = requireSession(exec)
      const cursor = str(args, 'cursor')
      const processed = typeof args?.processed === 'number' ? args.processed : 0
      const runAt = str(args, 'run_at') || new Date().toISOString()
      if (s.task) {
        if (s.task.mode === 'full') {
          return Promise.resolve({ ok: false, message: '全量模式没有断点语义；增量任务才需要推进 cursor。', ...summary(s) })
        }
        s.task.cursor = cursor
        s.task.last_processed = processed
        s.task.last_run_at = runAt
        return Promise.resolve({ ok: true, task: s.task, ...summary(s), ...saved(exec) })
      }
      // No scheduled task yet: still allow recording progress for a manual full run.
      s.cursor = cursor
      s.last_run_at = runAt
      s.last_processed = processed
      if (s.full) s.full.cursor = cursor
      return Promise.resolve({ ok: true, cursor, processed, ...summary(s), ...saved(exec) })
    },
    presentCall: () => present('推进断点', 'other'),
  })
}
