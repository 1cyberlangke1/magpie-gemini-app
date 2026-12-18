/** Bounded FIFO queue for native transport events.
 * Split from native-transport.ts by responsibility: this module owns frame
 * buffering, single-waiter delivery, queue byte accounting and terminal
 * state; the transport module owns the live HTTP/2 stream and lifecycle.
 */
import { fault } from "./oauth-client-defaults.ts";
import type { FaultError } from "./oauth-client-defaults.ts";

export type NativeTransportEvent =
  | { type: 'headers'; httpStatus: number | null }
  | { type: 'frame'; bytes: Buffer }
  | { type: 'end'; httpStatus: number | null; grpcStatus: number | null };
export interface NativeTransportEventIterator {
  [Symbol.asyncIterator](): NativeTransportEventIterator;
  next(): Promise<IteratorResult<NativeTransportEvent>>;
  return(): Promise<IteratorResult<NativeTransportEvent>>;
}
interface QueueWaiting {
  resolve: (result: IteratorResult<NativeTransportEvent>) => void;
  reject: (reason?: unknown) => void;
}

/** 输入：字节上限与 return 回调；输出：异步迭代队列；行为：仅一个等待者，超限由调用方失败。 */
export class NativeTurnEventQueue implements AsyncIterator<NativeTransportEvent> {
  error: FaultError | null = null;
  closed = false;
  private items: Array<NativeTransportEvent | undefined> = [];
  private itemHead = 0;
  private queued = 0;
  private waiting: QueueWaiting | null = null;
  private endedFlag = false;
  private readonly onReturn: () => void;
  private readonly queuedBytesLimit: number;
  constructor(queuedBytesLimit: number, options: { onReturn: () => void }) {
    this.queuedBytesLimit = queuedBytesLimit;
    this.onReturn = options.onReturn;
  }
  [Symbol.asyncIterator](): this {
    return this;
  }
  next(): Promise<IteratorResult<NativeTransportEvent>> {
    if (this.itemHead < this.items.length) {
      const value = this.items[this.itemHead] as NativeTransportEvent;
      this.items[this.itemHead] = undefined;
      this.itemHead++;
      if (this.itemHead === this.items.length) {
        this.items.length = 0;
        this.itemHead = 0;
      } else if (this.itemHead >= 64 && this.itemHead * 2 >= this.items.length) {
        this.items.splice(0, this.itemHead);
        this.itemHead = 0;
      }
      this.queued -= 'bytes' in value ? value.bytes.length : 0;
      return Promise.resolve({ value, done: false });
    }
    if (this.error) return Promise.reject(this.error);
    if (this.endedFlag || this.closed) return Promise.resolve({ done: true } as IteratorResult<NativeTransportEvent>);
    if (this.waiting) return Promise.reject(fault("NATIVE_READER_BUSY", 502));
    return new Promise<IteratorResult<NativeTransportEvent>>((resolve, reject) => {
      this.waiting = { resolve, reject };
    });
  }
  return(): Promise<IteratorResult<NativeTransportEvent>> {
    this.onReturn();
    return Promise.resolve({ done: true } as IteratorResult<NativeTransportEvent>);
  }
  /** 输入：待投递事件；输出：是否已接受；行为：等待者优先，超限不入队。 */
  push(event: NativeTransportEvent): boolean {
    if (this.closed) return true;
    if (this.waiting) {
      const resolve = this.waiting.resolve;
      this.waiting = null;
      resolve({ value: event, done: false });
      return true;
    }
    const size = 'bytes' in event ? event.bytes.length : 0;
    if (this.queued + size > this.queuedBytesLimit) return false;
    this.queued += size;
    this.items.push(event);
    return true;
  }
  /** 输入：终态错误；输出：无；行为：拒绝当前等待者并关闭队列。 */
  fail(error: FaultError): void {
    if (this.closed || this.endedFlag) return;
    this.error = error;
    this.closed = true;
    if (this.waiting) {
      this.waiting.reject(error);
      this.waiting = null;
    }
  }
  /** 输入：取消前回调；输出：是否首次取消；行为：清空缓冲并以 done 唤醒等待者。 */
  cancel(beforeCancel?: () => void): boolean {
    if (this.closed) return false;
    beforeCancel?.();
    this.closed = true;
    this.items.length = 0;
    this.itemHead = 0;
    this.queued = 0;
    if (this.waiting) {
      this.waiting.resolve({ done: true } as IteratorResult<NativeTransportEvent>);
      this.waiting = null;
    }
    return true;
  }
  /** 输入：无；输出：无；行为：标记 wire 已结束，排空后 next 返回 done。 */
  markEnded(): void {
    this.endedFlag = true;
  }
}
