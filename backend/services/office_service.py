"""Office 文档转换服务。

Word / PPT → PDF 的引擎选择顺序为：

1. Microsoft Word / Microsoft PowerPoint（COM，独立 STA 线程）；
2. WPS 文字 / WPS 演示（COM，独立 STA 线程）；
3. LibreOffice headless（命令行回退）。

PDF → Word 使用 pdf2docx；PDF → PPT 使用 PyMuPDF + python-pptx，
支持高保真（每页高清渲染为图片）与可编辑（重建文本块与图片）两种模式。
"""

from __future__ import annotations

import gc
import io
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable

import pymupdf as fitz
from PIL import Image, UnidentifiedImageError

from .. import config
from ..errors import PDFStudioError
from .pdf_utils import parse_page_range

COM_TIMEOUT_SECONDS = float(os.environ.get("PDF_STUDIO_COM_TIMEOUT", "180"))
LIBREOFFICE_TIMEOUT_SECONDS = float(os.environ.get("PDF_STUDIO_LIBREOFFICE_TIMEOUT", "180"))

WORD_ENGINE_DEFS = (
    {
        "id": "microsoft_word",
        "name": "Microsoft Word",
        "vendor": "office",
        "kind": "com",
        "prog_ids": ("Word.Application",),
        "process_names": ("WINWORD.EXE",),
    },
    {
        "id": "wps_writer",
        "name": "WPS 文字",
        "vendor": "wps",
        "kind": "com",
        "prog_ids": ("KWPS.Application", "wps.Application"),
        "process_names": ("wps.exe", "wpsoffice.exe"),
    },
    {
        "id": "libreoffice",
        "name": "LibreOffice Writer",
        "vendor": "libreoffice",
        "kind": "cli",
        "prog_ids": (),
        "process_names": ("soffice.bin", "soffice.exe"),
    },
)

PPT_ENGINE_DEFS = (
    {
        "id": "microsoft_powerpoint",
        "name": "Microsoft PowerPoint",
        "vendor": "office",
        "kind": "com",
        "prog_ids": ("PowerPoint.Application",),
        "process_names": ("POWERPNT.EXE",),
    },
    {
        "id": "wps_presentation",
        "name": "WPS 演示",
        "vendor": "wps",
        "kind": "com",
        "prog_ids": ("KWPP.Application", "wpp.Application"),
        "process_names": ("wpp.exe", "wps.exe", "wpsoffice.exe"),
    },
    {
        "id": "libreoffice",
        "name": "LibreOffice Impress",
        "vendor": "libreoffice",
        "kind": "cli",
        "prog_ids": (),
        "process_names": ("soffice.bin", "soffice.exe"),
    },
)


@dataclass(frozen=True)
class EngineCandidate:
    id: str
    name: str
    vendor: str
    kind: str
    available: bool
    detail: str
    prog_id: str | None = None
    path: str | None = None
    registered_prog_ids: tuple[str, ...] = ()
    process_names: tuple[str, ...] = ()


# ---------------------------------------------------------------------------
# 引擎探测
# ---------------------------------------------------------------------------


def _progid_registered(progid: str) -> bool:
    if sys.platform != "win32":
        return False
    try:
        import winreg

        with winreg.OpenKey(winreg.HKEY_CLASSES_ROOT, progid) as key:
            # 同时确认 CLSID 可读，减少仅残留空键造成的误判。
            try:
                winreg.QueryValue(key, "CLSID")
            except OSError:
                pass
        return True
    except OSError:
        return False


def _find_libreoffice() -> list[str]:
    """查找可用的 LibreOffice soffice 可执行文件（去重并保持优先级）。"""

    candidates: list[str] = []
    env_path = os.environ.get("PDF_STUDIO_SOFFICE") or os.environ.get("SOFFICE_PATH")
    if env_path and Path(env_path).exists():
        candidates.append(str(Path(env_path).resolve()))
    if sys.platform == "darwin":
        bundled = Path("/Applications/LibreOffice.app/Contents/MacOS/soffice")
        if bundled.is_file():
            candidates.append(str(bundled))
    names = ("soffice", "soffice.com", "soffice.exe") if sys.platform == "win32" else ("soffice",)
    for name in names:
        found = shutil.which(name)
        if found:
            candidates.append(found)
    if sys.platform != "win32":
        return list(dict.fromkeys(candidates))
    roots = [
        os.environ.get("ProgramFiles", r"C:\Program Files"),
        os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)"),
        os.path.join(os.environ.get("LOCALAPPDATA", ""), "Programs"),
    ]
    for root in roots:
        if not root:
            continue
        for suffix in (("LibreOffice", "program", "soffice.exe"),):
            candidate = Path(root).joinpath(*suffix)
            if candidate.exists():
                candidates.append(str(candidate))
    unique: list[str] = []
    seen: set[str] = set()
    for item in candidates:
        normalized = os.path.normcase(os.path.normpath(item))
        if normalized not in seen:
            seen.add(normalized)
            unique.append(item)
    return unique


