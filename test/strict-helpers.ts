import assert from 'node:assert/strict';
import { asParam } from './gateway-fixture-types.ts';

// 输入：JSON 文本与可选类型守卫；输出：按调用方显式指定的测试断言类型；预期：仅在解析边界用 asParam 单层收口。
export function parseJson<T>(text: string, guard?: (candidate: unknown) => candidate is T): T {
  const value: unknown = JSON.parse(text);
  return asParam(value, guard);
}

// 输入：SSE 原始文本与可选类型守卫；输出：data: JSON 行解析结果；预期：仅解析 data: { 行并在边界收口类型。
export function parseSseJson<T>(raw: string, guard?: (candidate: unknown) => candidate is T): T[] {
  return raw
    .split('\n')
    .filter((line) => line.startsWith('data: {'))
    .map((line) => parseJson<T>(line.slice(6), guard));
}

// 输入：Fetch Response 与可选类型守卫；输出：按调用方显式指定的测试断言类型；预期：读取一次响应并把 any 边界在 helper 内收口。
export async function responseJson<T>(response: Response, guard?: (candidate: unknown) => candidate is T): Promise<T> {
  const value: unknown = await response.json();
  return asParam(value, guard);
}

// 输入：可能为 null/undefined 的测试值；输出：非空值；预期：缺失时立即断言失败，替代非空断言并保留类型收窄。
export function must<T>(value: T | null | undefined): NonNullable<T> {
  if (value === null || value === undefined) assert.fail('Expected a non-null test value');
  return value;
}

// 输入：任意值；输出：可嵌入模板的安全文本；预期：原始类型按原值字符串化，对象不产生 [object Object]。
export function textValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  return '';
}

// 输入：无 await 的 async 函数体；输出：等价 Promise；预期：同步执行、返回值自动展平、同步抛错转为 rejected Promise。
export function runAsync<T>(body: () => T): Promise<Awaited<T>> {
  try {
    return Promise.resolve(body());
  } catch (error) {
    const reason = error instanceof Error ? error : new Error('Unexpected test rejection', { cause: error });
    return Promise.reject(reason);
  }
}

// 输入：异步可迭代事件流；输出：全部消费完成的 Promise；预期行为：按原顺序拉取至结束，丢弃元素值且保留原始异常。
export async function drainAsync(iterable: AsyncIterable<unknown>): Promise<void> {
  for await (const item of iterable) {
    if (item === undefined) continue;
  }
}

// 输入：错误工厂；输出：首次 next 即同步抛错的异步迭代器；预期行为：保留无 yield 生成器延迟到 next 才抛错的语义。
export function throwingAsyncIterable(makeError: () => Error): AsyncIterableIterator<never> {
  return asyncFromSync({
    [Symbol.iterator](): Iterator<never> {
      return {
        next(): IteratorResult<never> {
          throw makeError();
        },
      };
    },
  });
}

// 输入：无；输出：永不结束的异步迭代器；预期行为：替代 body 仅等待永不完成 Promise 的无 yield async generator。
export function pendingAsyncIterable(): AsyncIterableIterator<never> {
  const iterator: AsyncIterableIterator<never> = {
    next: () => new Promise<IteratorResult<never>>(() => {}),
    [Symbol.asyncIterator]() { return iterator; },
  };
  return iterator;
}

// 输入：首次 next 时启动的函数；输出：单步异步迭代器；预期行为：仅首次 next 执行 start，后续在首次完成后返回 done。
export function lazyAsyncIterable<T>(start: () => Promise<IteratorResult<T>>): AsyncIterableIterator<T> {
  let first: Promise<IteratorResult<T>> | undefined;
  let finished: Promise<IteratorResult<T>> = Promise.resolve({ done: true, value: undefined });
  const iterator: AsyncIterableIterator<T> = {
    next(): Promise<IteratorResult<T>> {
      if (first !== undefined) return finished;
      first = start();
      finished = first.catch((): IteratorResult<T> => ({ done: true, value: undefined }));
      return first;
    },
    [Symbol.asyncIterator]() { return iterator; },
  };
  return iterator;
}

// 输入：同步可迭代事件；输出：异步可迭代迭代器；预期：按需拉取并逐个包装为微任务 Promise，替代无 await 的 async generator。
export function asyncFromSync<T>(events: Iterable<T>): AsyncIterableIterator<T> {
  const iterator = events[Symbol.iterator]();
  const asyncIterator: AsyncIterableIterator<T> = {
    next(): Promise<IteratorResult<T>> {
      return Promise.resolve().then(() => {
        const next = iterator.next();
        return next.done ? { done: true, value: undefined } : { done: false, value: next.value };
      });
    },
    return(value?: T): Promise<IteratorResult<T>> {
      return Promise.resolve().then((): IteratorResult<T> => {
        iterator.return?.(value);
        return { done: true, value };
      });
    },
    throw(error?: unknown): Promise<IteratorResult<T>> {
      return Promise.resolve().then((): IteratorResult<T> => {
        if (!iterator.throw) {
          iterator.return?.();
          throw error instanceof Error ? error : new Error('Sync iterator does not support throw', { cause: error });
        }
        iterator.throw(error);
        return { done: true, value: undefined };
      });
    },
    [Symbol.asyncIterator](): AsyncIterableIterator<T> {
      return asyncIterator;
    },
  };
  return asyncIterator;
}
