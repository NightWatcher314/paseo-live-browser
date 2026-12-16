const profiles = [
  { fps: 6, quality: 40, scale: 0.5 },
  { fps: 12, quality: 50, scale: 0.7 },
  { fps: 18, quality: 60, scale: 0.85 },
  { fps: 24, quality: 70, scale: 1 },
  { fps: 30, quality: 80, scale: 1 },
] as const;

type Flight = { seq: number; at: number; bytes: number; settled: boolean };
const MAX_FRAMES = 6;
const PROBE_MS = 1000;
const DOWN_MS = 800;
const UP_MS = 4000;

/** One viewer's feedback loop. Transport acceptance alone does not imply the image was displayed. */
export class StreamPacing {
  private level = 3;
  private readonly pending: Flight[] = [];
  private lastChange = -Infinity;
  private lastSample = -Infinity;
  private baseline = Infinity;
  private latency?: number;
  private slow = 0;
  private healthySince?: number;

  get profile() { return profiles[this.level]; }
  get latencyMs() { return this.latency; }

  private get full() {
    return this.pending.length >= MAX_FRAMES || this.pending.reduce((sum, frame) => sum + frame.bytes, 0) >= 512 * 1024;
  }

  canSend(now: number): boolean {
    return !this.full || now - this.pending[this.pending.length - 1].at >= PROBE_MS;
  }

  sent(seq: number, now: number, bytes: number, settled = false): void {
    // Only an empty pipe can be idle. Delayed acknowledgements during congestion are not an idle gap.
    if (!this.pending.length && now - this.lastSample > PROBE_MS) {
      this.slow = 0;
      this.healthySince = undefined;
      this.baseline = Infinity;
    }
    // Even without feedback, allow an occasional probe and keep the ledger bounded.
    if (this.full && !settled && now - this.lastChange >= DOWN_MS) this.step(-1, now);
    if (this.pending.length >= MAX_FRAMES) this.pending.shift();
    this.pending.push({ seq, at: now, bytes, settled });
  }

  ack(seq: number, now: number, decodeMs: number, heldMs: number): boolean {
    const index = this.pending.findIndex(frame => frame.seq === seq);
    if (index < 0) return false;
    const saturated = this.full;
    const frame = this.pending[index];
    this.pending.splice(0, index + 1);
    // A full-quality still is deliberately larger. Don't use it to tune motion.
    if (frame.settled || frame.at < this.lastChange) return true;

    const delay = Math.max(0, now - frame.at - heldMs);
    this.latency = Math.round(this.latency === undefined ? delay : this.latency * 0.75 + delay * 0.25);
    // Allow a new path (e.g. Wi-Fi to cellular) to raise the floor slowly, but not while backed up.
    const drift = saturated ? 0 : Math.min(1000, now - this.lastSample) * 0.02;
    this.baseline = Math.min(this.baseline + drift, delay);
    this.lastSample = now;
    const queueMs = delay - this.baseline;
    const period = 1000 / this.profile.fps;
    const overloaded = queueMs > 100 || decodeMs > period;
    this.slow = overloaded ? this.slow + 1 : 0;
    if (this.slow >= 2 && now - this.lastChange >= DOWN_MS) {
      this.step(-1, now);
    } else if (queueMs < 45 && decodeMs < period * 0.65) {
      this.healthySince ??= now;
      if (now - this.healthySince >= UP_MS) this.step(1, now);
    } else {
      this.healthySince = undefined;
    }
    return true;
  }

  private step(direction: -1 | 1, now: number): void {
    const next = this.level + direction;
    if (!profiles[next]) return;
    this.level = next;
    this.lastChange = now;
    this.slow = 0;
    this.healthySince = undefined;
  }
}
