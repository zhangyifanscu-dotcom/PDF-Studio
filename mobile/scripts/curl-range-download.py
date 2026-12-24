"""慢速/不稳定网络下的 cURL 并行 Range 下载回退（仅用于配置本机构建环境）。

部分 CDN 对 Python TLS 客户端不友好，但 Windows 自带 curl.exe 可稳定分段下载。
用法：.venv/Scripts/python.exe mobile/scripts/curl-range-download.py <url> <output> <total_bytes> [connections]
"""

from __future__ import annotations

import argparse
import os
import shutil
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor, as_completed


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("url")
    parser.add_argument("output")
    parser.add_argument("total", type=int)
    parser.add_argument("connections", type=int, nargs="?", default=20)
    args = parser.parse_args()
    if shutil.which("curl.exe") is None and shutil.which("curl") is None:
        raise SystemExit("未找到 curl 可执行文件")
    curl = shutil.which("curl.exe") or shutil.which("curl")
    output = os.path.abspath(args.output)
    total = args.total
    os.makedirs(os.path.dirname(output), exist_ok=True)
    parts_dir = output + ".parts"
    os.makedirs(parts_dir, exist_ok=True)
    count = max(1, args.connections)
    chunk = (total + count - 1) // count

    def fetch(index: int) -> int:
        start = index * chunk
        end = min(total - 1, (index + 1) * chunk - 1)
        if start > end:
            return 0
        part = os.path.join(parts_dir, f"part-{index:02d}.bin")
        expected = end - start + 1
        for attempt in range(1, 6):
            command = [
                curl, "-4", "--ssl-no-revoke", "--http1.1", "-sS", "-L",
                "--retry", "6", "--retry-all-errors", "--retry-delay", "2",
                "--connect-timeout", "20", "--max-time", "1200",
                "--range", f"{start}-{end}", "-o", part, args.url,
            ]
            completed = subprocess.run(command, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
            if completed.returncode == 0 and os.path.exists(part) and os.path.getsize(part) == expected:
                return index
            err = (completed.stderr or b"").decode("utf-8", "replace")[:200]
            print(f"  part {index} 第 {attempt} 次失败（curl {completed.returncode}）：{err}", flush=True)
        raise RuntimeError(f"分段 {index} 下载失败")

    with ThreadPoolExecutor(max_workers=count) as pool:
        futures = [pool.submit(fetch, index) for index in range(count)]
        done = 0
        for future in as_completed(futures):
            index = future.result()
            done += 1
            print(f"  已完成分段 {index}（{done}/{count}）", flush=True)

    with open(output, "wb") as target:
        for index in range(count):
            part = os.path.join(parts_dir, f"part-{index:02d}.bin")
            if not os.path.exists(part):
                continue
            with open(part, "rb") as source:
                shutil.copyfileobj(source, target, 1024 * 1024)
    actual = os.path.getsize(output)
    if actual != total:
        raise SystemExit(f"合并后的文件大小不符：{actual} != {total}")
    print(f"完成：{output}（{actual} 字节）", flush=True)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:  # noqa: BLE001
        print(f"下载失败：{exc}", file=sys.stderr)
        sys.exit(1)
