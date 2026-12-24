"""GitHub 自动更新功能测试。

全部网络访问均通过 ``httpx.MockTransport`` 或 monkeypatch 模拟，不访问真实 GitHub。
"""

from __future__ import annotations

import json
import stat
import zipfile
from pathlib import Path
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient

from backend import config
from backend.errors import PDFStudioError
from backend.main import app
from backend.services import update_service


# ---------------------------------------------------------------------------
# Fixtures / helpers
# ---------------------------------------------------------------------------


@pytest.fixture
def update_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """隔离 update 配置、状态、下载目录与“应用目录”。"""

    monkeypatch.setattr(update_service.sys, "platform", "win32")
    monkeypatch.setattr(update_service.platform, "machine", lambda: "AMD64")
    data_dir = tmp_path / "data"
    app_dir = tmp_path / "app"
    app_dir.mkdir(parents=True)
    monkeypatch.setattr(config, "UPDATE_SETTINGS_FILE", data_dir / "update_settings.json")
    monkeypatch.setattr(config, "UPDATE_STATE_FILE", data_dir / "update_state.json")
    monkeypatch.setattr(config, "UPDATES_DIR", data_dir / "updates")
    monkeypatch.setattr(config, "WORK_DIR", app_dir)
    monkeypatch.setattr(config, "APP_VERSION", "1.0.0")
    monkeypatch.setattr(config, "IS_FROZEN", False)
    return tmp_path


def make_client(handler):
    return httpx.Client(transport=httpx.MockTransport(handler))


def release_json(
    tag: str = "v2.0.0",
    *,
    assets: list[dict[str, Any]] | None = None,
    body: str = "## 更新内容\n- 新增 GitHub 自动更新\n- 修复若干问题",
) -> dict[str, Any]:
    if assets is None:
        assets = [
            {
                "name": "PDF-Studio-Setup-2.0.0.exe",
                "size": 123456,
                "content_type": "application/octet-stream",
                "browser_download_url": "https://github.com/acme/pdf-studio/releases/download/v2.0.0/PDF-Studio-Setup-2.0.0.exe",
                "url": "https://api.github.com/repos/acme/pdf-studio/releases/assets/1",
            },
            {
                "name": "PDF-Studio-2.0.0.zip",
                "size": 654321,
                "content_type": "application/zip",
                "browser_download_url": "https://github.com/acme/pdf-studio/releases/download/v2.0.0/PDF-Studio-2.0.0.zip",
                "url": "https://api.github.com/repos/acme/pdf-studio/releases/assets/2",
            },
        ]
    return {
        "tag_name": tag,
        "name": f"PDF Studio {tag}",
        "body": body,
        "published_at": "2026-01-02T03:04:05Z",
        "html_url": f"https://github.com/acme/pdf-studio/releases/tag/{tag}",
        "zipball_url": f"https://api.github.com/repos/acme/pdf-studio/zipball/{tag}",
        "assets": assets,
    }


def commit_json(sha: str = "b" * 40, message: str = "feat: faster PDF rendering\n\n详细说明") -> dict[str, Any]:
    return {
        "sha": sha,
        "commit": {
            "message": message,
            "author": {"name": "Alice", "date": "2026-02-03T04:05:06Z"},
            "committer": {"name": "GitHub", "date": "2026-02-03T05:06:07Z"},
        },
        "author": {"login": "alice"},
        "html_url": f"https://github.com/acme/pdf-studio/commit/{sha}",
    }


def write_state(payload: dict[str, Any]) -> None:
    config.UPDATE_STATE_FILE.parent.mkdir(parents=True, exist_ok=True)
    config.UPDATE_STATE_FILE.write_text(json.dumps(payload), encoding="utf-8")


def make_zip(path: Path, entries: dict[str, str | bytes]) -> Path:
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, content in entries.items():
            data = content.encode("utf-8") if isinstance(content, str) else content
            archive.writestr(name, data)
    return path


def read_text(path: Path) -> str:
    return path.read_text(encoding="utf-8")


# ---------------------------------------------------------------------------
# 1. 仓库地址规范化
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "raw,expected",
    [
        ("owner/repo", "owner/repo"),
        ("  Owner/My.Repo  ", "Owner/My.Repo"),
        ("https://github.com/owner/repo", "owner/repo"),
        ("https://github.com/owner/repo/", "owner/repo"),
        ("https://github.com/owner/repo.git", "owner/repo"),
        ("http://www.github.com/owner/repo.git", "owner/repo"),
        ("github.com/owner/repo", "owner/repo"),
        ("owner/repo.git", "owner/repo"),
    ],
)
def test_normalize_repo_accepts_supported_forms(raw: str, expected: str) -> None:
    assert update_service.normalize_repo(raw) == expected


@pytest.mark.parametrize(
    "raw",
    [
        "",
        "owner",
        "owner/repo/extra",
        "https://gitlab.com/owner/repo",
        "https://github.com/owner",
        "https://github.com/owner/repo/issues",
        "https://github.com/owner/repo?tab=readme",
        "owner/repo with space",
        "../evil",
        "owner/..",
        "-owner/repo",
        "owner/repo;rm -rf",
        "git@github.com:owner/repo.git",
    ],
)
def test_normalize_repo_rejects_invalid_forms(raw: str) -> None:
    with pytest.raises(PDFStudioError) as exc_info:
        update_service.normalize_repo(raw)
    assert exc_info.value.code == "invalid_repo"
    assert exc_info.value.status_code == 400


# ---------------------------------------------------------------------------
# 2. 语义化版本比较
# ---------------------------------------------------------------------------


def test_semver_compare_examples() -> None:
    assert update_service.compare_versions("v1.2.0", "1.0.0") > 0
    assert update_service.is_newer_version("v1.2.0", "1.0.0") is True
    assert update_service.compare_versions("1.0.10", "1.0.2") > 0
    assert update_service.is_newer_version("1.0.10", "1.0.2") is True
    assert update_service.compare_versions("v1.0.0", "1.0.0") == 0
    assert update_service.is_newer_version("1.0.0", "v1.0.0") is False
    assert update_service.compare_versions("1.0.0", "1.0.10") < 0
    assert update_service.compare_versions("1.2", "1.2.0") == 0
    assert update_service.compare_versions("2", "1.9.9") > 0


