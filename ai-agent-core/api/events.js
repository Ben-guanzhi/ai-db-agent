/**
 * SSE 事件流：把 Agent 进度、数据源事件、确认请求推给界面/客户端。
 * 同时服务拓扑 A（浏览器界面）与拓扑 B（SDK 客户端）。
 */
const { EventEmitter } = require('node:events');

class EventBus {
  constructor() {
    this.emitter = new EventEmitter();
    this.emitter.setMaxListeners(50);
    this.seq = 0;
  }

  publish(channel, event) {
    const payload = { seq: ++this.seq, at: new Date().toISOString(), ...event };
    this.emitter.emit(channel, payload);
    this.emitter.emit('*', { channel, ...payload });
    return payload;
  }

  subscribe(channel, fn) {
    this.emitter.on(channel, fn);
    return () => this.emitter.off(channel, fn);
  }

  /** 挂载一个 SSE 端点 */
  stream(res, channel, { heartbeatMs = 15000 } = {}) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(': connected\n\n');
    const send = (event) => {
      res.write(`event: ${event.type || 'message'}\n`);
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    };
    const off = this.subscribe(channel, send);
    const timer = setInterval(() => res.write(': ping\n\n'), heartbeatMs);
    const close = () => { off(); clearInterval(timer); try { res.end(); } catch { /* ignore */ } };
    res.on('close', close);
    return close;
  }
}

const bus = new EventBus();

module.exports = { EventBus, events: bus };
