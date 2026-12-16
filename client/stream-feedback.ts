import type { FrameFeedback, FrameStreamEvent } from '../shared/screencast';

type Frame = NonNullable<FrameStreamEvent['frame']>;
type Receipt = Omit<FrameFeedback, 'workspaceId' | 'viewerId'>;
const now = () => globalThis.performance?.now() ?? Date.now();

/** One subscription, one acknowledgement in flight and one replaceable trailing receipt. */
export function watchStream(send: (receipt: Receipt) => Promise<unknown>) {
  let last: { frame: Frame; received: number; interval: number | null } | undefined;
  let pending: { streamId: string; seq: number; decodeMs: number; loaded: number } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let sending = false, stopped = false, sentAt = -Infinity;
  const samples: { at: number; size: number }[] = [];
  function prune(at: number) {
    while (samples.length && samples[0].at <= at - 1000) samples.shift();
  }
  function flush() {
    if (stopped || sending || timer || !pending) return;
    const remaining = 100 - (now() - sentAt);
    if (remaining > 0) {
      timer = setTimeout(() => { timer = undefined; flush(); }, Math.ceil(remaining));
      return;
    }
    const { loaded, ...receipt } = pending;
    pending = undefined;
    sending = true;
    sentAt = now();
    // Newer feedback supersedes a lost acknowledgement. Never block the input queue on it.
    void send({ ...receipt, heldMs: sentAt - loaded }).catch(() => {}).finally(() => { sending = false; flush(); });
  }
  return {
    received(frame: Frame) {
      const at = now();
      prune(at);
      samples.push({ at, size: frame.dataUrl.length });
      last = { frame, received: at, interval: last ? at - last.received : null };
    },
    loaded(frame: Frame) {
      if (stopped || last?.frame !== frame || !frame.stream) return;
      const loaded = now();
      pending = { streamId: frame.stream.id, seq: frame.stream.seq, decodeMs: loaded - last.received, loaded };
      flush();
    },
    metrics() {
      if (!last) return null;
      const { frame, interval } = last;
      prune(now());
      return {
        latency: frame.stream?.latencyMs == null ? null : Math.round(frame.stream.latencyMs),
        interval, kilobytes: Math.round(frame.dataUrl.length / 1024), scale: frame.stream?.scale ?? frame.scale ?? null,
        stream: { fps: frame.stream?.fps, kbps: Math.round(samples.reduce((sum, sample) => sum + sample.size, 0) / 1024) },
        degraded: false,
      };
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
      pending = last = undefined;
    },
  };
}
