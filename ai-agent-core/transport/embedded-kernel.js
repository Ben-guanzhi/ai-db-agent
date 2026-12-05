/**
 * v5 #13：嵌入式内核「直连 vs facade 回退」双路径握手选择器。
 *
 * 契约源：workspace-spec/proto/embedded.proto + conformance/embedded-abi.json。
 * 内核侧实现：dbcore/embedded 的 Dispatch([]byte) / Handshake()（纯能力，无 IO）。
 *
 * 设计纪律：
 *   - 握手只做「版本协商 + 能力清单核对」；不做能力调用本身；
 *   - ABI 主版本不一致 → 返回 reason='EMBEDDED_ERR_ABI_MISMATCH'，不静默降级（契约红线）；
 *   - 只有「宿主显式注入内核适配器」且握手通过才走直连；否则一律回退 facade；
 *   - 回退是默认路径，现有 agent 输出与 v3/v4 回归不受影响。
 */

const HOST_ABI_VERSION = Number(process.env.AGENT_EMBEDDED_ABI_VERSION || 1);
const REQUIRED_CAPABILITIES = ['sqlrisk', 'masking', 'sqlformat'];

function descriptorFrom(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const header = raw.header || raw;
  const abiVersion = Number(header.abiVersion ?? header.abi_version);
  const minAbiVersion = Number(header.minAbiVersion ?? header.min_abi_version ?? abiVersion);
  const exports = Array.isArray(raw.exports) ? raw.exports : [];
  const caps = new Set(exports.map((e) => e.capability).filter(Boolean));
  const pure = new Set(exports.filter((e) => e.pure).map((e) => e.capability));
  return {
    abiVersion,
    minAbiVersion,
    capabilityDigest: header.capabilityDigest ?? header.capability_revision ?? '',
    capabilities: [...caps].sort(),
    pureCapabilities: [...pure].sort(),
    memory: raw.memory || null,
  };
}

/**
 * 与内核握手：注入的 kernel 需实现 handshake(): object|string 与 dispatch(cap, input): object。
 * @returns {{path:'embedded'|'facade', reason:string, descriptor:object|null}}
 */
function selectPath(kernel) {
  if (!kernel || typeof kernel.handshake !== 'function' || typeof kernel.dispatch !== 'function') {
    return { path: 'facade', reason: 'no-embedded-kernel-injected', descriptor: null };
  }
  let descriptor;
  try {
    const raw = kernel.handshake();
    descriptor = descriptorFrom(typeof raw === 'string' ? JSON.parse(raw) : raw);
  } catch (e) {
    return { path: 'facade', reason: `handshake-failed: ${e.message || e}`, descriptor: null };
  }
  if (!descriptor || !Number.isFinite(descriptor.abiVersion)) {
    return { path: 'facade', reason: 'invalid-abi-descriptor', descriptor };
  }
  // 契约：宿主版本必须落在 [minAbi, libAbi]，否则拒绝且不静默降级。
  if (HOST_ABI_VERSION < descriptor.minAbiVersion || HOST_ABI_VERSION > descriptor.abiVersion) {
    return {
      path: 'facade',
      reason: `EMBEDDED_ERR_ABI_MISMATCH: host=${HOST_ABI_VERSION} lib=[${descriptor.minAbiVersion},${descriptor.abiVersion}]`,
      descriptor,
    };
  }
  const missing = REQUIRED_CAPABILITIES.filter((c) => !descriptor.capabilities.includes(c));
  if (missing.length) {
    return { path: 'facade', reason: `missing-capabilities: ${missing.join(',')}`, descriptor };
  }
  return { path: 'embedded', reason: 'abi-ok', descriptor };
}

/**
 * 创建风险调用钩子（供 core/kernel-risk.js 使用）。
 * 直连：kernel.dispatch('sqlrisk', { sql }) → 内核 Dispatch 的 output；
 * 回退：facadeRisk（注入的 facade db.risk / kernel assess 钩子）→ 结果；
 * 两者皆无：返回 null（不猜测）。
 */
function createRiskCaller(selection, { kernel = null, facadeRisk = null } = {}) {
  if (selection.path === 'embedded' && kernel) {
    return async (sql) => {
      const res = await kernel.dispatch('sqlrisk', { sql });
      // 兼容 wrapper {output:{...}} 与直接 output；dispatch 适配器已解包时也能吃。
      return res && typeof res === 'object' && res.output ? res.output : res;
    };
  }
  if (typeof facadeRisk === 'function') return facadeRisk;
  return null;
}

/** 构造一个把 Dispatch JSON 字节语义镜像到 JS 的最小直连适配器（供宿主注入）。 */
function createKernelAdapter(dispatch, handshake) {
  if (typeof dispatch !== 'function' || typeof handshake !== 'function') {
    throw new Error('createKernelAdapter requires dispatch() and handshake()');
  }
  return {
    dispatch: async (capability, input) => {
      const request = JSON.stringify({ capability, input });
      const reply = await dispatch(request);
      const parsed = typeof reply === 'string' ? JSON.parse(reply) : reply;
      if (!parsed || typeof parsed !== 'object') throw new Error('invalid embedded dispatch response');
      if (parsed.error) throw new Error(parsed.error);
      return parsed.output;
    },
    handshake,
  };
}

module.exports = {
  HOST_ABI_VERSION,
  REQUIRED_CAPABILITIES,
  selectPath,
  createRiskCaller,
  createKernelAdapter,
};
