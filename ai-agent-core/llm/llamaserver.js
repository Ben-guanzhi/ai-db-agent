/**
 * llama-server 托管器 —— 唯一真实推理引擎。
 * 把 llama.cpp 官方 Vulkan 构建（bin/llamaserver/）作为子进程托管，
 * 应用通过 OpenAI 兼容协议访问本机回环端口，实现 GPU 加速。
 *
 * 生命周期：
 *  - 懒启动：首次对话或显式 start 时拉起子进程
 *  - 健康检查：/health 轮询直到 ok（模型加载完成）
 *  - 空闲停止：10 分钟无请求后终止子进程释放显存/内存
 *  - 应用退出时终止子进程（exit hook）
 *
 * 显存适配：默认 -ngl 99 全量卸载；若显存不足导致启动失败/进程退出，
 * 自动逐级降低 GPU 层数重试（99 → 16 → 8 → 4 → 0），0 层即纯 CPU 兜底。
 *
 * 二进制来源：llama.cpp b12547 官方 win-vulkan-x64 构建。
 * 安全：仅监听 127.0.0.1 随机端口；模型文件只从应用 models/ 目录读取。
 */
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const http = require('node:http');

const BIN_DIR = path.join(__dirname, '..', '..', 'bin', 'llamaserver');
const SERVER_EXE = path.join(BIN_DIR, 'llama-server.exe');
const MODELS_DIR = path.join(__dirname, '..', '..', 'models');
// 空闲回收窗口（默认 10 分钟）；LLAMA_IDLE_KILL_MS 仅供本地排查/测试缩短观察时间
const IDLE_KILL_MS = Number(process.env.LLAMA_IDLE_KILL_MS) || 10 * 60 * 1000;
const PORT_RANGE_START = 39301; // 避开常用端口段
const NGL_LADDER = [99, 16, 0]; // 显存不足时逐级回退
// MoE 模型专用：注意力/KV 上 GPU，专家(-ot exps=CPU)留内存，显存压力小得多
const MOE_NGL_LADDER = [99, 24, 0]; // 17GB mlock 冷加载 3-5 分钟/次，阶梯精简避免 20 分钟级别的重试链

let proc = null;          // llama-server 子进程
let port = null;          // 实际监听端口
let nglUsed = null;       // 实际生效的 GPU 层数
let activeModel = null;   // 当前加载的模型文件
let startingPromise = null;
let lastUsed = 0;
let idleTimer = null;
let appClosing = false;

function binaryExists() {
  return fs.existsSync(SERVER_EXE);
}

function isReady() {
  return proc !== null && port !== null && !proc.killed && proc.exitCode === null;
}

/** HTTP 健康检查 */
function healthCheck(p, timeoutMs = 2000) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port: p, path: '/health', timeout: timeoutMs }, (res) => {
      let body = '';
      res.on('data', (d) => { body += d; });
      res.on('end', () => {
        try { const j = JSON.parse(body); resolve(j.status === 'ok'); }
        catch { resolve(false); }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
  });
}

function listModels() {
  fs.mkdirSync(MODELS_DIR, { recursive: true });
  return fs.readdirSync(MODELS_DIR)
    .filter((f) => f.toLowerCase().endsWith('.gguf'))
    .map((f) => {
      const st = fs.statSync(path.join(MODELS_DIR, f));
      return { file: f, sizeGB: Number((st.size / 1024 ** 3).toFixed(2)), modified: st.mtime.toISOString() };
    });
}

function resolveModelFile(llmCfg) {
  const models = listModels();
  if (llmCfg.modelFile) {
    const p = path.resolve(MODELS_DIR, llmCfg.modelFile);
    if (!fs.existsSync(p)) throw new Error(`配置的模型文件不存在: ${llmCfg.modelFile}`);
    return p;
  }
  if (!models.length) throw new Error(`models 目录没有 GGUF 模型（${MODELS_DIR}）。请先导入模型。`);
  return path.join(MODELS_DIR, models[0].file);
}

/**
 * 启动 llama-server（若已加载同一模型则直接复用）。
 * @param {object} llmCfg config.llm
 * @returns {Promise<number>} 端口
 */
