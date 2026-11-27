/**
 * 复杂度路由器：决定「用多深的模型 + 多深的提示词」。
 * 纯规则实现（毫秒级），不额外消耗一次 LLM 往返；
 * 判定偏保守：无法确定时走 deep（宁深勿浅）。
 */
const fs = require('node:fs');
const path = require('node:path');
const prompts = require('../prompts');

const COMPLEX_PATTERNS = [
  /分析|洞察|对比|比较|排名|趋势|占比|贡献|相关性|异常|画像|报告|总结|评估|诊断/,
  /每个.{0,6}(和|与|及).{0,6}(每个|各)|多维度|以及|同时|还要|并且/,
  /各\w{1,6}的\w{1,8}(和|与|及)\w{1,8}/,
  /(人数|数量|总和|合计|均值|平均|最大|最小|最高|最低|计数|分布)\w{0,8}(和|与|及|、)\w{0,4}(人数|数量|总和|合计|均值|平均|最大|最小|最高|最低|薪资|工资|计数|分布|占比)/,
];

const SIMPLE_PATTERNS = [
  /^(看看|查看|列出|显示|查找|查询|有(哪些|多少)|多少|数一下|找)/,
  /^(帮我)?(查|看|列|显示)/,
];

/**
 * 档位画像：deep 与 fast 的真实差异集中在三处
 *   - 提示词：deep 追加 system.deep 分析协议（拆解→取数→交叉验证→结构化输出）
 *   - 采样：deep 用更低温度，减少长链路里的随机偏差
 *   - 预算：deep 多给 4 步工具预算，允许分步查询与修正；回答长度上限也更高
 */
const TIER_PROFILES = {
  fast: { promptTemplate: null, temperatureCap: null, maxStepsBonus: 0, maxTokens: 0 },
  deep: { promptTemplate: 'system.deep', temperatureCap: 0.1, maxStepsBonus: 4, maxTokens: 800 },
};

function assessComplexity(text) {
  const t = String(text || '');
  const isComplex = COMPLEX_PATTERNS.some((p) => p.test(t));
  const isSimple = !isComplex && SIMPLE_PATTERNS.some((p) => p.test(t)) && t.length < 30;
  const route = isComplex ? 'deep' : 'fast';
  const confidence = isComplex ? 0.8 : isSimple ? 0.85 : 0.55;
  return { route, confidence, fallbackPrompt: () => prompts.render('router.fallback', { question: t }) };
}

/** 按型号文件名识别模型档位（models/ 目录） */
function pickModelFile(cfg, tier) {
  const dir = path.join(__dirname, '..', '..', 'models');
  // 深档专用模型：只有显式配置 llm.deepModelFile 才启用。
  // 不做「deep 自动挑最大模型」——本机实测 7B 约 0.3 tok/s，一轮要 20 分钟，必然撞超时。
  if (tier === 'deep' && cfg.deepModelFile) {
    const p = path.resolve(dir, cfg.deepModelFile);
    if (fs.existsSync(p)) return p;
  }
  let models = [];
  try { models = fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.gguf')); } catch { return cfg.modelFile; }
  if (!models.length) return cfg.modelFile;
  const bySize = [...models].sort((a, b) => fs.statSync(path.join(dir, b)).size - fs.statSync(path.join(dir, a)).size);
  const notBig = (f) => !/7b|8b|14b|32b|coder/i.test(f);

  const big =
    models.find((f) => /coder/i.test(f)) ||
    models.find((f) => /7b|8b|14b|32b/i.test(f)) ||
    bySize[0];
  const small =
    models.find((f) => /qwen3/i.test(f) && notBig(f)) ||
    models.find((f) => /4b/i.test(f) && notBig(f)) ||
    models.find((f) => /3b|1\.5b|1b/i.test(f) && notBig(f)) ||
    bySize[bySize.length - 1];
  // 实测（i7-8750H + GTX 1050 Ti 4GB）：7B 档在 GPU 混合与纯 CPU 下都只有约 0.3 tok/s，
  // 一轮 agent（工具调用 + 答案合成）要 20 分钟以上，单次调用必然撞超时；
  // 因此两个档位都优先小模型，只有 models/ 里没有小模型时才回退大模型。
  return small || big || cfg.modelFile;
}

/**
 * 为一次任务决定模型与提示词档位。
 * @returns {{route:'fast'|'deep', confidence:number, modelFile:string, tierLabel:string,
 *   promptTemplate:string|null, temperature:number, maxSteps:number, maxTokens?:number}}
 */
function route(question, llmCfg = {}) {
  const { route: tier, confidence } = assessComplexity(question);
  const enabled = llmCfg.router !== false;
  const effective = enabled ? tier : 'deep';
  const profile = TIER_PROFILES[effective] || TIER_PROFILES.fast;
  const modelFile = llmCfg.provider === 'llamaserver' ? pickModelFile(llmCfg, effective) : llmCfg.modelFile;
  const baseTemp = Number.isFinite(Number(llmCfg.temperature)) ? Number(llmCfg.temperature) : 0.2;
  const baseSteps = Math.max(1, Math.min(Number(llmCfg.maxSteps) || 8, 30));
  return {
    route: effective,
    requested: tier,
    confidence,
    modelFile,
    tierLabel: effective === 'deep' ? '深度分析' : '快速响应',
    promptTemplate: profile.promptTemplate,
    temperature: profile.temperatureCap == null ? baseTemp : Math.min(baseTemp, profile.temperatureCap),
    maxSteps: Math.min(baseSteps + profile.maxStepsBonus, 30),
    maxTokens: profile.maxTokens || undefined,
  };
}

module.exports = { assessComplexity, pickModelFile, route };
