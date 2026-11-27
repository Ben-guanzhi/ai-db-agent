/**
 * 工具调用解析 —— 从模型正文中提取内联 JSON 工具调用的兜底逻辑。
 * 小模型经常不在 tool_calls 字段而直接在正文里写 JSON，这里是最后一道兼容层。
 *
 * 识别形式：
 *   ```json ... ``` 代码块包裹的调用
 *   {"name": "...", "arguments": {...}}           裸 JSON（括号配对扫描）
 *   {"tool_calls": [{...}]}                       数组包装
 *   【工具】name【参数】{...}                      Qwen 等模板文本（名字在 JSON 外）
 * 仅当 name 与已知工具名匹配时才认定，避免误伤普通回答。
 *
 * @param {string} content
 * @param {Iterable<string>} [knownTools] 已知工具名集合；不传则按命名规则宽松匹配
 */
function extractInlineToolCalls(content, knownTools) {
  const known = knownTools
    ? (knownTools instanceof Set ? knownTools : new Set(knownTools))
    : null;
  const found = [];
  const seen = new Set();

  const isKnown = (name) => {
    if (!name) return false;
    if (known) return known.has(name);
    return /^[A-Za-z0-9_-]{1,64}$/.test(name);
  };

  const pushSingle = (tc) => {
    if (!tc || typeof tc !== 'object') return;
    const name = tc.function?.name || tc.name;
    const args = tc.function?.arguments ?? tc.arguments ?? tc.parameters;
    if (!isKnown(name) || args === undefined) return;
    const argStr = typeof args === 'string' ? args : JSON.stringify(args);
    const key = `${name}::${argStr}`;
    if (seen.has(key)) return;
    seen.add(key);
    found.push({ name, arguments: argStr });
  };

  const pushNamed = (name, argStr) => {
    if (!isKnown(name) || argStr === undefined) return;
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

  const balancedSlice = (str, start) => {
    let depth = 0;
    let inStr = false;
    let esc = false;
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
  const fenceRe = /```(?:json)?\s*([\s\S]*?)```/g;
  let m;
  while ((m = fenceRe.exec(content)) !== null) candidates.push(m[1].trim());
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

  // Qwen 模板文本：【工具】run_sql__x【参数】{"sql":"..."}（也可能换行/加冒号）
  const cnRe = /【\s*(?:工具|工具调用|工具名|tool|call)\s*】\s*:?\s*([A-Za-z0-9_\-.:]+)/gi;
  let cn;
  while ((cn = cnRe.exec(content)) !== null) {
    const tail = content.slice(cnRe.lastIndex, cnRe.lastIndex + 60);
    const mark = tail.match(/^\s*[【\[]?\s*(?:参数|参数值|arguments?|args|params?)\s*[】\]]?\s*:?\s*/i);
    const argStart = cnRe.lastIndex + (mark ? mark[0].length : 0);
    const brace = content.indexOf('{', argStart);
    // 参数 JSON 必须紧跟在名字之后，否则不认为是一次调用
    if (brace === -1 || brace - argStart > 200) continue;
    const raw = balancedSlice(content, brace);
    if (!raw) continue;
    pushNamed(cn[1], raw);
  }

  return found;
}

module.exports = { extractInlineToolCalls };
