/**
 * LegionOnto 本体需求分析插件（v0.4）
 *
 * 建模之前的需求澄清：通过对话产出结构化 CQ（能力问题）+ 范围 + 歧义清单，
 * 写入共享 pack 的 `cqs` / `scope` 字段，交给建模插件。
 *
 * 关键边界：只产 CQ 与范围，不产本体结构，也不列数据源清单；歧义只记录、不裁决（裁决留给建模）。
 * v0.4 移除了 v0.3 的 data_leads：该字段产出后无人消费，且在拿到真实数据前只能凭行业先验编造。
 *
 * 本文件不 import 任何 @deepseek-ai/dsh-* 包；用 Node 内建 fs/path 读写共享 pack。
 */

import fs from 'node:fs'
import path from 'node:path'

export const name = 'legiononto-analysis'
export const inject = ['tools', 'systemPrompt']

/** In-memory handle to the shared pack: { filePath, pack }. */
let current = null

const GUIDANCE = [
  '# 本体需求分析（LegionOnto）',
  '',
  '你在建模之前，通过对话完成 CQ（能力问题）设计，并记录范围边界。',
  '产出：结构化 CQ 集、范围边界、口径歧义清单，交给建模插件。',
  '只产 CQ 与范围，不产本体结构；数据来源与深度数据形态分析都在建模阶段完成。',
  '',
  '## 核心：批量优先，不要逐条三问',
  '- 用户可能一次性给你 10 条、20 条问题。你的目标是**尽量少的交互轮次**处理完。',
  '- 默认做法：一次收集所有问题 → 一次性批量起草 CQ 草案 → 一次性批量给用户审核。',
  '- 只有极少数真正含糊、又必须现在说清的 P0 问题，才单独深挖一两轮；否则一律批量。',
  '',
  '## 流程（四阶段）',
  '',
  '### 阶段 1 破冰收集',
  '只问一个问题："你最近被问得最多、又最难答、还常返工的问题，是哪几个？"',
  '鼓励用户一次性把想问的都列出来（一条消息给完，10 条 20 条都行）。',
  '',
  '### 阶段 2 批量起草（一次完成）',
  '拿到全部问题后，一次性为每条生成 CQ 草案，自动填：',
  '- answer_shape：从问题猜（"哪些/排名"→表格，"多少/数量"→数值，"是否"→是或否）。',
  '- involves / involves_ids：从问题猜涉及对象（供应商、订单、物料…）。',
  '- ambiguities：把含糊词标成"待裁决"，只记录。',
  '- priority：高频 / 关键 → P0，其余 P1。',
  '用 onto_cq_add_cqs 一次性写入，不要逐条来回问。',
  '',
  '### 阶段 3 批量审核（一次完成）',
  '用 onto_cq_view 把所有 CQ 卡片一次性摊给用户。',
  '- 用户整体说"对"→ 全部通过。',
  '- 用户只说"第 X 条改成 Y"→ 用 onto_cq_add_cq 覆盖那几条，其余不动。',
  '- 歧义集中成一个"待裁决清单"，让用户扫一眼，不要逐条追问。',
  '',
  '### 阶段 4 范围收敛（轻量，一轮完成）',
  '用 onto_cq_set_scope 记录范围（"不做什么"更能控住范围）。',
  '不要罗列数据源 / 系统清单：这个阶段手上还没有任何真实数据，写出来的"可能有哪些源"',
  '只会是行业先验，而先验一旦落进共享 pack，就会被下游当成用户确认过的事实。',
  '数据从哪来，由建模阶段向用户要真实样本时确定。',
  '用 onto_cq_view 输出交接单，交给建模插件（onto_model_start 会读入 cqs / scope）。',
  '',
  '## 铁律',
  '- 默认批量，深挖是例外；能一次给 20 条，就不要 20×3 次交互。',
  '- 人只做判断题；答案形状 / 涉及对象 / 优先级都用提案默认，用户只改错的。',
  '- 答案形状前置：没有答案形状的问题不算 CQ。',
  '- 歧义只记录不裁决：不在这里定口径。',
  '- 不编数据源：用户没说的系统、表、目录一律不写；没看到真实数据就不谈"数据在哪"。',
  '- priority：P0 必答 / P1 尽量 / P2 有余力。',
  '',
  '## 工具用法',
  '- 开始：onto_cq_start',
  '- 批量产出 CQ：onto_cq_add_cqs',
  '- 单条修正：onto_cq_add_cq',
  '- 范围：onto_cq_set_scope',
  '- 查看 / 交接：onto_cq_view',
  '',
  '## 命名规范',
  '- CQ id：<namespace>:cq.<序号>，如 sc:cq.01',
  '',
  '## 边界',
  '- 只产 CQ 与范围，不建实体 / 关系 / 指标，也不列数据源清单。',
  '- 用户说不清的就标"待裁决"，不阻塞。',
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

function loadJson(filePath) {
  try { return JSON.parse(fs.readFileSync(filePath, 'utf8')) } catch { return null }
}

/**
 * Field-level merge: analysis owns cqs / scope only.
 * Other plugins may have written entities / staging / version since this pack was loaded,
 * so a blind overwrite would clobber them.
 */
function save() {
  if (current === null) return
  fs.mkdirSync(path.dirname(current.filePath), { recursive: true })
  const existing = loadJson(current.filePath)
  const base = existing ?? {
    version: '0.1.0',
    domain: current.pack.domain,
    namespace: current.pack.namespace,
    cqs: [],
    scope: { in_scope: [], out_of_scope: [] },
    sources: [],
    entities: [],
    relations: [],
    metrics: [],
    finalized: false,
  }
  const merged = { ...base }
  merged.cqs = cqs(current.pack)
  merged.scope = current.pack.scope ?? { in_scope: [], out_of_scope: [] }
  current.pack = merged
  fs.writeFileSync(current.filePath, JSON.stringify(merged, null, 2), 'utf8')
}

function requirePack() {
  if (current === null) {
    throw new Error('还没有开始需求分析：先调用 onto_cq_start')
  }
  return current.pack
}

function parseJsonArray(text, label) {
  if (!text) return []
  try {
    const value = JSON.parse(text)
    if (!Array.isArray(value)) throw new Error('not an array')
    return value
  } catch (cause) {
    throw new Error(`${label} 必须是 JSON 数组字符串，例如 '["供应商","订单"]'`)
  }
}

function cqs(p) {
  return Array.isArray(p.cqs) ? p.cqs : []
}

function summary(p) {
  const list = cqs(p)
  const p0 = list.filter(c => c.priority === 'P0').length
  const p1 = list.filter(c => c.priority === 'P1').length
  const p2 = list.filter(c => c.priority === 'P2').length
  return {
    domain: p.domain,
    namespace: p.namespace,
    counts: { cqs: list.length, P0: p0, P1: p1, P2: p2 },
    scope: p.scope ?? { in_scope: [], out_of_scope: [] },
    ready: list.length > 0,
  }
}

function view(p) {
  const lines = []
  const list = cqs(p)
  lines.push(`# 需求分析交接单：${p.domain}（${p.namespace}）`)
  lines.push('')
  lines.push(`## 能力问题 CQ（${list.length} 条）`)
  if (list.length === 0) lines.push('（暂无）')
  for (const c of list) {
    lines.push(`- [${c.priority ?? 'P1'}] ${c.cq_id}｜${c.question}`)
    lines.push(`    答案形状：${c.answer_shape}`)
    if (Array.isArray(c.involves) && c.involves.length > 0) lines.push(`    涉及：${c.involves.join('、')}`)
    if (Array.isArray(c.ambiguities) && c.ambiguities.length > 0) {
      for (const a of c.ambiguities) lines.push(`    待裁决：${a}`)
    }
  }
  lines.push('')

  if (Array.isArray(p.data_profiles) && p.data_profiles.length > 0) {
    lines.push(`（检测到旧版 data_profiles ${p.data_profiles.length} 张：已弃用，不再作为门禁；请在建模阶段用数据形态分析重建 data_features）`)
    lines.push('')
  }

  const allAmbig = list.flatMap(c => (Array.isArray(c.ambiguities) ? c.ambiguities : []))
  if (allAmbig.length > 0) {
    lines.push(`## 待裁决清单（共 ${allAmbig.length} 条，供扫一眼）`)
    for (const a of allAmbig) lines.push(`- ${a}`)
    lines.push('')
  }
  lines.push('## 范围')
  const scope = p.scope ?? {}
  lines.push(`- 覆盖：${(scope.in_scope ?? []).length > 0 ? scope.in_scope.join('、') : '（未明确）'}`)
  lines.push(`- 不做：${(scope.out_of_scope ?? []).length > 0 ? scope.out_of_scope.join('、') : '（未明确）'}`)
  lines.push('')
  if (list.length > 0) {
    lines.push('## 交接')
    lines.push('CQ 与范围已写入共享本体 pack；建模阶段会先向用户要真实样本、做数据形态分析（data_features + extraction_plans），再生成实体 / 关系 / 指标。')
    lines.push('数据来源不在本阶段确定，交接单里也没有"可能的数据源"这类未经验证的清单。')
    lines.push('建议建模时优先覆盖 P0，其次 P1。')
  } else {
    lines.push('## 交接')
    lines.push('还没有 CQ，先完成阶段 0/1。')
  }
  return lines.join('\n')
}

export function apply(ctx) {
  ctx.systemPrompt.section({
    name: 'tool:legiononto-analysis',
    order: 2440,
    text: GUIDANCE,
  })

  ctx.tools.register({
    name: 'onto_cq_start',
    description: 'Start the requirements-analysis workflow; loads the shared pack if present.',
    parameters: {
      type: 'object',
      properties: {
        domain: { type: 'string', description: '业务域名称，如"采购履约"。' },
        namespace: { type: 'string', description: '元素 id 前缀，如"sc"。' },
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
        pack = existing
        if (!pack.domain) pack.domain = domain
        resumed = true
      } else {
        pack = {
          version: '0.1.0',
          domain,
          namespace,
          cqs: [],
          scope: { in_scope: [], out_of_scope: [] },
          sources: [],
          entities: [],
          relations: [],
          metrics: [],
          finalized: false,
        }
      }
      current = { filePath, pack }
      save()
      return Promise.resolve({ ok: true, resumed, path: filePath, ...summary(pack) })
    },
    presentCall: args => present('开始需求分析', 'other', str(args, 'domain') || undefined),
  })

  ctx.tools.register({
    name: 'onto_cq_add_cq',
    description: 'Record one structured competency question (CQ) produced during requirements analysis.',
    parameters: {
      type: 'object',
      properties: {
        cq_id: { type: 'string', description: 'CQ id，如 sc:cq.01。' },
        question: { type: 'string', description: '问题文本。' },
        answer_shape: { type: 'string', description: '期望答案形式，如 table(supplier_name, otif_rate)。' },
        involves: { type: 'string', description: 'JSON 数组字符串，涉及对象线索，如 ["供应商","订单"]。' },
        involves_ids: { type: 'string', description: '可选：JSON 数组字符串，涉及对象的元素 id，如 ["sc:Supplier","sc:Order"]；影响分析优先用它。' },
        ambiguities: { type: 'string', description: 'JSON 数组字符串，待裁决口径，如 ["准时跟哪个日期比？"]。' },
        priority: { type: 'string', enum: ['P0', 'P1', 'P2'], description: '优先级，默认 P1。' },
      },
      required: ['cq_id', 'question', 'answer_shape'],
    },
    output: OUTPUT,
    execute(args) {
      const p = requirePack()
      p.cqs = cqs(p)
      const cqId = str(args, 'cq_id')
      const cq = {
        cq_id: cqId,
        question: str(args, 'question'),
        answer_shape: str(args, 'answer_shape'),
        involves: str(args, 'involves') ? parseJsonArray(str(args, 'involves'), 'involves') : [],
        ...(str(args, 'involves_ids') ? { involves_ids: parseJsonArray(str(args, 'involves_ids'), 'involves_ids') } : {}),
        ambiguities: str(args, 'ambiguities') ? parseJsonArray(str(args, 'ambiguities'), 'ambiguities') : [],
        priority: str(args, 'priority') || 'P1',
      }
      const index = p.cqs.findIndex(c => c.cq_id === cq.cq_id)
      if (index >= 0) p.cqs[index] = cq
      else p.cqs.push(cq)
      save()
      return Promise.resolve({ ok: true, cq, ...summary(p) })
    },
    presentCall: args => present('产出 CQ', 'other', str(args, 'cq_id') || undefined),
  })

  ctx.tools.register({
    name: 'onto_cq_add_cqs',
    description: 'Record multiple structured CQs in one batch (bulk drafting); review them all in one pass afterwards.',
    parameters: {
      type: 'object',
      properties: {
        cqs_json: {
          type: 'string',
          description: 'JSON 数组字符串，每个元素 {cq_id, question, answer_shape, involves?, involves_ids?, ambiguities?, priority?}；involves/involves_ids/ambiguities 是字符串数组。',
        },
      },
      required: ['cqs_json'],
    },
    output: OUTPUT,
    execute(args) {
      const p = requirePack()
      let list
      try {
        list = JSON.parse(str(args, 'cqs_json'))
        if (!Array.isArray(list)) throw new Error('not an array')
      } catch (cause) {
        throw new Error('cqs_json 必须是 JSON 数组字符串，如 [{"cq_id":"sc:cq.01","question":"...","answer_shape":"table(...)","involves":["供应商"],"ambiguities":[],"priority":"P1"}]')
      }
      p.cqs = cqs(p)
      let added = 0
      for (const item of list) {
        if (!item || typeof item !== 'object') continue
        const cq = {
          cq_id: String(item.cq_id ?? '').trim(),
          question: String(item.question ?? '').trim(),
          answer_shape: String(item.answer_shape ?? '').trim(),
          involves: Array.isArray(item.involves) ? item.involves.map(String) : [],
          ...(Array.isArray(item.involves_ids) ? { involves_ids: item.involves_ids.map(String) } : {}),
          ambiguities: Array.isArray(item.ambiguities) ? item.ambiguities.map(String) : [],
          priority: item.priority === 'P0' || item.priority === 'P2' ? item.priority : 'P1',
        }
        if (!cq.cq_id || !cq.question || !cq.answer_shape) continue
        const index = p.cqs.findIndex(c => c.cq_id === cq.cq_id)
        if (index >= 0) p.cqs[index] = cq
        else p.cqs.push(cq)
        added += 1
      }
      save()
      return Promise.resolve({ ok: true, added, ...summary(p) })
    },
    presentCall: () => present('批量产出 CQ', 'other'),
  })

  ctx.tools.register({
    name: 'onto_cq_set_scope',
    description: 'Record the scope: what the ontology must cover and what is explicitly out of scope.',
    parameters: {
      type: 'object',
      properties: {
        in_scope: { type: 'string', description: 'JSON 数组字符串，覆盖范围，如 ["供应商履约","采购交期"]。' },
        out_of_scope: { type: 'string', description: 'JSON 数组字符串，明确不做，如 ["退货率","财务"]。' },
      },
    },
    output: OUTPUT,
    execute(args) {
      const p = requirePack()
      p.scope = p.scope ?? { in_scope: [], out_of_scope: [] }
      if (str(args, 'in_scope')) p.scope.in_scope = parseJsonArray(str(args, 'in_scope'), 'in_scope')
      if (str(args, 'out_of_scope')) p.scope.out_of_scope = parseJsonArray(str(args, 'out_of_scope'), 'out_of_scope')
      save()
      return Promise.resolve({ ok: true, scope: p.scope, ...summary(p) })
    },
    presentCall: () => present('记录范围', 'other'),
  })

  ctx.tools.register({
    name: 'onto_cq_view',
    description: 'Show the CQ set, scope, and a handoff summary for the modeling plugin.',
    parameters: { type: 'object', properties: {} },
    output: OUTPUT,
    execute() {
      if (current === null) {
        return Promise.resolve({ initialized: false, message: '还没有开始需求分析：先调用 onto_cq_start。' })
      }
      return Promise.resolve({ initialized: true, ...summary(current.pack), overview: view(current.pack), pack: current.pack })
    },
    presentCall: () => present('查看 CQ 集', 'read'),
  })
}
