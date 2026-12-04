/**
 * LegionOnto 本体升级插件（v0.2）
 *
 * 对已定稿本体做增量升级与自进化，而不是重跑建模。
 *
 * 两条路径：
 *   1. 人工增量：新增对象 / 增属性 / 补关系 / 补数据源（暂存 → 影响分析 → 审批提交）。
 *   2. 自进化：缺口发现 → 变更建议 → 影响评估 → 受控演进（快照 + 审批 + 回滚）。
 *
 * 自进化首版只自动到"发现 / 建议 / 评估"，变更仍人审；每次 commit 前写快照，
 * 支持 rollback。删除对象、删除属性、改指标口径仍不在范围内（需单独废弃流程）。
 *
 * 本文件不 import 任何 @deepseek-ai/dsh-* 包；用 Node 内建 fs/path 读写共享 pack。
 */

import fs from 'node:fs'
import path from 'node:path'

export const name = 'legiononto-update'
export const inject = ['tools', 'systemPrompt']

/** In-memory handle: { filePath, pack }. */
let current = null

const GUIDANCE = [
  '# 本体升级（LegionOnto）',
  '',
  '你在帮客户对**已建好**的本体做增量升级与自进化，不是重新建模。',
  '',
  '## 两条路径',
  '',
  '### A. 人工增量（四类操作）',
  '用对应工具把改动写进暂存区（此时还没改本体）：',
  '- onto_update_add_entity：新增一个对象',
  '- onto_update_add_property：给已有对象增一个属性',
  '- onto_update_add_relation：补充对象之间的关系',
  '- onto_update_add_source：补充一个原始数据源',
  '然后 onto_update_impact 看影响面，用户确认后 onto_update_commit 落盘。',
  '',
  '### B. 自进化（四环）',
  '1. **缺口发现**：用 onto_evo_add_signal 录入消费/抽取/数据侧信号，或 onto_evo_scan 扫描 pack 自动发现 CQ 未覆盖、P0 缺数据特征、实体无属性、指标维度缺失等问题。',
  '2. **变更建议**：用 onto_evo_propose 从信号生成候选（add_entity / add_property / add_relation / add_metric / add_mapping / add_source），每条带理由、证据、置信度、预期收益与风险。',
  '3. **影响评估**：用 onto_evo_simulate 做元素 id 引用分析 + 变更分级（additive / behavior-changing / breaking），列出受影响的 CQ / 指标 / 关系 / 数据源。',
  '4. **受控演进**：用 onto_evo_commit 审批提交；每次提交前自动写快照，失败或效果变差用 onto_evo_rollback 回滚。',
  '用 onto_evo_view 查看信号、建议、快照与策略。',
  '',
  '## 铁律',
  '- 自进化首版只自动到"发现 / 建议 / 评估"，变更仍人审；L2 才允许低风险自动应用。',
  '- 影响分析用元素 id 引用图（CQ.involves_ids / metric.dimensions / relation 两端），不用字符串包含。',
  '- 提交前必须做影响分析，并如实告诉用户会影响哪些 CQ / 指标。',
  '- 每次 commit 前写快照；rollback 必须能恢复到上一版。',
  '- 不支持删除对象 / 删除属性 / 改指标口径：遇到这类需求，明确告诉用户需要单独走废弃流程。',
  '- 新增对象要有 grain 和 definition，否则只是加了个空壳。',
  '',
  '## 版本语义',
  '- additive / behavior-changing → minor 递增（0.1.0 → 0.2.0）。',
  '- breaking → major 递增（0.1.0 → 1.0.0）。',
  '- 变更记录写进 changelog，包含时间、版本、改了什么、影响的 CQ / 指标、信号 / 建议、风险等级与快照。',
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

function packPath(exec, domain) {
  return path.join(workspaceRoot(exec), '.legiononto', `${fileSlug(domain)}.pack.json`)
}

function loadJson(filePath) {
  try { return JSON.parse(fs.readFileSync(filePath, 'utf8')) } catch { return null }
}

/**
 * Field-level merge: update owns entities / relations / metrics / sources / staging /
 * changelog / version / evolution. cqs, scope and data_profiles stay with analysis.
 */
function save() {
  if (current === null) return
  fs.mkdirSync(path.dirname(current.filePath), { recursive: true })
  const existing = loadJson(current.filePath)
  const merged = existing ?? { ...current.pack }
  for (const key of ['entities', 'relations', 'metrics', 'sources', 'staging', 'changelog', 'version', 'evolution']) {
    if (current.pack[key] !== undefined) merged[key] = current.pack[key]
  }
  current.pack = merged
  fs.writeFileSync(current.filePath, JSON.stringify(merged, null, 2), 'utf8')
}

function requirePack() {
  if (current === null) throw new Error('还没有加载本体：先调用 onto_update_start')
  // Other plugins (modeling / analysis) write the same pack; always pick up their latest
  // version so the commit gate validates what is actually on disk, not a stale snapshot.
  const disk = loadJson(current.filePath)
  if (disk !== null) {
    ensurePack(disk)
    ensureStaging(disk)
    ensureEvolution(disk)
    current.pack = disk
  }
  return current.pack
}

function cqs(p) {
  return Array.isArray(p.cqs) ? p.cqs : []
}

function ensureStaging(p) {
  if (!p.staging || typeof p.staging !== 'object') {
    p.staging = { entities: [], properties: [], relations: [], sources: [] }
  }
  for (const key of ['entities', 'properties', 'relations', 'sources']) {
    if (!Array.isArray(p.staging[key])) p.staging[key] = []
  }
  return p.staging
}

function stagingCount(p) {
  const s = ensureStaging(p)
  return s.entities.length + s.properties.length + s.relations.length + s.sources.length
}

/** Evolution state is additive; old packs get it on first load. */
function ensureEvolution(p) {
  if (!p.evolution || typeof p.evolution !== 'object') p.evolution = {}
  for (const key of ['signals', 'proposals', 'snapshots']) {
    if (!Array.isArray(p.evolution[key])) p.evolution[key] = []
  }
  if (!p.evolution.policies || typeof p.evolution.policies !== 'object') {
    p.evolution.policies = { auto_apply: 'off', require_regression: true }
  }
  return p.evolution
}

/** finalized is a boolean flag (or {at,by}); legacy packs wrote [] by mistake. */
function isFinalizedValue(v) {
  return v === true || (v !== null && typeof v === 'object' && !Array.isArray(v) && Boolean(v.at || v.by))
}

/** Keep packs written by older plugin versions usable. */
function ensurePack(p) {
  for (const key of ['cqs', 'data_leads', 'data_features', 'extraction_plans', 'entities', 'relations', 'metrics', 'sources', 'changelog']) {
    if (!Array.isArray(p[key])) p[key] = []
  }
  if (!p.scope || typeof p.scope !== 'object') p.scope = { in_scope: [], out_of_scope: [] }
  p.finalized = isFinalizedValue(p.finalized)
  return p
}

function bumpMinor(version) {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(version ?? '0.1.0'))
  if (m === null) return '0.2.0'
  return `${Number(m[1])}.${Number(m[2]) + 1}.0`
}

