"""PDF Studio 移动端构建环境的辅助下载器（非应用运行时依赖）。

在慢速/限速网络下用 HTTP Range 并行下载 JDK 或 Android Command-Line Tools。
用法（建议在仓库根目录的 .venv 中执行）：
    .venv/Scripts/python.exe mobile/scripts/range-download.py <url> <output> [--connections 16]

下载完成后会校验文件总字节数；zip/msi 的完整性仍由后续解压或安装程序校验。
"""

from __future__ import annotations

import argparse
import os
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed

import httpx

USER_AGENT = "PDF-Studio-Build-Bootstrap/1.0"
# 关闭传输压缩，否则 CDN 可能压缩 206 分段导致字节长度与 Range 不一致。
BASE_HEADERS = {"User-Agent": USER_AGENT, "Accept-Encoding": "identity"}


def probe(client: httpx.Client, url: str) -> tuple[str, int, bool]:
    response = client.head(url)
    response.raise_for_status()
    final_url = str(response.url)
    total = int(response.headers.get("content-length") or 0)
    accepts_ranges = response.headers.get("accept-ranges", "").lower() == "bytes"
    if total <= 0 or not accepts_ranges:
        ranged = client.get(final_url, headers={"Range": "bytes=0-0", "User-Agent": USER_AGENT})
        content_range = ranged.headers.get("content-range", "")
        accepts_ranges = ranged.status_code == 206 and content_range.startswith("bytes 0-")
        if accepts_ranges and "/" in content_range:
            total = int(content_range.rsplit("/", 1)[1])
        elif ranged.status_code == 200:
            total = len(ranged.content)
            accepts_ranges = False
    return final_url, total, accepts_ranges


def single_stream(client: httpx.Client, url: str, output: str, total: int) -> None:
    tmp = output + ".part"
    received = 0
    last_report = time.monotonic()
    with client.stream("GET", url, headers={"User-Agent": USER_AGENT}) as response:
        response.raise_for_status()
        with open(tmp, "wb") as handle:
            for chunk in response.iter_bytes(1024 * 256):
                handle.write(chunk)
                received += len(chunk)
                now = time.monotonic()
                if now - last_report >= 5:
                    print(f"  {received / 1048576:.1f} MB" + (f" / {total / 1048576:.1f} MB" if total else ""), flush=True)
                    last_report = now
    os.replace(tmp, output)


def parallel_download(
    client: httpx.Client,
    url: str,
    output: str,
    total: int,
    connections: int,
    chunk_size: int,
) -> None:
    tmp = output + ".part"
    with open(tmp, "wb") as handle:
        handle.truncate(total)
    lock = threading.Lock()
    completed = 0
    last_report = [time.monotonic()]
    ranges = [(start, min(total - 1, start + chunk_size - 1)) for start in range(0, total, chunk_size)]
    print(f"总计 {total / 1048576:.1f} MB，{len(ranges)} 个分段，{connections} 并发…", flush=True)

    def fetch_range(start: int, end: int) -> None:
        nonlocal completed
        headers = {"Range": f"bytes={start}-{end}", **BASE_HEADERS}
        last_error: Exception | None = None
        for attempt in range(1, 7):
            try:
                response = client.get(url, headers=headers, timeout=httpx.Timeout(connect=20, read=90, write=30, pool=120))
                if response.status_code != 206:
                    raise RuntimeError(f"HTTP {response.status_code}（期望 206）")
                data = response.content
                expected = end - start + 1
                if len(data) != expected:
                    raise RuntimeError(f"分段长度不符：{len(data)} != {expected}")
                with open(tmp, "r+b") as handle:
                    handle.seek(start)
                    handle.write(data)
                with lock:
                    completed += expected
                    now = time.monotonic()
                    if now - last_report[0] >= 5 or completed == total:
                        print(f"  {completed / 1048576:.1f} / {total / 1048576:.1f} MB", flush=True)
                        last_report[0] = now
                return
            except Exception as exc:  # noqa: BLE001 - 重试后统一抛出
                last_error = exc
                time.sleep(min(6, attempt * 1.5))
        raise RuntimeError(f"分段 {start}-{end} 下载失败：{last_error}")

    try:
        with ThreadPoolExecutor(max_workers=connections) as pool:
            futures = [pool.submit(fetch_range, start, end) for start, end in ranges]
            for future in as_completed(futures):
                future.result()
    except Exception:
        try:
            os.remove(tmp)
        except OSError:
            pass
        raise
    if completed != total:
        raise RuntimeError(f"下载不完整：{completed} / {total}")
    os.replace(tmp, output)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("url")
    parser.add_argument("output")
    parser.add_argument("--connections", type=int, default=16)
    parser.add_argument("--chunk-mb", type=int, default=2)
    args = parser.parse_args()

    output = os.path.abspath(args.output)
    os.makedirs(os.path.dirname(output), exist_ok=True)
    partial = output + ".part"
    if os.path.exists(partial):
        os.remove(partial)

    timeout = httpx.Timeout(connect=20, read=90, write=30, pool=120)
    limits = httpx.Limits(max_connections=max(8, args.connections + 4), max_keepalive_connections=args.connections)
    with httpx.Client(follow_redirects=True, timeout=timeout, limits=limits, headers=BASE_HEADERS) as client:
        final_url, total, accepts_ranges = probe(client, args.url)
        print(f"最终地址：{final_url}\n大小：{total / 1048576:.1f} MB，支持分段：{accepts_ranges}", flush=True)
        if accepts_ranges and total > 0:
            parallel_download(client, final_url, output, total, args.connections, args.chunk_mb * 1024 * 1024)
        else:
            single_stream(client, final_url, output, total)
    size = os.path.getsize(output)
    if total and size != total:
        raise SystemExit(f"文件大小校验失败：{size} != {total}")
    print(f"完成：{output}（{size} 字节）", flush=True)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        sys.exit(130)