def test_semver_prerelease_and_build_metadata() -> None:
    assert update_service.compare_versions("1.0.0-beta", "1.0.0") < 0
    assert update_service.compare_versions("1.0.0-beta.2", "1.0.0-beta.11") < 0
    assert update_service.compare_versions("1.0.0-alpha", "1.0.0-beta") < 0
    assert update_service.compare_versions("1.0.0-rc.1", "1.0.0") < 0
    assert update_service.compare_versions("1.0.0+build.5", "1.0.0") == 0
    assert update_service.compare_versions("v1.0.0-rc.1", "1.0.0-rc.1") == 0
    assert update_service.version_number("v1.2.0") == "1.2.0"
    assert update_service.parse_version("release-1.2.3") == ((1, 2, 3), None)


# ---------------------------------------------------------------------------
# 3. 设置持久化与 Token 脱敏
# ---------------------------------------------------------------------------


def test_settings_defaults_never_expose_token(update_env: Path) -> None:
    public = update_service.get_public_settings()
    assert public["repo"] == "zhangyifanscu-dotcom/PDF-Studio"
    assert public["channel"] == "auto"
    assert public["branch"] == "main"
    assert public["auto_check"] is False
    assert public["has_token"] is False
    assert public["token_masked"] == ""
    assert "token" not in public
    assert public["current_version"] == "1.0.0"
    assert not config.UPDATE_SETTINGS_FILE.exists()


def test_default_repo_fallback_and_explicit_clear(update_env: Path) -> None:
    default_repo = "zhangyifanscu-dotcom/PDF-Studio"
    assert config.DEFAULT_UPDATE_REPO == default_repo
    assert update_service.load_settings(include_secret=True)["repo"] == default_repo

    # 配置文件存在但没有 repo 字段：仍回退到默认仓库
    config.UPDATE_SETTINGS_FILE.parent.mkdir(parents=True, exist_ok=True)
    config.UPDATE_SETTINGS_FILE.write_text(json.dumps({"channel": "release"}), encoding="utf-8")
    assert update_service.get_public_settings()["repo"] == default_repo

    # 显式保存 repo: ""：尊重用户的清空设置，而不是回退到默认仓库
    cleared = update_service.update_settings({"repo": ""})
    assert cleared["repo"] == ""
    disk = json.loads(config.UPDATE_SETTINGS_FILE.read_text(encoding="utf-8"))
    assert disk["repo"] == ""
    assert update_service.load_settings(include_secret=True)["repo"] == ""

    with pytest.raises(PDFStudioError) as exc_info:
        update_service.check_for_update(client=make_client(lambda request: pytest.fail("unexpected request")))
    assert exc_info.value.code == "update_not_configured"


def test_settings_persist_and_token_masking_lifecycle(update_env: Path) -> None:
    secret = "ghp_1234567890abcdefSECRET"
    saved = update_service.update_settings(
        {
            "repo": "https://github.com/acme/pdf-studio.git",
            "channel": "release",
            "branch": "dev",
            "auto_check": True,
            "token": secret,
        }
    )
    assert saved["repo"] == "acme/pdf-studio"
    assert saved["channel"] == "release"
    assert saved["branch"] == "dev"
    assert saved["auto_check"] is True
    assert saved["has_token"] is True
    assert saved["token_masked"] != secret
    assert saved["token_masked"].endswith("CRET")
    assert secret not in json.dumps(saved, ensure_ascii=False)
    assert "token" not in saved

    disk = json.loads(config.UPDATE_SETTINGS_FILE.read_text(encoding="utf-8"))
    assert disk["token"] == secret  # 本地文件保存 Token 供调用 GitHub 使用
    assert update_service.load_settings(include_secret=True)["token"] == secret

    public = update_service.get_public_settings()
    assert "token" not in public
    assert secret not in json.dumps(public, ensure_ascii=False)

    # 留空 / 不传 token：保留旧 Token
    kept = update_service.update_settings({"repo": "acme/pdf-studio", "token": ""})
    assert kept["has_token"] is True
    assert kept["token_masked"] == saved["token_masked"]
    assert update_service.load_settings(include_secret=True)["token"] == secret
    kept_again = update_service.update_settings({"auto_check": False})
    assert kept_again["has_token"] is True

    # 显式清除
    cleared = update_service.update_settings({"token": "", "clear_token": True})
    assert cleared["has_token"] is False
    assert cleared["token_masked"] == ""
    assert "token" not in cleared
    assert update_service.load_settings(include_secret=True)["token"] == ""
    assert json.loads(config.UPDATE_SETTINGS_FILE.read_text(encoding="utf-8"))["token"] == ""


def test_settings_reject_invalid_values(update_env: Path) -> None:
    with pytest.raises(PDFStudioError):
        update_service.update_settings({"repo": "not a repo"})
    with pytest.raises(PDFStudioError):
        update_service.update_settings({"channel": "nightly"})
    with pytest.raises(PDFStudioError):
        update_service.update_settings({"branch": "bad branch"})
    with pytest.raises(PDFStudioError):
        update_service.update_settings({"token": "bad token"})


# ---------------------------------------------------------------------------
# 4. Mock GitHub API 检查更新
# ---------------------------------------------------------------------------


def test_check_release_update_and_request_headers(update_env: Path) -> None:
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        assert request.url.path == "/repos/acme/pdf-studio/releases/latest"
        return httpx.Response(200, json=release_json("v2.0.0"))

    with make_client(handler) as client:
        result = update_service.check_for_update(
            {"repo": "https://github.com/acme/pdf-studio.git", "channel": "release"}, client=client
        )

    assert result["ok"] is True
    assert result["update_available"] is True
    assert result["has_update"] is True
    assert result["status"] == "update_available"
    assert result["source"] == "release"
    assert result["latest_version"] == "v2.0.0"
    assert result["latest_version_number"] == "2.0.0"
    assert result["current_version"] == "1.0.0"
    assert result["latest_name"] == "PDF Studio v2.0.0"
    assert result["release"]["tag_name"] == "v2.0.0"
    assert "新增 GitHub 自动更新" in result["notes"]
    assert result["published_at"] == "2026-01-02T03:04:05Z"
    assert result["html_url"].endswith("/releases/tag/v2.0.0")
    assert result["zipball_url"].endswith("/zipball/v2.0.0")
    assert len(result["assets"]) == 2
    assert result["preferred_asset"]["name"] == "PDF-Studio-Setup-2.0.0.exe"
    assert result["preferred_asset"]["kind"] == "exe"

    assert len(seen) == 1
    request = seen[0]
    assert request.headers["accept"] == "application/vnd.github+json"
    assert request.headers["user-agent"] == "PDF-Studio"
    assert request.headers["x-github-api-version"] == "2022-11-28"
    assert "authorization" not in request.headers

    # 最近一次检查结果被缓存，且不会泄漏 Token
    public = update_service.get_public_settings()
    assert public["last_checked_at"] == result["checked_at"]
    assert public["last_result"]["update_available"] is True
    assert public["last_result"]["latest_version"] == "v2.0.0"
    # 本次检查用的是未保存草稿：已保存的 repo 保持不变，但摘要记录了草稿仓库
    assert public["repo"] == "zhangyifanscu-dotcom/PDF-Studio"
    assert public["last_result"]["repo"] == "acme/pdf-studio"


