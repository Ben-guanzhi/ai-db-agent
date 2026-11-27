/**
 * 排查脚本：走真实 UI 流程（/api/chat + 轮询），同一会话连续多轮，带会话历史。
 * 用法：node scripts/probe-turns.js "问题1" "问题2" ...
 * 环境变量：PROVIDERS=id1,id2  SESSION=probe
 */
const BASE = process.env.AGENT_BASE || 'http://127.0.0.1:3820';
const RO = '71cf48a2-9b47-4afc-9bd4-e52c777d8ed9';
const providerIds = (process.env.PROVIDERS || RO).split(',').map((s) => s.trim()).filter(Boolean);
const sessionId = process.env.SESSION || 'probe-turns';

async function j(path, opts = {}) {
  const res = await fetch(BASE + path, { headers: { 'Content-Type': 'application/json; charset=utf-8' }, ...opts });
  const text = await res.text();
  try { return { status: res.status, body: JSON.parse(text) }; } catch { return { status: res.status, body: text }; }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function printTurn(question, d, ms) {
  console.log('\n================================================');
  console.log('Q:', question);
  console.log('route=', d.meta?.route, 'prompt=', d.meta?.promptTemplate || '(system.main)', 'temp=', d.meta?.temperature, 'model=', d.meta?.modelFile, 'steps=', d.meta?.steps, 'check=', d.meta?.answerCheck || '-', `(${ms}ms)`, 'status=', d.status);
  for (const t of d.trace || []) {
    if (t.type === 'sql') console.log('SQL:', t.sql);
    else if (t.type === 'tool') console.log('TOOL:', t.title, t.payload || '');
    else if (t.type === 'error' || t.type === 'blocked') console.log(t.type.toUpperCase() + ':', typeof t.payload === 'string' ? t.payload : JSON.stringify(t.payload));
    else if (t.type === 'result') console.log('RESULT:', typeof t.payload === 'string' ? t.payload : JSON.stringify(t.payload));
    else if (t.type === 'check') console.log('CHECK:', t.title, typeof t.payload === 'string' ? t.payload : JSON.stringify(t.payload));
  }
  console.log('ANSWER:', d.answer);
}

(async () => {
  const questions = process.argv.slice(2);
  await j('/api/chat/reset', { method: 'POST', body: JSON.stringify({ sessionId }) });
  for (const q of questions) {
    const t0 = Date.now();
    const start = await j('/api/chat', { method: 'POST', body: JSON.stringify({ sessionId, message: q, providerIds }) });
    if (start.status !== 200) { console.log('START FAILED', start.status, JSON.stringify(start.body)); return; }
    let payload;
    for (;;) {
      await sleep(1000);
      payload = (await j(`/api/chat/turn/${encodeURIComponent(start.body.turnId)}`)).body;
      if (payload.status !== 'running') break;
      if (Date.now() - t0 > 600000) { console.log('TIMEOUT'); return; }
    }
    if (payload.error) { console.log('TURN ERROR:', payload.error); continue; }
    printTurn(q, payload.result || {}, Date.now() - t0);
  }
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
