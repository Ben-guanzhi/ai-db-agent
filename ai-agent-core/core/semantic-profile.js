/**
 * v5 #13：semantic profile 消费（L0 最小集，契约源 workspace-spec/proto/semantic.proto）。
 *
 * 分层纪律：
 *   - 本模块只消费「敏感性分级 + 脱敏策略引用」最小集，不复制业务名/同义词
 *     （v4 RFC 裁定：业务名留在产品 persona 私有面，见 SEMANTIC-PROFILE-RFC）；
 *   - 脱敏不自造：本模块只读取/校验 masking_policy_id 引用，从不实现任何脱敏规则；
 *   - 风险判断仍复用内核 sqlrisk（见 kernel-risk.js），本模块仅把语义分级作为
 *     「上下文提示」传给风险适配层，不改变主判据；
 *   - 数据源可选注入：未注入时行为与现有 agent 完全一致（纯加法，不破坏输出）。
 *
 * 契约镜像（与 proto 数值一致，禁止漂移）：
 *   SENSITIVITY_LEVEL_UNSPECIFIED=0 / PUBLIC=1 / INTERNAL=2 / CONFIDENTIAL=3 / RESTRICTED=4
 */

const SensitivityLevel = Object.freeze({
  UNSPECIFIED: 0,
  PUBLIC: 1,
  INTERNAL: 2,
  CONFIDENTIAL: 3,
  RESTRICTED: 4,
});

// 人类可读名称 → proto 数值；也接受数值与 SENSITIVITY_LEVEL_* 形式。
const LEVEL_ALIASES = Object.freeze({
  UNSPECIFIED: 0,
  PUBLIC: 1,
  INTERNAL: 2,
  CONFIDENTIAL: 3,
  RESTRICTED: 4,
});

function normalizeLevel(level) {
  if (typeof level === 'number' && Number.isInteger(level)) {
    return level >= 0 && level <= 4 ? level : 0;
  }
  if (typeof level === 'string') {
    const key = level.trim().toUpperCase().replace(/^SENSITIVITY_LEVEL_/, '');
    if (Object.prototype.hasOwnProperty.call(LEVEL_ALIASES, key)) return LEVEL_ALIASES[key];
    const n = Number(level);
    if (Number.isInteger(n) && n >= 0 && n <= 4) return n;
  }
  return SensitivityLevel.UNSPECIFIED;
}

function levelName(level) {
  const n = normalizeLevel(level);
  return Object.keys(LEVEL_ALIASES).find((k) => LEVEL_ALIASES[k] === n) || 'UNSPECIFIED';
}

// 与 workspace-spec/conformance/semantic.json 的一致性规则完全一致：
// RESTRICTED/CONFIDENTIAL 必须引用非空策略；PUBLIC/INTERNAL 空或 passthrough 均可。
function isConsistent(level, maskingPolicyId) {
  const n = normalizeLevel(level);
  const policy = String(maskingPolicyId || '').trim();
  if (n === SensitivityLevel.CONFIDENTIAL || n === SensitivityLevel.RESTRICTED) return policy.length > 0;
  return true;
}

/**
 * 构造 profile 数据源的只读视图，验证结构但不生成任何脱敏规则。
 * @param {object|null|undefined} profile  SemanticProfile 形状（proto JSON 映射）
 * @returns {{profileId:string, version:number, source:string, columns:Array}|null}
 */
function adoptProfile(profile) {
  if (!profile || typeof profile !== 'object') return null;
  const rawColumns = Array.isArray(profile.columns) ? profile.columns : [];
  const columns = [];
  const seen = new Set();
  for (const c of rawColumns) {
    if (!c || typeof c !== 'object') continue;
    const schema = String(c.schema || '').trim();
    const table = String(c.table || '').trim();
    const column = String(c.column || '').trim();
    if (!table || !column) continue; // 最小集要求 table+column 定位
    const key = `${schema.toLowerCase()}\u0000${table.toLowerCase()}\u0000${column.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    columns.push({
      schema,
      table,
      column,
      sensitivity: normalizeLevel(c.sensitivity),
      level: levelName(c.sensitivity),
      // 只保留引用，不解读、不实现策略内容。
      maskingPolicyId: c.maskingPolicyId ? String(c.maskingPolicyId) : '',
      consistent: isConsistent(c.sensitivity, c.maskingPolicyId),
    });
  }
  return {
    profileId: String(profile.profileId || ''),
    version: Number(profile.version) || 0,
    source: String(profile.source || ''),
    columns,
  };
}

function lookupKey(schema, table, column) {
  return `${String(schema || '').trim().toLowerCase()}\u0000${String(table || '').trim().toLowerCase()}\u0000${String(column || '').trim().toLowerCase()}`;
}

/**
 * 为 schema 注入语义信息（纯加法：原字段原样保留，仅追加 semantic 字段）。
 * @param {object|null} profile  adoptProfile 的输出或原始 SemanticProfile
 * @param {object} schema        既有 db.schema 结果 { tables: [...] }
 * @returns {object} 新对象；未注入 profile 时原样返回（引用相等），保证不破坏现有输出
 */
function enrichSchema(profile, schema) {
  const adopted = adoptProfile(profile);
  if (!adopted || !schema || typeof schema !== 'object') return schema;
  const index = new Map();
  for (const c of adopted.columns) {
    index.set(lookupKey(c.schema, c.table, c.column), c);
    // schema 字段为空时允许按 table.column 兜底匹配（单 schema 数据源）。
    index.set(lookupKey('', c.table, c.column), c);
  }
  const tables = (schema.tables || []).map((t) => {
    const columns = (t.columns || []).map((c) => {
      const sem = index.get(lookupKey(schema.defaultSchema || t.schema || '', t.name, c.name))
        || index.get(lookupKey(t.schema || '', t.name, c.name))
        || index.get(lookupKey('', t.name, c.name));
      if (!sem) return c;
      return {
        ...c,
        semantic: {
          sensitivity: sem.sensitivity,
          level: sem.level,
          maskingPolicyId: sem.maskingPolicyId,
          profileId: adopted.profileId,
        },
      };
    });
    return { ...t, columns };
  });
  return { ...schema, tables, semanticProfile: { profileId: adopted.profileId, version: adopted.version, source: adopted.source } };
}

/**
 * 从 SQL 中识别触及的敏感列（分级识别用，不是风险判据）。
 * 只做词法匹配列名，不解析 SQL 语义；仅用于评测与上下文提示。
 * @returns {Array<{table:string, column:string, level:string, sensitivity:number}>}
 */
function identifySensitiveColumns(profile, sql) {
  const adopted = adoptProfile(profile);
  if (!adopted || !sql) return [];
  const text = String(sql);
  const out = [];
  const seen = new Set();
  for (const c of adopted.columns) {
    if (c.sensitivity === 0) continue;
    const quoted = c.column.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = new RegExp(`(^|[^\\w])${quoted}([^\\w]|$)`, 'i');
    if (!pattern.test(text)) continue;
    const key = lookupKey(c.schema, c.table, c.column);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ table: c.table, column: c.column, level: c.level, sensitivity: c.sensitivity, maskingPolicyId: c.maskingPolicyId });
  }
  return out;
}

module.exports = {
  SensitivityLevel,
  normalizeLevel,
  levelName,
  isConsistent,
  adoptProfile,
  enrichSchema,
  identifySensitiveColumns,
};