async function ensureRunning(llmCfg) {
  const modelPath = resolveModelFile(llmCfg);
  if (isReady() && activeModel === modelPath && (await healthCheck(port))) {
    lastUsed = Date.now();
    scheduleIdleKill();
    return port;
  }
  if (isReady()) { console.warn('[llamaserver] ensureRunning: switching model, stopping current'); await stop('切换模型'); }
  if (startingPromise) return startingPromise;

  startingPromise = (async () => {
    if (!binaryExists()) throw new Error(`llama-server 二进制缺失: ${SERVER_EXE}`);

    // RAM 预检：MoE 模型 mlock 需要大量可用内存，不足时立即给出明确指引而不是 10 分钟超时
    const os = require('node:os');
    const freeGB = os.freemem() / 1024 ** 3;
    const modelSizeGB = fs.statSync(modelPath).size / 1024 ** 3;
    const isMoePath = /a3b|a2b|moe/i.test(path.basename(modelPath));
    const needGB = isMoePath ? modelSizeGB * 0.8 + 3 : modelSizeGB + 2;
    if (freeGB < needGB) {
      throw new Error(`可用内存不足（${freeGB.toFixed(1)}GB，需约 ${needGB.toFixed(1)}GB）。${isMoePath ? '建议关闭大内存应用，或在设置中改用 Qwen2.5-7B 深度档' : '请关闭部分应用后重试'}`);
    }

    let lastError = null;
    const isMoe = isMoePath;
    const ladder = isMoe ? MOE_NGL_LADDER : NGL_LADDER;
    for (const ngl of ladder) {
      try {
        const p = await launch(modelPath, ngl);
        port = p; // 必须回写模块级 port，否则 isReady() 恒为 false：状态显示未运行、引擎无法复用（每步都新拉一个进程）
        nglUsed = ngl;
        activeModel = modelPath;
        lastUsed = Date.now();
        scheduleIdleKill();
        return p;
      } catch (e) {
        lastError = e;
        // 显存类失败 → 降低 GPU 层数重试；其他错误直接抛
        if (!String(e.message).includes('NGL_RETRY')) throw e;
        console.warn(`[llamaserver] -ngl ${ngl} 启动失败（${String(e.message).slice(0, 80)}），降低 GPU 层数重试…`);
      }
    }
    throw lastError || new Error('llama-server 启动失败');
  })();

  try {
    return await startingPromise;
  } finally {
    startingPromise = null;
  }
}