function bumpMajor(version) {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(version ?? '0.1.0'))
  if (m === null) return '1.0.0'
  return `${Number(m[1]) + 1}.0.0`
}

function bumpVersion(version, risk) {
  return risk === 'breaking' ? bumpMajor(version) : bumpMinor(version)
}

function riskOfChangeType(changeType) {
  switch (changeType) {
    case 'deprecate':
    case 'change_metric':
    case 'change_grain':
      return 'breaking'
    case 'add_relation':
    case 'add_metric':
      return 'behavior-changing'
    default:
      return 'additive'
  }
}

function highestRisk(items) {
  const rank = { additive: 0, 'behavior-changing': 1, breaking: 2 }
  let value = 'additive'
  for (const item of items) {
    const risk = typeof item === 'string' ? item : item?.risk
    if ((rank[risk] ?? 0) > (rank[value] ?? 0)) value = risk
  }
  return value
}

/** Infer the risk of the currently staged changes. */
function stagedRisk(p) {
  const s = ensureStaging(p)
  const risks = []
  if (s.relations.length > 0) risks.push('behavior-changing')
  if (s.entities.length > 0 || s.properties.length > 0 || s.sources.length > 0) risks.push('additive')
  return highestRisk(risks)
}

/** Resolve labels / partial labels / explicit ids to entity ids. */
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

/** Prefer explicit `involves_ids`; fall back to name matching for older CQs. */
function affectedCqs(p, terms) {
  const clean = terms.filter(n => typeof n === 'string' && n.length > 0)
  if (clean.length === 0) return []
  const ids = entityIdsFor(p, clean)
  return cqs(p).filter(c => {
    const cqIds = Array.isArray(c.involves_ids) ? c.involves_ids : []
    if (cqIds.some(id => ids.includes(id))) return true
    const inv = Array.isArray(c.involves) ? c.involves : []
    const hay = [...inv, c.question ?? ''].filter(t => typeof t === 'string' && t.length > 0)
    return clean.some(n => hay.some(t => t.includes(n) || n.includes(t)))
  }).map(c => c.cq_id)
}

function affectedMetrics(p, entityIds) {
  const ids = new Set(entityIds.filter(Boolean))
  if (ids.size === 0) return []
  const labels = new Map((p.entities ?? []).map(e => [e.id, e.label]))
  return (p.metrics ?? []).filter(m => {
    const dims = Array.isArray(m.dimensions) ? m.dimensions : []
    if (dims.some(d => ids.has(d))) return true
    const text = `${m.formula ?? ''} ${m.definition ?? ''} ${m.label ?? ''}`
    return [...ids].some(id => text.includes(id) || (labels.get(id) && text.includes(labels.get(id))))
  }).map(m => m.id)
}

function affectedRelations(p, entityIds) {
  const ids = new Set(entityIds.filter(Boolean))
  if (ids.size === 0) return []
  return (p.relations ?? []).filter(r => ids.has(r.source) || ids.has(r.target)).map(r => r.id)
}

function affectedSources(p, terms) {
  const clean = terms.filter(n => typeof n === 'string' && n.length > 0)
  if (clean.length === 0) return []
  return (p.sources ?? []).filter(s => {
    const label = s.label ?? ''
    return clean.some(n => s.id === n || label === n || (label.length > 0 && (n.includes(label) || label.includes(n))))
  }).map(s => s.id)
}

function affectedDataFeatures(p, terms) {
  const clean = terms.filter(n => typeof n === 'string' && n.length > 0)
  if (clean.length === 0) return []
  return (p.data_features ?? []).filter(f => {
    const label = f.label ?? ''
    return clean.some(n => f.feature_id === n || f.source_id === n || label === n || (label.length > 0 && (n.includes(label) || label.includes(n))))
  }).map(f => f.feature_id)
}

function affectedExtractionPlans(p, terms) {
  const clean = terms.filter(n => typeof n === 'string' && n.length > 0)
  if (clean.length === 0) return []
  return (p.extraction_plans ?? []).filter(plan => {
    const label = plan.label ?? ''
    return clean.some(n => plan.plan_id === n || plan.feature_id === n || plan.data_type === n || label === n)
  }).map(plan => plan.plan_id)
}

function impactOf(p, terms) {
  const entityIds = entityIdsFor(p, terms)
  return {
    entity_ids: entityIds,
    cqs: affectedCqs(p, terms),
    metrics: affectedMetrics(p, entityIds),
    relations: affectedRelations(p, entityIds),
    sources: affectedSources(p, terms),
    data_features: affectedDataFeatures(p, terms),
    extraction_plans: affectedExtractionPlans(p, terms),
  }
}

function summary(p) {
  ensurePack(p)
  const s = ensureStaging(p)
  const evo = ensureEvolution(p)
  return {
    domain: p.domain,
    namespace: p.namespace,
    version: p.version,
    finalized: isFinalizedValue(p.finalized),
    counts: {
      entities: p.entities.length,
      relations: p.relations.length,
      metrics: p.metrics.length,
      sources: p.sources.length,
      data_features: p.data_features.length,
      extraction_plans: p.extraction_plans.length,
      cqs: cqs(p).length,
      signals: evo.signals.length,
      proposals: evo.proposals.length,
      snapshots: evo.snapshots.length,
    },
    staging: {
      entities: s.entities.length,
      properties: s.properties.length,
      relations: s.relations.length,
      sources: s.sources.length,
      total: stagingCount(p),
    },
    evolution: {
      open_signals: evo.signals.filter(x => x.status !== 'closed').length,
      open_proposals: evo.proposals.filter(x => x.status === 'proposed').length,
      policies: evo.policies,
    },
  }
}

