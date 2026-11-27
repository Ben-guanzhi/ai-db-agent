/**
 * LLM 客户端 —— 仅本地部署的开源模型。
 *
 *  - demo:        内置确定性规则引擎（无需模型，完整演示 Agent 协议流程）
 *  - llamaserver: llama.cpp Vulkan 托管子进程（GPU 加速，OpenAI 兼容协议）
 *
 * 代码层不提供任何云端 API 配置入口：provider 只能是这两个之一。
 */
const { extractInlineToolCalls } = require('./tool-parse');

const PROVIDERS = ['demo', 'llamaserver'];

async function chat(cfg, messages, options = {}) {
  const provider = cfg?.provider;
  if (provider === 'demo') {
    const { demoChat } = require('./demo');
    return demoChat(messages, options);
  }
  if (provider === 'llamaserver') {
    const llamaserver = require('./llamaserver');
    return llamaserver.chat(cfg, messages, options);
  }
  throw new Error(`未知的模型 provider: ${provider}（只允许本地模型）`);
}

function engineStatus() {
  const llamaserver = require('./llamaserver');
  return llamaserver.status();
}

module.exports = { chat, engineStatus, extractInlineToolCalls, PROVIDERS };