def _detect_candidates(definitions: tuple[dict[str, Any], ...], libreoffice_path: str | None) -> list[dict[str, Any]]:
    result: list[dict[str, Any]] = []
    for definition in definitions:
        engine = dict(definition)
        prog_ids = tuple(definition.get("prog_ids", ()))
        if definition["kind"] == "com":
            registered = [progid for progid in prog_ids if sys.platform == "win32" and _progid_registered(progid)]
            engine["registered_prog_ids"] = registered
            engine["prog_id"] = registered[0] if registered else None
            engine["available"] = bool(registered)
            engine["path"] = None
            engine["detail"] = (
                f"已注册 COM 组件（{registered[0]}）" if registered else "未检测到可用的 COM 组件"
            )
        else:
            engine["registered_prog_ids"] = []
            engine["prog_id"] = None
            engine["available"] = bool(libreoffice_path)
            engine["path"] = libreoffice_path
            engine["detail"] = f"已找到 soffice：{libreoffice_path}" if libreoffice_path else "未在 PATH 或默认安装目录找到 soffice"
        engine["prog_ids"] = list(prog_ids)
        engine["process_names"] = list(definition.get("process_names", ()))
        engine["vendor"] = definition["vendor"]
        result.append(engine)
    return result


def detect_office_engines() -> dict[str, Any]:
    """实时探测本机 Office / WPS / LibreOffice 引擎并返回结构化状态。"""

    lo_paths = _find_libreoffice()
    lo_path = lo_paths[0] if lo_paths else None
    word_engines = _detect_candidates(WORD_ENGINE_DEFS, lo_path)
    ppt_engines = _detect_candidates(PPT_ENGINE_DEFS, lo_path)
    word_available = [engine for engine in word_engines if engine["available"]]
    ppt_available = [engine for engine in ppt_engines if engine["available"]]
    word_preferred = word_available[0] if word_available else None
    ppt_preferred = ppt_available[0] if ppt_available else None

    def vendor_items(engines: list[dict[str, Any]], vendor: str) -> list[dict[str, Any]]:
        return [engine for engine in engines if engine["vendor"] == vendor]

    def summary_entry(identifier: str, name: str, word_vendor: str, ppt_vendor: str) -> dict[str, Any]:
        word_ok = any(engine["available"] for engine in vendor_items(word_engines, word_vendor))
        ppt_ok = any(engine["available"] for engine in vendor_items(ppt_engines, ppt_vendor))
        if identifier == "libreoffice":
            available = bool(lo_path)
            detail = "已安装，可在 COM 不可用时回退" if available else "未安装"
        elif word_ok and ppt_ok:
            available, detail = True, "Word / 演示均可用"
        elif word_ok:
            available, detail = True, "文字可用 · 演示未检测到"
        elif ppt_ok:
            available, detail = True, "演示可用 · 文字未检测到"
        else:
            available, detail = False, "未检测到"
        return {
            "id": identifier,
            "name": name,
            "available": available,
            "word": word_ok,
            "powerpoint": ppt_ok,
            "detail": detail,
        }

    return {
        "platform": sys.platform,
        "checked_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "word": {
            "available": bool(word_available),
            "preferred": _public_engine(word_preferred),
            "engines": [_public_engine(engine) for engine in word_engines],
        },
        "powerpoint": {
            "available": bool(ppt_available),
            "preferred": _public_engine(ppt_preferred),
            "engines": [_public_engine(engine) for engine in ppt_engines],
        },
        "summary": [
            summary_entry("office", "Microsoft Office", "office", "office"),
            summary_entry("wps", "WPS Office", "wps", "wps"),
            summary_entry("libreoffice", "LibreOffice", "libreoffice", "libreoffice"),
        ],
        "libreoffice_paths": lo_paths,
        "notes": {
            "word": "优先 Microsoft Word COM → WPS 文字 COM → LibreOffice headless",
            "powerpoint": "优先 Microsoft PowerPoint COM → WPS 演示 COM → LibreOffice headless",
            "probe": "COM 状态来自本机注册表；实际转换失败时会自动尝试下一个引擎。",
        },
    }


def _public_engine(engine: dict[str, Any] | None) -> dict[str, Any] | None:
    if engine is None:
        return None
    return {
        "id": engine["id"],
        "name": engine["name"],
        "vendor": engine.get("vendor"),
        "kind": engine["kind"],
        "available": bool(engine["available"]),
        "detail": engine.get("detail", ""),
        "prog_id": engine.get("prog_id"),
        "path": engine.get("path"),
    }


def _detect_word_engines() -> list[dict[str, Any]]:
    lo_paths = _find_libreoffice()
    return _detect_candidates(WORD_ENGINE_DEFS, lo_paths[0] if lo_paths else None)


def _detect_powerpoint_engines() -> list[dict[str, Any]]:
    lo_paths = _find_libreoffice()
    return _detect_candidates(PPT_ENGINE_DEFS, lo_paths[0] if lo_paths else None)


# ---------------------------------------------------------------------------
# COM 线程与进程清理
# ---------------------------------------------------------------------------


def _pids_for_names(names: tuple[str, ...] | list[str]) -> set[int]:
    """通过 tasklist 获取指定映像名的进程 PID（不依赖第三方进程库）。"""

    if sys.platform != "win32" or not names:
        return set()
    wanted = {str(name).lower() for name in names}
    try:
        creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        completed = subprocess.run(
            ["tasklist", "/FO", "CSV", "/NH"],
            capture_output=True,
            timeout=8,
            check=False,
            creationflags=creationflags,
        )
        output = completed.stdout.decode("mbcs", errors="ignore")
        pids: set[int] = set()
        for line in output.splitlines():
            parts = [part.strip().strip('"') for part in line.split('","')]
            if len(parts) >= 2 and parts[0].strip('"').lower() in wanted:
                try:
                    pids.add(int(parts[1].strip('"')))
                except ValueError:
                    pass
        return pids
    except (OSError, subprocess.SubprocessError):
        return set()