def test_check_release_already_latest(update_env: Path) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json=release_json("v1.0.0"))

    with make_client(handler) as client:
        result = update_service.check_for_update({"repo": "acme/pdf-studio", "channel": "release"}, client=client)

    assert result["update_available"] is False
    assert result["has_update"] is False
    assert result["status"] == "up_to_date"
    assert result["latest_version"] == "v1.0.0"
    assert "已是最新" in result["message"]
    assert update_service.get_public_settings()["last_result"]["status"] == "up_to_date"


def test_check_uses_saved_token_and_never_returns_it(update_env: Path) -> None:
    secret = "ghp_saved_token_1234567890"
    update_service.update_settings({"repo": "acme/pdf-studio", "channel": "release", "token": secret})
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(200, json=release_json("v1.5.0"))

    with make_client(handler) as client:
        result = update_service.check_for_update(client=client)

    assert seen[0].headers["authorization"] == f"Bearer {secret}"
    assert secret not in json.dumps(result, ensure_ascii=False)
    assert secret not in json.dumps(update_service.get_public_settings(), ensure_ascii=False)
    assert result["token_configured"] is True


def test_auto_channel_falls_back_to_commit_when_release_404(update_env: Path) -> None:
    sha = "c" * 40
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        if request.url.path.endswith("/releases/latest"):
            return httpx.Response(404, json={"message": "Not Found"})
        if request.url.path == "/repos/acme/pdf-studio/commits/main":
            return httpx.Response(200, json=commit_json(sha))
        return httpx.Response(500, json={"message": "unexpected"})

    with make_client(handler) as client:
        result = update_service.check_for_update({"repo": "acme/pdf-studio", "channel": "auto"}, client=client)

    assert [request.url.path for request in seen] == [
        "/repos/acme/pdf-studio/releases/latest",
        "/repos/acme/pdf-studio/commits/main",
    ]
    assert result["source"] == "commit"
    assert result["update_available"] is True
    assert result["latest_commit"] == sha
    assert result["latest_commit_short"] == "ccccccc"
    assert result["local_commit"] == ""
    assert result["zipball_url"] == f"https://api.github.com/repos/acme/pdf-studio/zipball/{sha}"
    assert result["commit"]["title"] == "feat: faster PDF rendering"
    assert result["published_at"] == "2026-02-03T05:06:07Z"
    assert result["html_url"].endswith(f"/commit/{sha}")
    assert result["preferred_asset"] is None
    assert "未检测到本地 commit" in result.get("note", "")


def test_source_channel_compares_recorded_commit(update_env: Path) -> None:
    sha = "d" * 40
    write_state({"commit": sha, "version": "1.0.0"})
    seen: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request.url.path)
        return httpx.Response(200, json=commit_json(sha))

    with make_client(handler) as client:
        up_to_date = update_service.check_for_update(
            {"repo": "acme/pdf-studio", "channel": "source", "branch": "main"}, client=client
        )
    assert up_to_date["update_available"] is False
    assert up_to_date["local_commit"] == sha[:7]
    assert up_to_date["latest_commit"] == sha
    assert seen == ["/repos/acme/pdf-studio/commits/main"]

    # 本地记录的 commit 落后时提示有更新；分支名需要 URL 编码
    write_state({"commit": "e" * 40, "version": "1.0.0"})
    seen.clear()

    def handler2(request: httpx.Request) -> httpx.Response:
        seen.append(request.url.raw_path.decode("ascii"))
        return httpx.Response(200, json=commit_json(sha))

    with make_client(handler2) as client:
        newer = update_service.check_for_update(
            {"repo": "acme/pdf-studio", "channel": "source", "branch": "feature/new-ui"}, client=client
        )
    assert newer["update_available"] is True
    assert newer["local_commit"] == "eeeeeee"
    assert seen == ["/repos/acme/pdf-studio/commits/feature%2Fnew-ui"]


@pytest.mark.parametrize("status", [403, 429])
def test_public_release_on_rate_limit(update_env: Path, status: int) -> None:
    base = "https://github.com/acme/pdf-studio"
    seen = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(str(request.url))
        if request.url.host == "api.github.com":
            assert request.headers["Authorization"] == "Bearer secret"
            return httpx.Response(status, text="API RATE LIMIT exceeded" if status == 403 else "")
        assert "Authorization" not in request.headers
        if request.url.path.endswith("/releases/latest"):
            return httpx.Response(302, headers={"Location": f"{base}/releases/tag/v2.0.0%2B1"})
        if "/expanded_assets/" in request.url.path:
            return httpx.Response(200, text="""
                <a href="/acme/pdf-studio/releases/download/v2.0.0%2B1/portable.zip">zip</a>
                <a href="/other/repo/releases/download/v2.0.0%2B1/other.exe">other</a>
                <a href="/acme/PDF-Studio/releases/download/v2.0.0%2B1/Setup%20x64.exe">exe</a>
                <a href="/acme/pdf-studio/releases/download/v2.0.0%2B1/checksum.txt">text</a>
            """)
        if request.url.path.endswith("/releases.atom"):
            return httpx.Response(200, text=f"""
                <feed xmlns="http://www.w3.org/2005/Atom">
                  <entry><link href="{base}/releases/tag/v3.0.0-beta"/><title>Beta</title></entry>
                  <entry><link href="{base}/releases/tag/v2.0.0%2B1"/><title>新版</title>
                    <updated>2026-12-24T10:00:00Z</updated>
                    <content type="html">&lt;p&gt;改进预览&lt;/p&gt;</content>
                  </entry>
                </feed>""")
        raise AssertionError(request.url)

    with httpx.Client(transport=httpx.MockTransport(handler), follow_redirects=True) as client:
        result = update_service.check_for_updates(
            {"repo": "acme/pdf-studio", "channel": "auto", "token": "secret"}, client=client
        )
    assert seen == [
        "https://api.github.com/repos/acme/pdf-studio/releases/latest",
        f"{base}/releases/latest", f"{base}/releases/expanded_assets/v2.0.0%2B1", f"{base}/releases.atom",
    ]
    assert result["update_available"] and result["source"] == "release"
    assert result["latest_version"] == "v2.0.0+1"
    assert result["latest_name"] == "新版"
    assert result["published_at"] == "2026-12-24T10:00:00Z"
    assert result["notes"] == result["last_result"]["notes"] == "改进预览"
    assert result["zipball_url"] == f"{base}/archive/refs/tags/v2.0.0%2B1.zip"
    assert [asset["kind"] for asset in result["assets"]] == ["zip", "exe"]
    assert result["preferred_asset"]["browser_download_url"] == (
        "https://github.com/acme/PDF-Studio/releases/download/v2.0.0%2B1/Setup%20x64.exe"
    )


