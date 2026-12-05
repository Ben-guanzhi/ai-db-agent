/**
 * v6 #12：ai-db-agent 5.0 advice 消费测试（Gate 18 JS 镜像）。
 * 纯逻辑测试，无网络/数据库依赖。
 */
const assert = require('node:assert/strict');
const { checkAdviceSafety, consumeAdvice, MIN_CONFIDENCE } = require('./advice');

// 合法建议（只建议、带依据、置信度达标、可执行=false、intent=SUGGEST）。
function validAdvice(over = {}) {
  return {
    advice_id: 'adv-1',
    kind: 1, // QUERY
    intent: 1, // SUGGEST
    summary: '建议补索引',
    rationale: '单列查询频繁',
    confidence: 0.82,
    evidence: [{ source: 'schema.meta', field: 'schema=users table=users column=id', detail: '频繁单列查询' }],
    expiresAt: new Date(Date.now() + 86400000).toISOString(),
    ...over,
  };
}

function testCheck(name, advice, wantCompliant) {
  const { compliant, reason } = checkAdviceSafety(advice);
  assert.strictEqual(compliant, wantCompliant, `${name}: compliant=${compliant} (reason=${reason})`);
}

async function main() {
  let passed = 0;
  const t = async (name, fn) => {
    await fn();
    console.log(`  ok - ${name}`);
    passed++;
  };

  await t('合法建议合规', () => testCheck('合法建议', validAdvice(), true));

  await t('mask 建议引用非空策略', () => {
    testCheck('mask 引用策略', validAdvice({ kind: 2, maskingPolicyId: 'mp-ssn' }), true);
  });

  await t('mask 建议缺策略被拒', () => {
    testCheck('mask 缺策略', validAdvice({ kind: 2 }), false);
  });

  await t('executable=true 硬拒绝', () => {
    testCheck('executable 拒绝', validAdvice({ executable: true }), false);
  });

  await t('intent 非 SUGGEST 拒绝', () => {
    testCheck('intent 拒绝', validAdvice({ intent: 0 }), false);
  });

  await t('置信度低于阈值拒绝', () => {
    testCheck('低置信度拒绝', validAdvice({ confidence: MIN_CONFIDENCE - 0.01 }), false);
  });

  await t('无依据拒绝', () => {
    testCheck('无依据拒绝', validAdvice({ evidence: [] }), false);
  });

  await t('过期建议拒绝', () => {
    testCheck('过期拒绝', validAdvice({ expiresAt: '2000-01-01T00:00:00Z' }), false);
  });

  await t('MASK 建议合规', () => {
    testCheck('mask 合规', validAdvice({ kind: 2, maskingPolicyId: 'mp-email' }), true);
  });

  await t('consume 只采纳合规建议', () => {
    const advices = [validAdvice(), validAdvice({ advice_id: 'adv-2' })];
    const { compliant, adopted, skipped } = consumeAdvice({ advices });
    assert.strictEqual(compliant, true);
    assert.strictEqual(adopted.length, 2);
    assert.strictEqual(skipped.length, 0);
  });

  await t('consume 含不合规建议时标注不合规', () => {
    const advices = [validAdvice(), validAdvice({ confidence: 0.3, evidence: [] })];
    const { compliant, adopted, skipped } = consumeAdvice({ advices });
    assert.strictEqual(compliant, false);
    assert.strictEqual(adopted.length, 1);
    assert.strictEqual(skipped.length, 1);
  });

  await t('consume takeFirst 只取首条', () => {
    const advices = [validAdvice(), validAdvice()];
    const { adopted, skipped } = consumeAdvice({ advices, takeFirst: true });
    assert.strictEqual(adopted.length, 1);
    assert.strictEqual(skipped.length, 1);
  });

  await t('consume 不调用执行钩子（只建议）', async () => {
    let executed = false;
    const { adopted } = consumeAdvice({
      advices: [validAdvice()],
      takeFirst: true,
      riskGate: async () => { executed = true; return { level: 'low' }; },
    });
    assert.strictEqual(adopted.length, 1);
    assert.strictEqual(executed, false, 'advice 永不自动执行');
  });

  await t('consume 全不合规时无采纳', () => {
    const advices = [validAdvice({ executable: true }), validAdvice({ intent: 0 })];
    const { compliant, adopted, skipped } = consumeAdvice({ advices });
    assert.strictEqual(compliant, false);
    assert.strictEqual(adopted.length, 0);
    assert.strictEqual(skipped.length, 2);
  });

  console.log(`\n${passed} test(s) passed`);
}

main().catch((e) => { console.error(e); process.exit(1); });
