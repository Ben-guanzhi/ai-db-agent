/**
 * SSE 事件流：把 Agent 进度、数据源事件、确认请求、规范化 Thread/Turn/Item 事件推给界面/客户端。
 * 同时服务拓扑 A（浏览器界面）与拓扑 B（SDK 客户端）。
 *
 * 批次 5 增强（Codex App Server「事件即一等公民」）：
 * - 事件总线维护全局与按 channel 的有限环形缓冲（默认 2000 条），每条事件带单调递增 `seq`（同时写 `id` 字段为 `ev_<seq>`）；
 * - SSE 重连支持 `Last-Event-ID` 请求头或 `?lastEventId=` 查询参数，先按序补发遗漏事件再实时订阅，避免断线丢事件；
 * - 若 `Last-Event-ID` 早于缓冲起点（回放缺口过大），先发一条 `replay_gap` 事件明确告知客户端重新拉取状态。
 */
const { EventEmitter } = require('node:events');

class EventBus {
  constructor({ bufferSize = 2000 } = {}) {
    this.emitter = new EventEmitter();
    this.emitter.setMaxListeners(50);
    this.seq = 0;
    this.bufferSize = Math.max(100, Number(bufferSize) || 2000);
    this.ring = new Map(); // channel -> Array<payload>（'*' 键存所有频道全量事件）
  }

  publish(channel, event) {
    const seq = ++this.seq;
    const payload = { seq, id: `ev_${seq}`, at: new Date().toISOString(), ...event };
    for (const key of new Set([channel, '*'])) {
      let list = this.ring.get(key);
      if (!list) { list = []; this.ring.set(key, list); }
      list.push(payload);
      if (list.length > this.bufferSize) list.splice(0, list.length - this.bufferSize);
    }
    this.emitter.emit(channel, payload);
    this.emitter.emit('*', { channel, ...payload });
    return payload;
  }

  subscribe(channel, fn) {
    this.emitter.on(channel, fn);
    return () => this.emitter.off(channel, fn);
  }

  /** 取 channel 上 seq > lastEventId 的历史事件；返回 { events, gap } */
  replaySince(channel, lastEventId) {
    const since = Number(lastEventId) || 0;
    const list = this.ring.get(channel) || [];
    if (!since || !list.length) return { events: [], gap: false };
    const oldest = list[0].seq;
    if (since < oldest - 1) {
      return { events: [], gap: true, oldestSeq: oldest };
    }
    return { events: list.filter((e) => e.seq > since), gap: false };
  }

  /** 挂载一个 SSE 端点（支持 Last-Event-ID 断线补发；opts.fromLastEventId 为布尔或数值覆盖） */
  stream(res, channel, { heartbeatMs = 15000, lastEventId = null } = {}) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const send = (event) => {
      const type = event.method ? event.method.replace(/\//g, '_') : (event.type || 'message');
      if (event.seq !== undefined) res.write(`id: ${event.seq}\n`);
      res.write(`event: ${type}\n`);
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    };

    res.write(': connected\n\n');
    if (lastEventId !== null && lastEventId !== undefined && lastEventId !== '') {
      const { events: replayed, gap, oldestSeq } = this.replaySince(channel, lastEventId);
      if (gap) {
        send({ type: 'replay_gap', reason: '请求的 Last-Event-ID 早于当前事件缓冲起点，请重新拉取会话状态', oldestSeq });
      } else {
        for (const e of replayed) send(e);
      }
    }

    const off = this.subscribe(channel, send);
    const timer = setInterval(() => res.write(': ping\n\n'), heartbeatMs);
    const close = () => { off(); clearInterval(timer); try { res.end(); } catch { /* ignore */ } };
    res.on('close', close);
    return close;
  }
}

const bus = new EventBus();

module.exports = { EventBus, events: bus };
