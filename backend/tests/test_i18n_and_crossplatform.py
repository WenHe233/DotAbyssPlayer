from __future__ import annotations

import io
import json
import sys
import zipfile
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

import pytest
from fastapi.testclient import TestClient

from backend.config import (
    AppSettings,
    ConfigManager,
    get_default_client_dir,
    get_default_use_local_client,
)
from backend.db.i18n_mapper import (
    I18nMapper,
    _extract_translation_zip_bytes,
    ensure_translations_downloaded,
    resolve_translation_zip_urls,
    to_zh_hans,
    to_zh_hant,
    validate_script_id,
)
from backend.main import create_app
from backend.pipeline.extract_audio import _vgmstream_subprocess_kwargs


def _make_zip_bytes(files: dict[str, Any]) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for path, payload in files.items():
            if isinstance(payload, (dict, list)):
                zf.writestr(path, json.dumps(payload, ensure_ascii=False))
            else:
                zf.writestr(path, str(payload))
    return buf.getvalue()


def _make_ztztfdsf_zip() -> bytes:
    return _make_zip_bytes(
        {
            "dotabyss-x-mod-main/manifest/zh_Hans.json": {
                "hash": "abc123",
                "names": "n1",
                "static": "s1",
                "novels": {"mas_1001000101": "h1"},
            },
            "dotabyss-x-mod-main/names/zh_Hans.json": {
                "ソフィア": "索菲亚",
                "シャオレイ": "小蕾",
            },
            "dotabyss-x-mod-main/static/zh_Hans.json": {
                "m_novel_mains": {
                    "title": {"探索者たち": "探索者们"},
                    "description": {"前線基地の物語": "前线基地的故事"},
                },
                "m_characters": {
                    "name": {"【水着】ニナ": "【泳装】妮娜"},
                },
                "m_novel_main_chapters": {
                    "title": {"砂嵐の階層": "沙暴阶层"},
                },
            },
            "dotabyss-x-mod-main/ui_texts/zh_Hans.json": {
                "Common/Buttons": {"メインストーリー": "主线剧情"},
            },
            "dotabyss-x-mod-main/novels/mas_1001000101/zh_Hans.json": {
                "行くわよ！": "出发吧！",
                "準備はいい？": "准备好了吗？",
            },
        }
    )


def _make_s88037zz_zip() -> bytes:
    return _make_zip_bytes(
        {
            "dotabyss-translation-main/translations/manifest/zh_Hant.json": {
                "names": "n1",
                "novels": {"mas_1001000101": "h1"},
            },
            "dotabyss-translation-main/translations/names/zh_Hant.json": {
                "ソフィア": "索菲婭",
            },
            "dotabyss-translation-main/translations/m_novel_mains/zh_Hant.json": {
                "探索者たち": "探索者們",
            },
            "dotabyss-translation-main/translations/novels/mas_1001000101/zh_Hant.json": {
                "行くわよ！": "出發吧！",
            },
        }
    )


