/**
 * Agent Core 公共入口：编排运行时（与具体数据库解耦）。
 * 既可被服务端装配（curl/界面），也可被 SDK 客户端远程调用。
 */
const config = require('./infra/config');
const audit = require('./infra/audit');
const confirm = require('./core/confirm');
const sessions = require('./core/session');
const { manager } = require('./registry/provider-manager');
const { registry } = require('./registry/tool-registry');
const { pipeline, GuardPipeline } = require('./registry/guard-pipeline');
const { runAgentTurn } = require('./core/agent-loop');
const { route, assessComplexity } = require('./core/router');
const { createTrace } = require('./infra/trace');
const { startTurn } = require('./api/turn-runner');
const { events } = require('./api/events');
// v5 #13：semantic profile 消费 + 内核风险直连/回退（均为可选注入）。
const semanticProfile = require('./core/semantic-profile');
const kernelRisk = require('./core/kernel-risk');
const embeddedKernel = require('./transport/embedded-kernel');

async function init() {
  await manager.init();
  return { providers: manager.list(), tools: registry.snapshot(), guard: pipeline.describe() };
}

module.exports = {
  init,
  config,
  audit,
  confirm,
  sessions: sessions.store,
  providers: manager,
  tools: registry,
  guard: pipeline,
  GuardPipeline,
  runAgentTurn,
  route,
  assessComplexity,
  createTrace,
  startTurn,
  events,
  semanticProfile,
  kernelRisk,
  embeddedKernel,
};
