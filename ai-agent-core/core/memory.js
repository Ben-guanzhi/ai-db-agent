/**
 * 会话记忆：超过 6 轮触发压缩，把历史压成 ≤300 字结构化记忆，
 * 控制上下文长度（本地小模型对长上下文尤其敏感）。
 *
 * 压缩失败或演示模式时退化为确定性裁剪，不影响主流程。
 */
const prompts = require('../prompts');

const COMPRESS_AFTER_PAIRS = 6;
const KEEP_TAIL = 8;

function pairCount(history = []) {
  return history.filter((m) => m.role === 'user').length;
}

function deterministicCompress(history) {
  const tail = history.slice(-KEEP_TAIL);
  const notes = history
    .filter((m) => m.role === 'user')
    .slice(-3)
    .map((m) => `- 用户曾问：${String(m.content).slice(0, 60)}`)
    .join('\n');
  return [
    {
      role: 'system',
      content: `【会话记忆】此前已完成 ${Math.max(0, pairCount(history) - tail.filter((m) => m.role === 'user').length)} 轮对话。${notes ? `\n${notes}` : ''}`,
    },
    ...tail,
  ];
}

/**
 * @param {object} opts
 * @param {Array} opts.history 已有历史（user/assistant 消息）
 * @param {object} opts.llmCfg
 * @param {Function} opts.callLLM (messages) => {content}
 * @returns {Promise<Array>} 压缩后的历史
 */
async function maybeCompress({ history = [], llmCfg, callLLM }) {
  if (pairCount(history) < COMPRESS_AFTER_PAIRS) return history;
  if (llmCfg?.provider === 'demo' || typeof callLLM !== 'function') return deterministicCompress(history);

  const transcript = history
    .map((m) => `${m.role === 'user' ? '用户' : '助手'}：${String(m.content || '').slice(0, 500)}`)
    .join('\n');
  try {
    const reply = await callLLM([
      { role: 'system', content: '你是会话记忆压缩器，只输出压缩后的纯文本记忆。' },
      { role: 'user', content: prompts.render('memory', { history: transcript }) },
    ]);
    const memory = String(reply?.content || '').trim();
    if (!memory) return deterministicCompress(history);
    return [
      { role: 'system', content: `【会话记忆】\n${memory.slice(0, 600)}` },
      ...history.slice(-KEEP_TAIL),
    ];
  } catch {
    return deterministicCompress(history);
  }
}

/**
 * 批次 4（非破坏性会话树压缩）：只生成摘要文本，由调用方把摘要作为 `summary` 节点挂到树上。
 * 绝不修改或删除原始消息节点。
 */
async function buildSummaryText({ history = [], llmCfg, callLLM }) {
  const textMsgs = history.filter((m) => m.role === 'user' || m.role === 'assistant');
  const det = deterministicCompress(textMsgs)[0].content.replace(/^【会话记忆】\s*/, '');
  if (llmCfg?.provider === 'demo' || typeof callLLM !== 'function') return det;

  const transcript = textMsgs
    .map((m) => `${m.role === 'user' ? '用户' : '助手'}：${String(m.content || '').slice(0, 500)}`)
    .join('\n');
  try {
    const reply = await callLLM([
      { role: 'system', content: '你是会话记忆压缩器，只输出压缩后的纯文本记忆。' },
      { role: 'user', content: prompts.render('memory', { history: transcript }) },
    ]);
    const text = String(reply?.content || '').trim();
    return text ? text.slice(0, 600) : det;
  } catch {
    return det;
  }
}

module.exports = { maybeCompress, buildSummaryText, pairCount, deterministicCompress, COMPRESS_AFTER_PAIRS, KEEP_TAIL };