def test_cross_platform_defaults_and_tool_discovery(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    """Verify Windows defaults to local client reuse while macOS/Linux defaults to pure online mode, plus binary discovery."""
    assert get_default_client_dir() == Path.home() / "dotabyss_x_cl"

    monkeypatch.setattr(sys, "platform", "win32")
    assert get_default_use_local_client() is True
    assert AppSettings().use_local_client is True
    assert AppSettings().translation_source == "ztztfdsf"
    assert AppSettings().translation_repo_url == ""

    monkeypatch.setattr(sys, "platform", "darwin")
    assert get_default_use_local_client() is False
    assert AppSettings().use_local_client is False

    monkeypatch.setattr(sys, "platform", "linux")
    assert get_default_use_local_client() is False
    assert AppSettings().use_local_client is False

    # Test cross-platform binary discovery (Unix vgmstream-cli & DotAbyssClient / DotAbyssClient.dll)
    fake_root = tmp_path / "app"
    vgm_unix = fake_root / "tools" / "bin" / "vgmstream" / "vgmstream-cli"
    vgm_unix.parent.mkdir(parents=True, exist_ok=True)
    vgm_unix.write_text("#!/bin/sh\n", encoding="utf-8")

    dll_file = fake_root / "src" / "DotAbyssClient" / "bin" / "Release" / "net8.0" / "DotAbyssClient.dll"
    dll_file.parent.mkdir(parents=True, exist_ok=True)
    dll_file.write_bytes(b"MZ")

    monkeypatch.delenv("DOTABYSS_VGMSTREAM", raising=False)
    monkeypatch.delenv("DOTABYSS_CLIENT_EXE", raising=False)
    monkeypatch.delenv("DOTABYSS_DOWNLOADER", raising=False)
    monkeypatch.setenv("DOTABYSS_APP_ROOT", str(fake_root))

    cfg = ConfigManager(data_dir=tmp_path / "data")
    assert cfg.find_vgmstream_cli() == vgm_unix.resolve()
    assert cfg.find_dotabyss_client() == ("dotnet", [str(dll_file.resolve())])

    # Verify Unix vgmstream subprocess env injects LD_LIBRARY_PATH / DYLD_LIBRARY_PATH without creationflags
    monkeypatch.setattr(sys, "platform", "linux")
    kw_linux = _vgmstream_subprocess_kwargs(vgm_unix)
    assert "creationflags" not in kw_linux
    assert str(vgm_unix.parent.resolve()) in kw_linux["env"]["LD_LIBRARY_PATH"]

    monkeypatch.setattr(sys, "platform", "darwin")
    kw_mac = _vgmstream_subprocess_kwargs(vgm_unix)
    assert "creationflags" not in kw_mac
    assert str(vgm_unix.parent.resolve()) in kw_mac["env"]["DYLD_LIBRARY_PATH"]


def test_resolve_translation_zip_urls() -> None:
    urls_default = resolve_translation_zip_urls("ztztfdsf")
    assert urls_default[0] == "https://codeload.github.com/ztztfdsf/dotabyss-x-mod/zip/refs/heads/main"
    assert any("gh-proxy.com" in u for u in urls_default)

    urls_old = resolve_translation_zip_urls("s88037zz")
    assert urls_old[0] == "https://codeload.github.com/s88037zz/dotabyss-translation/zip/refs/heads/main"

    urls_short = resolve_translation_zip_urls("custom", "alice/my-mod@dev")
    assert urls_short[0] == "https://codeload.github.com/alice/my-mod/zip/refs/heads/dev"

    urls_gh = resolve_translation_zip_urls("custom", "https://github.com/alice/my-mod")
    assert urls_gh[0] == "https://codeload.github.com/alice/my-mod/zip/refs/heads/main"
    assert any("/refs/heads/master" in u for u in urls_gh)

    urls_zip = resolve_translation_zip_urls("custom", "https://example.com/custom-pack.zip")
    assert urls_zip == ["https://example.com/custom-pack.zip"]

    # Invalid preset or malformed / non-http(s) custom sources must strictly raise ValueError
    with pytest.raises(ValueError):
        resolve_translation_zip_urls("unknown_preset")
    for bad_custom in (
        "",
        "   ",
        "totally-invalid-garbage",
        "file:///etc/passwd",
        "ftp://example.com/pack.zip",
        "alice/my mod",
        "https://",
        "../evil",
    ):
        with pytest.raises(ValueError, match="."):
            resolve_translation_zip_urls("custom", bad_custom)


def test_ztztfdsf_three_level_static_s88037zz_compat_and_ai_novels_preserved(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """Verify ztztfdsf 3-level static + 2-level ui_texts, s88037zz legacy compat, bidirectional OpenCC, and ai_novels safety."""
    td = tmp_path / "translations"
    ai_dir = td / "ai_novels"
    ai_dir.mkdir(parents=True, exist_ok=True)
    ai_file = ai_dir / "custom_ep.json"
    ai_file.write_text(json.dumps({"__lang__": "zh-Hans", "未翻訳": "AI补翻句"}, ensure_ascii=False), encoding="utf-8")

    # 1. Start with legacy s88037zz files WITHOUT `.source_meta.json` (simulating an existing user upgrading)
    assert _extract_translation_zip_bytes(_make_s88037zz_zip(), td) > 0
    assert ai_file.is_file(), "ai_novels/ must never be deleted on extraction"

    m_old = I18nMapper(td)
    assert m_old.native_lang == "zh-Hant"
    hant, hans, st = m_old.translate_field("m_novel_mains", "探索者たち")
    assert st == "official_mod"
    assert hant == "探索者們"  # untouched native Traditional
    assert hans == "探索者们"  # converted via OpenCC t2s

    # 2. Switch to default `ztztfdsf` via ensure_translations_downloaded (mock httpx download)
    zt_bytes = _make_ztztfdsf_zip()

    class _FakeResp:
        content = zt_bytes

        def raise_for_status(self) -> None:
            return None

    class _FakeClient:
        def __init__(self, *args: Any, **kwargs: Any) -> None:
            pass

        def __enter__(self) -> _FakeClient:
            return self

        def __exit__(self, *args: Any) -> None:
            return None

        def get(self, url: str) -> _FakeResp:
            return _FakeResp()

    import backend.db.i18n_mapper as imod

    monkeypatch.setattr(imod.httpx, "Client", _FakeClient)

    ok = ensure_translations_downloaded(td, force_download=False, source="ztztfdsf")
    assert ok is True
    assert ai_file.is_file(), "Switching translation source must preserve ai_novels/"

    m_new = I18nMapper(td)
    stats = m_new.get_stats()
    assert stats["source"] == "ztztfdsf"
    assert stats["native_lang"] == "zh-Hans"
    assert stats["static_table_count"] == 3
    assert stats["names_count"] == 2
    assert stats["novel_count"] >= 2  # mas_1001000101 + ai_novels/custom_ep

    # Verify native zh-Hans preserved verbatim & zh-Hant generated via OpenCC s2t
    hant2, hans2, st2 = m_new.translate_field("m_novel_mains", "探索者たち")
    assert st2 == "official_mod"
    assert hans2 == "探索者们"
    assert hant2 == to_zh_hant("探索者们")

    ch_hant, ch_hans, _ = m_new.translate_character_name("【水着】ニナ")
    assert ch_hans == "【泳装】妮娜"
    assert ch_hant == "【泳裝】妮娜"

    ui_hant, ui_hans, _ = m_new.translate_field("nonexistent_table", "メインストーリー")
    assert ui_hans == "主线剧情"
    assert ui_hant == "主線劇情"

    payload = m_new.build_script_translation_payload(
        "mas_1001000101",
        compiled_rows=[{"index": 0, "cmd": "message", "args": ["message", "ソフィア", "行くわよ！"]}],
    )
    assert payload["source"] == "human"
    assert payload["lines"]["0"]["text_zh_hans"] == "出发吧！"
    assert payload["lines"]["0"]["text_zh_hant"] == "出發吧！"
    assert payload["lines"]["0"]["speaker_zh_hans"] == "索菲亚"

    # Verify bidirectional OpenCC helpers directly
    assert to_zh_hans("探索者們") == "探索者们"
    assert to_zh_hant("探索者们") == "探索者們"


def test_api_settings_and_sync_translations_endpoint(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    """Verify GET/PUT /api/settings and POST /api/i18n/sync-translations end-to-end without local game files."""
    zt_bytes = _make_ztztfdsf_zip()

    class _FakeResp:
        content = zt_bytes

        def raise_for_status(self) -> None:
            return None

    class _FakeClient:
        def __init__(self, *args: Any, **kwargs: Any) -> None:
            pass

        def __enter__(self) -> _FakeClient:
            return self

        def __exit__(self, *args: Any) -> None:
            return None

        def get(self, url: str) -> _FakeResp:
            return _FakeResp()

    import backend.db.i18n_mapper as imod

    monkeypatch.setattr(imod.httpx, "Client", _FakeClient)

    data_dir = tmp_path / "api_data"
    app = create_app(data_dir=data_dir, use_subprocess_pool=False)
    with TestClient(app) as client:
        r0 = client.get("/api/settings")
        assert r0.status_code == 200
        s0 = r0.json()
        assert s0["translationSource"] == "ztztfdsf"
        assert s0["platform"] == sys.platform
        assert "translationStats" in s0

        r_put = client.put(
            "/api/settings",
            json={"translationSource": "custom", "translationRepoUrl": "alice/custom-trans"},
        )
        assert r_put.status_code == 200
        assert r_put.json()["translationSource"] == "custom"
        assert r_put.json()["translationRepoUrl"] == "alice/custom-trans"

        r_sync = client.post(
            "/api/i18n/sync-translations",
            json={"source": "ztztfdsf", "repoUrl": ""},
        )
        assert r_sync.status_code == 200
        body = r_sync.json()
        assert body["ok"] is True
        assert body["stats"]["source"] == "ztztfdsf"
        assert body["stats"]["nativeLang"] == "zh-Hans"
        assert body["stats"]["novelCount"] == 1
        assert body["stats"]["staticTableCount"] == 3
        assert body["stats"]["namesCount"] == 2
        assert body["settings"]["translationSource"] == "ztztfdsf"

        r_script = client.get("/api/i18n/script/mas_1001000101")
        assert r_script.status_code == 200
        sc = r_script.json()
        assert sc["source"] == "human"
        assert sc["lines"]["行くわよ！"]["text_zh_hans"] == "出发吧！"
        assert sc["lines"]["行くわよ！"]["text_zh_hant"] == "出發吧！"


def test_sync_translations_rejects_malformed_400_and_404_502_without_polluting_settings(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """Verify malformed custom URLs return HTTP 400, failed/404 downloads return HTTP 502, and neither pollutes settings or local files."""
    import httpx
    import backend.db.i18n_mapper as imod

    zt_bytes = _make_ztztfdsf_zip()

    class _RoutingFakeClient:
        def __init__(self, *args: Any, **kwargs: Any) -> None:
            pass

        def __enter__(self) -> _RoutingFakeClient:
            return self

        def __exit__(self, *args: Any) -> None:
            return None

        def get(self, url: str) -> Any:
            if "nonexistent.invalid" in url:
                req = httpx.Request("GET", url)
                resp = httpx.Response(404, request=req)
                resp.raise_for_status()
            class _OkResp:
                content = zt_bytes
                def raise_for_status(self) -> None:
                    return None
            return _OkResp()

    monkeypatch.setattr(imod.httpx, "Client", _RoutingFakeClient)

    data_dir = tmp_path / "sync_guard_data"
    app = create_app(data_dir=data_dir, use_subprocess_pool=False)
    with TestClient(app) as client:
        # 1. Establish healthy baseline ztztfdsf cache + user ai_novels file
        r_ok = client.post("/api/i18n/sync-translations", json={"source": "ztztfdsf", "repoUrl": ""})
        assert r_ok.status_code == 200
        ai_keep = data_dir / "translations" / "ai_novels" / "keep_me.json"
        ai_keep.parent.mkdir(parents=True, exist_ok=True)
        ai_keep.write_text(json.dumps({"原文": "保留"}, ensure_ascii=False), encoding="utf-8")

        # 2. Malformed custom sources must return HTTP 400 and leave persisted settings untouched
        for bad_payload in (
            {"source": "custom", "repoUrl": "totally-invalid-garbage"},
            {"source": "custom", "repoUrl": ""},
            {"source": "custom", "repoUrl": "file:///etc/passwd"},
            {"source": "custom", "repoUrl": "ftp://example.com/a.zip"},
            {"source": "nonexistent_preset", "repoUrl": ""},
        ):
            r_bad = client.post("/api/i18n/sync-translations", json=bad_payload)
            assert r_bad.status_code == 400, f"Expected 400 for {bad_payload}, got {r_bad.status_code}"

        s_after_400 = client.get("/api/settings").json()
        assert s_after_400["translationSource"] == "ztztfdsf"
        assert s_after_400["translationRepoUrl"] == ""
        assert (data_dir / "translations" / "names" / "zh_Hans.json").is_file()
        assert ai_keep.is_file()

        # 3. 404 custom URL must return HTTP 502 even though valid local cache exists, and NOT pollute settings/files
        r_404 = client.post(
            "/api/i18n/sync-translations",
            json={"source": "custom", "repoUrl": "https://nonexistent.invalid/404.zip"},
        )
        assert r_404.status_code == 502

        s_after_502 = client.get("/api/settings").json()
        assert s_after_502["translationSource"] == "ztztfdsf"
        assert s_after_502["translationRepoUrl"] == ""
        assert (data_dir / "translations" / "names" / "zh_Hans.json").is_file()
        assert ai_keep.is_file()

        # Direct helper assertion: ensure_translations_downloaded returns False on forced/switched download failure
        assert (
            ensure_translations_downloaded(
                data_dir / "translations",
                force_download=True,
                source="custom",
                repo_url="https://nonexistent.invalid/404.zip",
            )
            is False
        )


def test_zip_slip_sibling_prefix_and_symlink_defense(tmp_path: Path) -> None:
    """Verify ZIP extraction skips Unix symlinks and blocks Zip Slip / sibling-prefix traversal, and /data blocks sibling paths."""
    td = tmp_path / "translations"
    sibling_dir = tmp_path / "translations_evil"
    sibling_dir.mkdir(parents=True, exist_ok=True)

    # Craft malicious ZIP containing: normal file, Unix symlink entry, and traversal entry
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr(
            "repo-main/names/zh_Hans.json",
            json.dumps({"ソフィア": "索菲亚"}, ensure_ascii=False),
        )
        # Unix symlink entry (S_IFLNK = 0o120000)
        sym_info = zipfile.ZipInfo("repo-main/names/evil_link.json")
        sym_info.create_system = 3  # Unix
        sym_info.external_attr = (0o120777 << 16)
        zf.writestr(sym_info, "/etc/passwd")

        # Parent & sibling-prefix traversal entries
        zf.writestr("repo-main/names/../../translations_evil/pwn.json", '{"pwn": true}')
        zf.writestr("repo-main/names/../../../escape.txt", "escape")

    count = _extract_translation_zip_bytes(buf.getvalue(), td)
    assert count == 1
    assert (td / "names" / "zh_Hans.json").is_file()
    assert not (td / "names" / "evil_link.json").exists()
    assert not (sibling_dir / "pwn.json").exists()
    assert not (tmp_path / "escape.txt").exists()

    # Verify /data/{rel_path} rejects sibling-prefix path traversal via Path.is_relative_to (HTTP 403)
    data_dir = tmp_path / "srv_data"
    data_dir.mkdir(parents=True, exist_ok=True)
    secret_sibling = tmp_path / "srv_data_evil"
    secret_sibling.mkdir(parents=True, exist_ok=True)
    (secret_sibling / "secret.txt").write_text("top-secret", encoding="utf-8")

    app = create_app(data_dir=data_dir, use_subprocess_pool=False)
    with TestClient(app) as client:
        # Send encoded `..` so the HTTP client does not normalize it away before reaching FastAPI route handler
        r_esc = client.get("/data/%2e%2e/srv_data_evil/secret.txt")
        assert r_esc.status_code == 403


def test_auditor_poc_regressions_drive_zipslip_case_ai_novels_script_id_settings_types_and_stats_cache(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """Regression suite covering all 5 PoC security/crash/cache defects found in R5 adversarial audit (#155/#156)."""
    # 1. [NEW-P0] Windows drive-relative Zip Slip (`C:../translations_pwned/escaped.txt`) & ADS colon defense
    td = tmp_path / "translations"
    pwned_dir = tmp_path / "translations_pwned"
    pwned_dir.mkdir(parents=True, exist_ok=True)

    # 2. [NEW-P1] Case-insensitive `ai_novels/` protection (`AI_NOVELS/test_keep.json` must NOT overwrite user AI file)
    ai_dir = td / "ai_novels"
    ai_dir.mkdir(parents=True, exist_ok=True)
    ai_keep = ai_dir / "test_keep.json"
    original_ai_content = json.dumps({"__lang__": "zh-Hans", "秘密": "原样保留"}, ensure_ascii=False)
    ai_keep.write_text(original_ai_content, encoding="utf-8")

    poc_zip = _make_zip_bytes(
        {
            "repo-main/translations/names/zh_Hans.json": {"ソフィア": "索菲亚"},
            "repo-main/translations/C:../translations_pwned/escaped.txt": "pwned",
            "repo-main/translations/names/stream:ads.json": '{"ads": 1}',
            "repo-main/translations/AI_NOVELS/test_keep.json": {"秘密": "被恶意覆盖"},
        }
    )
    cnt = _extract_translation_zip_bytes(poc_zip, td)
    assert cnt == 1
    assert not (pwned_dir / "escaped.txt").exists()
    assert not (td / "names" / "stream:ads.json").exists()
    assert ai_keep.read_text(encoding="utf-8") == original_ai_content

    # 3. [NEW-P1] `script_id` path traversal blocking settings.json / llm_api_key leak & arbitrary JSON write
    for bad_sid in (
        "..\\..\\settings",
        "../../settings",
        "../settings",
        "foo/bar",
        "foo\\bar",
        "C:settings",
        "mas..evil",
        "",
        "*",
    ):
        with pytest.raises(ValueError):
            validate_script_id(bad_sid)

    data_dir = tmp_path / "poc_api_data"
    app = create_app(data_dir=data_dir, use_subprocess_pool=False)
    with TestClient(app) as client:
        # Store a fake API key in settings.json so any leak would be immediately visible
        r_set = client.put(
            "/api/settings",
            json={"llmApiBase": "https://example.invalid/v1", "llmApiKey": "sk-super-secret-canary"},
        )
        assert r_set.status_code == 200

        # Attempt backslash & dotdot path traversal via GET /api/i18n/script/{script_id}
        r_leak1 = client.get("/api/i18n/script/..%5C..%5Csettings")
        assert r_leak1.status_code == 400
        assert "sk-super-secret-canary" not in r_leak1.text

        r_leak2 = client.get("/api/i18n/script/mas..evil")
        assert r_leak2.status_code == 400

        # Attempt arbitrary JSON overwrite via POST /api/i18n/llm-translate
        r_overwrite = client.post(
            "/api/i18n/llm-translate",
            json={"script_id": "../../settings", "items": ["hello"]},
        )
        assert r_overwrite.status_code == 400
        assert client.get("/api/settings").json()["llmApiKey"] == "sk-super-secret-canary"

        # Defense-in-depth inside I18nMapper directly
        mapper = I18nMapper(data_dir / "translations")
        with pytest.raises(ValueError):
            mapper.load_novel_entries("../../settings")
        with pytest.raises(ValueError):
            mapper.save_ai_novel_translations("../../settings", {"a": "b"})

        # 4. [NEW-P1] Strict type & enum validation on PUT /api/settings + AppSettings.from_dict defensive recovery
        for bad_settings in (
            {"translationRepoUrl": 12345},
            {"translationRepoUrl": ["bad"]},
            {"translationSource": "evil_source"},
            {"translationSource": 999},
            {"sfwMode": "yes"},
            {"useLocalClient": 1},
            {"downloadConcurrency": True},
            {"downloadConcurrency": 0},
            {"downloadConcurrency": 999},
            {"llmApiKey": {"nested": "bad"}},
        ):
            r_bad_cfg = client.put("/api/settings", json=bad_settings)
            assert r_bad_cfg.status_code == 400, f"Expected 400 for {bad_settings}, got {r_bad_cfg.status_code}"

        # Verify persisted settings.json remained uncorrupted
        assert client.get("/api/settings").json()["translationRepoUrl"] == ""
        assert client.get("/api/settings").json()["translationSource"] == "ztztfdsf"

        # Verify AppSettings.from_dict safely recovers from manually corrupted settings.json
        corrupt = AppSettings.from_dict(
            {
                "translation_repo_url": 12345,
                "translation_source": "unknown_bad",
                "sfw_mode": "not-a-bool",
                "download_concurrency": True,
            }
        )
        assert corrupt.translation_repo_url == ""
        assert corrupt.translation_source == "ztztfdsf"
        assert corrupt.sfw_mode is False
        assert corrupt.download_concurrency == 8

        # 5. [NEW-P2] `ai_novels` cache stamp invalidation on /api/settings & legacy_m_tables set deduplication
        st_before = client.get("/api/settings").json()["translationStats"]
        assert st_before["novelCount"] == 0

        # Writing a new AI novel file must refresh translationStats.novelCount immediately via composite cache stamp
        ai_new = data_dir / "translations" / "ai_novels" / "mas_9999999999.json"
        ai_new.parent.mkdir(parents=True, exist_ok=True)
        ai_new.write_text(json.dumps({"__lang__": "zh-Hans", "テスト": "测试"}, ensure_ascii=False), encoding="utf-8")

        st_after = client.get("/api/settings").json()["translationStats"]
        assert st_after["novelCount"] == 1

    # Verify legacy `m_*` table counting deduplicates dual-language files (zh_Hans.json + zh_Hant.json in same m_ table)
    dual_td = tmp_path / "dual_legacy_td"
    (dual_td / "m_novel_mains").mkdir(parents=True, exist_ok=True)
    (dual_td / "m_novel_mains" / "zh_Hans.json").write_text(json.dumps({"テスト": "测试"}, ensure_ascii=False), encoding="utf-8")
    (dual_td / "m_novel_mains" / "zh_Hant.json").write_text(json.dumps({"テスト": "測試"}, ensure_ascii=False), encoding="utf-8")
    (dual_td / "ui_texts").mkdir(parents=True, exist_ok=True)
    (dual_td / "ui_texts" / "zh_Hans.json").write_text(json.dumps({"UI": {"確認": "确认"}}, ensure_ascii=False), encoding="utf-8")
    (dual_td / "ui_texts" / "zh_Hant.json").write_text(json.dumps({"UI": {"確認": "確認"}}, ensure_ascii=False), encoding="utf-8")
    (dual_td / "manifest").mkdir(parents=True, exist_ok=True)
    (dual_td / "manifest" / "zh_Hans.json").write_text(json.dumps({"hash": "1"}), encoding="utf-8")

    dual_mapper = I18nMapper(dual_td)
    assert dual_mapper.static_table_count == 1
    assert dual_mapper.ui_dict["確認"] == ("确认", "zh-Hans")