def test_public_installer_without_valid_release_feed(update_env: Path) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.host == "api.github.com":
            return httpx.Response(429)
        assert "Authorization" not in request.headers
        if request.url.path.endswith("/latest"):
            return httpx.Response(302, headers={"Location": "/acme/pdf-studio/releases/tag/v2"})
        if "/expanded_assets/" in request.url.path:
            return httpx.Response(200, text='<a href="/acme/pdf-studio/releases/download/v2/setup.exe">exe</a>')
        if request.url.path.endswith(".atom"):
            return httpx.Response(200, text="malformed")
        assert request.url.path == "/acme/pdf-studio/releases/download/v2/setup.exe"
        return httpx.Response(200, content=b"MZ installer")

    with make_client(handler) as client:
        result = update_service.apply_update(
            {"repo": "acme/pdf-studio", "channel": "release", "token": "secret"}, mode="installer", client=client
        )
    assert Path(result["installer_path"]).read_bytes() == b"MZ installer"


@pytest.mark.parametrize("channel", ["auto", "source", "release"])
def test_public_branch_after_api_limit(update_env: Path, channel: str) -> None:
    sha = "b" * 40
    base = "https://github.com/acme/pdf-studio"
    seen = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(str(request.url))
        if request.url.host == "api.github.com":
            return httpx.Response(403, headers={"X-RateLimit-Remaining": "0"})
        if request.url.path.endswith("/releases/latest"):
            return httpx.Response(302, headers={"Location": f"{base}/releases"})
        assert str(request.url) == f"{base}/commits/main.atom"
        return httpx.Response(200, text=f"""
            <feed xmlns="http://www.w3.org/2005/Atom">
              <entry><id>tag:github.com,2008:Grit::Commit/{sha}</id>
                <title>修复预览</title><updated>2026-12-24T10:00:00Z</updated></entry>
              <entry><title>旧版本</title></entry>
            </feed>""")

    settings = {"repo": "acme/pdf-studio", "channel": channel}
    with make_client(handler) as client:
        if channel == "release":
            with pytest.raises(PDFStudioError, match="仓库尚未发布正式 Release"):
                update_service.check_for_update(settings, client=client)
            assert len(seen) == 2
            return
        result = update_service.check_for_update(settings, client=client)
    api = "https://api.github.com/repos/acme/pdf-studio"
    expected = [f"{api}/releases/latest", f"{base}/releases/latest"] if channel == "auto" else [f"{api}/commits/main"]
    assert seen == expected + [f"{base}/commits/main.atom"]
    assert result["ok"] and result["source"] == "commit" and result["update_available"]
    assert result["latest_commit"] == sha
    assert result["latest_name"] == "修复预览"
    assert result["published_at"] == "2026-12-24T10:00:00Z"
    assert result["html_url"] == f"{base}/commit/{sha}"
    assert result["zipball_url"] == f"{base}/archive/refs/heads/main.zip"


def test_permission_denied_does_not_use_public_channel(update_env: Path) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        assert request.url.host == "api.github.com"
        return httpx.Response(403, json={"message": "Forbidden"})

    with make_client(handler) as client, pytest.raises(PDFStudioError) as exc_info:
        update_service.check_for_update({"repo": "acme/pdf-studio"}, client=client)
    assert exc_info.value.code == "github_forbidden"


def test_rate_limit_when_public_channel_also_fails(update_env: Path) -> None:
    seen: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request.url.path)
        return httpx.Response(
            403,
            json={"message": "API rate limit exceeded for 203.0.113.10"},
            headers={"x-ratelimit-remaining": "0", "x-ratelimit-limit": "60"},
        )

    with make_client(handler) as client:
        with pytest.raises(PDFStudioError) as exc_info:
            update_service.check_for_update({"repo": "acme/pdf-studio", "channel": "auto"}, client=client)

    assert exc_info.value.code == "github_rate_limited"
    assert "访问频率暂时受限" in exc_info.value.message
    assert "Token" not in exc_info.value.message
    assert seen == ["/repos/acme/pdf-studio/releases/latest", "/acme/pdf-studio/releases/latest"]


def test_check_error_messages(update_env: Path) -> None:
    # release 渠道 404：明确提示仓库 / Release 问题
    with make_client(lambda request: httpx.Response(404, json={"message": "Not Found"})) as client:
        with pytest.raises(PDFStudioError) as not_found:
            update_service.check_for_update({"repo": "acme/pdf-studio", "channel": "release"}, client=client)
    assert not_found.value.code == "github_not_found"
    assert "404" in not_found.value.message
    assert "Release" in not_found.value.message

    # 显式覆盖清空仓库：不发出任何网络请求
    with pytest.raises(PDFStudioError) as unconfigured:
        update_service.check_for_update(
            {"repo": "", "channel": "release"},
            client=make_client(lambda request: pytest.fail(f"unexpected request: {request.url}")),
        )
    assert unconfigured.value.code == "update_not_configured"
    assert "尚未配置 GitHub 仓库" in unconfigured.value.message

    # 401 Token 无效
    with make_client(lambda request: httpx.Response(401, json={"message": "Bad credentials"})) as client:
        with pytest.raises(PDFStudioError) as unauthorized:
            update_service.check_for_update({"repo": "acme/pdf-studio", "channel": "release"}, client=client)
    assert unauthorized.value.code == "github_unauthorized"
    assert "Token" in unauthorized.value.message

    # 超时
    def timeout_handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectTimeout("timed out", request=request)

    with make_client(timeout_handler) as client:
        with pytest.raises(PDFStudioError) as timed_out:
            update_service.check_for_update({"repo": "acme/pdf-studio", "channel": "release"}, client=client)
    assert timed_out.value.code == "github_timeout"
    assert "超时" in timed_out.value.message

    # 网络不可达
    def connect_handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("network down", request=request)

    with make_client(connect_handler) as client:
        with pytest.raises(PDFStudioError) as unreachable:
            update_service.check_for_update({"repo": "acme/pdf-studio", "channel": "release"}, client=client)
    assert unreachable.value.code == "github_unreachable"
    assert "无法连接 GitHub" in unreachable.value.message


