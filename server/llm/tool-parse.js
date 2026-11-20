/**
 * 工具调用解析 —— 从模型正文中提取内联 JSON 工具调用的兜底逻辑。
 * 独立模块：llamaserver 的 OpenAI 兼容客户端与单元测试共用。
 *
 * 识别形式：
 *   ```json ... ``` 代码块包裹的调用对象/数组
 *   {"name": "run_sql", "arguments": {...}}              —— 裸 JSON（括号配对扫描，支持嵌套）
 *   {"tool_calls": [{...}, ...]}                          —— 数组包装
 * 仅当 name 与已知工具名匹配时才认定是工具调用，避免误伤普通回答。
 */
function extractInlineToolCalls(content) {
  const KNOWN_TOOLS = new Set(['get_schema', 'run_sql']);
  const found = [];
  const seen = new Set();

  const pushSingle = (tc) => {
    if (!tc || typeof tc !== 'object') return;
    const name = tc.function?.name || tc.name;
    const args = tc.function?.arguments ?? tc.arguments ?? tc.parameters;
    if (!name || !KNOWN_TOOLS.has(name) || args === undefined) return;
    const argStr = typeof args === 'string' ? args : JSON.stringify(args);
    const key = `${name}::${argStr}`;
    if (seen.has(key)) return;
    seen.add(key);
    found.push({ name, arguments: argStr });
  };

  const pushParsed = (j) => {
    if (Array.isArray(j)) { for (const x of j) pushSingle(x); return; }
    if (!j || typeof j !== 'object') return;
    pushSingle(j);
    if (Array.isArray(j.tool_calls)) for (const tc of j.tool_calls) pushSingle(tc);
  };

  /** 从 start 的 { 开始做括号配对扫描（感知字符串转义），返回平衡的 JSON 片段或 null */
  const balancedSlice = (str, start) => {
    let depth = 0, inStr = false, esc = false;
    for (let i = start; i < str.length; i++) {
      const c = str[i];
      if (inStr) {
        if (esc) esc = false;
        else if (c === '\\') esc = true;
        else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') { inStr = true; continue; }
      if (c === '{') depth++;
      else if (c === '}') {
        depth--;
        if (depth === 0) return str.slice(start, i + 1);
      }
    }
    return null;
  };

  const candidates = [];
  // 1) 围栏代码块整体作为候选
  const fenceRe = /```(?:json)?\s*([\s\S]*?)```/g;
  let m;
  while ((m = fenceRe.exec(content)) !== null) candidates.push(m[1].trim());
  // 2) 裸对象：定位包含 "name" 键的 {，做配对扫描
  const nameRe = /["']name["']\s*:/g;
  while ((m = nameRe.exec(content)) !== null) {
    const braceIdx = content.lastIndexOf('{', m.index);
    if (braceIdx === -1) continue;
    const raw = balancedSlice(content, braceIdx);
    if (raw && raw.includes('"name"')) { candidates.push(raw); nameRe.lastIndex = braceIdx + raw.length; }
  }

  for (const c of candidates) {
    try { pushParsed(JSON.parse(c)); } catch { /* 不是合法 JSON，忽略 */ }
  }
  return found;
}

module.exports = { extractInlineToolCalls };