async function launch(modelPath, ngl) {
  const portP = await findFreePort();
  const base = path.basename(modelPath);
  const isMoe = /a3b|a2b|moe/i.test(base); // MoE 模型（如 Qwen3-Coder-30B-A3B）
  const args = [
    '--model', modelPath,
    '--port', String(portP),
    '--host', '127.0.0.1',
    '--ctx-size', '4096',
    '-ngl', String(ngl),
    '--no-webui',
    '--jinja', // 启用 Jinja 模板 → 支持 OpenAI tools API（函数调用）
    // CPU 推理优化（实测：僵尸进程防复发 + mlock 防换页 + 12 线程，244s → 20s）
    '--load-mode', 'mlock',
    '-t', String(require('node:os').cpus().length),
    '-tb', String(require('node:os').cpus().length),
  ];
  if (isMoe) {
    // MoE 显存策略：注意力层 + KV cache 全部上 GPU（约 3GB），176 个 FFN 专家留 CPU RAM。
    args.push('-ot', 'exps=CPU'); // 专家留CPU（KV 量化 q8_0 在 4GB 显存上会导致分配失败，勿加）
  }
  proc = spawn(SERVER_EXE, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  try { fs.writeFileSync(PID_FILE, String(proc.pid)); } catch { /* ignore */ }
  // 落盘引擎输出，便于排查 Vulkan/驱动/自退出问题（此前 stderr 全部丢弃）
  const LOG_FILE = path.join(BIN_DIR, 'llamaserver.runtime.log');
  try { fs.writeFileSync(LOG_FILE, ''); } catch { /* ignore */ }
  const logStream = fs.createWriteStream(LOG_FILE, { flags: 'a' });
  proc.stdout.on('data', (d) => { try { logStream.write(d); } catch { /* ignore */ } });
  proc.stderr.on('data', (d) => { try { logStream.write(d); } catch { /* ignore */ } });
  proc.on('exit', (code, signal) => { try { logStream.write(`\n[exit] code=${code} signal=${signal}\n`); logStream.end(); } catch { /* ignore */ } });
  proc.on('exit', (code, signal) => { console.warn('[llamaserver] child exit event: code=' + code + ' signal=' + signal + ' time=' + new Date().toISOString()); if (proc) { proc.killed = true; } proc = null; port = null; try { fs.rmSync(PID_FILE, { force: true }); } catch { /* ignore */ } });

  // 等待健康（模型加载最多 180s，7B 全量 CPU 加载更慢）
  const deadline = Date.now() + 600000; // 17GB mlock 冷加载可能超 5 分钟
  while (Date.now() < deadline) {
    if (appClosing) throw new Error('应用正在关闭');
    if (!proc || proc.exitCode !== null) {
      // 进程退出：显存不足是常见原因（Vulkan 设备 lost / 分配失败）→ 标记可重试
      throw new Error('NGL_RETRY: llama-server 进程退出（可能显存不足）');
    }
    if (await healthCheck(portP)) return portP;
    await new Promise((r) => setTimeout(r, 800));
  }
  await stop('健康检查超时');
  throw new Error('NGL_RETRY: llama-server 健康检查超时（600s）');
}

async function findFreePort() {
  const net = require('node:net');
  for (let p = PORT_RANGE_START; p < PORT_RANGE_START + 50; p++) {
    const free = await new Promise((resolve) => {
      const srv = net.createServer();
      srv.once('error', () => resolve(false));
      srv.once('listening', () => srv.close(() => resolve(true)));
      srv.listen(p, '127.0.0.1');
    });
    if (free) return p;
  }
  throw new Error('无可用端口');
}

/** 清理孤儿 llama-server：不是本模块管理的进程（应用重启后遗留） */
async function killOrphanServers() {
  try {
    const { execFileSync } = require('node:child_process');
    // wmic 查询 llama-server 进程及其命令行，只杀加载我们 models 目录的
    const out = execFileSync('wmic', ['process', 'where', "name='llama-server.exe'", 'get', 'ProcessId,CommandLine', '/format:list'], { encoding: 'utf8', timeout: 10000 });
    const blocks = out.split(/\r?\n\r?\n/).filter((b) => b.includes('llama-server.exe'));
    for (const block of blocks) {
      const cmdline = (block.match(/CommandLine=(.*)/) || [])[1] || '';
      const pid = (block.match(/ProcessId=(\d+)/) || [])[1];
      if (pid && cmdline.includes(MODELS_DIR)) {
        try { process.kill(Number(pid), 'SIGKILL'); console.warn('[llamaserver] 清理孤儿进程 PID ' + pid); } catch { /* 已退出 */ }
      }
    }
  } catch { /* wmic 不可用或查询失败，跳过 */ }
  // 等待端口释放
  await new Promise((r) => setTimeout(r, 800));
}

function scheduleIdleKill() {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => { console.warn('[llamaserver] idle timer fired at ' + new Date().toISOString()); stop('空闲超时'); }, IDLE_KILL_MS);
  idleTimer.unref?.();
}

async function stop(reason = '手动') {
  console.warn('[llamaserver] stop() called, reason=' + reason + ', port=' + port + ', hasProc=' + !!proc);
  if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  if (proc) {
    const p = port;
    proc.kill();
    proc = null; port = null; activeModel = null; nglUsed = null;
    return `llama-server 已停止（${reason}${p ? '，端口 ' + p : ''}）`;
  }
  return 'llama-server 未在运行';
}