def test_auto_check_with_404_on_both_release_and_branch_is_clear(update_env: Path) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(404, json={"message": "Not Found"})

    with make_client(handler) as client:
        with pytest.raises(PDFStudioError) as exc_info:
            update_service.check_for_update({"repo": "acme/pdf-studio", "channel": "auto"}, client=client)

    assert exc_info.value.code == "github_not_found"
    assert "404" in exc_info.value.message
    assert "Token" in exc_info.value.message


# ---------------------------------------------------------------------------
# 5. apply_zip_update 安全测试
# ---------------------------------------------------------------------------


def _seed_app(app_dir: Path) -> None:
    (app_dir / "backend").mkdir(parents=True, exist_ok=True)
    (app_dir / "data").mkdir(parents=True, exist_ok=True)
    (app_dir / ".venv").mkdir(parents=True, exist_ok=True)
    (app_dir / ".git").mkdir(parents=True, exist_ok=True)
    (app_dir / "__pycache__").mkdir(parents=True, exist_ok=True)
    (app_dir / ".pytest_cache").mkdir(parents=True, exist_ok=True)
    (app_dir / "backend" / "__pycache__").mkdir(parents=True, exist_ok=True)
    (app_dir / "app.py").write_text("print('old version')\n", encoding="utf-8")
    (app_dir / "backend" / "config.py").write_text("APP_VERSION = '1.0.0'\n", encoding="utf-8")
    (app_dir / "requirements.txt").write_text("fastapi>=0.115\nhttpx>=0.27\n", encoding="utf-8")
    (app_dir / "data" / "user.json").write_text('{"keep": true}', encoding="utf-8")
    (app_dir / ".venv" / "pyvenv.cfg").write_text("home = python312", encoding="utf-8")
    (app_dir / ".git" / "config").write_text("[core]\n\trepositoryformatversion = 0\n", encoding="utf-8")
    (app_dir / "__pycache__" / "app.pyc").write_bytes(b"old-pyc")
    (app_dir / ".pytest_cache" / "README.md").write_text("keep cache", encoding="utf-8")
    (app_dir / "backend" / "__pycache__" / "config.pyc").write_bytes(b"old-pyc")


def test_apply_zip_update_updates_source_and_preserves_protected_dirs(update_env: Path) -> None:
    app_dir = config.WORK_DIR
    _seed_app(app_dir)
    zip_path = make_zip(
        update_env / "github-zipball.zip",
        {
            "acme-pdf-studio-abc1234/app.py": "print('new version 1.1.0')\n",
            "acme-pdf-studio-abc1234/backend/config.py": "APP_VERSION = '1.1.0'\n",
            "acme-pdf-studio-abc1234/requirements.txt": "fastapi>=0.115\nhttpx>=0.27\nnewdep>=1.0\n",
            "acme-pdf-studio-abc1234/frontend/new.css": "/* new frontend file */\n",
            "acme-pdf-studio-abc1234/data/user.json": '{"keep": false}',
            "acme-pdf-studio-abc1234/data/evil-new.txt": "should never be written",
            "acme-pdf-studio-abc1234/.venv/pyvenv.cfg": "home = evil",
            "acme-pdf-studio-abc1234/.venv/new.txt": "evil",
            "acme-pdf-studio-abc1234/.git/config": "evil",
            "acme-pdf-studio-abc1234/__pycache__/app.pyc": b"evil",
            "acme-pdf-studio-abc1234/.pytest_cache/README.md": "evil",
            "acme-pdf-studio-abc1234/backend/__pycache__/config.pyc": b"evil",
        },
    )

    result = update_service.apply_zip_update(
        zip_path, app_dir, version="v1.1.0", commit="a" * 40, source="release", repo="acme/pdf-studio"
    )

    # 外层 GitHub zipball 随机目录已被剥离，源码文件正确更新
    assert read_text(app_dir / "app.py") == "print('new version 1.1.0')\n"
    assert read_text(app_dir / "backend" / "config.py") == "APP_VERSION = '1.1.0'\n"
    assert (app_dir / "frontend" / "new.css").is_file()
    assert not (app_dir / "acme-pdf-studio-abc1234").exists()
    assert result["files_updated"] == 4
    assert set(result["updated_files"]) == {
        "app.py",
        "backend/config.py",
        "requirements.txt",
        "frontend/new.css",
    }
    assert result["files_added"] == 1  # frontend/new.css
    assert result["files_replaced"] == 3
    assert result["skipped_protected"] == 8
    assert result["ok"] is True

    # data/、.venv/、.git/、__pycache__/、.pytest_cache/ 完整保留，未被覆盖也未被删除
    assert read_text(app_dir / "data" / "user.json") == '{"keep": true}'
    assert not (app_dir / "data" / "evil-new.txt").exists()
    assert read_text(app_dir / ".venv" / "pyvenv.cfg") == "home = python312"
    assert not (app_dir / ".venv" / "new.txt").exists()
    assert "[core]" in read_text(app_dir / ".git" / "config")
    assert (app_dir / "__pycache__" / "app.pyc").read_bytes() == b"old-pyc"
    assert read_text(app_dir / ".pytest_cache" / "README.md") == "keep cache"
    assert (app_dir / "backend" / "__pycache__" / "config.pyc").read_bytes() == b"old-pyc"

    # 依赖变更 + 重启提示
    assert result["dependencies_changed"] is True
    assert result["requirements_changed"] is True
    assert result["requires_restart"] is True
    assert "requirements.txt" in result["restart_hint"]
    assert "run.bat" in result["restart_hint"]

    # 状态文件记录新版本号与 commit
    state = json.loads(config.UPDATE_STATE_FILE.read_text(encoding="utf-8"))
    assert state["version"] == "v1.1.0"
    assert state["commit"] == "a" * 40
    assert state["commit_short"] == "aaaaaaa"
    assert state["repo"] == "acme/pdf-studio"
    assert state["files_updated"] == 4
    assert state["dependencies_changed"] is True
    assert state["applied_at"]
    # get_current_version 会采用已应用状态中的更高版本
    assert update_service.get_current_version() == "1.1.0"


