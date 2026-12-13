from __future__ import annotations

import io
import json
import os
import re
import shutil
import time
import zipfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

import httpx

try:
    from opencc import OpenCC

    _OPENCC_T2S = OpenCC("t2s")
    _OPENCC_S2T = OpenCC("s2t")
except Exception:
    _OPENCC_T2S = None
    _OPENCC_S2T = None


DEFAULT_TRANSLATION_SOURCE = "ztztfdsf"

TRANSLATION_PRESETS: dict[str, dict[str, Any]] = {
    "ztztfdsf": {
        "label": "ztztfdsf/dotabyss-x-mod",
        "repo": "ztztfdsf/dotabyss-x-mod",
        "branch": "main",
        "native_lang": "zh-Hans",
        "urls": [
            "https://codeload.github.com/ztztfdsf/dotabyss-x-mod/zip/refs/heads/main",
            "https://gh-proxy.com/https://codeload.github.com/ztztfdsf/dotabyss-x-mod/zip/refs/heads/main",
        ],
    },
    "s88037zz": {
        "label": "s88037zz/dotabyss-translation",
        "repo": "s88037zz/dotabyss-translation",
        "branch": "main",
        "native_lang": "zh-Hant",
        "urls": [
            "https://codeload.github.com/s88037zz/dotabyss-translation/zip/refs/heads/main",
            "https://gh-proxy.com/https://codeload.github.com/s88037zz/dotabyss-translation/zip/refs/heads/main",
        ],
    },
}

# Backward-compatible constant alias
TRANSLATION_ZIP_URLS = list(TRANSLATION_PRESETS[DEFAULT_TRANSLATION_SOURCE]["urls"])

_TRANSLATION_ROOT_DIRS = {
    "manifest",
    "names",
    "novels",
    "static",
    "ui_texts",
    "other",
    "add-on",
    "replacements",
}

ELEMENT_NAMES: dict[int, tuple[str, str, str, str]] = {
    0: ("無属性", "無屬性", "无属性", "Artifact"),
    1: ("火属性", "火屬性", "火属性", "Fire"),
    2: ("水属性", "水屬性", "水属性", "Water"),
    3: ("土属性", "土屬性", "土属性", "Earth"),
    4: ("光属性", "光屬性", "光属性", "Light"),
    5: ("闇属性", "闇屬性", "暗属性", "Dark"),
    6: ("無属性", "無屬性", "无属性", "Artifact"),
}

UNLOCK_LABELS: dict[int, tuple[str, str, str, str]] = {
    0: ("None", "", "", ""),
    1: ("IntimacyLevel", "親愛度 Lv.{v}", "親愛度 Lv.{v}", "亲爱度 Lv.{v}"),
    2: ("Tavern", "酒場接客解放", "酒館接客解鎖", "酒馆接客解锁"),
    3: ("Skin", "衣装解放", "服裝解鎖", "服装解锁"),
    4: ("Event", "イベント解放", "活動解鎖", "活动解锁"),
}


def to_zh_hans(text: str | None) -> str | None:
    if not text:
        return text
    if _OPENCC_T2S is not None:
        try:
            return _OPENCC_T2S.convert(text)
        except Exception:
            return text
    return text


def to_zh_hant(text: str | None) -> str | None:
    if not text:
        return text
    if _OPENCC_S2T is not None:
        try:
            return _OPENCC_S2T.convert(text)
        except Exception:
            return text
    return text


def _normalize_native_lang(lang: str | None) -> str:
    low = (lang or "").strip().lower().replace("_", "-")
    if low in ("zh-hans", "zh-cn", "hans", "sc", "simplified"):
        return "zh-Hans"
    if low in ("zh-hant", "zh-tw", "zh-hk", "hant", "tc", "traditional"):
        return "zh-Hant"
    return "zh-Hans"


def _to_dual_scripts(text: str, native_lang: str) -> tuple[str, str]:
    """Return `(zh_hant, zh_hans)` preserving native script with zero double-conversion."""
    if _normalize_native_lang(native_lang) == "zh-Hans":
        return (to_zh_hant(text) or text, text)
    return (text, to_zh_hans(text) or text)


_SCRIPT_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")


def validate_script_id(script_id: str) -> str:
    """Validate a single-segment safe novel script identifier (blocks path traversal / drive specs / globs)."""
    if not isinstance(script_id, str):
        raise ValueError("Invalid script_id: expected a string.")
    sid = script_id.strip()
    if not sid or ".." in sid or not _SCRIPT_ID_RE.match(sid):
        raise ValueError(f"Invalid script_id: {script_id!r}")
    return sid


def _camel_to_snake(name: str) -> str:
    s1 = re.sub(r"(.)([A-Z][a-z]+)", r"\1_\2", name)
    return re.sub(r"([a-z0-9])([A-Z])", r"\1_\2", s1).lower()


