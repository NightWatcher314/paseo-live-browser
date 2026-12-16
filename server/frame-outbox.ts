// Keep one unsent picture per viewer. A slow transport must not turn a live view into a replay.
export class FrameOutbox {
  private latest?: () => Promise<void>;
  private sending = false;
  private timer?: ReturnType<typeof setTimeout>;
  private last = -Infinity;

  constructor(
    private fps: () => number,
    private available: (now: number) => boolean,
  ) {}

  offer(send: () => Promise<void>) {
    this.latest = send;
    if (!this.timer) this.drain();
  }

  clear() {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.latest = undefined;
  }

  wake() {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.drain();
  }

  private drain() {
    if (this.sending || !this.latest) return;
    const now = performance.now();
    const delay = Math.ceil(1000 / this.fps() - (now - this.last));
    if (delay > 0 || !this.available(now)) {
      this.timer = setTimeout(() => this.wake(), delay > 0 ? delay : 80);
      this.timer.unref?.();
      return;
    }
    const send = this.latest;
    this.latest = undefined;
    this.sending = true;
    this.last = now;
    // A failed push drops that picture. The next offer always carries a fresh view.
    void send().catch(() => {}).finally(() => {
      this.sending = false;
      this.drain();
    });
  }
}
