/**
 * 轻量追踪：记录一轮 Agent 的耗时结构（路由 / 提示词 / LLM / 工具 / 执行）。
 * 前端把它展示为执行轨迹，便于判断慢在哪一层。
 */
function createTrace(label = 'turn') {
  const spans = [];
  const startedAt = Date.now();
  let seq = 0;

  async function span(name, fn, detail = null) {
    const start = Date.now();
    const id = `${label}.${++seq}`;
    try {
      const result = await fn();
      spans.push({ id, name, status: 'ok', ms: Date.now() - start, detail });
      return result;
    } catch (e) {
      spans.push({ id, name, status: 'error', ms: Date.now() - start, detail, error: String(e.message || e) });
      throw e;
    }
  }

  function mark(name, detail = null) {
    spans.push({ id: `${label}.${++seq}`, name, status: 'ok', ms: 0, detail });
  }

  function summary() {
    return { label, totalMs: Date.now() - startedAt, spans };
  }

  return { span, mark, summary };
}

module.exports = { createTrace };
