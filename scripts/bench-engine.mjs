/**
 * 推理引擎基准测试
 * 用法: node scripts/bench-engine.mjs --model <gguf路径> [--gpu vulkan|false] [--tokens 32] [--prompt "..."]
 * 输出: 预填充速度 (tok/s) + 生成速度 (tok/s)
 */
import path from 'node:path';
import os from 'node:os';
import process from 'node:process';

const args = process.argv.slice(2);
const getArg = (name, def) => {
  const i = args.indexOf('--' + name);
  return i === -1 ? def : args[i + 1];
};

const modelPath = getArg('model', path.join(import.meta.dirname, '..', 'models', 'qwen2.5_7b_instruct.Q4_K_M.gguf'));
const gpuArg = getArg('gpu', 'false');
const gpu = gpuArg === 'false' ? false : gpuArg === 'auto' ? undefined : gpuArg;
const maxTokens = Number(getArg('tokens', 32));
const prompt = getArg('prompt', '用一句话说明什么是 SQL 的 GROUP BY。');

console.log(`模型: ${path.basename(modelPath)}`);
console.log(`GPU: ${gpu === false ? '纯 CPU' : gpu}`);
console.log(`生成上限: ${maxTokens} tokens`);
console.log('---');

const t0 = Date.now();
const nlc = await import('node-llama-cpp');
const llama = await nlc.getLlama(gpu === undefined ? { logLevel: 'error' } : { gpu, logLevel: 'error' });
console.log(`引擎初始化: ${((Date.now() - t0) / 1000).toFixed(1)}s (gpu=${gpu === undefined ? 'auto' : gpu})`);
if (llama.getGpuDeviceNames) {
  try { console.log('GPU 设备:', (await llama.getGpuDeviceNames()).join(', ') || '(无)'); } catch { /* 老版本无此 API */ }
}

const t1 = Date.now();
const model = await llama.loadModel({ modelPath, gpuLayers: gpu === false ? 0 : undefined });
console.log(`模型加载: ${((Date.now() - t1) / 1000).toFixed(1)}s`);

const context = await model.createContext({ contextSize: 2048, threads: Math.max(2, (os.cpus().length / 2) | 0) });
const session = new nlc.LlamaChatSession({ contextSequence: context.getSequence(), systemPrompt: '你是简洁的中文技术助手。' });

const t2 = Date.now();
const result = await session.prompt(prompt, { maxTokens, temperature: 0.1 });
const genSec = (Date.now() - t2) / 1000;

// 粗略 token 估算：中文约 1 字 ≈ 1.5 token
const approxTokens = Math.max(1, Math.round(result.length / 1.5));
console.log(`生成 ${approxTokens} tokens 用时 ${genSec.toFixed(1)}s ≈ ${(approxTokens / genSec).toFixed(1)} tok/s`);
console.log(`输出: ${result.slice(0, 120)}`);

model.dispose();
llama.dispose();
process.exit(0);