/** Render staged changes plus their impact, for review before commit. */
function review(p) {
  const s = ensureStaging(p)
  const lines = []
  lines.push(`# 本体升级审阅：${p.domain}（当前版本 ${p.version}）`)
  lines.push('')
  lines.push(`## 暂存的改动（${stagingCount(p)} 项）`)
  if (stagingCount(p) === 0) lines.push('（暂无）')

  if (s.entities.length > 0) {
    lines.push('')
    lines.push('### 新增对象')
    for (const e of s.entities) {
      lines.push(`- ${e.id}｜${e.label}（粒度：${e.grain}）`)
      lines.push(`  ${e.definition}`)
      for (const pr of e.properties ?? []) lines.push(`  · ${pr.id}（${pr.label}，${pr.type}${pr.unit ? '，单位 ' + pr.unit : ''}）`)
      const impact = impactOf(p, [e.label, e.id])
      lines.push(`  影响 CQ：${impact.cqs.length > 0 ? impact.cqs.join('、') : '无'}｜影响指标：${impact.metrics.length > 0 ? impact.metrics.join('、') : '无'}`)
    }
  }

  if (s.properties.length > 0) {
    lines.push('')
    lines.push('### 新增属性')
    for (const item of s.properties) {
      const pr = item.property ?? {}
      lines.push(`- ${item.entity_id} 增加属性 ${pr.id}（${pr.label}，${pr.type}${pr.unit ? '，单位 ' + pr.unit : ''}）`)
      const entity = (p.entities ?? []).find(e => e.id === item.entity_id)
      const impact = impactOf(p, [entity?.label, item.entity_id].filter(Boolean))
      lines.push(`  影响 CQ：${impact.cqs.length > 0 ? impact.cqs.join('、') : '无'}｜影响指标：${impact.metrics.length > 0 ? impact.metrics.join('、') : '无'}`)
    }
  }

  if (s.relations.length > 0) {
    lines.push('')
    lines.push('### 新增关系')
    for (const r of s.relations) {
      lines.push(`- ${r.id}｜${r.label}：${r.source} → ${r.target}（${r.cardinality}）`)
      const labels = [r.source, r.target].map(id => (p.entities ?? []).find(e => e.id === id)?.label ?? id)
      const impact = impactOf(p, [...labels, r.source, r.target])
      lines.push(`  影响 CQ：${impact.cqs.length > 0 ? impact.cqs.join('、') : '无'}｜影响指标：${impact.metrics.length > 0 ? impact.metrics.join('、') : '无'}`)
    }
  }

  if (s.sources.length > 0) {
    lines.push('')
    lines.push('### 新增数据源')
    for (const src of s.sources) {
      lines.push(`- ${src.id}｜${src.label}`)
      lines.push(`  ${src.description}`)
      lines.push('  影响 CQ：无（数据源本身不改变已有答案，但会让更多问题变得可答）')
    }
  }

  lines.push('')
  if (stagingCount(p) > 0) {
    lines.push('## 提交后会发生什么')
    lines.push(`- 版本：${p.version} → ${bumpVersion(p.version, stagedRisk(p))}`)
    lines.push('- 变更记录：追加一条 changelog，并写入快照')
    lines.push('- 本体条目数相应增加，已定稿状态保持')
  }
  return lines.join('\n')
}

/** Persist a pre-commit snapshot so a bad upgrade can be rolled back. */
function snapshot(p, filePath) {
  const evo = ensureEvolution(p)
  const at = new Date().toISOString()
  const version = p.version ?? '0.0.0'
  const dir = path.join(path.dirname(filePath), 'snapshots')
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, `${fileSlug(p.domain)}-${version}-${Date.now()}.json`)
  fs.writeFileSync(file, JSON.stringify(p, null, 2), 'utf8')
  evo.snapshots.push({ version, at, path: file })
  return file
}

/** Structural validation shared by the commit gate. Mirrors the modeling plugin's gate. */
function validatePack(p) {
  const violations = []
  const sources = Array.isArray(p.sources) ? p.sources : []
  const features = Array.isArray(p.data_features) ? p.data_features : []
  const plans = Array.isArray(p.extraction_plans) ? p.extraction_plans : []
  const entities = Array.isArray(p.entities) ? p.entities : []
  const relations = Array.isArray(p.relations) ? p.relations : []
  const metrics = Array.isArray(p.metrics) ? p.metrics : []

  if (cqs(p).length === 0) violations.push('还没有 CQ（先完成需求分析，onto_cq_*）')
  if (sources.length === 0) {
    violations.push('还没有数据源：先登记 sources，再做数据形态分析')
  } else {
    for (const source of sources) {
      const feature = features.find(f => f.source_id === source.id || f.feature_id === source.data_feature_id)
      if (!feature) violations.push(`数据源 ${source.id} 还没有数据形态分析（data_features）`)
    }
  }
  if (features.length === 0) {
    violations.push('还没有数据形态分析：至少为一个数据源建立 data_features')
  } else {
    for (const feature of features) {
      if (!plans.some(plan => plan.feature_id === feature.feature_id)) {
        violations.push(`数据形态 ${feature.feature_id} 还没有抽取方案（extraction_plans）`)
      }
    }
  }

  const entityIds = new Set()
  for (const e of entities) {
    if (!e.id || !e.label || !e.definition || !e.grain) {
      violations.push(`实体 ${e.id ?? '(缺 id)'} 缺少 id / label / definition / grain`)
    }
    if (e.id && entityIds.has(e.id)) violations.push(`实体 id 重复：${e.id}`)
    if (e.id) entityIds.add(e.id)
  }
  for (const r of relations) {
    if (!r.id || !r.label || !r.source || !r.target || !r.cardinality) {
      violations.push(`关系 ${r.id ?? '(缺 id)'} 缺少 id / label / source / target / cardinality`)
    }
    if (r.source && !entityIds.has(r.source)) violations.push(`关系 ${r.id} 的 source ${r.source} 不存在`)
    if (r.target && !entityIds.has(r.target)) violations.push(`关系 ${r.id} 的 target ${r.target} 不存在`)
  }
  for (const m of metrics) {
    if (!m.id || !m.label || !m.definition || !m.formula) {
      violations.push(`指标 ${m.id ?? '(缺 id)'} 缺少 id / label / definition / formula`)
    }
    for (const d of m.dimensions ?? []) {
      if (typeof d === 'string' && d.length > 0 && !entityIds.has(d)) {
        violations.push(`指标 ${m.id} 的维度 ${d} 不存在于实体集合`)
      }
    }
  }
  return violations
}