def _terminate_pids(pids: list[int] | set[int] | tuple[int, ...], wait_seconds: float = 2.0) -> None:
    """等待并仅终止本次转换新建的 Office/WPS 进程。"""

    if sys.platform != "win32" or not pids:
        return
    try:
        import win32api
        import win32con
        import win32event
    except Exception:
        for pid in set(pids):
            try:
                subprocess.run(
                    ["taskkill", "/PID", str(pid), "/T", "/F"],
                    capture_output=True,
                    timeout=5,
                    check=False,
                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                )
            except (OSError, subprocess.SubprocessError):
                pass
        return
    for pid in set(int(item) for item in pids):
        handle = None
        try:
            handle = win32api.OpenProcess(
                win32con.SYNCHRONIZE | win32con.PROCESS_TERMINATE | win32con.PROCESS_QUERY_INFORMATION,
                False,
                pid,
            )
            if win32event.WaitForSingleObject(handle, int(wait_seconds * 1000)) == win32event.WAIT_TIMEOUT:
                try:
                    win32api.TerminateProcess(handle, 1)
                except Exception:
                    pass
                win32event.WaitForSingleObject(handle, 1500)
        except Exception:
            pass
        finally:
            if handle is not None:
                try:
                    win32api.CloseHandle(handle)
                except Exception:
                    pass


def _com_hwnd(app: Any) -> int | None:
    for attribute in ("HWND", "Hwnd", "hWnd"):
        try:
            value = getattr(app, attribute)
        except Exception:
            continue
        try:
            if value:
                return int(value)
        except (TypeError, ValueError):
            continue
    return None


def _com_pid(app: Any) -> int | None:
    hwnd = _com_hwnd(app)
    if not hwnd or sys.platform != "win32":
        return None
    try:
        import win32process

        _, pid = win32process.GetWindowThreadProcessId(hwnd)
        return int(pid) if pid else None
    except Exception:
        return None


def _safe_quit(app: Any, kind: str) -> None:
    """尽量让 COM 应用正常退出；失败时由后续按 PID 的兜底清理处理。"""

    if app is None:
        return
    try:
        if kind == "word":
            app.Quit(0)
        else:
            app.Quit()
    except Exception:
        try:
            app.Quit()
        except Exception:
            pass


def _register_owned_pids(
    tracker: dict[str, Any],
    before: set[int],
    process_names: tuple[str, ...] | list[str],
    com_pid: int | None,
    prefer_com: bool,
) -> list[int]:
    owned: list[int] = []
    # 新建的 Office 进程可能晚于 DispatchEx 返回才出现在进程列表中，短暂重试避免漏记 PID。
    for attempt in range(5):
        after = _pids_for_names(process_names)
        new_pids = sorted(after - before)
        if com_pid and com_pid in after and com_pid not in before:
            owned = [com_pid] if prefer_com else (new_pids or [com_pid])
        else:
            owned = new_pids
        if owned:
            break
        if attempt < 4:
            time.sleep(0.2)
    tracker["owned_pids"] = owned
    return owned


def _run_in_com_thread(worker: Callable[..., Any], args: tuple[Any, ...], *, timeout: float | None = None) -> Any:
    """在独立线程中初始化 COM，执行 worker，并确保卸载 COM 库。

    所有 COM 对象都只在 worker 内创建、使用和释放，满足 STA 线程亲和性要求。
    """

    seconds = timeout if timeout is not None else COM_TIMEOUT_SECONDS
    tracker: dict[str, Any] = {"owned_pids": []}
    result: dict[str, Any] = {}

    def runner() -> None:
        pythoncom = None
        try:
            import pythoncom as _pythoncom  # type: ignore

            pythoncom = _pythoncom
            pythoncom.CoInitialize()
            result["value"] = worker(*args, tracker=tracker)
        except BaseException as exc:  # 把异常交回调用线程
            result["error"] = exc
        finally:
            if pythoncom is not None:
                try:
                    pythoncom.CoUninitialize()
                except Exception:
                    pass

    thread = threading.Thread(target=runner, name="pdfstudio-office-com", daemon=True)
    thread.start()
    thread.join(seconds)
    if thread.is_alive():
        # 超时：只终止本次派生的进程，令阻塞中的 COM 调用尽快返回，线程可执行 finally。
        _terminate_pids(list(tracker.get("owned_pids", [])), wait_seconds=0.5)
        thread.join(2.0)
        raise TimeoutError(f"Office 引擎执行超时（{int(seconds)} 秒），已尝试终止本次启动的进程")
    # 关键：先让工作线程完成 COM 代理释放与 CoUninitialize，再确认/清理本次启动的 Office 进程。
    # 如果在 COM 释放之前强制结束服务端进程，会触发 RPC_S_SERVER_UNAVAILABLE（0x800706ba）噪声。
    _terminate_pids(list(tracker.get("owned_pids", [])), wait_seconds=5.0)
    if "error" in result:
        error = result["error"]
        if isinstance(error, BaseException):
            raise error
        raise RuntimeError(str(error))
    return result.get("value")


