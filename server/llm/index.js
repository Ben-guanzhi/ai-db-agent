/**
 * LLM 客户端 —— 仅支持本地部署的开源大模型
 *
 * 两种 provider：
 *  - demo:        内置确定性规则引擎，无需任何模型即可演示完整工具调用流程
 *  - llamaserver: 唯一真实推理引擎 —— llama.cpp 官方 Vulkan 构建（bin/llamaserver/）
 *                 作为托管子进程运行，GPU 加速，OpenAI 兼容协议访问
 *
 * 明确不支持云端 API 与外部推理服务：模型只来自本应用 models/ 目录。
 */
const { extractInlineToolCalls } = require('./tool-parse.js');

/** 允许的 provider 列表（用于配置校验） */
const PROVIDERS = ['demo', 'llamaserver'];

async function chat(cfg, messages, options = {}) {
  const { provider } = cfg;
  if (provider === 'demo') {
    const { demoChat } = require('./demo-agent');
    return demoChat(messages, options);
  }
  if (provider === 'llamaserver') {
    const llamaserver = require('./llamaserver');
    return llamaserver.chat(cfg, messages, options);
  }
  throw new Error(`未知的模型 provider: ${provider}`);
}

/** 探测托管引擎状态（供前端「模型状态」按钮） */
async function engineStatus() {
  const llamaserver = require('./llamaserver');
  return llamaserver.status();
}

module.exports = { chat, engineStatus, extractInlineToolCalls, PROVIDERS };