def test_apply_zip_update_without_wrapper_and_without_requirement_change(update_env: Path) -> None:
    app_dir = config.WORK_DIR
    _seed_app(app_dir)
    zip_path = make_zip(
        update_env / "plain-source.zip",
        {
            "app.py": "print('plain zip updated')\n",
            "requirements.txt": "fastapi>=0.115\r\nhttpx>=0.27\r\n",  # 仅换行符不同，不应视为依赖变更
        },
    )

    result = update_service.apply_zip_update(zip_path, target_dir=app_dir, version="v1.0.0")

    assert read_text(app_dir / "app.py") == "print('plain zip updated')\n"
    assert result["files_updated"] == 2
    assert result["dependencies_changed"] is False
    assert result["requires_restart"] is True
    assert "run.bat" in result["restart_hint"]
    assert json.loads(config.UPDATE_STATE_FILE.read_text(encoding="utf-8"))["dependencies_changed"] is False


@pytest.mark.parametrize(
    "bad_name",
    [
        "../../evil.txt",
        "acme-pdf-studio-abc/../../evil.txt",
        "acme-pdf-studio-abc/../evil.txt",
        "/absolute/evil.txt",
        "C:/evil.txt",
        "acme-pdf-studio-abc\\..\\..\\evil.txt",
    ],
)
def test_apply_zip_update_rejects_zip_slip(update_env: Path, bad_name: str) -> None:
    app_dir = config.WORK_DIR
    _seed_app(app_dir)
    zip_path = make_zip(
        update_env / "malicious.zip",
        {
            "acme-pdf-studio-abc/app.py": "print('should not be applied')\n",
            bad_name: "pwned",
        },
    )

    with pytest.raises(PDFStudioError) as exc_info:
        update_service.apply_zip_update(zip_path, app_dir, version="v9.9.9")

    assert exc_info.value.code == "zip_slip_detected"
    assert "Zip Slip" in exc_info.value.message
    assert "已拒绝" in exc_info.value.message
    # 整个更新被提前拒绝：现有源码与父目录外的文件都未被修改
    assert read_text(app_dir / "app.py") == "print('old version')\n"
    for candidate in (
        app_dir / "evil.txt",
        app_dir.parent / "evil.txt",
        update_env / "evil.txt",
        Path("/absolute/evil.txt"),
    ):
        assert not candidate.exists()
    assert not config.UPDATE_STATE_FILE.exists()


def test_apply_zip_update_rejects_symlink_entries(update_env: Path) -> None:
    app_dir = config.WORK_DIR
    _seed_app(app_dir)
    zip_path = update_env / "symlink.zip"
    with zipfile.ZipFile(zip_path, "w") as archive:
        info = zipfile.ZipInfo("acme-pdf-studio-abc/link")
        info.external_attr = (stat.S_IFLNK | 0o777) << 16
        archive.writestr(info, "../../outside")
        archive.writestr("acme-pdf-studio-abc/app.py", "new")

    with pytest.raises(PDFStudioError) as exc_info:
        update_service.apply_zip_update(zip_path, app_dir)

    assert exc_info.value.code == "zip_symlink_rejected"
    assert read_text(app_dir / "app.py") == "print('old version')\n"
    assert not (app_dir / "link").exists()
    assert not config.UPDATE_STATE_FILE.exists()


def test_apply_zip_update_rolls_back_when_write_fails(update_env: Path) -> None:
    app_dir = config.WORK_DIR
    _seed_app(app_dir)
    # 让 frontend 成为普通文件：写入 frontend/x.css 时必然失败，用于验证回滚
    (app_dir / "frontend").write_text("blocking file", encoding="utf-8")
    zip_path = make_zip(
        update_env / "conflict.zip",
        {
            "acme-pdf-studio-abc/app.py": "print('should roll back')\n",
            "acme-pdf-studio-abc/frontend/x.css": "new css",
        },
    )

    with pytest.raises(PDFStudioError) as exc_info:
        update_service.apply_zip_update(zip_path, app_dir, version="v3.0.0")

    assert exc_info.value.code == "update_apply_failed"
    assert read_text(app_dir / "app.py") == "print('old version')\n"  # 已回滚
    assert read_text(app_dir / "frontend") == "blocking file"
    assert not config.UPDATE_STATE_FILE.exists()


def test_apply_zip_update_rejects_non_zip(update_env: Path) -> None:
    app_dir = config.WORK_DIR
    broken = update_env / "broken.zip"
    broken.write_bytes(b"this is not a zip file")
    with pytest.raises(PDFStudioError) as exc_info:
        update_service.apply_zip_update(broken, app_dir)
    assert exc_info.value.code == "invalid_update_zip"
    assert "ZIP" in exc_info.value.message


# ---------------------------------------------------------------------------
# 6. REST API 集成
# ---------------------------------------------------------------------------


def test_update_settings_api_masks_token(update_env: Path) -> None:
    secret = "ghp_api_token_1234567890"
    with TestClient(app) as client:
        response = client.put(
            "/api/update/settings",
            json={
                "repo": "https://github.com/acme/pdf-studio.git",
                "channel": "release",
                "branch": "dev",
                "auto_check": True,
                "token": secret,
            },
        )
        assert response.status_code == 200, response.text
        body = response.json()
        assert body["repo"] == "acme/pdf-studio"
        assert body["channel"] == "release"
        assert body["branch"] == "dev"
        assert body["auto_check"] is True
        assert body["has_token"] is True
        assert secret not in response.text
        assert "token" not in body

        got = client.get("/api/update/settings")
        assert got.status_code == 200
        assert got.json()["has_token"] is True
        assert secret not in got.text

        kept = client.put("/api/update/settings", json={"token": ""})
        assert kept.json()["has_token"] is True
        cleared = client.put("/api/update/settings", json={"clear_token": True})
        assert cleared.json()["has_token"] is False
        assert cleared.json()["token_masked"] == ""

        bad = client.put("/api/update/settings", json={"channel": "nightly"})
        assert bad.status_code == 422