def _com_word_worker(progid: str, input_path: str, output_path: str, process_names: tuple[str, ...], *, tracker: dict[str, Any]) -> None:
    import win32com.client

    before = _pids_for_names(process_names)
    app = None
    document = None
    documents = None
    try:
        app = win32com.client.DispatchEx(progid)
        com_pid = _com_pid(app)
        _register_owned_pids(tracker, before, process_names, com_pid, prefer_com=True)
        try:
            app.Visible = False
        except Exception:
            pass
        try:
            app.DisplayAlerts = 0
        except Exception:
            pass
        try:
            app.AutomationSecurity = 3  # msoAutomationSecurityForceDisable
        except Exception:
            pass
        documents = app.Documents
        document = documents.Open(input_path, False, True, False)
        target = Path(output_path)
        export_error: Exception | None = None
        exported = False
        for method in ("ExportAsFixedFormat", "SaveAs2", "SaveAs"):
            _remove_file_quietly(target)
            try:
                if method == "ExportAsFixedFormat":
                    document.ExportAsFixedFormat(str(target), 17)
                else:
                    getattr(document, method)(str(target), 17)
                if target.exists() and target.stat().st_size > 0:
                    exported = True
                    break
                export_error = RuntimeError(f"{method} 未生成 PDF 文件")
            except Exception as exc:
                export_error = exc
        if not exported:
            raise export_error or RuntimeError("Word 未能导出 PDF")
    finally:
        if document is not None:
            try:
                document.Close(0)
            except Exception:
                pass
            document = None
        # 先释放文档/演示对象引用，再退出应用：避免“COM 对象仍存活但 RPC 服务端已退出”
        # 触发的 0x800706ba（RPC_S_SERVER_UNAVAILABLE）GC 噪声。
        documents = None
        try:
            gc.collect()
        except Exception:
            pass
        _safe_quit(app, "word")
        app = None
        try:
            gc.collect()
        except Exception:
            pass


def _com_powerpoint_worker(
    progid: str, input_path: str, output_path: str, process_names: tuple[str, ...], *, tracker: dict[str, Any]
) -> None:
    import win32com.client

    before = _pids_for_names(process_names)
    app = None
    presentation = None
    presentations = None
    try:
        app = win32com.client.DispatchEx(progid)
        com_pid = _com_pid(app)
        _register_owned_pids(tracker, before, process_names, com_pid, prefer_com=True)
        try:
            app.DisplayAlerts = 1  # ppAlertsNone
        except Exception:
            pass
        # 不设置 Visible=False：部分 PowerPoint 版本不允许隐藏主窗口；WithWindow=False 已避免显示文档。
        presentations = app.Presentations
        presentation = presentations.Open(input_path, -1, 0, 0)
        target = Path(output_path)
        export_error: Exception | None = None
        exported = False
        for method in ("ExportAsFixedFormat", "SaveAs"):
            _remove_file_quietly(target)
            try:
                if method == "ExportAsFixedFormat":
                    presentation.ExportAsFixedFormat(str(target), 2)  # ppFixedFormatTypePDF
                else:
                    presentation.SaveAs(str(target), 32)  # ppSaveAsPDF
                if target.exists() and target.stat().st_size > 0:
                    exported = True
                    break
                export_error = RuntimeError(f"{method} 未生成 PDF 文件")
            except Exception as exc:
                export_error = exc
        if not exported:
            raise export_error or RuntimeError("PowerPoint 未能导出 PDF")
    finally:
        if presentation is not None:
            try:
                presentation.Close()
            except Exception:
                pass
            presentation = None
        presentations = None
        try:
            gc.collect()
        except Exception:
            pass
        _safe_quit(app, "powerpoint")
        app = None
        try:
            gc.collect()
        except Exception:
            pass


def _convert_with_word_com(
    input_path: Path, output_path: Path, progid: str, process_names: tuple[str, ...] | list[str]
) -> None:
    _run_in_com_thread(
        _com_word_worker,
        (progid, str(input_path.resolve()), str(output_path.resolve()), tuple(process_names)),
    )


def _convert_with_powerpoint_com(
    input_path: Path, output_path: Path, progid: str, process_names: tuple[str, ...] | list[str]
) -> None:
    _run_in_com_thread(
        _com_powerpoint_worker,
        (progid, str(input_path.resolve()), str(output_path.resolve()), tuple(process_names)),
    )


# ---------------------------------------------------------------------------
# LibreOffice 回退
# ---------------------------------------------------------------------------


def _convert_with_libreoffice(input_path: Path, output_path: Path, kind: str) -> None:
    """使用独立的临时用户配置调用 LibreOffice headless，避免与用户已打开的实例冲突。"""

    candidates = _find_libreoffice()
    if not candidates:
        raise RuntimeError("未找到 LibreOffice soffice 可执行文件")
    exe = candidates[0]
    target = Path(output_path)
    temp_root = Path(tempfile.mkdtemp(prefix="pdfstudio_lo_"))
    profile = temp_root / "profile"
    outdir = temp_root / "out"
    profile.mkdir(parents=True, exist_ok=True)
    outdir.mkdir(parents=True, exist_ok=True)
    creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    try:
        convert_spec = "pdf:writer_pdf_Export" if kind == "word" else "pdf:impress_pdf_Export"
        command = [
            exe,
            "--headless",
            "--nologo",
            "--nodefault",
            "--nofirststartwizard",
            f"-env:UserInstallation={profile.resolve().as_uri()}",
            "--convert-to",
            convert_spec,
            "--outdir",
            str(outdir),
            str(Path(input_path).resolve()),
        ]
        completed = subprocess.run(
            command,
            capture_output=True,
            timeout=LIBREOFFICE_TIMEOUT_SECONDS,
            check=False,
            creationflags=creationflags,
        )
        generated = outdir / f"{Path(input_path).stem}.pdf"
        if not generated.exists():
            pdf_files = sorted(outdir.glob("*.pdf"))
            generated = pdf_files[0] if pdf_files else generated
        if not generated.exists() or generated.stat().st_size == 0:
            log = (completed.stdout or b"") + b"\n" + (completed.stderr or b"")
            message = log.decode("utf-8", errors="ignore").strip()
            raise RuntimeError(f"LibreOffice 未生成 PDF（退出码 {completed.returncode}）{('：' + message[-300:]) if message else ''}")
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(generated, target)
    except subprocess.TimeoutExpired as exc:
        raise TimeoutError(f"LibreOffice 转换超时（{int(LIBREOFFICE_TIMEOUT_SECONDS)} 秒）") from exc
    finally:
        shutil.rmtree(temp_root, ignore_errors=True)