def resolve_translation_zip_urls(source: str = DEFAULT_TRANSLATION_SOURCE, repo_url: str = "") -> list[str]:
    """
    Resolve download ZIP URLs for preset (`ztztfdsf`, `s88037zz`) or `custom` repo specs:
      - `owner/repo`
      - `owner/repo@branch`
      - `https://github.com/owner/repo` or `https://github.com/owner/repo/tree/branch`
      - direct `http(s)` `.zip` URL (`https://.../foo.zip`)
    Raises `ValueError` on unknown preset or malformed/empty `custom` repo/URL (never silently falls back).
    """
    src = (source or DEFAULT_TRANSLATION_SOURCE).strip().lower()
    raw_custom = (repo_url or "").strip()

    if src in TRANSLATION_PRESETS:
        return list(TRANSLATION_PRESETS[src]["urls"])

    if src != "custom":
        raise ValueError(f"Unsupported translation source: {source!r}")

    if not raw_custom:
        raise ValueError("Custom translation source requires an 'owner/repo' slug or valid http(s) URL.")
    if re.search(r"\s", raw_custom):
        raise ValueError(f"Invalid custom translation URL (contains whitespace): {raw_custom!r}")

    parsed = urlparse(raw_custom)
    is_http = parsed.scheme.lower() in ("http", "https") and bool(parsed.hostname)

    # Direct ZIP / archive URL
    if is_http and (
        raw_custom.lower().endswith(".zip") or "/zip/" in raw_custom.lower() or "/archive/" in raw_custom.lower()
    ):
        urls = [raw_custom]
        if (parsed.hostname or "").lower().endswith("github.com") and "gh-proxy.com" not in raw_custom.lower():
            urls.append(f"https://gh-proxy.com/{raw_custom}")
        return urls

    owner = ""
    repo = ""
    branch = ""

    # GitHub HTTPS URL
    m_gh = re.match(
        r"^https?://(?:www\.)?github\.com/([^/\s]+)/([^/\s#?]+?)(?:\.git)?(?:/tree/([^/\s#?]+))?/?$",
        raw_custom,
        flags=re.IGNORECASE,
    )
    if m_gh:
        owner, repo, branch = m_gh.group(1), m_gh.group(2), m_gh.group(3) or ""
    else:
        # Shorthand: owner/repo or owner/repo@branch (disallow `.` / `..` segments)
        m_short = re.match(r"^([A-Za-z0-9_.-]+)/([A-Za-z0-9_.-]+?)(?:@([A-Za-z0-9_./-]+))?$", raw_custom)
        if m_short:
            cand_owner, cand_repo, cand_branch = m_short.group(1), m_short.group(2), m_short.group(3) or ""
            if cand_owner not in (".", "..") and cand_repo not in (".", ".."):
                owner, repo, branch = cand_owner, cand_repo, cand_branch

    if owner and repo:
        branches = [branch] if branch else ["main", "master"]
        urls: list[str] = []
        for br in branches:
            direct = f"https://codeload.github.com/{owner}/{repo}/zip/refs/heads/{br}"
            mirror = f"https://gh-proxy.com/{direct}"
            urls.extend([direct, mirror])
        return urls

    # Fallback: valid http(s) URL directly (e.g., archive endpoint without `.zip` suffix)
    if is_http:
        return [raw_custom]

    raise ValueError(
        f"Invalid custom translation repository or URL: {raw_custom!r}. "
        "Expected 'owner/repo', GitHub URL, or http(s) ZIP URL."
    )