/** Clone the pack and apply the staging bucket, without mutating the live pack. */
function projectPack(p) {
  const clone = JSON.parse(JSON.stringify(p))
  ensurePack(clone)
  const s = ensureStaging(clone)
  for (const e of s.entities) {
    e.status = 'confirmed'
    clone.entities.push(e)
  }
  for (const item of s.properties) {
    const entity = clone.entities.find(e => e.id === item.entity_id)
    if (!entity) continue
    entity.properties = Array.isArray(entity.properties) ? entity.properties : []
    entity.properties.push(item.property)
  }
  for (const r of s.relations) {
    r.status = 'confirmed'
    clone.relations.push(r)
  }
  for (const src of s.sources) clone.sources.push(src)
  return clone
}

/**
 * Apply the staging bucket, bump the version by risk, write changelog + snapshot.
 * Returns null when there is nothing staged (or `{ blocked, violations }` when the
 * projected pack fails validation). The caller is responsible for save().
 */
function commitStaged(p, filePath, changeSummary, extra = {}) {
  const s = ensureStaging(p)
  if (stagingCount(p) === 0) return null
  const violations = validatePack(projectPack(p))
  if (violations.length > 0) return { blocked: true, violations }
  const fromVersion = p.version
  const risk = extra.risk ?? 'additive'
  const toVersion = bumpVersion(fromVersion, risk)
  const snapshotFile = snapshot(p, filePath)
  const changes = []

  for (const e of s.entities) {
    e.status = 'confirmed'
    p.entities.push(e)
    changes.push(`新增对象 ${e.id}（${e.label}）`)
  }
  for (const item of s.properties) {
    const entity = (p.entities ?? []).find(e => e.id === item.entity_id)
    if (!entity) continue
    entity.properties = entity.properties ?? []
    entity.properties.push(item.property)
    changes.push(`给 ${item.entity_id} 新增属性 ${item.property.id}（${item.property.label}）`)
  }
  for (const r of s.relations) {
    r.status = 'confirmed'
    p.relations.push(r)
    changes.push(`新增关系 ${r.id}（${r.source} → ${r.target}）`)
  }
  for (const src of s.sources) {
    p.sources.push(src)
    changes.push(`新增数据源 ${src.id}（${src.label}）`)
  }

  const touchedNames = [
    ...s.entities.flatMap(e => [e.label, e.id]),
    ...s.properties.flatMap(x => {
      const entity = (p.entities ?? []).find(e => e.id === x.entity_id)
      return [x.entity_id, entity?.label, x.property?.id, x.property?.label]
    }),
    ...s.relations.flatMap(r => [r.source, r.target, r.label, r.id]),
    ...s.sources.flatMap(src => [src.id, src.label]),
  ].filter(Boolean)
  const impact = impactOf(p, touchedNames)

  p.version = toVersion
  p.changelog = Array.isArray(p.changelog) ? p.changelog : []
  p.changelog.push({
    at: new Date().toISOString(),
    from: fromVersion,
    to: toVersion,
    summary: changeSummary,
    changes,
    impacted_cqs: impact.cqs,
    impacted_metrics: impact.metrics,
    risk,
    snapshot: snapshotFile,
    ...(Array.isArray(extra.signal_ids) && extra.signal_ids.length > 0 ? { signal_ids: extra.signal_ids } : {}),
    ...(Array.isArray(extra.proposal_ids) && extra.proposal_ids.length > 0 ? { proposal_ids: extra.proposal_ids } : {}),
    ...(extra.validation ? { validation: extra.validation } : {}),
  })
  p.staging = { entities: [], properties: [], relations: [], sources: [] }
  return {
    changes,
    fromVersion,
    toVersion,
    risk,
    snapshot: snapshotFile,
    impactedCqs: impact.cqs,
    impactedMetrics: impact.metrics,
    impactedRelations: impact.relations,
  }
}

function parseProps(text) {
  if (!text) return []
  try {
    const value = JSON.parse(text)
    if (!Array.isArray(value)) throw new Error('not an array')
    return value
  } catch {
    throw new Error('properties 必须是 JSON 数组字符串，如 [{"id":"sc:Order.currency","label":"币种","type":"string"}]')
  }
}

function parseJsonArray(text, label) {
  if (!text) return []
  try {
    const value = JSON.parse(text)
    if (!Array.isArray(value)) throw new Error('not an array')
    return value
  } catch {
    throw new Error(`${label} 必须是 JSON 数组字符串，如 ["sig_1","sig_2"]`)
  }
}