# ---------------------------------------------------------------------------
# 校验、错误文案与转换入口
# ---------------------------------------------------------------------------


def _remove_file_quietly(path: Path) -> None:
    try:
        if path.exists():
            path.unlink()
    except OSError:
        pass


def _error_text(exc: BaseException) -> str:
    excepinfo = getattr(exc, "excepinfo", None)
    try:
        if excepinfo and len(excepinfo) >= 3 and excepinfo[2]:
            text = str(excepinfo[2])
        else:
            text = str(exc)
    except Exception:
        text = exc.__class__.__name__
    text = re.sub(r"\s+", " ", text).strip() or exc.__class__.__name__
    return text[:260]


def _validate_pdf_output(path: Path) -> int:
    if not path.exists() or path.stat().st_size == 0:
        raise RuntimeError("引擎未生成 PDF 文件")
    try:
        doc = fitz.open(str(path))
    except Exception as exc:
        raise RuntimeError("生成的 PDF 无法打开") from exc
    try:
        if getattr(doc, "needs_pass", False):
            raise RuntimeError("生成的 PDF 被加密，无法使用")
        if not getattr(doc, "is_pdf", False) or doc.page_count < 1:
            raise RuntimeError("生成的文件不是有效的 PDF")
        return int(doc.page_count)
    finally:
        doc.close()


def _check_input_file(path: Path, allowed: set[str], label: str) -> None:
    if not path.exists() or not path.is_file():
        raise PDFStudioError(f"找不到待转换的{label}文件", code="input_missing")
    if path.stat().st_size == 0:
        raise PDFStudioError(f"待转换的{label}文件为空", code="empty_file")
    if path.suffix.lower() not in allowed:
        raise PDFStudioError(f"不支持的文件格式：{path.suffix or '无后缀'}", code="unsupported_format")


def _run_pdf_office_conversion(
    kind: str,
    input_path: Path,
    output_path: Path,
    engines: list[dict[str, Any]],
    com_func: Callable[..., None],
    *,
    label: str,
    names_text: str,
) -> dict[str, Any]:
    _check_input_file(input_path, config.WORD_EXTENSIONS if kind == "word" else config.PPT_EXTENSIONS, label)
    output_path.parent.mkdir(parents=True, exist_ok=True)
    attempts: list[str] = []
    attempted_any = False
    for engine in engines:
        if not engine["available"]:
            continue
        attempted_any = True
        engine_name = engine["name"]
        try:
            if engine["kind"] == "com":
                progid = engine.get("prog_id") or next(
                    (item for item in engine.get("registered_prog_ids", []) if item), None
                )
                if not progid:
                    raise RuntimeError("缺少可用的 COM ProgID")
                com_func(input_path, output_path, progid, tuple(engine.get("process_names", [])))
            else:
                _convert_with_libreoffice(input_path, output_path, kind)
            page_count = _validate_pdf_output(output_path)
            return {
                "engine": engine_name,
                "engine_id": engine["id"],
                "fallback": engine["kind"] == "cli",
                "page_count": page_count,
                "attempts": attempts,
            }
        except Exception as exc:
            _remove_file_quietly(output_path)
            attempts.append(f"{engine_name}：{_error_text(exc)}")
            continue

    _remove_file_quietly(output_path)
    if not attempted_any:
        raise PDFStudioError(
            f"{label} 失败：本机未检测到可用的 {names_text}。"
            "请先安装 Microsoft Office 或 WPS，或安装 LibreOffice 并确认 soffice 可执行文件位于 PATH 中，然后重试。",
            code="no_office_engine",
            status_code=422,
        )
    chain = "；".join(attempts)
    raise PDFStudioError(
        f"{label} 失败：已依次尝试但均未成功（{chain}）。"
        "请确认文件没有损坏、未被其他程序占用，且本机 Office/WPS 已激活并可正常打开该文件；"
        "也可以安装 LibreOffice 作为自动回退引擎后重试。",
        code="office_conversion_failed",
        status_code=422,
    )


def convert_word_to_pdf(input_path: Path | str, output_path: Path | str) -> dict[str, Any]:
    """Word（.doc/.docx）→ PDF：COM 优先，LibreOffice 自动回退。"""

    return _run_pdf_office_conversion(
        "word",
        Path(input_path),
        Path(output_path),
        _detect_word_engines(),
        _convert_with_word_com,
        label="Word 转 PDF",
        names_text="Microsoft Word、WPS 文字或 LibreOffice Writer",
    )


def convert_ppt_to_pdf(input_path: Path | str, output_path: Path | str) -> dict[str, Any]:
    """PowerPoint（.ppt/.pptx）→ PDF：COM 优先，LibreOffice 自动回退。"""

    return _run_pdf_office_conversion(
        "ppt",
        Path(input_path),
        Path(output_path),
        _detect_powerpoint_engines(),
        _convert_with_powerpoint_com,
        label="PPT 转 PDF",
        names_text="Microsoft PowerPoint、WPS 演示或 LibreOffice Impress",
    )


# 兼容拼写不一致的调用方（PPT 是演示文稿）。
def convert_pptx_to_pdf(input_path: Path | str, output_path: Path | str) -> dict[str, Any]:
    return convert_ppt_to_pdf(input_path, output_path)


# ---------------------------------------------------------------------------
# PDF 解析辅助
# ---------------------------------------------------------------------------


