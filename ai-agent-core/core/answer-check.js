/**
 * deep 档回答的确定性校验（不依赖模型自觉）。
 *
 * 小模型对「多点约束」不稳定：依据常常只写一行、交叉核对整段漏掉。
 * 这里只查两件可机械判定的事，不评估内容对错：
 *  1. 依据逐行数量是否对齐本轮的结果集：优先取与依据条数一致的那条查询，对不上再取最大行数
 *     （COUNT 之类的核对查询只回 1 行，不能拿来当基准）；
 *  2. 是否有一句交叉核对（合计/核对 … = …）。
 * 不达标由 agent-loop 补写一次，仍不达标则保留原答案并记录 trace。
 */
const SECTIONS = ['结论', '依据', '观察', '局限'];

/** 取出某一节的内容（从「名称：」到下一个已知节标题） */
function extractSection(text, name) {
  const lines = String(text || '').split(/\r?\n/);
  const head = new RegExp(`^${name}[：:]`);
  const start = lines.findIndex((l) => head.test(l.trim()));
  if (start < 0) return '';
  const body = [lines[start].trim().replace(/^[^：:]*[：:]/, '')];
  for (let i = start + 1; i < lines.length; i++) {
    const t = lines[i].trim();
    if (SECTIONS.some((s) => new RegExp(`^${s}[：:]`).test(t))) break;
    body.push(lines[i]);
  }
  return body.join('\n').trim();
}

/** 依据里的数据行数：带数字的列表行，或「名称：数值」形式的行 */
function basisRowCount(basis) {
  if (!basis) return 0;
  return basis.split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/^(口径|核对|交叉|合计)/.test(l))
    .filter((l) => /\d/.test(l))
    .filter((l) => /^[-*•]\s*\S/.test(l) || /^[^：:\s][^：:]{0,24}[：:]/.test(l))
    .length;
}

/**
 * 依据基准行数 + 缺口一次算完；补写后按新答案重新对齐。
 * 一轮里可能跑出不同规模的结果集（4 行的分组统计 + 1 行的 COUNT 核对），
 * 所以按「最后一次查询」或「最大行数」都不全对：优先选与依据实际条数一致的那条，都对不上再取最大。
 * 依据只有 1 行时不参与匹配——单行依据（漏写其余分组）会因此对上 1 行的 COUNT 查询而被判通过。
 * @param {string} answer 模型最终回答
 * @param {number[]} rowCounts 本轮每条成功查询的行数
 * @returns {{expectedRows: number, issues: string[]}} issues 为空 = 通过
 */
function checkAnswer(answer, rowCounts) {
  const text = String(answer || '');
  const basis = extractSection(text, '依据');
  const rows = basisRowCount(basis);
  const counts = (rowCounts || []).map((n) => Number(n) || 0).filter((n) => n > 0);
  const expectedRows = rows > 1 && counts.includes(rows) ? rows : Math.max(0, ...counts);

  const issues = [];
  if (!basis) issues.push('缺少依据小节');
  if (expectedRows > 0 && rows !== expectedRows) issues.push(`依据 ${rows} 行，应为 ${expectedRows} 行`);
  if (!/(核对|交叉验证)/.test(text) && !/(合计|总计)[^\n。]{0,40}[=＝][^\n。]{0,20}\d/.test(text)) {
    issues.push('缺少交叉核对句');
  }
  return { expectedRows, issues };
}

function repairPrompt(expectedRows) {
  return [
    '[系统] 格式校验未通过，请只重写最终回答，不要调用工具，不要解释。',
    expectedRows > 0
      ? `依据必须逐行列出查询返回的 ${expectedRows} 行数据，每行以「- 」开头并写该行的实际数值（如「- 人事部：1 人／平均 17000 元／合计 17000 元」）。`
      : '依据必须逐行列出查询返回的数据，每行以「- 」开头并写实际数值。',
    '依据末尾必须有一句交叉核对，写成「… = …」的等式（如「各部门人数合计 8 = 总人数 8」），数字用本次结果里的真实值。',
    '保留原回答里已算对的数字，不要新增结果里没有的数字。',
  ].join('');
}

module.exports = { checkAnswer, repairPrompt, extractSection, basisRowCount };