export function apply(ctx) {
  ctx.systemPrompt.section({
    name: 'tool:legiononto-update',
    order: 2470,
    text: GUIDANCE,
  })

  ctx.tools.register({
    name: 'onto_update_start',
    description: 'Load an existing ontology pack for incremental upgrade and show its current version.',
    parameters: {
      type: 'object',
      properties: {
        domain: { type: 'string', description: '业务域名称，与建模时一致，如"采购履约"。' },
      },
      required: ['domain'],
    },
    output: OUTPUT,
    execute(args, exec) {
      const domain = str(args, 'domain')
      if (!domain) throw new Error('domain 必填')
      const filePath = packPath(exec, domain)
      const pack = loadJson(filePath)
      if (pack === null) {
        throw new Error(`找不到本体文件：${filePath}；先用本体建模插件完成建模（onto_model_*）`)
      }
      ensurePack(pack)
      ensureStaging(pack)
      ensureEvolution(pack)
      current = { filePath, pack }
      return Promise.resolve({ ok: true, path: filePath, ...summary(pack) })
    },
    presentCall: args => present('加载本体', 'other', str(args, 'domain') || undefined),
  })

  ctx.tools.register({
    name: 'onto_update_add_entity',
    description: 'Stage a new entity (business object) to add to the existing ontology.',
    parameters: {
      type: 'object',
      properties: {
        entity_id: { type: 'string', description: '实体 id，如 sc:Contract。' },
        label: { type: 'string', description: '中文名称，如"采购合同"。' },
        definition: { type: 'string', description: '一句话定义。' },
        grain: { type: 'string', description: '粒度，如"合同"。' },
        properties: { type: 'string', description: 'JSON 数组字符串，可选，每项 {id,label,type,unit?}。' },
      },
      required: ['entity_id', 'label', 'definition', 'grain'],
    },
    output: OUTPUT,
    execute(args) {
      const p = requirePack()
      const s = ensureStaging(p)
      const id = str(args, 'entity_id')
      if ((p.entities ?? []).some(e => e.id === id)) throw new Error(`实体 ${id} 已存在；增属性请用 onto_update_add_property`)
      const entity = {
        id,
        label: str(args, 'label'),
        definition: str(args, 'definition'),
        grain: str(args, 'grain'),
        properties: parseProps(str(args, 'properties')),
        status: 'proposed',
        added_in: p.version,
      }
      const index = s.entities.findIndex(e => e.id === id)
      if (index >= 0) s.entities[index] = entity
      else s.entities.push(entity)
      save()
      return Promise.resolve({ ok: true, staged: entity.id, ...summary(p) })
    },
    presentCall: args => present('暂存新增对象', 'other', str(args, 'entity_id') || undefined),
  })

  ctx.tools.register({
    name: 'onto_update_add_property',
    description: 'Stage a new property on an existing entity.',
    parameters: {
      type: 'object',
      properties: {
        entity_id: { type: 'string', description: '目标实体 id，如 sc:Order。' },
        property_id: { type: 'string', description: '属性 id，如 sc:Order.currency。' },
        label: { type: 'string', description: '中文名称，如"币种"。' },
        type: { type: 'string', description: '类型：string / decimal / integer / boolean / date / datetime / enum / ref。' },
        unit: { type: 'string', description: '单位（金额 / 数量必填），如 CNY。' },
      },
      required: ['entity_id', 'property_id', 'label', 'type'],
    },
    output: OUTPUT,
    execute(args) {
      const p = requirePack()
      const s = ensureStaging(p)
      const entityId = str(args, 'entity_id')
      const entity = (p.entities ?? []).find(e => e.id === entityId)
      if (!entity) throw new Error(`实体 ${entityId} 不存在；新增对象请用 onto_update_add_entity`)
      const property = {
        id: str(args, 'property_id'),
        label: str(args, 'label'),
        type: str(args, 'type'),
        ...(str(args, 'unit') ? { unit: str(args, 'unit') } : {}),
      }
      if ((entity.properties ?? []).some(pr => pr.id === property.id)) {
        throw new Error(`属性 ${property.id} 已存在于 ${entityId}`)
      }
      const index = s.properties.findIndex(x => x.entity_id === entityId && x.property?.id === property.id)
      if (index >= 0) s.properties[index] = { entity_id: entityId, property }
      else s.properties.push({ entity_id: entityId, property })
      save()
      return Promise.resolve({ ok: true, staged: property.id, ...summary(p) })
    },
    presentCall: args => present('暂存新增属性', 'other', str(args, 'property_id') || undefined),
  })

  ctx.tools.register({
    name: 'onto_update_add_relation',
    description: 'Stage a new relation between two existing entities.',
    parameters: {
      type: 'object',
      properties: {
        relation_id: { type: 'string', description: '关系 id，如 sc:Order.contract。' },
        label: { type: 'string', description: '中文名称，如"所属合同"。' },
        source: { type: 'string', description: '主体实体 id，如 sc:Order。' },
        target: { type: 'string', description: '客体实体 id，如 sc:Contract。' },
        cardinality: { type: 'string', description: '基数：many-to-one / one-to-many / many-to-many / one-to-one。' },
      },
      required: ['relation_id', 'label', 'source', 'target', 'cardinality'],
    },
    output: OUTPUT,
    execute(args) {
      const p = requirePack()
      const s = ensureStaging(p)
      const id = str(args, 'relation_id')
      if ((p.relations ?? []).some(r => r.id === id)) throw new Error(`关系 ${id} 已存在`)
      const source = str(args, 'source')
      const target = str(args, 'target')
      const known = new Set([...(p.entities ?? []).map(e => e.id), ...s.entities.map(e => e.id)])
      if (!known.has(source)) throw new Error(`source 实体 ${source} 不存在`)
      if (!known.has(target)) throw new Error(`target 实体 ${target} 不存在`)
      const relation = {
        id,
        label: str(args, 'label'),
        source,
        target,
        cardinality: str(args, 'cardinality'),
        status: 'proposed',
        added_in: p.version,
      }
      const index = s.relations.findIndex(r => r.id === id)
      if (index >= 0) s.relations[index] = relation
      else s.relations.push(relation)
      save()
      return Promise.resolve({ ok: true, staged: relation.id, ...summary(p) })
    },
    presentCall: args => present('暂存新增关系', 'other', str(args, 'relation_id') || undefined),
  })

  ctx.tools.register({
    name: 'onto_update_add_source',
    description: 'Stage a new raw data source for the existing ontology.',
    parameters: {
      type: 'object',
      properties: {
        source_id: { type: 'string', description: '数据源 id，如 srm。' },
        label: { type: 'string', description: '名称，如"SRM 供应商主数据"。' },
        description: { type: 'string', description: '包含哪些表 / 字段 / 样本值 / 口径文档。' },
      },
      required: ['source_id', 'label', 'description'],
    },
    output: OUTPUT,
    execute(args) {
      const p = requirePack()
      const s = ensureStaging(p)
      const id = str(args, 'source_id')
      if ((p.sources ?? []).some(x => x.id === id)) throw new Error(`数据源 ${id} 已存在`)
      const source = { id, label: str(args, 'label'), description: str(args, 'description'), added_in: p.version }
      const index = s.sources.findIndex(x => x.id === id)
      if (index >= 0) s.sources[index] = source
      else s.sources.push(source)
      save()
      return Promise.resolve({ ok: true, staged: source.id, ...summary(p) })
    },
    presentCall: args => present('暂存新增数据源', 'other', str(args, 'source_id') || undefined),
  })

  ctx.tools.register({
    name: 'onto_update_impact',
    description: 'Analyze which existing CQs and metrics the staged changes affect, and show the full review.',
    parameters: { type: 'object', properties: {} },
    output: OUTPUT,
    execute() {
      if (current === null) {
        return Promise.resolve({ initialized: false, message: '还没有加载本体：先调用 onto_update_start。' })
      }
      const p = current.pack
      return Promise.resolve({
        ok: true,
        ...summary(p),
        review: review(p),
        pending: stagingCount(p),
      })
    },
    presentCall: () => present('影响分析', 'read'),
  })

  ctx.tools.register({
    name: 'onto_update_view',
    description: 'Show the staged changes and the current ontology summary.',
    parameters: { type: 'object', properties: {} },
    output: OUTPUT,
    execute() {
      if (current === null) {
        return Promise.resolve({ initialized: false, message: '还没有加载本体：先调用 onto_update_start。' })
      }
      return Promise.resolve({ ok: true, ...summary(current.pack), review: review(current.pack) })
    },
    presentCall: () => present('查看升级', 'read'),
  })

  ctx.tools.register({
    name: 'onto_evo_add_signal',
    description: 'Record one evolution signal from consumption feedback, extraction quality, or data change; it becomes the input of gap → proposal → impact → controlled upgrade.',
    parameters: {
      type: 'object',
      properties: {
        signal_id: { type: 'string', description: '信号 id，如 "sig_01"。' },
        type: { type: 'string', enum: ['cq_gap', 'answer_failure', 'low_confidence', 'coverage_gap', 'schema_drift', 'new_source', 'model_gap'], description: '信号类型。' },
        target: { type: 'string', description: '目标：CQ / 实体 / 指标 / 数据源 / 数据形态 / 抽取方案 id。' },
        evidence: { type: 'string', description: '证据：来自哪次问答 / 哪个样本 / 哪个字段变化。' },
        severity: { type: 'string', enum: ['high', 'medium', 'low'], description: '严重度，默认 medium。' },
        frequency: { type: 'number', description: '出现频次，默认 1。' },
        note: { type: 'string', description: '可选说明。' },
      },
      required: ['signal_id', 'type', 'target'],
    },
    output: OUTPUT,
    execute(args) {
      const p = requirePack()
      const evo = ensureEvolution(p)
      const allowed = ['cq_gap', 'answer_failure', 'low_confidence', 'coverage_gap', 'schema_drift', 'new_source', 'model_gap']
      const type = str(args, 'type')
      if (!allowed.includes(type)) throw new Error(`type 必须是 ${allowed.join(' / ')}`)
      const signal = {
        id: str(args, 'signal_id'),
        type,
        target: str(args, 'target'),
        severity: ['high', 'medium', 'low'].includes(str(args, 'severity')) ? str(args, 'severity') : 'medium',
        frequency: typeof args?.frequency === 'number' ? args.frequency : 1,
        ...(str(args, 'evidence') ? { evidence: str(args, 'evidence') } : {}),
        ...(str(args, 'note') ? { note: str(args, 'note') } : {}),
        status: 'open',
        detected_at: new Date().toISOString(),
      }
      if (!signal.id) throw new Error('signal_id 必填')
      const index = evo.signals.findIndex(s => s.id === signal.id)
      if (index >= 0) evo.signals[index] = signal
      else evo.signals.push(signal)
      save()
      return Promise.resolve({ ok: true, signal, ...summary(p) })
    },
    presentCall: args => present('记录进化信号', 'other', str(args, 'signal_id') || undefined),
  })

  ctx.tools.register({
    name: 'onto_evo_scan',
    description: 'Scan the pack for evolution gaps: CQ not covered by any entity, entity without properties, metric dimension missing, source without description or data feature, data feature without extraction plan.',
    parameters: { type: 'object', properties: {} },
    output: OUTPUT,
    execute() {
      const p = requirePack()
      const evo = ensureEvolution(p)
      const added = []
      const add = (type, target, evidence, severity = 'medium') => {
        if (!target) return
        if (evo.signals.some(s => s.type === type && s.target === target && s.status !== 'closed')) return
        const signal = {
          id: `sig_${type}_${evo.signals.length + 1}`,
          type,
          target,
          evidence,
          severity,
          frequency: 1,
          status: 'open',
          detected_at: new Date().toISOString(),
        }
        evo.signals.push(signal)
        added.push(signal)
      }

      for (const cq of cqs(p)) {
        const terms = [...(Array.isArray(cq.involves_ids) ? cq.involves_ids : []), ...(Array.isArray(cq.involves) ? cq.involves : [])]
        const ids = entityIdsFor(p, terms)
        if (ids.length === 0) add('cq_gap', cq.cq_id, `CQ 的涉及对象没有落到任何实体：${terms.join('、') || '未填写'}`)
      }

      const entityIds = new Set((p.entities ?? []).map(e => e.id))
      for (const entity of p.entities ?? []) {
        if ((entity.properties ?? []).length === 0) add('model_gap', entity.id, '实体没有属性')
      }
      for (const metric of p.metrics ?? []) {
        for (const dimension of metric.dimensions ?? []) {
          if (!entityIds.has(dimension)) add('model_gap', metric.id, `指标维度 ${dimension} 不存在`)
        }
      }
      for (const source of p.sources ?? []) {
        if (!source.description) add('coverage_gap', source.id, '数据源没有描述 / 字段清单')
        if (!(p.data_features ?? []).some(f => f.source_id === source.id || f.feature_id === source.data_feature_id)) {
          add('model_gap', source.id, '数据源没有数据形态分析（data_features）')
        }
      }
      for (const feature of p.data_features ?? []) {
        if (!(p.extraction_plans ?? []).some(plan => plan.feature_id === feature.feature_id)) {
          add('model_gap', feature.feature_id, '数据形态没有抽取方案（extraction_plans）')
        }
      }

      save()
      return Promise.resolve({ ok: true, added, ...summary(p) })
    },
    presentCall: () => present('扫描进化缺口', 'read'),
  })

  ctx.tools.register({
    name: 'onto_evo_propose',
    description: 'Turn evolution signals into reviewable change proposals (add entity / property / relation / metric / mapping / source), each with rationale, confidence, expected gain and risk.',
    parameters: {
      type: 'object',
      properties: {
        signal_ids: { type: 'string', description: '可选：JSON 数组字符串，指定要处理的信号；不填则处理所有未关闭信号。' },
        proposals_json: { type: 'string', description: '可选：JSON 数组字符串，agent 细化后的建议；不填则按信号生成模板建议。' },
      },
    },
    output: OUTPUT,
    execute(args) {
      const p = requirePack()
      const evo = ensureEvolution(p)
      const requested = str(args, 'signal_ids') ? parseJsonArray(str(args, 'signal_ids'), 'signal_ids').map(String) : []
      const signals = evo.signals.filter(s => s.status !== 'closed' && (requested.length === 0 || requested.includes(s.id)))
      const proposals = []

      if (str(args, 'proposals_json')) {
        let list
        try {
          list = JSON.parse(str(args, 'proposals_json'))
          if (!Array.isArray(list)) throw new Error('not an array')
        } catch {
          throw new Error('proposals_json 必须是 JSON 数组字符串，如 [{"id":"p1","signal_ids":["sig_1"],"change_type":"add_entity","payload":{}}]')
        }
        for (const item of list) {
          if (item === null || typeof item !== 'object') continue
          const changeType = String(item.change_type ?? 'add_entity')
          proposals.push({
            id: String(item.id ?? `evo_${evo.proposals.length + 1}`),
            signal_ids: Array.isArray(item.signal_ids) ? item.signal_ids.map(String) : [],
            change_type: changeType,
            payload: item.payload && typeof item.payload === 'object' ? item.payload : {},
            rationale: String(item.rationale ?? ''),
            confidence: typeof item.confidence === 'number' ? item.confidence : 0.4,
            expected_gain: item.expected_gain ?? '待评估',
            risk: item.risk ?? riskOfChangeType(changeType),
            status: 'proposed',
            created_at: new Date().toISOString(),
          })
        }
      } else {
        const map = {
          cq_gap: 'add_entity',
          coverage_gap: 'add_source',
          model_gap: 'add_property',
          schema_drift: 'add_mapping',
          low_confidence: 'add_property',
          answer_failure: 'add_metric',
          new_source: 'add_source',
        }
        for (const signal of signals) {
          const changeType = map[signal.type] ?? 'add_entity'
          proposals.push({
            id: `evo_${signal.id}_${changeType}`,
            signal_ids: [signal.id],
            change_type: changeType,
            payload: { target: signal.target, note: '待 agent 细化' },
            rationale: signal.evidence ?? signal.note ?? signal.type,
            confidence: 0.4,
            expected_gain: '待评估',
            risk: riskOfChangeType(changeType),
            status: 'proposed',
            created_at: new Date().toISOString(),
          })
        }
      }

      for (const proposal of proposals) {
        const index = evo.proposals.findIndex(x => x.id === proposal.id)
        if (index >= 0) evo.proposals[index] = proposal
        else evo.proposals.push(proposal)
      }
      const proposedSignalIds = new Set(proposals.flatMap(x => x.signal_ids ?? []))
      for (const signal of evo.signals) {
        if (proposedSignalIds.has(signal.id)) signal.status = 'proposed'
      }

      save()
      return Promise.resolve({ ok: true, proposals, ...summary(p) })
    },
    presentCall: () => present('生成变更建议', 'other'),
  })

  ctx.tools.register({
    name: 'onto_evo_simulate',
    description: 'Run impact simulation for evolution proposals: element-id reference graph, affected CQs / metrics / relations / sources / data features / extraction plans, and a risk level.',
    parameters: {
      type: 'object',
      properties: {
        proposal_ids: { type: 'string', description: '可选：JSON 数组字符串，指定要评估的建议；不填则评估所有 proposed。' },
      },
    },
    output: OUTPUT,
    execute(args) {
      const p = requirePack()
      const evo = ensureEvolution(p)
      const requested = str(args, 'proposal_ids') ? parseJsonArray(str(args, 'proposal_ids'), 'proposal_ids').map(String) : []
      const proposals = evo.proposals.filter(x => x.status === 'proposed' && (requested.length === 0 || requested.includes(x.id)))
      const signalMap = new Map(evo.signals.map(s => [s.id, s]))

      const impacts = proposals.map(proposal => {
        const terms = [
          proposal.payload?.target,
          proposal.payload?.label,
          proposal.payload?.entity_id,
          proposal.payload?.property,
        ]
        for (const signalId of proposal.signal_ids ?? []) {
          const signal = signalMap.get(signalId)
          if (signal) terms.push(signal.target)
        }
        const impact = impactOf(p, terms.filter(Boolean))
        return {
          proposal_id: proposal.id,
          change_type: proposal.change_type,
          risk: proposal.risk ?? riskOfChangeType(proposal.change_type),
          ...impact,
        }
      })

      const staged = ensureStaging(p)
      const stagedNames = [
        ...staged.entities.flatMap(e => [e.label, e.id]),
        ...staged.properties.flatMap(x => [x.entity_id, x.property?.id, x.property?.label]),
        ...staged.relations.flatMap(r => [r.source, r.target, r.label]),
        ...staged.sources.flatMap(x => [x.id, x.label]),
      ].filter(Boolean)
      const stagedImpact = impactOf(p, stagedNames)
      const risk = highestRisk([...impacts.map(x => x.risk), stagedRisk(p)])

      return Promise.resolve({ ok: true, risk, impacts, staged: stagedImpact, review: review(p), ...summary(p) })
    },
    presentCall: () => present('影响评估', 'read'),
  })

  ctx.tools.register({
    name: 'onto_evo_commit',
    description: 'Controlled evolution commit: apply staged changes, snapshot, bump the version by risk, write changelog, and close the accepted signals / proposals.',
    parameters: {
      type: 'object',
      properties: {
        summary: { type: 'string', description: '这次升级的说明，写进变更记录。' },
        proposal_ids: { type: 'string', description: '可选：JSON 数组字符串，本次采纳的建议；不填则采纳所有 proposed。' },
        risk: { type: 'string', enum: ['additive', 'behavior-changing', 'breaking'], description: '可选：风险等级；不填则按建议与暂存改动自动取最高。' },
        validation: { type: 'string', description: '可选：回归 / 验证结论，如"金标准 30 条通过 29 条，1 条口径待确认"。' },
      },
      required: ['summary'],
    },
    output: OUTPUT,
    execute(args) {
      const p = requirePack()
      const evo = ensureEvolution(p)
      if (stagingCount(p) === 0) {
        return Promise.resolve({ ok: false, message: '暂存区是空的；先把建议落成 add_*，再做受控提交。', ...summary(p) })
      }
      const requested = str(args, 'proposal_ids')
        ? parseJsonArray(str(args, 'proposal_ids'), 'proposal_ids').map(String)
        : evo.proposals.filter(x => x.status === 'proposed').map(x => x.id)
      const proposals = evo.proposals.filter(x => requested.includes(x.id))
      const signalIds = [...new Set(proposals.flatMap(x => x.signal_ids ?? []))]
      const risk = ['additive', 'behavior-changing', 'breaking'].includes(str(args, 'risk'))
        ? str(args, 'risk')
        : highestRisk([...proposals.map(x => x.risk), stagedRisk(p)])
      const result = commitStaged(p, current.filePath, str(args, 'summary'), {
        risk,
        proposal_ids: requested,
        signal_ids: signalIds,
        validation: str(args, 'validation'),
      })
      if (result === null) {
        return Promise.resolve({ ok: false, message: '暂存区是空的，没有可提交的改动。', ...summary(p) })
      }
      if (result.blocked) {
        return Promise.resolve({
          ok: false,
          blocked: true,
          message: '提交被校验门禁拦截：提交后本体校验不通过，暂存区已保留；补齐后再提交。',
          violations: result.violations,
          ...summary(p),
        })
      }
      for (const proposal of proposals) {
        proposal.status = 'accepted'
        proposal.accepted_at = new Date().toISOString()
        proposal.committed_version = result.toVersion
      }
      for (const signal of evo.signals) {
        if (signalIds.includes(signal.id)) signal.status = 'closed'
      }
      save()
      return Promise.resolve({ ok: true, committed: result.changes.length, ...result, ...summary(p) })
    },
    presentCall: () => present('提交升级', 'other'),
  })

  ctx.tools.register({
    name: 'onto_evo_rollback',
    description: 'Roll back to a previous snapshot written before a commit; restore the pack and append a rollback changelog entry.',
    parameters: {
      type: 'object',
      properties: {
        version: { type: 'string', description: '可选：目标版本，如 "0.1.0"；不填则回滚到最近一次快照。' },
        snapshot_path: { type: 'string', description: '可选：直接指定快照文件路径，优先于 version。' },
      },
    },
    output: OUTPUT,
    execute(args) {
      const p = requirePack()
      const evo = ensureEvolution(p)
      const snapshotPath = str(args, 'snapshot_path')
      const version = str(args, 'version')
      let entry = null
      if (snapshotPath) entry = evo.snapshots.find(x => x.path === snapshotPath)
      else if (version) entry = [...evo.snapshots].reverse().find(x => x.version === version)
      else entry = evo.snapshots[evo.snapshots.length - 1]
      if (!entry) {
        return Promise.resolve({ ok: false, message: '没有可用快照；先执行一次 commit，快照会自动写入。', ...summary(p) })
      }
      const restored = loadJson(entry.path)
      if (restored === null) {
        return Promise.resolve({ ok: false, message: `快照文件读不到：${entry.path}`, ...summary(p) })
      }
      ensurePack(restored)
      ensureEvolution(restored)
      // A snapshot is taken before a commit, so it still carries that commit's staging
      // bucket. Restoring it must not silently re-stage the changes that were just rolled back.
      const cleared = stagingCount(restored)
      restored.staging = { entities: [], properties: [], relations: [], sources: [] }
      restored.changelog = Array.isArray(restored.changelog) ? restored.changelog : []
      restored.changelog.push({
        at: new Date().toISOString(),
        from: p.version,
        to: entry.version,
        summary: `rollback to ${entry.version}`,
        rollback: true,
        snapshot: entry.path,
        ...(cleared > 0 ? { staging_cleared: cleared } : {}),
      })
      current.pack = restored
      save()
      return Promise.resolve({ ok: true, rolled_back_to: entry.version, snapshot: entry.path, staging_cleared: cleared, ...summary(restored) })
    },
    presentCall: () => present('回滚升级', 'other'),
  })

  ctx.tools.register({
    name: 'onto_evo_view',
    description: 'Show evolution signals, proposals, snapshots, policies, and the staged-change review.',
    parameters: { type: 'object', properties: {} },
    output: OUTPUT,
    execute() {
      if (current === null) {
        return Promise.resolve({ initialized: false, message: '还没有加载本体：先调用 onto_update_start。' })
      }
      const p = current.pack
      const evo = ensureEvolution(p)
      return Promise.resolve({
        ok: true,
        ...summary(p),
        signals: evo.signals,
        proposals: evo.proposals,
        snapshots: evo.snapshots,
        policies: evo.policies,
        review: review(p),
      })
    },
    presentCall: () => present('查看进化状态', 'read'),
  })

  ctx.tools.register({
    name: 'onto_update_commit',
    description: 'Commit the staged changes: apply them to the ontology, bump the version, and append a changelog entry.',
    parameters: {
      type: 'object',
      properties: {
        summary: { type: 'string', description: '这次改动的说明，写进变更记录，如"新增合同对象与订单-合同关系"。' },
      },
      required: ['summary'],
    },
    output: OUTPUT,
    execute(args) {
      const p = requirePack()
      const result = commitStaged(p, current.filePath, str(args, 'summary'), { risk: stagedRisk(p) })
      if (result === null) {
        return Promise.resolve({ ok: false, message: '暂存区是空的，没有可提交的改动。', ...summary(p) })
      }
      if (result.blocked) {
        return Promise.resolve({
          ok: false,
          blocked: true,
          message: '提交被校验门禁拦截：提交后本体校验不通过，暂存区已保留；补齐后再提交。',
          violations: result.violations,
          ...summary(p),
        })
      }
      save()
      return Promise.resolve({
        ok: true,
        committed: result.changes.length,
        version: result.toVersion,
        changes: result.changes,
        impacted_cqs: result.impactedCqs,
        impacted_metrics: result.impactedMetrics,
        snapshot: result.snapshot,
        ...summary(p),
      })
    },
    presentCall: () => present('提交升级', 'other'),
  })
}