def _open_pdf_for_conversion(pdf_path: Path) -> fitz.Document:
    _check_input_file(pdf_path, config.PDF_EXTENSIONS, "PDF")
    try:
        doc = fitz.open(str(pdf_path))
    except Exception as exc:
        raise PDFStudioError("无法打开 PDF：文件可能已损坏或不是有效的 PDF 文档", code="invalid_pdf") from exc
    if not getattr(doc, "is_pdf", False):
        doc.close()
        raise PDFStudioError("该文件不是有效的 PDF 文档", code="invalid_pdf")
    if getattr(doc, "needs_pass", False):
        doc.close()
        raise PDFStudioError("暂不支持加密或需要密码的 PDF，请先解除密码后再转换", code="pdf_encrypted")
    if doc.page_count < 1:
        doc.close()
        raise PDFStudioError("该 PDF 没有可转换的页面", code="empty_pdf")
    return doc


# ---------------------------------------------------------------------------
# PDF → Word
# ---------------------------------------------------------------------------


def pdf_to_word(pdf_path: Path | str, output_path: Path | str, *, page_range: str | None = None) -> dict[str, Any]:
    """PDF → Word（.docx），基于 pdf2docx，支持 1-3,5 形式的页码范围。"""

    source = Path(pdf_path)
    target = Path(output_path)
    doc = _open_pdf_for_conversion(source)
    try:
        pages = parse_page_range(page_range, doc.page_count)
        total_pages = doc.page_count
    finally:
        doc.close()
    target.parent.mkdir(parents=True, exist_ok=True)
    converter = None
    try:
        from pdf2docx import Converter

        converter = Converter(str(source.resolve()))
        if len(pages) == total_pages and pages == list(range(1, total_pages + 1)):
            converter.convert(str(target.resolve()))
        else:
            converter.convert(str(target.resolve()), pages=[page - 1 for page in pages])
    except PDFStudioError:
        _remove_file_quietly(target)
        raise
    except Exception as exc:
        _remove_file_quietly(target)
        raise PDFStudioError(f"PDF 转 Word 失败：{_error_text(exc)}", code="pdf_to_word_failed") from exc
    finally:
        if converter is not None:
            try:
                converter.close()
            except Exception:
                pass
    if not target.exists() or target.stat().st_size == 0:
        _remove_file_quietly(target)
        raise PDFStudioError("PDF 转 Word 未生成有效的 DOCX 文件", code="pdf_to_word_failed", status_code=500)
    return {"pages": pages, "page_count": len(pages)}


# ---------------------------------------------------------------------------
# PDF → PPT
# ---------------------------------------------------------------------------


def _fit_slide_box(
    page_w: float,
    page_h: float,
    slide_w_emu: int,
    slide_h_emu: int,
    page_x0: float = 0.0,
    page_y0: float = 0.0,
    box: tuple[float, float, float, float] | None = None,
) -> tuple[int, int, int, int]:
    """把 PDF 页面坐标映射到幻灯片 EMU，保持比例并居中。"""

    emu_per_pt = min(slide_w_emu / max(page_w, 1e-6), slide_h_emu / max(page_h, 1e-6))
    content_w = page_w * emu_per_pt
    content_h = page_h * emu_per_pt
    offset_x = (slide_w_emu - content_w) / 2.0
    offset_y = (slide_h_emu - content_h) / 2.0
    if box is None:
        return (
            int(round(offset_x)),
            int(round(offset_y)),
            int(round(content_w)),
            int(round(content_h)),
        )
    x0, y0, x1, y1 = box
    left = offset_x + (x0 - page_x0) * emu_per_pt
    top = offset_y + (y0 - page_y0) * emu_per_pt
    width = max(1.0, (x1 - x0) * emu_per_pt)
    height = max(1.0, (y1 - y0) * emu_per_pt)
    # 防止文本/图片框越出幻灯片边界。
    left = max(0.0, min(left, slide_w_emu - 1.0))
    top = max(0.0, min(top, slide_h_emu - 1.0))
    width = max(1.0, min(width, slide_w_emu - left))
    height = max(1.0, min(height, slide_h_emu - top))
    return int(round(left)), int(round(top)), int(round(width)), int(round(height))


def _display_rect_for_page(rect: fitz.Rect, page: fitz.Page, page_rect: fitz.Rect) -> fitz.Rect:
    """将 PyMuPDF 页面坐标映射到考虑 /Rotate 后的显示坐标。"""

    candidate = fitz.Rect(rect)
    try:
        rotation = int(page.rotation) % 360
    except Exception:
        rotation = 0
    if rotation:
        try:
            candidate = candidate * page.rotation_matrix
        except Exception:
            pass
    return candidate & page_rect