def test_update_check_and_apply_routes_pass_draft_overrides(update_env: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    captured: dict[str, Any] = {}

    def fake_check(overrides=None, *, client=None, persist=True):
        captured["check_overrides"] = overrides
        return {"ok": True, "update_available": False, "status": "up_to_date", "message": "已是最新"}

    def fake_apply(overrides=None, *, mode="auto", client=None):
        captured["apply_overrides"] = overrides
        captured["apply_mode"] = mode
        return {"ok": True, "mode": "source", "files_updated": 3, "requires_restart": True}

    monkeypatch.setattr(update_service, "check_for_update", fake_check)
    monkeypatch.setattr(update_service, "apply_update", fake_apply)
    with TestClient(app) as client:
        response = client.post(
            "/api/update/check",
            json={
                "repo": "https://github.com/acme/pdf-studio",
                "channel": "source",
                "branch": "dev",
                "token": "ghp_draft_only",
            },
        )
        assert response.status_code == 200, response.text
        assert response.json()["update_available"] is False
        # 未保存草稿直传，不落盘为已保存设置
        assert update_service.load_settings(include_secret=True)["repo"] == "zhangyifanscu-dotcom/PDF-Studio"
        assert captured["check_overrides"] == {
            "repo": "https://github.com/acme/pdf-studio",
            "channel": "source",
            "branch": "dev",
            "token": "ghp_draft_only",
        }

        applied = client.post("/api/update/apply", json={"mode": "installer", "repo": "acme/pdf-studio"})
        assert applied.status_code == 200, applied.text
        assert captured["apply_mode"] == "installer"
        assert captured["apply_overrides"] == {"repo": "acme/pdf-studio"}

        default_apply = client.post("/api/update/apply")
        assert default_apply.status_code == 200
        assert captured["apply_mode"] == "auto"
        assert captured["apply_overrides"] is None


def test_update_check_route_reports_service_errors(update_env: Path) -> None:
    update_service.update_settings({"repo": ""})
    with TestClient(app) as client:
        response = client.post("/api/update/check", json={})
    assert response.status_code == 400
    payload = response.json()
    assert payload["code"] == "update_not_configured"
    assert "尚未配置 GitHub 仓库" in payload["detail"]


def test_update_open_url_only_allows_github(update_env: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    opened: list[str] = []
    monkeypatch.setattr("backend.main.webbrowser.open", lambda url, new=0: opened.append(url) or True)
    with TestClient(app) as client:
        bad = client.post("/api/update/open-url", json={"url": "https://evil.example/phish"})
        assert bad.status_code == 400
        assert bad.json()["code"] == "invalid_external_url"
        good = client.post(
            "/api/update/open-url",
            json={"url": "https://github.com/acme/pdf-studio/releases/tag/v2.0.0"},
        )
        assert good.status_code == 200
        assert good.json()["ok"] is True
        assert opened == ["https://github.com/acme/pdf-studio/releases/tag/v2.0.0"]


# ---------------------------------------------------------------------------
# 7. 一键更新流程（MockTransport 模拟 Release + zipball / 安装包下载）
# ---------------------------------------------------------------------------


def _zip_bytes(entries: dict[str, str]) -> bytes:
    import io

    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, content in entries.items():
            archive.writestr(name, content.encode("utf-8"))
    return buffer.getvalue()


def test_apply_update_source_downloads_and_applies_zipball(update_env: Path) -> None:
    app_dir = config.WORK_DIR
    _seed_app(app_dir)
    archive = _zip_bytes(
        {
            "acme-pdf-studio-v1.2.0/app.py": "print('v1.2.0 applied')\n",
            "acme-pdf-studio-v1.2.0/requirements.txt": "fastapi>=0.115\nhttpx>=0.27\nnewdep>=1.0\n",
            "acme-pdf-studio-v1.2.0/data/user.json": '{"keep": false}',
            "acme-pdf-studio-v1.2.0/.venv/pyvenv.cfg": "evil",
        }
    )
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        if request.url.path == "/repos/acme/pdf-studio/releases/latest":
            return httpx.Response(200, json=release_json("v1.2.0"))
        if request.url.path == "/repos/acme/pdf-studio/zipball/v1.2.0":
            return httpx.Response(200, content=archive, headers={"content-type": "application/zip"})
        raise AssertionError(f"unexpected request: {request.url}")

    with make_client(handler) as client:
        result = update_service.apply_update(
            {"repo": "acme/pdf-studio", "channel": "release"}, client=client
        )

    assert result["ok"] is True
    assert result["mode"] == "source"
    assert result["files_updated"] == 2
    assert result["dependencies_changed"] is True
    assert result["requires_restart"] is True
    assert result["target_version"] == "v1.2.0"
    assert read_text(app_dir / "app.py") == "print('v1.2.0 applied')\n"
    assert read_text(app_dir / "data" / "user.json") == '{"keep": true}'
    assert read_text(app_dir / ".venv" / "pyvenv.cfg") == "home = python312"
    zip_path = Path(result["zip_path"])
    assert zip_path.is_file()
    assert config.is_path_within(zip_path, config.UPDATES_DIR)
    assert [request.url.path for request in seen] == [
        "/repos/acme/pdf-studio/releases/latest",
        "/repos/acme/pdf-studio/zipball/v1.2.0",
    ]

    # 应用后缓存摘要变为已是最新，当前版本取新版本，再次检查不会重复提示更新
    public = update_service.get_public_settings()
    assert public["current_version"] == "1.2.0"
    assert public["last_result"]["update_available"] is False
    assert public["last_result"].get("applied") is True
    with make_client(
        lambda request: httpx.Response(200, json=release_json("v1.2.0"))
        if request.url.path.endswith("/releases/latest")
        else httpx.Response(500)
    ) as client:
        again = update_service.check_for_update({"repo": "acme/pdf-studio", "channel": "release"}, client=client)
    assert again["update_available"] is False


def test_apply_update_installer_downloads_preferred_asset(update_env: Path) -> None:
    app_dir = config.WORK_DIR
    _seed_app(app_dir)
    installer_bytes = b"MZ fake installer payload"
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        if request.url.path == "/repos/acme/pdf-studio/releases/latest":
            return httpx.Response(200, json=release_json("v2.0.0"))
        if request.url.host == "github.com" and request.url.path == "/acme/pdf-studio/releases/download/v2.0.0/PDF-Studio-Setup-2.0.0.exe":
            return httpx.Response(200, content=installer_bytes)
        raise AssertionError(f"unexpected request: {request.url}")

    with make_client(handler) as client:
        result = update_service.apply_update(
            {"repo": "acme/pdf-studio", "channel": "release"}, mode="installer", client=client
        )

    assert result["ok"] is True
    assert result["mode"] == "installer"
    assert result["requires_restart"] is False
    assert result["files_updated"] == 0
    installer = Path(result["installer_path"])
    assert installer.is_file()
    assert installer.read_bytes() == installer_bytes
    assert installer.parent == config.UPDATES_DIR
    assert installer.name.startswith("PDF-Studio-Setup-2.0.0-")
    assert installer.name.endswith(".exe")
    assert result["asset_name"] == "PDF-Studio-Setup-2.0.0.exe"
    assert update_service.get_last_installer_path() == installer.resolve()
    # 安装包下载不会修改源码文件
    assert read_text(app_dir / "app.py") == "print('old version')\n"
    state = json.loads(config.UPDATE_STATE_FILE.read_text(encoding="utf-8"))
    assert "version" not in state  # 未应用源码，不应记录“已更新到 v2.0.0”
    assert state["last_installer_version"] == "v2.0.0"
    assert [request.url.path for request in seen] == [
        "/repos/acme/pdf-studio/releases/latest",
        "/acme/pdf-studio/releases/download/v2.0.0/PDF-Studio-Setup-2.0.0.exe",
    ]


def test_apply_update_auto_mode_in_frozen_state_downloads_installer(update_env: Path, monkeypatch) -> None:
    monkeypatch.setattr(config, "IS_FROZEN", True)
    payload = b"MZ frozen installer"

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/repos/acme/pdf-studio/releases/latest":
            return httpx.Response(200, json=release_json("v2.0.0"))
        if request.url.path.endswith("/PDF-Studio-Setup-2.0.0.exe"):
            return httpx.Response(200, content=payload)
        raise AssertionError(f"unexpected request: {request.url}")

    with make_client(handler) as client:
        result = update_service.apply_update(
            {"repo": "acme/pdf-studio", "channel": "release"}, mode="auto", client=client
        )

    assert result["mode"] == "installer"
    assert Path(result["installer_path"]).read_bytes() == payload


def test_apply_update_installer_requires_release_asset(update_env: Path) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/repos/acme/pdf-studio/releases/latest":
            return httpx.Response(200, json=release_json("v2.0.0", assets=[]))
        raise AssertionError(f"unexpected request: {request.url}")

    with make_client(handler) as client:
        with pytest.raises(PDFStudioError) as exc_info:
            update_service.apply_update(
                {"repo": "acme/pdf-studio", "channel": "release"}, mode="installer", client=client
            )
    assert exc_info.value.code == "installer_not_available"
    assert ".exe" in exc_info.value.message or "安装包" in exc_info.value.message

@pytest.mark.parametrize("channel", ["auto", "release", "source"])
@pytest.mark.parametrize("status", [404, 403])
def test_frozen_without_release(update_env, monkeypatch, channel, status):
    monkeypatch.setattr(config, "IS_FROZEN", True)

    def handler(request):
        assert request.url.path.endswith("/releases/latest")
        if request.url.host == "api.github.com":
            return httpx.Response(status, text="API rate limit exceeded")
        return httpx.Response(302, headers={"Location": "/acme/pdf-studio/releases"})

    with make_client(handler) as client:
        result = update_service.check_for_update({"repo": "acme/pdf-studio", "channel": channel}, client=client)
    assert result["ok"] and not result["has_update"] and not result["can_apply"]
    assert "尚未发布" in result["message"]
    assert not update_service.get_public_settings()["last_result"]["update_available"]


def test_frozen_missing_installer(update_env, monkeypatch):
    monkeypatch.setattr(config, "IS_FROZEN", True)
    assets = [{"name": name, "browser_download_url": "https://github.com/a"}
              for name in ("macOS.zip", "app.dmg")]
    with make_client(lambda _: httpx.Response(200, json=release_json("v2.0.0", assets=assets))) as client:
        options = {"repo": "acme/pdf-studio"}
        result = update_service.check_for_update(options, client=client)
        assert result["has_update"] and not result["can_apply"]
        with pytest.raises(PDFStudioError) as error:
            update_service.apply_update(options, client=client)
    assert result["message"] == error.value.message
    assert "前往 GitHub 发布页" in result["message"] and "源码更新" not in result["message"]


@pytest.mark.parametrize("arch", ["arm64", "x86_64"])
@pytest.mark.parametrize("limited", [True, False])
def test_macos_release_assets(update_env, monkeypatch, arch, limited):
    monkeypatch.setattr(config, "IS_FROZEN", True)
    monkeypatch.setattr(update_service.sys, "platform", "darwin")
    monkeypatch.setattr(update_service.platform, "machine", lambda: arch)
    names = ["setup.exe", "app.zip", "app.pkg", "app.dmg", "app-arm64.dmg", "app-x86_64.dmg"]
    base = "/acme/pdf-studio/releases"

    def handler(request):
        if request.url.host == "api.github.com":
            if limited:
                return httpx.Response(403, text="API rate limit exceeded")
            assets = [{"name": n, "browser_download_url": "https://github.com/" + n} for n in names]
            return httpx.Response(200, json=release_json("v2.0.0", assets=assets))
        if request.url.path.endswith(f"/app-{arch}.dmg"):
            return httpx.Response(200, content=b"mock dmg")
        if request.url.path.endswith("/latest"):
            return httpx.Response(302, headers={"Location": base + "/tag/v2.0.0"})
        if "/expanded_assets/" in request.url.path:
            return httpx.Response(200, text="".join(f'<a href="{base}/download/v2.0.0/{n}"></a>' for n in names))
        assert request.url.path.endswith("/releases.atom")
        return httpx.Response(200, text="<feed/>")

    with make_client(handler) as client:
        result = update_service.check_for_update({"repo": "acme/pdf-studio"}, client=client)
        downloaded = update_service.apply_update({"repo": "acme/pdf-studio"}, client=client)
    path = Path(downloaded["installer_path"])
    assert path.suffix == ".dmg" and path.read_bytes() == b"mock dmg"
    assert update_service.get_last_installer_path() == path
    assert result["can_apply"] and result["preferred_asset"]["name"] == f"app-{arch}.dmg"
    assert [a["name"] for a in result["assets"]] == names


@pytest.mark.parametrize("system,names,expected", [
    ("win32", ["app.zip", "app.msi", "app.exe"], "app.exe"),
    ("win32", ["app.zip", "app.msi"], "app.msi"),
    ("darwin", ["app.zip", "app.pkg", "app.dmg", "app-arm64.dmg"], "app.dmg"),
    ("darwin", ["app.zip", "app.pkg", "app-arm64.dmg"], "app.pkg"),
    ("darwin", ["windows.zip", "app-arm64.dmg", "macOS.zip"], "macOS.zip"),
])
def test_installer_fallback_order(update_env, monkeypatch, system, names, expected):
    monkeypatch.setattr(update_service.sys, "platform", system)
    assets = update_service._parse_assets([{"name": n, "browser_download_url": n} for n in names])
    assert update_service._preferred_asset(assets)["name"] == expected


def test_frozen_ignores_cached_commit(update_env, monkeypatch):
    update_service._store_check_summary({"source": "commit", "has_update": True})
    monkeypatch.setattr(config, "IS_FROZEN", True)
    assert update_service.get_public_settings()["last_result"] is None