function status() {
  return {
    running: isReady(),
    port,
    gpuLayers: nglUsed,
    modelFile: activeModel ? path.basename(activeModel) : null,
    binary: binaryExists(),
    lastUsed: lastUsed ? new Date(lastUsed).toISOString() : null,
    idleKillMs: IDLE_KILL_MS,
    backend: 'llama.cpp b12547 vulkan（官方构建）',
    models: listModels(),
  };
}

// 应用退出时清理子进程（正常退出路径）
process.on('exit', () => { appClosing = true; if (proc) try { proc.kill(); } catch { /* ignore */ } });
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => { appClosing = true; if (proc) try { proc.kill(); } catch { /* ignore */ } process.exit(0); });
}
// 启动时清理：应用重启遗留的孤儿进程（用 PID 文件精确识别——只杀自己上次启动的那个引擎）
const PID_FILE = path.join(BIN_DIR, 'llamaserver.pid');
try {
  if (fs.existsSync(PID_FILE)) {
    const lastPid = Number(fs.readFileSync(PID_FILE, 'utf8').trim());
    if (lastPid && !isReady()) {
      try { process.kill(lastPid, 'SIGKILL'); console.warn('[llamaserver] 清理上次遗留的引擎进程 PID ' + lastPid); } catch { /* 已退出 */ }
    }
    fs.rmSync(PID_FILE, { force: true });
  }
} catch { /* ignore */ }

/**
 * 与 llm.chat 同签名：通过 OpenAI 兼容协议调用 llama-server。
 */
async function chat(cfg, messages, options = {}) {
  const portP = await ensureRunning(cfg);
  // 请求进行中暂停空闲回收：否则慢请求（大模型加载/长推理）会消耗掉 10 分钟窗口，
  // 导致回答刚结束引擎就被当成「空闲」杀掉（此前误判为引擎崩溃/驱动问题）。
  if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  try {
    return await openaiChat(portP, cfg, messages, options);
  } finally {
    // 以「最后一次活动」重新计时，保证文档所说「10 分钟无请求后停止」的语义
    lastUsed = Date.now();
    if (isReady()) scheduleIdleKill();
  }
}

/** OpenAI 兼容协议客户端（内置，含内联工具调用兜底解析） */
async function openaiChat(portP, cfg, messages, options = {}) {
  const { extractInlineToolCalls } = require('./tool-parse.js');
  const baseUrl = `http://127.0.0.1:${portP}/v1`;

  const body = {
    model: 'default',
    messages,
    temperature: cfg.temperature ?? 0.2,
    stream: false,
    // Qwen3 系是思维链模型：Agent 场景关闭思考（推理写进 reasoning_content、正文为空，纯浪费 token）
    chat_template_kwargs: { enable_thinking: false },
  };
  if (options.tools?.length) body.tools = options.tools;
  if (options.maxTokens) body.max_tokens = options.maxTokens;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 180000);
  let res;
  try {
    res = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (e) {
    clearTimeout(timer);
    if (e.name === 'AbortError') throw new Error('模型响应超时');
    throw new Error(`无法连接推理引擎（端口 ${portP}）：${e.message}`);
  }
  clearTimeout(timer);

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`推理引擎返回 ${res.status}: ${text.slice(0, 300)}`);
  }
  const data = await res.json();
  const choice = data.choices?.[0];
  if (!choice) throw new Error('推理引擎返回了空响应');
  const content = choice.message?.content || '';
  let toolCalls = (choice.message?.tool_calls || []).map((tc) => ({
    id: tc.id || `call_${Math.random().toString(36).slice(2)}`,
    name: tc.function?.name,
    arguments: tc.function?.arguments,
  }));

  if (!toolCalls.length && content) {
    const knownNames = (options.tools || []).map((t) => t.function?.name).filter(Boolean);
    const extracted = extractInlineToolCalls(content, knownNames.length ? knownNames : null);
    if (extracted.length) {
      toolCalls = extracted.map((tc, i) => ({ id: `inline_${Date.now()}_${i}`, ...tc }));
    }
  }
  return { content, toolCalls, usage: data.usage || null };
}

module.exports = { chat, ensureRunning, stop, status, binaryExists, isReady, MODELS_DIR };