def _add_text_block_to_slide(
    slide: Any,
    block: dict[str, Any],
    page: fitz.Page,
    page_rect: fitz.Rect,
    slide_w_emu: int,
    slide_h_emu: int,
) -> None:
    from pptx.dml.color import RGBColor
    from pptx.enum.text import MSO_ANCHOR, MSO_AUTO_SIZE, PP_ALIGN
    from pptx.oxml.ns import qn
    from pptx.util import Pt

    lines = [line for line in block.get("lines", []) if any(span.get("text", "") for span in line.get("spans", []))]
    if not lines:
        return
    rect = _display_rect_for_page(fitz.Rect(block["bbox"]), page, page_rect)
    if rect.is_empty or rect.width < 0.2 or rect.height < 0.2:
        return
    page_w, page_h = float(page_rect.width), float(page_rect.height)
    left, top, width, height = _fit_slide_box(
        page_w,
        page_h,
        slide_w_emu,
        slide_h_emu,
        page_rect.x0,
        page_rect.y0,
        (rect.x0, rect.y0, rect.x1, rect.y1),
    )
    # 右侧/底部留少量余量，避免 PowerPoint 自动换行截断文本；文本仍保持可编辑。
    width = max(1, min(slide_w_emu - left, width + int(0.06 * 914400)))
    height = max(1, min(slide_h_emu - top, height + int(0.04 * 914400)))
    box = slide.shapes.add_textbox(left, top, width, height)
    frame = box.text_frame
    frame.clear()
    frame.word_wrap = False
    frame.auto_size = MSO_AUTO_SIZE.NONE
    frame.vertical_anchor = MSO_ANCHOR.TOP
    frame.margin_left = 0
    frame.margin_right = 0
    frame.margin_top = 0
    frame.margin_bottom = 0

    emu_per_pt = min(slide_w_emu / max(page_w, 1e-6), slide_h_emu / max(page_h, 1e-6))
    font_scale = emu_per_pt / 12700.0
    first_paragraph = True
    for line in lines:
        paragraph = frame.paragraphs[0] if first_paragraph else frame.add_paragraph()
        first_paragraph = False
        paragraph.alignment = PP_ALIGN.LEFT
        paragraph.space_before = Pt(0)
        paragraph.space_after = Pt(0)
        try:
            paragraph.line_spacing = 1.0
        except Exception:
            pass
        for span in line.get("spans", []):
            text = span.get("text", "")
            if not text:
                continue
            run = paragraph.add_run()
            run.text = text
            font = run.font
            try:
                font.size = Pt(max(1.0, round(float(span.get("size", 12.0)) * font_scale, 1)))
            except Exception:
                font.size = Pt(12)
            flags = int(span.get("flags", 0) or 0)
            font.bold = bool(flags & 16)
            font.italic = bool(flags & 2)
            color_value = int(span.get("color", 0) or 0)
            try:
                font.color.rgb = RGBColor(
                    (color_value >> 16) & 0xFF,
                    (color_value >> 8) & 0xFF,
                    color_value & 0xFF,
                )
            except Exception:
                pass
            font_name = str(span.get("font") or "").strip()
            if font_name:
                try:
                    font.name = font_name
                    rpr = run._r.get_or_add_rPr()
                    existing_ea = rpr.find(qn("a:ea"))
                    if existing_ea is None:
                        from pptx.oxml.xmlchemy import OxmlElement

                        existing_ea = OxmlElement("a:ea")
                        rpr.append(existing_ea)
                    existing_ea.set("typeface", font_name)
                except Exception:
                    pass


def _add_images_to_slide(
    slide: Any,
    doc: fitz.Document,
    page: fitz.Page,
    page_rect: fitz.Rect,
    slide_w_emu: int,
    slide_h_emu: int,
) -> int:
    added = 0
    extracted_cache: dict[int, bytes | None] = {}
    try:
        image_infos = page.get_image_info(xrefs=True)
    except Exception:
        image_infos = []
    for info in image_infos:
        xref = int(info.get("xref", 0) or 0)
        if xref <= 0:
            continue
        rect = _display_rect_for_page(fitz.Rect(info.get("bbox")), page, page_rect)
        if rect.is_empty or rect.width < 0.5 or rect.height < 0.5:
            continue
        if xref not in extracted_cache:
            prepared: bytes | None = None
            try:
                extracted = doc.extract_image(xref)
                raw = extracted.get("image") if extracted else None
                if raw:
                    # 用 Pillow 验证格式；PowerPoint 不支持的格式先转 PNG。
                    with Image.open(io.BytesIO(raw)) as probe:
                        probe.load()
                        if probe.mode not in {"RGB", "RGBA", "L"} or probe.format not in {"PNG", "JPEG", "GIF", "BMP"}:
                            buffer = io.BytesIO()
                            probe.convert("RGBA" if "A" in probe.getbands() else "RGB").save(buffer, format="PNG")
                            raw = buffer.getvalue()
                    prepared = raw
            except (UnidentifiedImageError, OSError, ValueError, KeyError):
                prepared = None
            except Exception:
                prepared = None
            extracted_cache[xref] = prepared
        image_bytes = extracted_cache[xref]
        if not image_bytes:
            continue
        left, top, width, height = _fit_slide_box(
            float(page_rect.width),
            float(page_rect.height),
            slide_w_emu,
            slide_h_emu,
            page_rect.x0,
            page_rect.y0,
            (rect.x0, rect.y0, rect.x1, rect.y1),
        )
        try:
            slide.shapes.add_picture(io.BytesIO(image_bytes), left, top, width=width, height=height)
            added += 1
        except Exception:
            continue
    return added


