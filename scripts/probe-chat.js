/**
 * 排查脚本：用 UTF-8 安全的方式跑一轮 Agent（curl 在 Git Bash 里会把中文变成非法 UTF-8）。
 * 用法：node scripts/probe-chat.js "统计各部门人数和平均薪资" [providerId]
 */
const PROVIDER_RO = '71cf48a2-9b47-4afc-9bd4-e52c777d8ed9';
const PROVIDER_RW = '28918c88-1612-4eca-90b7-ccc717a9a839';

const BASE = process.env.AGENT_BASE || 'http://127.0.0.1:3820';
const question = process.argv[2] || '统计各部门人数和平均薪资';
const providerIds = (process.argv[3] || PROVIDER_RO).split(',').map((s) => s.trim()).filter(Boolean);
const sessionId = process.argv[4] || 'probe';
const PROVIDER_NAMES = { [PROVIDER_RO]: 'RO', [PROVIDER_RW]: 'RW' };
console.log('PROVIDERS:', providerIds.map((p) => PROVIDER_NAMES[p] || p).join(', '), '| session:', sessionId);

async function j(path, opts = {}) {
  const res = await fetch(BASE + path, { headers: { 'Content-Type': 'application/json; charset=utf-8' }, ...opts });
  const text = await res.text();
  try { return { status: res.status, body: JSON.parse(text) }; } catch { return { status: res.status, body: text }; }
}

(async () => {
  await j('/api/chat/reset', { method: 'POST', body: JSON.stringify({ sessionId }) });
  const t0 = Date.now();
  const r = await j('/api/chat/sync', {
    method: 'POST',
    body: JSON.stringify({ sessionId, message: question, providerIds }),
  });
  const ms = Date.now() - t0;
  const d = r.body || {};
  console.log('QUESTION:', question);
  console.log('STATUS:', d.status, 'route=', d.meta?.route, 'model=', d.meta?.modelFile, 'steps=', d.meta?.steps, `${ms}ms`);
  console.log('\n--- TRACE ---');
  for (const t of d.trace || []) {
    const payload = typeof t.payload === 'object' ? JSON.stringify(t.payload) : t.payload;
    console.log(`[${t.type}] ${t.title || ''} ${t.sql ? `\n  SQL: ${t.sql}` : ''} ${payload && !t.sql ? `\n  ${String(payload).slice(0, 300)}` : ''}`);
  }
  console.log('\n--- ANSWER ---');
  console.log(d.answer);
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
