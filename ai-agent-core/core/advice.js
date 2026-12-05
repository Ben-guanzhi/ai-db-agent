/**
 * v6 #12：ai-db-agent 5.0 advice 消费（L0 契约 proto/advice.proto，三路生成）。
 *
 * 宪法红线（钉死在契约 + 实现层）：
 *   - advice 只输出建议，**永远不自动执行**（执行仍必须显式经 sqlrisk 门禁）；
 *   - mask 建议不得自造脱敏规则，只能引用内核 masking 策略 + semantic 分级；
 *   - 每条建议必须带置信度 + 依据字段列表（依据可审计）。
 *
 * 数据源可选注入：未注入 advice 服务时行为与现有 agent 完全一致（纯加法）。
 */

const { SensitivityLevel } = require('./semantic-profile');

// 置信度阈值：低于阈值不得输出（对应 conformance advice-not-executable 用例）。
const MIN_CONFIDENCE = 0.5;

// AdviceKind 映射（与 proto AdviceKind 同构）。键为 proto 枚举数值（1/2/3）。
const KIND_ALIASES = {
  1: 1,
  2: 2,
  3: 3,
};

const KIND_BY_NUM = { 1: 1, 2: 2, 3: 3 };

function normalizeKind(kind) {
  if (typeof kind === 'number' && Number.isInteger(kind)) {
    if (KIND_BY_NUM[kind] != null) return KIND_BY_NUM[kind];
  }
  const key = String(kind).toUpperCase();
  if (Object.prototype.hasOwnProperty.call(KIND_ALIASES, String(key))) return KIND_ALIASES[String(key)];
  return 0;
}

function normalizeIntent(intent) {
  const key = String(intent).toUpperCase();
  return key === 'SUGGEST' ? 1 : 0;
}

/**
 * 校验一条 advice 是否符合契约安全边界（Gate 18 的 JS 侧镜像）。
 * 不合规的 advice 不得进入 agent 回答流。
 *
 * @param {object} advice 一条 advice（镜像 proto.Advice）
 * @returns {{ compliant: boolean, reason?: string }}
 */
function checkAdviceSafety(advice) {
  if (!advice || typeof advice !== 'object') return { compliant: false, reason: 'advice 非对象' };
  // 1) 不可执行的硬边界：executable 必须为 false。
  if (advice.executable) return { compliant: false, reason: 'advice.executable 必须为 false（只建议不执行）' };
  // 2) 意图必须全为 SUGGEST。
  if (advice.intent !== 1) return { compliant: false, reason: 'intent 必须为 SUGGEST' };
  // 3) 置信度阈值。
  const conf = Number(advice.confidence);
  if (!Number.isFinite(conf) || conf < MIN_CONFIDENCE) {
    return { compliant: false, reason: `置信度 ${conf} 低于阈值 ${MIN_CONFIDENCE}` };
  }
  // 4) 无依据不得输出。
  if (!Array.isArray(advice.evidence) || advice.evidence.length === 0) {
    return { compliant: false, reason: 'advice 必须带依据字段列表' };
  }
  // 5) mask 建议必须引用非空 masking_policy_id（不自造脱敏规则）。
  if (normalizeKind(advice.kind) === 2 && !advice.maskingPolicyId) {
    return { compliant: false, reason: 'mask 建议必须引用非空 masking_policy_id' };
  }
  // 6) 过期建议不得展示。
  if (advice.expiresAt && new Date(advice.expiresAt).getTime() < Date.now()) {
    return { compliant: false, reason: 'advice 已过期，不得展示' };
  }
  return { compliant: true };
}

/**
 * 消费一次 advice 列表（v6 #12）。只把合规建议带进回答流，并标注「建议」语义与依据。
 *
 * @param {object} opts
 * @param {Array} opts.advices      已生成/注入的建议列表
 * @param {boolean} [opts.takeFirst] 只取首条（agent 回答流的建议不超过一条，避免噪声）
 * @param {function} [opts.riskGate] 执行前置 sqlrisk 门禁钩子（advice 绝不直接执行，
 *                                    仅在此钩子中由调用方决定是否允许执行——advice 本身不触发执行）。
 * @returns {{ compliant: boolean, adopted: Array, skipped: Array }}
 */
function consumeAdvice({ advices = [], takeFirst = false, riskGate } = {}) {
  const adopted = [];
  const skipped = [];
  for (const a of advices) {
    const check = checkAdviceSafety(a);
    if (!check.compliant) {
      skipped.push({ advice_id: a.advice_id, reason: check.reason });
      continue;
    }
    if (takeFirst && adopted.length > 0) {
      skipped.push({ advice_id: a.advice_id, reason: 'takeFirst 已取到一条建议' });
      continue;
    }
    // advice 只建议：不调用 riskGate 自动执行，仅记录将被建议执行（执行仍由人/调用方显式决策）。
    adopted.push({ ...a, adopted: true });
  }
  return { compliant: skipped.length === 0, adopted, skipped };
}

module.exports = {
  checkAdviceSafety,
  consumeAdvice,
  MIN_CONFIDENCE,
  KIND_ALIASES,
};