def pdf_to_pptx(
    pdf_path: Path | str,
    output_path: Path | str,
    *,
    mode: str = "visual",
    page_range: str | None = None,
    dpi: int = 150,
) -> dict[str, Any]:
    """PDF → PPTX。

    visual：每页 PyMuPDF 高清渲染成 PNG，等比放入幻灯片，完整保留版式；
    editable：提取文本块（位置、字号、粗体、颜色）与图片，重建为可编辑文本框/图片。
    """

    from pptx import Presentation
    from pptx.dml.color import RGBColor
    from pptx.enum.shapes import MSO_SHAPE_TYPE
    from pptx.util import Emu

    normalized_mode = (mode or "visual").lower()
    if normalized_mode not in {"visual", "editable"}:
        raise PDFStudioError("PDF 转 PPT 模式仅支持 visual（高保真）或 editable（可编辑）", code="invalid_ppt_mode")
    if not isinstance(dpi, int) or not 72 <= dpi <= 300:
        raise PDFStudioError("高保真模式的渲染精度应在 72–300 DPI 之间", code="invalid_dpi")
    source = Path(pdf_path)
    target = Path(output_path)
    doc = _open_pdf_for_conversion(source)
    try:
        pages = parse_page_range(page_range, doc.page_count)
        first_rect = doc.load_page(pages[0] - 1).rect
        first_w_pt, first_h_pt = float(first_rect.width), float(first_rect.height)
        if first_w_pt < 1 or first_h_pt < 1:
            raise PDFStudioError("PDF 页面尺寸无效，无法创建幻灯片", code="invalid_pdf")
        # 以第一页宽高比为基准，最长边 13.333 英寸（兼容 PowerPoint 常见尺寸上限）。
        longest_inches = 13.333
        scale_to_inches = longest_inches / max(first_w_pt, first_h_pt)
        slide_w_emu = max(914400, int(round(first_w_pt * scale_to_inches * 914400)))
        slide_h_emu = max(914400, int(round(first_h_pt * scale_to_inches * 914400)))
        # 如果极窄页面导致另一边低于 1 英寸，保持宽高比并放宽到 PowerPoint 最小允许值附近。
        # 对常规 A4/Letter/横版页面不会触发。
        if min(slide_w_emu, slide_h_emu) < 914400:
            if slide_w_emu < slide_h_emu:
                ratio = slide_w_emu / slide_h_emu
                slide_h_emu = max(slide_h_emu, 914400)
                slide_w_emu = max(1, int(round(slide_h_emu * ratio)))
            else:
                ratio = slide_h_emu / slide_w_emu
                slide_w_emu = max(slide_w_emu, 914400)
                slide_h_emu = max(1, int(round(slide_w_emu * ratio)))

        presentation = Presentation()
        presentation.slide_width = Emu(slide_w_emu)
        presentation.slide_height = Emu(slide_h_emu)
        blank_layout = presentation.slide_layouts[6]
        presentation.core_properties.title = source.stem
        presentation.core_properties.author = "PDF Studio"
        presentation.core_properties.subject = "由 PDF Studio 从 PDF 转换"
        editable_text_blocks = 0
        editable_images = 0

        for page_num in pages:
            page = doc.load_page(page_num - 1)
            page_rect = page.rect
            slide = presentation.slides.add_slide(blank_layout)
            if normalized_mode == "visual":
                page_w, page_h = float(page_rect.width), float(page_rect.height)
                zoom = float(dpi) / 72.0
                guard = math.sqrt(config.MAX_RENDER_PIXELS / max(1.0, page_w * page_h))
                zoom = max(0.05, min(zoom, guard * 0.999))
                try:
                    pix = page.get_pixmap(
                        matrix=fitz.Matrix(zoom, zoom),
                        alpha=False,
                        colorspace=fitz.csRGB,
                    )
                    image_bytes = pix.tobytes("png")
                except Exception as exc:
                    raise PDFStudioError(f"渲染第 {page_num} 页失败：{_error_text(exc)}", code="render_failed") from exc
                left, top, width, height = _fit_slide_box(
                    page_w, page_h, slide_w_emu, slide_h_emu, page_rect.x0, page_rect.y0
                )
                try:
                    slide.shapes.add_picture(io.BytesIO(image_bytes), left, top, width=width, height=height)
                except Exception as exc:
                    raise PDFStudioError(f"向幻灯片插入第 {page_num} 页图像失败：{_error_text(exc)}", code="pptx_build_failed") from exc
            else:
                # 白色底，保证透明 PDF 在 PowerPoint 中显示稳定。
                try:
                    background = slide.background
                    background.fill.solid()
                    background.fill.fore_color.rgb = RGBColor(255, 255, 255)
                except Exception:
                    pass
                editable_images += _add_images_to_slide(slide, doc, page, page_rect, slide_w_emu, slide_h_emu)
                text_dict = page.get_text("dict")
                for block in text_dict.get("blocks", []):
                    if block.get("type", 0) != 0:
                        continue
                    before = len(slide.shapes)
                    try:
                        _add_text_block_to_slide(slide, block, page, page_rect, slide_w_emu, slide_h_emu)
                    except Exception:
                        # 单个异常文本块不应中断整份文档；跳过该块继续。
                        continue
                    if len(slide.shapes) > before:
                        editable_text_blocks += 1

        target.parent.mkdir(parents=True, exist_ok=True)
        try:
            presentation.save(str(target))
        except Exception as exc:
            raise PDFStudioError(f"保存 PPTX 失败：{_error_text(exc)}", code="pptx_build_failed") from exc
        if not target.exists() or target.stat().st_size == 0:
            raise PDFStudioError("PDF 转 PPT 未生成有效的 PPTX 文件", code="pptx_build_failed")
        return {
            "mode": normalized_mode,
            "pages": pages,
            "page_count": len(pages),
            "slide_width_emu": slide_w_emu,
            "slide_height_emu": slide_h_emu,
            "text_blocks": editable_text_blocks,
            "images": editable_images,
        }
    except PDFStudioError:
        _remove_file_quietly(target)
        raise
    except Exception as exc:
        _remove_file_quietly(target)
        raise PDFStudioError(f"PDF 转 PPT 失败：{_error_text(exc)}", code="pdf_to_ppt_failed") from exc
    finally:
        doc.close()


# 兼容常见命名。
def pdf_to_ppt(pdf_path: Path | str, output_path: Path | str, **kwargs: Any) -> dict[str, Any]:
    return pdf_to_pptx(pdf_path, output_path, **kwargs)
