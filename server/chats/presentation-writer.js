// A stalled presentation subscriber can recover from the next authoritative
// baseline. Host tool dispatch has different delivery semantics and stays separate.
export function createPresentationWriter(res, { maxBytes = 1024 * 1024, maxWaitMs = 2000 } = {}) {
  const pending = [];
  let bytes = 0, blocked = false, closed = false, timer;
  function dispose() {
    closed = true;
    clearTimeout(timer);
    res.off('drain', drain);
    pending.length = 0;
    bytes = 0;
  }
  function reconnect() {
    dispose();
    res.destroy();
  }
  function write(text) {
    if (res.write(text)) return;
    blocked = true;
    res.once('drain', drain);
  }
  function drain() {
    blocked = false;
    while (!closed && !blocked && pending.length) {
      const next = pending.shift();
      bytes -= next.size;
      write(next.text);
    }
    if (!pending.length) { clearTimeout(timer); timer = undefined; }
  }
  function send(body) {
    if (closed || res.destroyed || res.writableEnded) return;
    const text = 'data: ' + JSON.stringify(body) + '\n\n';
    // Node accepts the entire first write even when it returns false. Never
    // replay it on drain. This also permits a single large baseline.
    if (!blocked) return write(text);
    const frame = body.frame;
    const replaceable = !body.baseline && frame?.running && frame.live && !frame.fields && !frame.history && !frame.liveAppend;
    const key = replaceable ? JSON.stringify([frame.chatId, frame.epoch, frame.completedModelRounds,
      frame.live.phase, frame.live.currentTool, frame.live.toolProgress?.stage, frame.live.toolCallCount]) : null;
    if (key && pending.at(-1)?.key === key) bytes -= pending.pop().size;
    const size = Buffer.byteLength(text);
    if (bytes + size > maxBytes) return reconnect();
    pending.push({ text, size, key });
    bytes += size;
    timer ??= setTimeout(reconnect, maxWaitMs);
    timer.unref?.();
  }
  return { send, dispose, heartbeat() { if (!closed && !blocked && !res.destroyed) write(': ping\n\n'); } };
}
