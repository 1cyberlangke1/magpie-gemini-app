/** HTTP/2 ping watchdog for native transport connections.
 * Split from native-transport.ts by responsibility: this module owns ping
 * sequencing, ack deadlines and inbound-activity tracking; the transport
 * module owns stream lifecycle and failure handling via callbacks.
 */
import type http2 from "node:http2";

export interface NativePingWatchdogOptions {
  intervalMs: number;
  timeoutMs: number;
  isStopped: () => boolean;
  onFailure: () => void;
}

/** 输入：会话与回调；输出：看门狗实例；行为：仅在 ping 可用时启动定时器。 */
export class NativePingWatchdog {
  private timer: NodeJS.Timeout | null = null;
  private ackTimer: NodeJS.Timeout | null = null;
  private inFlight = false;
  private lastInboundAt = Date.now();
  private pingSeq = 0;
  private activePingSeq = 0;
  private readonly client: http2.ClientHttp2Session;
  private readonly options: NativePingWatchdogOptions;
  constructor(client: http2.ClientHttp2Session, options: NativePingWatchdogOptions) {
    this.client = client;
    this.options = options;
  }
  start(): void {
    const intervalMs = this.options.intervalMs;
    if (!Number.isInteger(intervalMs) || intervalMs <= 0 || typeof this.client.ping !== 'function') return;
    this.timer = setInterval(() => {
      if (this.options.isStopped() || this.client.closed || this.client.destroyed || this.client.connecting || this.inFlight) return;
      const seq = ++this.pingSeq;
      this.activePingSeq = seq;
      const pingStartedAt = Date.now();
      this.inFlight = true;
      let pingQueued = true;
      let sent: boolean;
      try {
        sent = this.client.ping((err) => {
          if (!pingQueued || seq !== this.activePingSeq) return;
          if (this.ackTimer) {
            clearTimeout(this.ackTimer);
            this.ackTimer = null;
          }
          this.inFlight = false;
          if (this.options.isStopped()) return;
          if (err) {
            if ((err as { code?: unknown }).code === 'ERR_HTTP2_PING_CANCEL') return;
            this.options.onFailure();
            return;
          }
          this.lastInboundAt = Date.now();
        });
      } catch {
        pingQueued = false;
        if (this.activePingSeq === seq) this.activePingSeq = 0;
        this.inFlight = false;
        return;
      }
      if (!sent) {
        pingQueued = false;
        if (this.activePingSeq === seq) this.activePingSeq = 0;
        this.inFlight = false;
        return;
      }
      if (Number.isInteger(this.options.timeoutMs) && this.options.timeoutMs > 0 && !this.options.isStopped() && this.isInFlight() && this.activePingSeq === seq) {
        this.armAckWatchdog(seq, pingStartedAt, this.options.timeoutMs);
      }
    }, intervalMs);
    this.timer.unref();
  }
  noteInbound(): void {
    this.lastInboundAt = Date.now();
  }
  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.ackTimer) {
      clearTimeout(this.ackTimer);
      this.ackTimer = null;
    }
    this.inFlight = false;
  }
  private isInFlight(): boolean {
    return this.inFlight;
  }
  private armAckWatchdog(seq: number, pingStartedAt: number, delayMs: number): void {
    this.ackTimer = setTimeout(() => {
      this.ackTimer = null;
      if (this.options.isStopped() || !this.inFlight || this.activePingSeq !== seq) return;
      const idleSinceInbound = Date.now() - this.lastInboundAt;
      if (this.lastInboundAt >= pingStartedAt && idleSinceInbound < this.options.timeoutMs) {
        this.armAckWatchdog(seq, pingStartedAt, Math.max(1, this.options.timeoutMs - idleSinceInbound));
        return;
      }
      this.options.onFailure();
    }, delayMs);
    this.ackTimer.unref();
  }
}
