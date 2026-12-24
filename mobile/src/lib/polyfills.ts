/**
 * 轻量运行时兼容补丁。
 * 部分 Android 12 设备的系统 WebView 为 Chromium 114（2023 年），
 * 而 pdfjs-dist 4.10 在内部使用 ES2024 的 Promise.withResolvers。
 * 这里在主线程和 pdf.js Worker 中分别补齐，避免真机出现
 * “Promise.withResolvers is not a function”。
 */
interface PromiseResolvers<T> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

const PromiseWithResolvers = Promise as unknown as {
  withResolvers?: <T>() => PromiseResolvers<T>;
};

if (typeof PromiseWithResolvers.withResolvers !== 'function') {
  PromiseWithResolvers.withResolvers = function withResolversPolyfill<T>(): PromiseResolvers<T> {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };
}

export {};
