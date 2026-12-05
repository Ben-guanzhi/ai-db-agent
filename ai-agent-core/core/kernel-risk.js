/**
 * v5 #13：风险判断复用内核 sqlrisk（宪法红线：agent 不自造风险判据）。
 *
 * 主判据来自内核：优先经 embedded Dispatch 的 sqlrisk 能力（result.input.risk），
 * 无法直连时由调用方注入 facade 的 db.risk / kernel assess 钩子；两者皆无时
 * 明确返回 available:false（不猜测、不用本地正则冒充内核判据）。
 *
 * semantic 分级只作为「上下文提示」：
 *   - 命中 RESTRICTED/CONFIDENTIAL 列时提高确认力度（requireConfirm=true、hint），
 *   - 绝不覆盖内核给定的 risk 等级，也绝不改变 allow/deny（那是 guard pipeline 的职责）。
 */

const { identifySensitiveColumns, SensitivityLevel } = require('./semantic-profile');

const DEFAULT_RISK_LEVELS = ['none', 'low', 'medium', 'high', 'critical'];

function riskRank(risk) {
  const i = DEFAULT_RISK_LEVELS.indexOf(String(risk || '').toLowerCase());
  return i < 0 ? 0 : i;
}

/**
 * 把内核 sqlrisk 结果（或 facade db.risk 结果）归一化。
 * 内核 Assess 形状：{ level, category, ... } — 保留全部字段，不重写语义。
 */
function normalizeKernelResult(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const level = raw.level ?? raw.risk ?? raw.severity ?? 'none';
  return {
    level: String(level),
    category: raw.category != null ? String(raw.category) : undefined,
    reasons: Array.isArray(raw.reasons) ? raw.reasons.map(String) : [],
    raw,
  };
}

/**
 * 结合语义分级做风险判断；主判据始终来自注入的 kernelRisk 钩子。
 * @param {object} opts
 * @param {string} opts.sql                 待判定 SQL
 * @param {object} [opts.profile]           semantic profile（可选）
 * @param {string} [opts.mode]              readonly/readwrite
 * @param {function(string):Promise<object>|object} opts.kernelRisk
 *        内核 sqlrisk 入口：embedded Dispatch('sqlrisk') 或 facade db.risk；
 *        返回形如 { level:'high', category:'...' }，缺失即视为不可用。
 * @returns {Promise<object>} { available, risk, semantic, requireConfirm, hint }
 */
async function assessWithSemantics({ sql, profile = null, mode = 'readonly', kernelRisk } = {}) {
  if (typeof kernelRisk !== 'function') {
    return {
      available: false,
      risk: { level: 'unknown', category: 'kernel-unavailable', reasons: [] },
      semantic: { columns: [], maxSensitivity: 0 },
      requireConfirm: false,
      hint: '内核 sqlrisk 不可用：不猜测风险等级',
    };
  }
  const raw = await kernelRisk(String(sql || ''));
  const risk = normalizeKernelResult(raw);
  if (!risk) {
    return {
      available: false,
      risk: { level: 'unknown', category: 'kernel-unavailable', reasons: [] },
      semantic: { columns: [], maxSensitivity: 0 },
      requireConfirm: false,
      hint: '内核 sqlrisk 无返回：不猜测风险等级',
    };
  }

  const columns = identifySensitiveColumns(profile, sql);
  const maxSensitivity = columns.reduce((m, c) => Math.max(m, c.sensitivity), SensitivityLevel.UNSPECIFIED);
  const highSensitivity = columns.filter((c) => c.sensitivity >= SensitivityLevel.CONFIDENTIAL);
  // 语义只加"确认力度"，不改内核等级、不改 allow/deny。
  const requireConfirm = highSensitivity.length > 0 && mode !== 'readonly';
  const hint = highSensitivity.length
    ? `命中 ${highSensitivity.length} 个高敏感列（${highSensitivity.map((c) => `${c.table}.${c.column}:${c.level}`).join(', ')}）；内核风险=${risk.level}，语义分级仅作确认提示，不覆盖内核判据`
    : '';

  return {
    available: true,
    risk,
    semantic: {
      columns,
      maxSensitivity,
      maxLevel: columns.length ? columns[0].level : 'UNSPECIFIED',
      // 内核等级原样透出；语义只作独立字段，便于审计"未越权"。
      kernelLevel: risk.level,
      semanticEscalated: false,
    },
    requireConfirm,
    hint,
  };
}

module.exports = { assessWithSemantics, normalizeKernelResult, riskRank, DEFAULT_RISK_LEVELS };
