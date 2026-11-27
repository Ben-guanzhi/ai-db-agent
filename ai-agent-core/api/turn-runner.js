/**
 * 轮次执行器：把一轮 Agent 放到后台跑，进度实时发布到 SSE，
 * HTTP 立即返回 turnId（本地模型单轮可能几十秒到几分钟）。
 */
function startTurn({ sessions, events, runAgentTurn, sessionId, session, providers, question = '', resume = null, executor = null, confirmMode = 'agent', channel }) {
  const turn = sessions.createTurn(sessionId);
  turn.progress.onChange = (progress) => {
    events.publish(channel || sessionId, {
      type: 'progress',
      turnId: turn.id,
      sessionId,
      phase: progress.phase,
      text: progress.text || '',
      trace: progress.trace || [],
    });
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
      events.publish(channel || sessionId, {
        type: 'turn_done',
        turnId: turn.id,
        sessionId,
        status: turn.status,
        result,
        elapsedMs: turn.finishedAt - turn.startedAt,
      });
    } catch (e) {
      sessions.failTurn(turn, e);
      events.publish(channel || sessionId, {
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
