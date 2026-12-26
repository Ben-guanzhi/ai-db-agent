/**
 * 轮次执行器：把一轮 Agent 放到后台跑，进度实时发布到 SSE，
 * HTTP 立即返回 turnId（本地模型单轮可能几十秒到几分钟）。
 *
 * 批次 5（Codex App Server 风格）：
 * 除原有 `progress` / `turn_done` / `turn_error` 事件（保持前端与既有客户端兼容）外，
 * 每个 turn 同步产出规范化 `Thread / Turn / Item` 事件流（`method: 'thread/started' | 'turn/started' | 'item/started' ...`），
 * 写入同一个 `channel`（携带单调 `seq` 游标）与全局 `'*'` 频道，支持 `Last-Event-ID` 断线重连补发。
 */
const { ThreadEventNormalizer } = require('../core/thread-protocol');

function startTurn({ sessions, events, runAgentTurn, sessionId, session, providers, question = '', resume = null, executor = null, confirmMode = 'agent', channel }) {
  const turn = sessions.createTurn(sessionId);
  const ch = channel || sessionId;
  const norm = new ThreadEventNormalizer({
    threadId: sessionId,
    turnId: turn.id,
    includeThreadStarted: !session._threadStartedEmitted,
    emit: (frame) => {
      // frame 带 method 字段，前端可区分；seq 由 EventBus 注入
      events.publish(ch, { ...frame });
    },
  });
  session._threadStartedEmitted = true;

  norm.start(question || session.pending?.question || '（恢复确认队列）');

  turn.progress.onChange = (progress) => {
    events.publish(ch, {
      type: 'progress',
      turnId: turn.id,
      sessionId,
      phase: progress.phase,
      text: progress.text || '',
      trace: progress.trace || [],
    });
    try { norm.onProgress(progress); } catch { /* 规范化事件异常不影响主流程 */ }
  };

  (async () => {
    try {
      const result = await runAgentTurn({
        session,
        question,
        providers,
        resume,
        progress: turn.progress,
        executor,
        confirmMode,
      });
      sessions.finishTurn(turn, result);
      try { norm.finish(result); } catch { /* ignore */ }
      events.publish(ch, {
        type: 'turn_done',
        turnId: turn.id,
        sessionId,
        status: turn.status,
        result,
        elapsedMs: turn.finishedAt - turn.startedAt,
      });
    } catch (e) {
      sessions.failTurn(turn, e);
      try { norm.finish({}, { error: e }); } catch { /* ignore */ }
      events.publish(ch, {
        type: 'turn_error',
        turnId: turn.id,
        sessionId,
        error: turn.error,
      });
    }
  })();

  return turn;
}

module.exports = { startTurn };