def _read_source_meta(translations_dir: Path) -> dict[str, Any]:
    meta_path = translations_dir / ".source_meta.json"
    if meta_path.is_file():
        try:
            raw = json.loads(meta_path.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                return raw
        except Exception:
            pass
    return {}


def _detect_local_native_lang(translations_dir: Path) -> str | None:
    if not translations_dir.is_dir():
        return None
    if (
        (translations_dir / "manifest" / "zh_Hans.json").is_file()
        or (translations_dir / "static" / "zh_Hans.json").is_file()
        or (translations_dir / "names" / "zh_Hans.json").is_file()
    ):
        return "zh-Hans"
    if (
        (translations_dir / "manifest" / "zh_Hant.json").is_file()
        or (translations_dir / "names" / "zh_Hant.json").is_file()
    ):
        return "zh-Hant"
    novels_dir = translations_dir / "novels"
    if novels_dir.is_dir():
        for p in novels_dir.glob("*/zh_*.json"):
            if p.name == "zh_Hans.json":
                return "zh-Hans"
            if p.name == "zh_Hant.json":
                return "zh-Hant"
    return None


def _has_any_translation_manifest(translations_dir: Path) -> bool:
    return (
        (translations_dir / "manifest" / "zh_Hans.json").is_file()
        or (translations_dir / "manifest" / "zh_Hant.json").is_file()
        or (translations_dir / "static" / "zh_Hans.json").is_file()
        or (translations_dir / "names" / "zh_Hans.json").is_file()
        or (translations_dir / "names" / "zh_Hant.json").is_file()
    )


def _clean_translations_dir_preserve_ai(translations_dir: Path) -> None:
    """Safely remove previous translation source files while strictly preserving `ai_novels/`."""
    if not translations_dir.is_dir():
        return
    for child in list(translations_dir.iterdir()):
        if child.name.lower() == "ai_novels":
            continue
        try:
            if child.is_dir() and not child.is_symlink():
                shutil.rmtree(child, ignore_errors=True)
            else:
                child.unlink(missing_ok=True)
        except OSError:
            pass


def _extract_translation_zip_bytes(raw_zip: bytes, translations_dir: Path) -> int:
    """
    Extract translation files from a GitHub repo archive ZIP into `translations_dir`.
    Supports both:
      - `<repo-branch>/translations/{manifest,names,novels,m_*,...}` (s88037zz layout)
      - `<repo-branch>/{manifest,names,novels,static,ui_texts,...}` (ztztfdsf root layout)
      - Direct archive without top wrapper folder (`manifest/...`, `novels/...`, `static/...`)
    Preserves `ai_novels/` unconditionally.
    """
    extracted_files: list[tuple[Path, bytes]] = []
    with zipfile.ZipFile(io.BytesIO(raw_zip), "r") as zf:
        for member in zf.infolist():
            if member.is_dir():
                continue
            # Reject Unix symlink entries inside ZIP archives
            if ((member.external_attr >> 16) & 0o170000) == 0o120000:
                continue
            raw_name = member.filename.replace("\\", "/").lstrip("/")
            parts = [p for p in raw_name.split("/") if p]
            if not parts or any(p in (".", "..") or ":" in p for p in parts):
                continue

            rel_parts: list[str] | None = None
            if len(parts) >= 3 and parts[1] == "translations":
                rel_parts = parts[2:]
            elif len(parts) >= 2 and parts[0] == "translations":
                rel_parts = parts[1:]
            elif len(parts) >= 2 and (parts[1] in _TRANSLATION_ROOT_DIRS or parts[1].startswith("m_")):
                rel_parts = parts[1:]
            elif len(parts) >= 1 and (parts[0] in _TRANSLATION_ROOT_DIRS or parts[0].startswith("m_")):
                rel_parts = parts

            if not rel_parts or rel_parts[0].lower() == "ai_novels":
                continue
            extracted_files.append((Path(*rel_parts), zf.read(member)))

    if not extracted_files:
        return 0

    translations_dir.mkdir(parents=True, exist_ok=True)
    _clean_translations_dir_preserve_ai(translations_dir)
    base_resolved = translations_dir.resolve()
    count = 0
    for rel, content in extracted_files:
        target = (translations_dir / rel).resolve()
        if not target.is_relative_to(base_resolved):
            continue
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(content)
        count += 1
    return count


def ensure_translations_downloaded(
    translations_dir: Path,
    app_root: Path | None = None,
    force_download: bool = False,
    source: str = DEFAULT_TRANSLATION_SOURCE,
    repo_url: str = "",
) -> bool:
    """
    Ensure the configured translation repository is synced into `translations_dir`.
    - Tracks `{source, repo_url, synced_at, native_lang}` in `.source_meta.json`.
    - Automatically detects legacy `s88037zz` cache (no `.source_meta.json`, only `zh_Hant.json`)
      when default source switches to `ztztfdsf`, re-fetching the new source without touching `ai_novels/`.
    - Validates `source` / `repo_url` upfront via `resolve_translation_zip_urls` (raises `ValueError` on invalid custom spec).
    - Strictly returns `False` when all candidate URLs fail during forced sync or source switch.
    """
    del app_root  # retained for backwards-compatible caller signatures
    src = (source or DEFAULT_TRANSLATION_SOURCE).strip().lower()
    rurl = (repo_url or "").strip()
    urls = resolve_translation_zip_urls(source=src, repo_url=rurl)

    meta = _read_source_meta(translations_dir)
    has_local = _has_any_translation_manifest(translations_dir)

    existing_source = (meta.get("source") or "").strip().lower()
    existing_url = (meta.get("repo_url") or "").strip()
    if not existing_source and has_local:
        # Infer legacy s88037zz vs ztztfdsf cache when `.source_meta.json` did not exist yet
        detected = _detect_local_native_lang(translations_dir)
        existing_source = "ztztfdsf" if detected == "zh-Hans" else "s88037zz"

    source_matches = has_local and existing_source == src and (src != "custom" or existing_url == rurl)
    if source_matches and not force_download:
        return True

    # Avoid hammering GitHub if an automatic attempt failed very recently (<60s) unless forced
    stamp_file = translations_dir / ".last_sync_attempt"
    if not force_download and stamp_file.is_file():
        try:
            if time.time() - float(stamp_file.read_text(encoding="utf-8").strip()) < 60:
                return source_matches and _has_any_translation_manifest(translations_dir)
        except Exception:
            pass

    translations_dir.mkdir(parents=True, exist_ok=True)

    for url in urls:
        try:
            with httpx.Client(
                timeout=60.0,
                follow_redirects=True,
                headers={"User-Agent": "DotAbyssPlayer/2.0"},
            ) as cli:
                resp = cli.get(url)
                resp.raise_for_status()
                raw_zip = resp.content
            extracted_cnt = _extract_translation_zip_bytes(raw_zip, translations_dir)
            if extracted_cnt <= 0:
                continue
            native_lang = _detect_local_native_lang(translations_dir) or (
                TRANSLATION_PRESETS.get(src, {}).get("native_lang") or "zh-Hans"
            )
            now_iso = datetime.now(timezone.utc).isoformat()
            meta_out = {
                "source": src,
                "repo_url": rurl if src == "custom" else TRANSLATION_PRESETS.get(src, {}).get("repo", ""),
                "native_lang": native_lang,
                "synced_at": now_iso,
            }
            (translations_dir / ".source_meta.json").write_text(
                json.dumps(meta_out, ensure_ascii=False, indent=2), encoding="utf-8"
            )
            stamp_file.write_text(str(time.time()), encoding="utf-8")
            return _has_any_translation_manifest(translations_dir)
        except Exception:
            continue

    try:
        stamp_file.write_text(str(time.time()), encoding="utf-8")
    except OSError:
        pass
    if force_download or not source_matches:
        return False
    return _has_any_translation_manifest(translations_dir)


class I18nMapper:
    """
    4-Tier Chinese localization mapper supporting BOTH:
      - `ztztfdsf/dotabyss-x-mod` (default native `zh-Hans`: 3-level nested `static/zh_Hans.json`,
        2-level nested `ui_texts/zh_Hans.json`, flat `names/zh_Hans.json`, `novels/<id>/zh_Hans.json`)
      - `s88037zz/dotabyss-translation` (legacy native `zh-Hant`: `m_*/zh_Hant.json`, flat `ui_texts/zh_Hant.json`,
        `names/zh_Hant.json`, `novels/<id>/zh_Hant.json`)
      - Custom GitHub repos / ZIP archives matching either layout.

    Preserves native script with zero double-conversion (`zh-Hans` -> untouched `zh_hans` + `s2t` `zh_hant`;
    `zh-Hant` -> untouched `zh_hant` + `t2s` `zh_hans`).
    """

    _HOME_RE = re.compile(r"^(.+?)の日常その([①②③④⑤\d]+)$")
    _VARIANT_PREFIX_MAP = {
        "【水着】": ("【泳裝】", "【泳装】"),
        "【覚醒】": ("【覺醒】", "【觉醒】"),
        "【正月】": ("【正月】", "【正月】"),
        "【聖夜】": ("【聖夜】", "【圣夜】"),
        "【花嫁】": ("【花嫁】", "【花嫁】"),
    }
    _EVENT_SERIES_PATTERNS: list[tuple[re.Pattern[str], str, str]] = [
        (re.compile(r"^第(\d+)回鏡影の回廊$"), "第{0}回鏡影之迴廊", "第{0}回镜影之回廊"),
        (re.compile(r"^第(\d+)回育成イベント$"), "第{0}回育成活動", "第{0}回育成活动"),
        (re.compile(r"^第(\d+)回クリスタルハント$"), "第{0}回水晶狩獵", "第{0}回水晶狩猎"),
        (re.compile(r"^第(\d+)回トレジャーボード$"), "第{0}回尋寶盤", "第{0}回寻宝盘"),
        (re.compile(r"^第(\d+)回ラッキーボックス$"), "第{0}回幸運箱", "第{0}回幸运箱"),
        (re.compile(r"^スタンピード$"), "魔物暴走（Stampede）", "魔物暴走（Stampede）"),
        (re.compile(r"^白き焔の継承者$"), "白焰的繼承者", "白焰的继承者"),
        (re.compile(r"^ハーフアニバーサリー$"), "半週年紀念", "半周年纪念"),
        (re.compile(r"^交流$"), "交流", "交流"),
    ]

    def __init__(self, translations_dir: Path) -> None:
        self.translations_dir = translations_dir
        self.table_dicts: dict[str, dict[str, tuple[str, str]]] = {}
        self.names_dict: dict[str, tuple[str, str]] = {}
        self.ui_dict: dict[str, tuple[str, str]] = {}
        self.global_pool: dict[str, tuple[str, str]] = {}
        self.translated_novel_ids: set[str] = set()
        self.ai_novels_dir = translations_dir / "ai_novels"
        self.source_meta: dict[str, Any] = {}
        self.native_lang: str = "zh-Hans"
        self.static_table_count: int = 0
        self.reload()

    def _put_global_pool(self, jp: str, val: str, lang: str) -> None:
        existing = self.global_pool.get(jp)
        if existing is None or (existing[1] != self.native_lang and lang == self.native_lang):
            self.global_pool[jp] = (val, lang)

    def _put_table_entry(self, table_key: str, jp: str, val: str, lang: str) -> None:
        bucket = self.table_dicts.setdefault(table_key, {})
        bucket[jp] = (val, lang)
        self._put_global_pool(jp, val, lang)

    def _load_static_nested_file(self, path: Path, lang: str) -> int:
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except Exception:
            return 0
        if not isinstance(data, dict):
            return 0

        loaded_tables: set[str] = set()
        for raw_tbl, tbl_val in data.items():
            if not isinstance(tbl_val, dict):
                continue
            tbl_name = str(raw_tbl).strip()
            if not tbl_name:
                continue
            snake_name = _camel_to_snake(tbl_name)
            loaded_tables.add(snake_name)
            alias_keys = {tbl_name, snake_name}

            # Detect 3-level `{table: {field: {jp: zh}}}` vs 2-level `{table: {jp: zh}}`
            for k2, v2 in tbl_val.items():
                if isinstance(v2, dict):
                    for jp, zh in v2.items():
                        if isinstance(zh, str) and zh.strip():
                            jp_s = str(jp)
                            for ak in alias_keys:
                                self._put_table_entry(ak, jp_s, zh, lang)
                elif isinstance(v2, str) and v2.strip():
                    jp_s = str(k2)
                    for ak in alias_keys:
                        self._put_table_entry(ak, jp_s, v2, lang)
        return len(loaded_tables)

    def _load_ui_texts_file(self, path: Path, lang: str) -> None:
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except Exception:
            return
        if not isinstance(data, dict):
            return
        for k, v in data.items():
            if isinstance(v, dict):
                # 2-level nested `{ui_path: {jp: zh}}`
                for jp, zh in v.items():
                    if isinstance(zh, str) and zh.strip():
                        jp_s = str(jp)
                        self.ui_dict[jp_s] = (zh, lang)
                        self._put_global_pool(jp_s, zh, lang)
            elif isinstance(v, str) and v.strip():
                jp_s = str(k)
                self.ui_dict[jp_s] = (v, lang)
                self._put_global_pool(jp_s, v, lang)

    def _load_flat_dict_file(self, path: Path, lang: str, target_kind: str, table_key: str = "") -> None:
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except Exception:
            return
        if not isinstance(data, dict):
            return
        for jp, zh in data.items():
            if not isinstance(zh, str) or not zh.strip():
                continue
            jp_s = str(jp)
            if target_kind == "names":
                self.names_dict[jp_s] = (zh, lang)
                self._put_global_pool(jp_s, zh, lang)
            elif target_kind == "table" and table_key:
                self._put_table_entry(table_key, jp_s, zh, lang)

    def reload(self) -> None:
        self.table_dicts.clear()
        self.names_dict.clear()
        self.ui_dict.clear()
        self.global_pool.clear()
        self.translated_novel_ids.clear()
        self.static_table_count = 0

        self.source_meta = _read_source_meta(self.translations_dir)
        detected_lang = _detect_local_native_lang(self.translations_dir)
        self.native_lang = _normalize_native_lang(self.source_meta.get("native_lang") or detected_lang or "zh-Hans")

        if not self.translations_dir.is_dir():
            return

        # 1. Scan novels/<script_id>/(zh_Hans.json | zh_Hant.json)
        novels_root = self.translations_dir / "novels"
        if novels_root.is_dir():
            try:
                with os.scandir(novels_root) as it:
                    for entry in it:
                        if entry.is_dir():
                            ep = Path(entry.path)
                            if (ep / "zh_Hans.json").is_file() or (ep / "zh_Hant.json").is_file():
                                self.translated_novel_ids.add(entry.name)
            except Exception:
                for pat in ("*/zh_Hans.json", "*/zh_Hant.json"):
                    for p in novels_root.glob(pat):
                        self.translated_novel_ids.add(p.parent.name)

        if self.ai_novels_dir.is_dir():
            for p in self.ai_novels_dir.glob("*.json"):
                self.translated_novel_ids.add(p.stem)

        # Preferred file order: native language last so it wins any key conflicts
        lang_file_order = (
            [("zh_Hant.json", "zh-Hant"), ("zh_Hans.json", "zh-Hans")]
            if self.native_lang == "zh-Hans"
            else [("zh_Hans.json", "zh-Hans"), ("zh_Hant.json", "zh-Hant")]
        )

        # 2. Load names/(zh_Hans.json | zh_Hant.json)
        for fname, lang in lang_file_order:
            np = self.translations_dir / "names" / fname
            if np.is_file():
                self._load_flat_dict_file(np, lang, target_kind="names")

        # 3. Load 3-level nested static/(zh_Hans.json | zh_Hant.json)
        static_tbl_total = 0
        for fname, lang in lang_file_order:
            sp = self.translations_dir / "static" / fname
            if sp.is_file():
                static_tbl_total = max(static_tbl_total, self._load_static_nested_file(sp, lang))

        # 4. Load 2-level nested or flat ui_texts/(zh_Hans.json | zh_Hant.json)
        for fname, lang in lang_file_order:
            up = self.translations_dir / "ui_texts" / fname
            if up.is_file():
                self._load_ui_texts_file(up, lang)

        # 5. Load legacy flat m_*/zh_*.json, other/*/zh_*.json, add-on/*/zh_*.json
        legacy_m_tables: set[str] = set()
        for fname, lang in lang_file_order:
            for jf in self.translations_dir.rglob(fname):
                rel_parts = jf.relative_to(self.translations_dir).parts
                if not rel_parts or rel_parts[0].lower() in ("novels", "manifest", "names", "static", "ui_texts", "ai_novels"):
                    continue
                key = "/".join(rel_parts[:-1])
                if rel_parts[0].startswith("m_"):
                    legacy_m_tables.add(key)
                self._load_flat_dict_file(jf, lang, target_kind="table", table_key=key)

        self.static_table_count = static_tbl_total if static_tbl_total > 0 else len(legacy_m_tables)

    def get_stats(self) -> dict[str, Any]:
        meta = self.source_meta or _read_source_meta(self.translations_dir)
        src = meta.get("source") or (
            "ztztfdsf" if self.native_lang == "zh-Hans" else "s88037zz"
        )
        repo_url = meta.get("repo_url") or TRANSLATION_PRESETS.get(src, {}).get("repo", "")
        return {
            "source": src,
            "repo_url": repo_url,
            "native_lang": self.native_lang,
            "novel_count": len(self.translated_novel_ids),
            "static_table_count": self.static_table_count,
            "names_count": len(self.names_dict),
            "synced_at": meta.get("synced_at"),
        }

    def translate_character_name(self, name_ja: str) -> tuple[str | None, str | None, str]:
        if not name_ja:
            return None, None, "untranslated"
        # L1 direct lookup in m_characters / names / global_pool
        td = self.table_dicts.get("m_characters", {})
        hit = td.get(name_ja) or self.names_dict.get(name_ja) or self.global_pool.get(name_ja)
        if hit is not None:
            hant, hans = _to_dual_scripts(hit[0], hit[1])
            return hant, hans, "official_mod"

        # L2 variant prefix rule e.g. 【水着】ニナ -> (【泳裝】妮娜, 【泳装】妮娜)
        for jp_pfx, (hant_pfx, hans_pfx) in self._VARIANT_PREFIX_MAP.items():
            if name_ja.startswith(jp_pfx):
                base_ja = name_ja[len(jp_pfx) :]
                base_hant, base_hans, _ = self.translate_character_name(base_ja)
                if base_hant or base_hans:
                    return (
                        f"{hant_pfx}{base_hant or base_ja}",
                        f"{hans_pfx}{base_hans or base_ja}",
                        "template",
                    )
        return None, None, "untranslated"

    def translate_field(
        self,
        table_name: str,
        jp_text: str | None,
    ) -> tuple[str | None, str | None, str]:
        if not jp_text or not jp_text.strip():
            return None, None, "empty"
        txt = jp_text.strip()

        # L1: table-specific dictionary -> names -> ui_dict -> global_pool
        td = self.table_dicts.get(table_name, {})
        hit = td.get(txt) or td.get(jp_text)
        if hit is None:
            hit = self.names_dict.get(txt) or self.ui_dict.get(txt) or self.global_pool.get(txt)
        if hit is not None:
            hant, hans = _to_dual_scripts(hit[0], hit[1])
            return hant, hans, "official_mod"

        # L2: Template rule synthesis
        # 2a) Home daily mini-event: "{角色名}の日常その①"
        m_home = self._HOME_RE.match(txt)
        if m_home:
            cname_ja, num_sym = m_home.group(1), m_home.group(2)
            cname_hant, cname_hans, _ = self.translate_character_name(cname_ja)
            return (
                f"{cname_hant or cname_ja}的日常 其{num_sym}",
                f"{cname_hans or cname_ja}的日常 其{num_sym}",
                "template",
            )

        # 2b) Default costume names
        if txt.endswith("おしごと時基本コスチューム"):
            c_ja = txt[: -len("おしごと時基本コスチューム")]
            c_hant, c_hans, _ = self.translate_character_name(c_ja)
            if c_hant or c_hans:
                return (
                    f"{c_hant or c_ja}工作時基礎服裝",
                    f"{c_hans or c_ja}工作时基础服装",
                    "template",
                )
        if txt.endswith("基本コスチューム"):
            c_ja = txt[: -len("基本コスチューム")]
            c_hant, c_hans, _ = self.translate_character_name(c_ja)
            if c_hant or c_hans:
                return (
                    f"{c_hant or c_ja}基礎服裝",
                    f"{c_hans or c_ja}基础服装",
                    "template",
                )

        # 2c) Event / category series templates
        for pat, hant_tmpl, hans_tmpl in self._EVENT_SERIES_PATTERNS:
            m_ev = pat.match(txt)
            if m_ev:
                return (
                    hant_tmpl.format(*m_ev.groups()),
                    hans_tmpl.format(*m_ev.groups()),
                    "template",
                )

        return None, None, "untranslated"

    def has_script_translation(self, script_id: str) -> bool:
        return script_id in self.translated_novel_ids

    def load_novel_entries(
        self,
        script_id: str,
    ) -> tuple[dict[str, tuple[str, str]], dict[str, tuple[str, str]]]:
        """Return `(human_entries, ai_entries)` mapping `jp_text -> (zh_text, native_lang)`."""
        sid = validate_script_id(script_id)
        human_map: dict[str, tuple[str, str]] = {}
        ai_map: dict[str, tuple[str, str]] = {}

        novels_root = (self.translations_dir / "novels").resolve()
        novel_dir = (novels_root / sid).resolve()
        if novel_dir.is_relative_to(novels_root) and novel_dir.is_dir():
            order = (
                [("zh_Hant.json", "zh-Hant"), ("zh_Hans.json", "zh-Hans")]
                if self.native_lang == "zh-Hans"
                else [("zh_Hans.json", "zh-Hans"), ("zh_Hant.json", "zh-Hant")]
            )
            for fname, lang in order:
                hp = (novel_dir / fname).resolve()
                if hp.is_relative_to(novel_dir) and hp.is_file():
                    try:
                        raw = json.loads(hp.read_text(encoding="utf-8"))
                        if isinstance(raw, dict):
                            for k, v in raw.items():
                                if isinstance(v, str) and v:
                                    human_map[str(k)] = (v, lang)
                    except Exception:
                        pass

        ai_root = self.ai_novels_dir.resolve()
        ap = (ai_root / f"{sid}.json").resolve()
        if ap.is_relative_to(ai_root) and ap.is_file():
            try:
                raw = json.loads(ap.read_text(encoding="utf-8"))
                if isinstance(raw, dict):
                    ai_lang = _normalize_native_lang(raw.get("__lang__") or "zh-Hant")
                    for k, v in raw.items():
                        if k == "__lang__":
                            continue
                        if isinstance(v, str) and v:
                            ai_map[str(k)] = (v, ai_lang)
            except Exception:
                pass
        return human_map, ai_map

    def load_raw_novel_dict(self, script_id: str) -> tuple[dict[str, str], dict[str, str]]:
        """Backward-compatible wrapper returning `(human_map, ai_map)` as `{jp_text: zh_text}`."""
        h_entries, a_entries = self.load_novel_entries(script_id)
        return (
            {k: v[0] for k, v in h_entries.items()},
            {k: v[0] for k, v in a_entries.items()},
        )

    def iter_novel_dual_lines(self, script_id: str) -> list[tuple[str, str, str]]:
        """Return list of `(jp_text, zh_hant, zh_hans)` for FTS5 indexing."""
        h_entries, a_entries = self.load_novel_entries(script_id)
        merged = {**a_entries, **h_entries}
        out: list[tuple[str, str, str]] = []
        for jp_txt, (zh_txt, lang) in merged.items():
            hant, hans = _to_dual_scripts(zh_txt, lang)
            out.append((jp_txt, hant, hans))
        return out

    def save_ai_novel_translations(
        self,
        script_id: str,
        new_pairs: dict[str, str],
        native_lang: str = "zh-Hans",
    ) -> None:
        sid = validate_script_id(script_id)
        self.ai_novels_dir.mkdir(parents=True, exist_ok=True)
        ai_root = self.ai_novels_dir.resolve()
        ap = (ai_root / f"{sid}.json").resolve()
        if not ap.is_relative_to(ai_root):
            raise ValueError(f"Unsafe script_id path: {script_id!r}")
        existing: dict[str, Any] = {}
        if ap.is_file():
            try:
                existing = json.loads(ap.read_text(encoding="utf-8"))
            except Exception:
                existing = {}
        existing["__lang__"] = _normalize_native_lang(native_lang)
        existing.update(new_pairs)
        ap.write_text(json.dumps(existing, ensure_ascii=False, indent=2), encoding="utf-8")
        if any(k != "__lang__" for k in existing):
            self.translated_novel_ids.add(sid)

    def build_script_translation_payload(
        self,
        script_id: str,
        compiled_rows: list[dict[str, Any]] | None = None,
    ) -> dict[str, Any]:
        """
        Build ScriptTranslationPayload matching frontend/src/types/contracts.ts:
          { script_id, source, lines: Record<rowIdx_or_jpText, ScriptLineTranslation>, speakers }
        """
        human_entries, ai_entries = self.load_novel_entries(script_id)
        if human_entries and ai_entries:
            source = "mixed"
        elif human_entries:
            source = "human"
        elif ai_entries:
            source = "ai"
        else:
            source = "none"

        lines: dict[str, dict[str, Any]] = {}
        speakers: dict[str, dict[str, str]] = {}

        def _translate_speaker(spk: str) -> tuple[str | None, str | None]:
            if not spk:
                return None, None
            hit = self.names_dict.get(spk) or self.global_pool.get(spk)
            if hit is not None:
                return _to_dual_scripts(hit[0], hit[1])
            h, s, _ = self.translate_character_name(spk)
            return h, s

        # Populate by Japanese message key directly so text-based lookup always works
        for jp_txt, (zh_txt, lang) in ai_entries.items():
            hant, hans = _to_dual_scripts(zh_txt, lang)
            lines[jp_txt] = {
                "text_zh_hant": hant,
                "text_zh_hans": hans,
                "is_ai": True,
            }
        for jp_txt, (zh_txt, lang) in human_entries.items():
            hant, hans = _to_dual_scripts(zh_txt, lang)
            lines[jp_txt] = {
                "text_zh_hant": hant,
                "text_zh_hans": hans,
                "is_ai": False,
            }

        # Also populate by stringified 0-based row index when compiled_rows are provided
        if compiled_rows:
            for row in compiled_rows:
                idx_str = str(row["index"])
                cmd = row["cmd"]
                args = row["args"]
                spk_ja = ""
                msg_ja = ""
                if cmd in ("message", "l2dmessage") and len(args) >= 3:
                    spk_ja = args[1].strip()
                    msg_ja = args[2]
                elif cmd in ("messagetextcenter", "messagetextunder") and len(args) >= 2:
                    msg_ja = args[1]
                elif cmd in ("dotmessage", "asyncdotmessage") and len(args) >= 3:
                    spk_ja = args[1].strip()
                    msg_ja = args[2]
                    if msg_ja not in human_entries and msg_ja not in ai_entries:
                        for cand in args[1:5]:
                            if cand in human_entries or cand in ai_entries:
                                msg_ja = cand
                                break
                elif cmd == "select" and len(args) >= 3:
                    msg_ja = args[2]
                elif cmd == "title" and len(args) >= 2:
                    msg_ja = args[1]

                spk_hant, spk_hans = _translate_speaker(spk_ja)
                if spk_ja and (spk_hant or spk_hans):
                    speakers[spk_ja] = {
                        "zh_hant": spk_hant or spk_ja,
                        "zh_hans": spk_hans or spk_hant or spk_ja,
                    }

                if msg_ja:
                    is_ai = False
                    zh_pair = human_entries.get(msg_ja)
                    if zh_pair is None and msg_ja in ai_entries:
                        zh_pair = ai_entries[msg_ja]
                        is_ai = True
                    if zh_pair is not None or spk_hant is not None or spk_hans is not None:
                        entry: dict[str, Any] = {}
                        if spk_hant or spk_hans:
                            entry["speaker_zh_hant"] = spk_hant or spk_hans
                            entry["speaker_zh_hans"] = spk_hans or spk_hant
                        if zh_pair is not None:
                            hant, hans = _to_dual_scripts(zh_pair[0], zh_pair[1])
                            entry["text_zh_hant"] = hant
                            entry["text_zh_hans"] = hans
                            entry["is_ai"] = is_ai
                        lines[idx_str] = entry

        # Include full names map fallback when no compiled rows passed
        if not compiled_rows:
            for jk, (zv, lang) in self.names_dict.items():
                hant, hans = _to_dual_scripts(zv, lang)
                speakers[jk] = {"zh_hant": hant, "zh_hans": hans}

        return {
            "script_id": script_id,
            "source": source,
            "lines": lines,
            "speakers": speakers,
        }
