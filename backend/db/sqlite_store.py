from __future__ import annotations

import json
import re
import sqlite3
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from backend.db.schema import init_db_schema


def _row_to_episode_summary(row: sqlite3.Row) -> dict[str, Any]:
    d = dict(row)
    scripts = json.loads(d.pop("scripts_json", "[]"))
    zh_hans = d.get("title_zh_hans")
    zh_hant = d.get("title_zh_hant")
    cname_zh = d.get("character_name_zh_hans") or d.get("character_name_zh_hant")
    sname_zh = d.get("skin_name_zh_hans") or d.get("skin_name_zh_hant")
    ulabel_zh = d.get("unlock_label_zh_hans") or d.get("unlock_label_zh_hant")
    return {
        "episode_uid": d["episode_uid"],
        "section": d["section"],
        "collection_id": d.get("collection_id"),
        "sub_type": d.get("sub_type"),
        "character_id": d.get("character_id"),
        "character_name_ja": d.get("character_name_ja"),
        "character_name_zh": cname_zh,
        "character_name_zh_hant": d.get("character_name_zh_hant"),
        "character_name_zh_hans": d.get("character_name_zh_hans"),
        "skin_id": d.get("skin_id"),
        "skin_name_ja": d.get("skin_name_ja"),
        "skin_name_zh": sname_zh,
        "episode_no": d["episode_no"],
        "display_order": d["display_order"],
        "title_ja": d["title_ja"],
        "title_zh_hant": zh_hant,
        "title_zh_hans": zh_hans,
        "synopsis_ja": d.get("synopsis_ja"),
        "synopsis_zh_hant": d.get("synopsis_zh_hant"),
        "synopsis_zh_hans": d.get("synopsis_zh_hans"),
        "entry_script_id": d["entry_script_id"],
        "scripts": scripts,
        "is_r18": bool(d["is_r18"]),
        "rating_type": d.get("rating_type") or "All",
        "is_ntr": bool(d["is_ntr"]),
        "unlock_type": d.get("unlock_type") or "None",
        "unlock_value": d.get("unlock_value"),
        "unlock_label_ja": d.get("unlock_label_ja"),
        "unlock_label_zh": ulabel_zh,
        "unlock_label_zh_hant": d.get("unlock_label_zh_hant"),
        "unlock_label_zh_hans": d.get("unlock_label_zh_hans"),
        "has_live2d": bool(d["has_live2d"]),
        "has_dot_stage": bool(d["has_dot_stage"]),
        "has_voice": bool(d["has_voice"]),
        "zh_script_coverage": d.get("zh_script_coverage") or "0/1",
        "is_translated": bool(d["is_translated"]),
        "thumbnail_url": d.get("thumbnail_url"),
        "is_cached": bool(d["is_cached"]),
        "is_read": bool(d.get("is_read") or 0),
        "is_favorite": bool(d.get("is_favorite") or 0),
        "last_part_index": int(d.get("last_part_index") or 0),
        "last_line_index": int(d.get("last_line_index") or 0),
    }


_EPISODE_SELECT_BASE = """
SELECT
    e.*,
    c.name_ja AS character_name_ja,
    c.name_zh_hant AS character_name_zh_hant,
    c.name_zh_hans AS character_name_zh_hans,
    s.name_ja AS skin_name_ja,
    s.name_zh_hant AS skin_name_zh_hant,
    s.name_zh_hans AS skin_name_zh_hans,
    COALESCE(u.is_favorite, 0) AS is_favorite,
    COALESCE(u.is_read, 0) AS is_read,
    COALESCE(u.last_part_index, 0) AS last_part_index,
    COALESCE(u.last_line_index, 0) AS last_line_index
FROM episodes e
LEFT JOIN characters c ON c.id = e.character_id
LEFT JOIN character_skins s ON s.id = e.skin_id
LEFT JOIN user_state u ON u.episode_uid = e.episode_uid
"""


class SQLiteStore:
    def __init__(self, db_path: Path) -> None:
        self.db_path = db_path.resolve()
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._write_lock = threading.RLock()
        with self.connect() as conn:
            init_db_schema(conn)
            # Idempotent in-place repair for legacy library.db where element_id=6 (無属性) was stored as 全属性
            conn.execute(
                """
                UPDATE characters
                SET element_name_ja = '無属性',
                    element_name_zh_hant = '無屬性',
                    element_name_zh_hans = '无属性',
                    element_icon_url = '/data/shared/ui/elements/Common_Element_M_Artifact.png'
                WHERE element_id = 6
                  AND (
                    element_name_ja = '全属性'
                    OR element_name_zh_hans = '全属性'
                    OR element_name_zh_hant = '全屬性'
                    OR element_icon_url LIKE '%Common_Element_M_All.png'
                  )
                """
            )
            conn.commit()

    def connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(str(self.db_path), timeout=30.0, check_same_thread=False)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode = WAL;")
        conn.execute("PRAGMA synchronous = NORMAL;")
        return conn

    def is_populated(self) -> bool:
        with self.connect() as conn:
            row = conn.execute("SELECT COUNT(*) AS cnt FROM episodes").fetchone()
            return bool(row and row["cnt"] > 0)

    def get_meta(self, key: str, default: str | None = None) -> str | None:
        with self.connect() as conn:
            row = conn.execute("SELECT value FROM meta_kv WHERE key = ?", (key,)).fetchone()
            return row["value"] if row else default

    def set_meta(self, key: str, value: str) -> None:
        with self._write_lock, self.connect() as conn:
            conn.execute(
                "INSERT INTO meta_kv(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                (key, value),
            )
            conn.commit()

    def get_overview(self, ui_pack_ready: bool = False) -> dict[str, Any]:
        with self.connect() as conn:
            ep_stats = conn.execute(
                """
                SELECT
                    COUNT(*) AS total_episodes,
                    SUM(CASE WHEN is_cached = 1 THEN 1 ELSE 0 END) AS cached_episodes,
                    SUM(CASE WHEN is_translated = 1 THEN 1 ELSE 0 END) AS translated_episodes
                FROM episodes
                """
            ).fetchone()
            total_scripts = int(self.get_meta("total_scripts", "0") or "0")
            asset_version = self.get_meta("asset_version", "")
            char_cnt = conn.execute("SELECT COUNT(*) AS cnt FROM characters").fetchone()["cnt"]

            col_rows = conn.execute(
                """
                SELECT
                    sc.*,
                    COUNT(e.episode_uid) AS episode_count,
                    SUM(CASE WHEN e.is_cached = 1 THEN 1 ELSE 0 END) AS cached_count
                FROM story_collections sc
                LEFT JOIN episodes e ON e.collection_id = sc.id
                GROUP BY sc.id
                ORDER BY sc.section, sc.display_order, sc.id
                """
            ).fetchall()

            collections = []
            for r in col_rows:
                d = dict(r)
                collections.append(
                    {
                        "id": d["id"],
                        "section": d["section"],
                        "sub_type": d.get("sub_type"),
                        "title_ja": d["title_ja"],
                        "title_zh_hant": d.get("title_zh_hant"),
                        "title_zh_hans": d.get("title_zh_hans"),
                        "subtitle_ja": d.get("subtitle_ja"),
                        "subtitle_zh": d.get("subtitle_zh_hans") or d.get("subtitle_zh_hant"),
                        "subtitle_zh_hant": d.get("subtitle_zh_hant"),
                        "subtitle_zh_hans": d.get("subtitle_zh_hans"),
                        "cover_url": d.get("cover_url"),
                        "banner_url": d.get("banner_url"),
                        "logo_url": d.get("logo_url"),
                        "bgm_cue_sheet": d.get("bgm_cue_sheet"),
                        "bgm_cue_id": d.get("bgm_cue_id"),
                        "open_at": d.get("open_at"),
                        "display_order": d["display_order"],
                        "episode_count": int(d["episode_count"] or 0),
                        "cached_count": int(d["cached_count"] or 0),
                    }
                )

            total_eps = int(ep_stats["total_episodes"] or 0)
            return {
                "total_episodes": total_eps,
                "total_scripts": total_scripts,
                "total_characters": int(char_cnt or 0),
                "cached_episodes": int(ep_stats["cached_episodes"] or 0),
                "translated_episodes": int(ep_stats["translated_episodes"] or 0),
                "ui_pack_ready": ui_pack_ready,
                "meta_synced": total_eps > 0,
                "asset_version": asset_version or None,
                "collections": collections,
            }

    def query_episodes(
        self,
        section: str | None = None,
        collection_id: str | None = None,
        sub_type: str | None = None,
        character_id: int | None = None,
        is_r18: bool | None = None,
        sfw_mode: bool = False,
        hide_ntr: bool = False,
        only_translated: bool = False,
        only_cached: bool = False,
        only_favorites: bool = False,
        q: str | None = None,
        limit: int = 1000,
        offset: int = 0,
    ) -> tuple[list[dict[str, Any]], int]:
        where: list[str] = []
        params: list[Any] = []

        if section:
            if "," in section:
                secs = [s.strip() for s in section.split(",") if s.strip()]
                where.append(f"e.section IN ({','.join('?' for _ in secs)})")
                params.extend(secs)
            else:
                where.append("e.section = ?")
                params.append(section)
        if collection_id:
            where.append("e.collection_id = ?")
            params.append(collection_id)
        if sub_type:
            where.append("e.sub_type = ?")
            params.append(sub_type)
        if character_id is not None:
            where.append("e.character_id = ?")
            params.append(int(character_id))
        if sfw_mode:
            where.append("e.is_r18 = 0 AND e.rating_type != 'R18Only'")
        elif is_r18 is not None:
            where.append("e.is_r18 = ?")
            params.append(1 if is_r18 else 0)
        if hide_ntr:
            where.append("e.is_ntr = 0")
        if only_translated:
            where.append("e.is_translated = 1")
        if only_cached:
            where.append("e.is_cached = 1")
        if only_favorites:
            where.append("COALESCE(u.is_favorite, 0) = 1")
        if q and q.strip():
            kw = f"%{q.strip()}%"
            where.append(
                """(
                    e.title_ja LIKE ? OR e.title_zh_hant LIKE ? OR e.title_zh_hans LIKE ?
                    OR e.synopsis_ja LIKE ? OR e.synopsis_zh_hant LIKE ? OR e.synopsis_zh_hans LIKE ?
                    OR e.entry_script_id LIKE ? OR c.name_ja LIKE ? OR c.name_zh_hant LIKE ? OR c.name_zh_hans LIKE ?
                )"""
            )
            params.extend([kw] * 10)

        where_sql = f"WHERE {' AND '.join(where)}" if where else ""
        count_sql = f"""
            SELECT COUNT(*) AS cnt
            FROM episodes e
            LEFT JOIN characters c ON c.id = e.character_id
            LEFT JOIN user_state u ON u.episode_uid = e.episode_uid
            {where_sql}
        """
        data_sql = f"""
            {_EPISODE_SELECT_BASE}
            {where_sql}
            ORDER BY e.display_order ASC, e.episode_no ASC, e.episode_uid ASC
            LIMIT ? OFFSET ?
        """
        with self.connect() as conn:
            total = int(conn.execute(count_sql, params).fetchone()["cnt"])
            rows = conn.execute(data_sql, [*params, limit, offset]).fetchall()
            return [_row_to_episode_summary(r) for r in rows], total

    def get_episode(self, episode_uid: str) -> dict[str, Any] | None:
        with self.connect() as conn:
            row = conn.execute(
                f"{_EPISODE_SELECT_BASE} WHERE e.episode_uid = ?",
                (episode_uid,),
            ).fetchone()
            if row is None:
                # Fallback: allow looking up by entry_script_id as well
                row = conn.execute(
                    f"{_EPISODE_SELECT_BASE} WHERE e.entry_script_id = ?",
                    (episode_uid,),
                ).fetchone()
            if row is None:
                return None
            ep = _row_to_episode_summary(row)

            collection = None
            if ep.get("collection_id"):
                crow = conn.execute(
                    "SELECT * FROM story_collections WHERE id = ?",
                    (ep["collection_id"],),
                ).fetchone()
                if crow:
                    cd = dict(crow)
                    collection = {
                        "id": cd["id"],
                        "section": cd["section"],
                        "sub_type": cd.get("sub_type"),
                        "title_ja": cd["title_ja"],
                        "title_zh_hant": cd.get("title_zh_hant"),
                        "title_zh_hans": cd.get("title_zh_hans"),
                        "subtitle_ja": cd.get("subtitle_ja"),
                        "subtitle_zh": cd.get("subtitle_zh_hans") or cd.get("subtitle_zh_hant"),
                        "cover_url": cd.get("cover_url"),
                        "banner_url": cd.get("banner_url"),
                        "logo_url": cd.get("logo_url"),
                        "bgm_cue_sheet": cd.get("bgm_cue_sheet"),
                        "bgm_cue_id": cd.get("bgm_cue_id"),
                        "open_at": cd.get("open_at"),
                        "display_order": cd["display_order"],
                    }

            character = None
            if ep.get("character_id"):
                character = self.get_character_summary(int(ep["character_id"]), conn=conn)

            ep["collection"] = collection
            ep["character"] = character
            return ep

    def _format_character_summary(self, d: dict[str, Any]) -> dict[str, Any]:
        return {
            "id": d["id"],
            "asset_id": d.get("asset_id") or "",
            "name_ja": d["name_ja"],
            "name_zh_hant": d.get("name_zh_hant"),
            "name_zh_hans": d.get("name_zh_hans"),
            "title_ja": d.get("title_ja"),
            "title_zh_hant": d.get("title_zh_hant"),
            "title_zh_hans": d.get("title_zh_hans"),
            "union_id": d.get("union_id"),
            "union_name_ja": d.get("union_name_ja"),
            "union_name_zh": d.get("union_name_zh_hans") or d.get("union_name_zh_hant"),
            "union_name_zh_hant": d.get("union_name_zh_hant"),
            "union_name_zh_hans": d.get("union_name_zh_hans"),
            "union_emblem_url": d.get("union_emblem_url"),
            "element_id": d.get("element_id"),
            "element_name_ja": d.get("element_name_ja"),
            "element_name_zh": d.get("element_name_zh_hans") or d.get("element_name_zh_hant"),
            "element_name_zh_hant": d.get("element_name_zh_hant"),
            "element_name_zh_hans": d.get("element_name_zh_hans"),
            "element_icon_url": d.get("element_icon_url"),
            "rarity": d.get("rarity"),
            "party_position": d.get("party_position"),
            "cv_ja": None,
            "icon_m_url": d.get("icon_m_url"),
            "icon_l_g_url": d.get("icon_l_g_url"),
            "icon_l_x_url": d.get("icon_l_x_url"),
            "episode_count_normal": int(d.get("episode_count_normal") or 0),
            "episode_count_r18": int(d.get("episode_count_r18") or 0),
            "episode_count_skin": int(d.get("episode_count_skin") or 0),
            "episode_count_home": int(d.get("episode_count_home") or 0),
            "translated_count": int(d.get("translated_count") or 0),
        }

    def get_character_summary(self, character_id: int, conn: sqlite3.Connection | None = None) -> dict[str, Any] | None:
        own_conn = conn is None
        c = self.connect() if own_conn else conn
        assert c is not None
        try:
            row = c.execute(
                """
                SELECT
                    ch.*,
                    SUM(CASE WHEN e.section = 'character' AND e.is_r18 = 0 THEN 1 ELSE 0 END) AS episode_count_normal,
                    SUM(CASE WHEN e.section = 'character' AND e.is_r18 = 1 THEN 1 ELSE 0 END) AS episode_count_r18,
                    SUM(CASE WHEN e.section = 'character_skin' THEN 1 ELSE 0 END) AS episode_count_skin,
                    SUM(CASE WHEN e.section = 'home_mini' THEN 1 ELSE 0 END) AS episode_count_home,
                    SUM(CASE WHEN e.is_translated = 1 THEN 1 ELSE 0 END) AS translated_count
                FROM characters ch
                LEFT JOIN episodes e ON e.character_id = ch.id
                WHERE ch.id = ?
                GROUP BY ch.id
                """,
                (character_id,),
            ).fetchone()
            return self._format_character_summary(dict(row)) if row else None
        finally:
            if own_conn:
                c.close()

    def query_characters(
        self,
        union_id: int | None = None,
        element_id: int | None = None,
        rarity: int | None = None,
        has_r18: bool = False,
        has_skin_story: bool = False,
        only_translated: bool = False,
        sfw_mode: bool = False,
        q: str | None = None,
    ) -> list[dict[str, Any]]:
        where: list[str] = []
        params: list[Any] = []
        if union_id is not None:
            where.append("ch.union_id = ?")
            params.append(int(union_id))
        if element_id is not None:
            where.append("ch.element_id = ?")
            params.append(int(element_id))
        if rarity is not None:
            where.append("ch.rarity = ?")
            params.append(int(rarity))
        if q and q.strip():
            kw = f"%{q.strip()}%"
            where.append(
                "(ch.name_ja LIKE ? OR ch.name_zh_hant LIKE ? OR ch.name_zh_hans LIKE ? OR ch.title_ja LIKE ? OR ch.title_zh_hans LIKE ?)"
            )
            params.extend([kw] * 5)

        where_sql = f"WHERE {' AND '.join(where)}" if where else ""
        sql = f"""
            SELECT
                ch.*,
                SUM(CASE WHEN e.section = 'character' AND e.is_r18 = 0 THEN 1 ELSE 0 END) AS episode_count_normal,
                SUM(CASE WHEN e.section = 'character' AND e.is_r18 = 1 THEN 1 ELSE 0 END) AS episode_count_r18,
                SUM(CASE WHEN e.section = 'character_skin' AND (? = 0 OR e.is_r18 = 0) THEN 1 ELSE 0 END) AS episode_count_skin,
                SUM(CASE WHEN e.section = 'home_mini' THEN 1 ELSE 0 END) AS episode_count_home,
                SUM(CASE WHEN e.is_translated = 1 AND (? = 0 OR e.is_r18 = 0) THEN 1 ELSE 0 END) AS translated_count
            FROM characters ch
            LEFT JOIN episodes e ON e.character_id = ch.id
            {where_sql}
            GROUP BY ch.id
            ORDER BY ch.display_order ASC, ch.id ASC
        """
        sfw_flag = 1 if sfw_mode else 0
        with self.connect() as conn:
            rows = conn.execute(sql, [sfw_flag, sfw_flag, *params]).fetchall()
            out = []
            for r in rows:
                item = self._format_character_summary(dict(r))
                if sfw_mode:
                    item["episode_count_r18"] = 0
                    item["icon_l_x_url"] = item["icon_l_g_url"]
                if has_r18 and item["episode_count_r18"] <= 0:
                    continue
                if has_skin_story and item["episode_count_skin"] <= 0:
                    continue
                if only_translated and item["translated_count"] <= 0:
                    continue
                out.append(item)
            return out

    def get_character_detail(
        self,
        character_id: int,
        sfw_mode: bool = False,
        hide_ntr: bool = False,
    ) -> dict[str, Any] | None:
        with self.connect() as conn:
            summary = self.get_character_summary(character_id, conn=conn)
            if summary is None:
                return None
            raw_ch = dict(conn.execute("SELECT * FROM characters WHERE id = ?", (character_id,)).fetchone())
            skin_rows = conn.execute(
                "SELECT * FROM character_skins WHERE character_id = ? ORDER BY is_default DESC, display_order ASC, id ASC",
                (character_id,),
            ).fetchall()
            skins = []
            for sr in skin_rows:
                sd = dict(sr)
                if sfw_mode and sd["skin_type"] == 2:
                    continue
                skins.append(
                    {
                        "id": sd["id"],
                        "character_id": sd["character_id"],
                        "asset_id": sd["asset_id"],
                        "name_ja": sd["name_ja"],
                        "name_zh_hant": sd.get("name_zh_hant"),
                        "name_zh_hans": sd.get("name_zh_hans"),
                        "icon_m_url": sd.get("icon_m_url"),
                        "icon_l_g_url": sd.get("icon_l_g_url"),
                        "icon_l_x_url": sd.get("icon_l_g_url") if sfw_mode else sd.get("icon_l_x_url"),
                        "is_default": bool(sd["is_default"]),
                    }
                )

        eps, _ = self.query_episodes(
            character_id=character_id,
            sfw_mode=sfw_mode,
            hide_ntr=hide_ntr,
            limit=500,
        )
        if sfw_mode:
            summary["episode_count_r18"] = 0
            summary["icon_l_x_url"] = summary["icon_l_g_url"]

        return {
            **summary,
            "birthday": raw_ch.get("birthday"),
            "height": None,
            "three_sizes": None,
            "likes_ja": raw_ch.get("likes_ja"),
            "likes_zh": raw_ch.get("likes_zh_hans") or raw_ch.get("likes_zh_hant"),
            "likes_zh_hant": raw_ch.get("likes_zh_hant"),
            "likes_zh_hans": raw_ch.get("likes_zh_hans"),
            "dislikes_ja": raw_ch.get("dislikes_ja"),
            "dislikes_zh": raw_ch.get("dislikes_zh_hans") or raw_ch.get("dislikes_zh_hant"),
            "dislikes_zh_hant": raw_ch.get("dislikes_zh_hant"),
            "dislikes_zh_hans": raw_ch.get("dislikes_zh_hans"),
            "profile_ja": raw_ch.get("profile_ja"),
            "profile_zh_hant": raw_ch.get("profile_zh_hant"),
            "profile_zh_hans": raw_ch.get("profile_zh_hans"),
            "skins": skins,
            "episodes": eps,
        }

    def query_lore(self, category: str | None = None, q: str | None = None) -> list[dict[str, Any]]:
        where: list[str] = []
        params: list[Any] = []
        if category:
            where.append("category = ?")
            params.append(category)
        if q and q.strip():
            kw = f"%{q.strip()}%"
            where.append(
                "(name_ja LIKE ? OR name_zh_hant LIKE ? OR name_zh_hans LIKE ? OR description_ja LIKE ? OR description_zh_hans LIKE ?)"
            )
            params.extend([kw] * 5)
        where_sql = f"WHERE {' AND '.join(where)}" if where else ""
        with self.connect() as conn:
            rows = conn.execute(
                f"SELECT * FROM lore_entries {where_sql} ORDER BY category ASC, display_order ASC, id ASC",
                params,
            ).fetchall()
            return [dict(r) for r in rows]

    def search_all(
        self,
        q: str,
        sfw_mode: bool = False,
        hide_ntr: bool = False,
        limit: int = 60,
    ) -> list[dict[str, Any]]:
        q_clean = (q or "").strip()
        if not q_clean:
            return []

        results: list[dict[str, Any]] = []
        seen_keys: set[tuple[str, str]] = set()

        # 1) Direct title / synopsis / character match
        ep_matches, _ = self.query_episodes(
            q=q_clean,
            sfw_mode=sfw_mode,
            hide_ntr=hide_ntr,
            limit=min(limit, 30),
        )
        ql = q_clean.lower()
        for ep in ep_matches:
            uid = ep["episode_uid"]
            src = "synopsis"
            if any(ql in (ep.get(f) or "").lower() for f in ("title_ja", "title_zh_hant", "title_zh_hans")):
                src = "title"
            elif any(ql in (ep.get(f) or "").lower() for f in ("character_name_ja", "character_name_zh")):
                src = "character"
            seen_keys.add((uid, "meta"))
            results.append(
                {
                    "episode_uid": uid,
                    "script_id": ep["entry_script_id"],
                    "line_index": None,
                    "match_source": src,
                    "snippet_ja": ep.get("synopsis_ja") or ep["title_ja"],
                    "snippet_zh": ep.get("synopsis_zh_hans") or ep.get("synopsis_zh_hant") or ep.get("title_zh_hans"),
                    "speaker_name": ep.get("character_name_zh") or ep.get("character_name_ja"),
                    "episode": ep,
                }
            )

        # 2) FTS5 / LIKE dialogue search across script_fts
        remain = max(0, limit - len(results))
        if remain > 0:
            tokens = [re.sub(r'["\'*():^~-]', " ", tok).strip() for tok in q_clean.split()]
            tokens = [t for t in tokens if t]
            fts_rows: list[sqlite3.Row] = []
            with self.connect() as conn:
                if tokens:
                    fts_expr = " AND ".join(f'"{t}"*' for t in tokens)
                    try:
                        fts_rows = conn.execute(
                            """
                            SELECT episode_uid, script_id, line_index, match_source, speaker, text_ja, text_zh
                            FROM script_fts
                            WHERE script_fts MATCH ?
                            LIMIT ?
                            """,
                            (fts_expr, remain * 3),
                        ).fetchall()
                    except sqlite3.OperationalError:
                        fts_rows = []
                if not fts_rows:
                    kw = f"%{q_clean}%"
                    fts_rows = conn.execute(
                        """
                        SELECT episode_uid, script_id, line_index, match_source, speaker, text_ja, text_zh
                        FROM script_fts
                        WHERE text_ja LIKE ? OR text_zh LIKE ? OR speaker LIKE ?
                        LIMIT ?
                        """,
                        (kw, kw, kw, remain * 3),
                    ).fetchall()

                if fts_rows:
                    uids = list({r["episode_uid"] for r in fts_rows if r["episode_uid"]})
                    placeholders = ",".join("?" for _ in uids)
                    ep_rows = conn.execute(
                        f"{_EPISODE_SELECT_BASE} WHERE e.episode_uid IN ({placeholders})",
                        uids,
                    ).fetchall()
                    ep_by_uid = {r["episode_uid"]: _row_to_episode_summary(r) for r in ep_rows}

                    for fr in fts_rows:
                        uid = fr["episode_uid"]
                        ep = ep_by_uid.get(uid)
                        if ep is None:
                            continue
                        if sfw_mode and (ep["is_r18"] or ep.get("rating_type") == "R18Only"):
                            continue
                        if hide_ntr and ep["is_ntr"]:
                            continue
                        dedup = (uid, str(fr["script_id"]) + ":" + str(fr["line_index"]))
                        if dedup in seen_keys:
                            continue
                        seen_keys.add(dedup)
                        li_raw = fr["line_index"]
                        li_val = int(li_raw) if (li_raw is not None and str(li_raw).isdigit()) else None
                        results.append(
                            {
                                "episode_uid": uid,
                                "script_id": fr["script_id"],
                                "line_index": li_val,
                                "match_source": fr["match_source"] or "dialogue",
                                "snippet_ja": fr["text_ja"],
                                "snippet_zh": fr["text_zh"],
                                "speaker_name": fr["speaker"] or ep.get("character_name_zh") or ep.get("character_name_ja"),
                                "episode": ep,
                            }
                        )
                        if len(results) >= limit:
                            break

        return results

    def upsert_user_state(self, patch: dict[str, Any]) -> dict[str, Any]:
        uid = str(patch["episode_uid"])
        now = datetime.now(timezone.utc).isoformat()
        with self._write_lock, self.connect() as conn:
            cur = conn.execute("SELECT * FROM user_state WHERE episode_uid = ?", (uid,)).fetchone()
            cur_d = dict(cur) if cur else {}
            fav = int(bool(patch["is_favorite"])) if "is_favorite" in patch and patch["is_favorite"] is not None else int(cur_d.get("is_favorite", 0))
            read = int(bool(patch["is_read"])) if "is_read" in patch and patch["is_read"] is not None else int(cur_d.get("is_read", 0))
            part_idx = int(patch["last_part_index"]) if "last_part_index" in patch and patch["last_part_index"] is not None else int(cur_d.get("last_part_index", 0))
            line_idx = int(patch["last_line_index"]) if "last_line_index" in patch and patch["last_line_index"] is not None else int(cur_d.get("last_line_index", 0))

            conn.execute(
                """
                INSERT INTO user_state(episode_uid, is_favorite, is_read, last_part_index, last_line_index, updated_at)
                VALUES(?, ?, ?, ?, ?, ?)
                ON CONFLICT(episode_uid) DO UPDATE SET
                    is_favorite = excluded.is_favorite,
                    is_read = excluded.is_read,
                    last_part_index = excluded.last_part_index,
                    last_line_index = excluded.last_line_index,
                    updated_at = excluded.updated_at
                """,
                (uid, fav, read, part_idx, line_idx, now),
            )
            conn.commit()
        return {
            "episode_uid": uid,
            "is_favorite": bool(fav),
            "is_read": bool(read),
            "last_part_index": part_idx,
            "last_line_index": line_idx,
            "updated_at": now,
        }

    def mark_episode_cached(
        self,
        episode_uid: str,
        is_cached: bool = True,
        has_dot_stage: bool | None = None,
        has_live2d: bool | None = None,
    ) -> None:
        with self._write_lock, self.connect() as conn:
            sets = ["is_cached = ?"]
            params: list[Any] = [1 if is_cached else 0]
            if has_dot_stage is not None:
                sets.append("has_dot_stage = ?")
                params.append(1 if has_dot_stage else 0)
            if has_live2d is not None:
                sets.append("has_live2d = ?")
                params.append(1 if has_live2d else 0)
            params.append(episode_uid)
            conn.execute(f"UPDATE episodes SET {', '.join(sets)} WHERE episode_uid = ?", params)
            conn.commit()

    def index_extracted_script_fts(
        self,
        episode_uid: str,
        script_id: str,
        dialogue_rows: list[tuple[int, str, str, str]],
    ) -> None:
        """Replace dialogue rows for `script_id` in FTS5 with exact `(line_index, speaker, text_ja, text_zh)`."""
        with self._write_lock, self.connect() as conn:
            conn.execute("DELETE FROM script_fts WHERE script_id = ?", (script_id,))
            conn.executemany(
                """
                INSERT INTO script_fts(episode_uid, script_id, line_index, match_source, speaker, text_ja, text_zh)
                VALUES(?, ?, ?, 'dialogue', ?, ?, ?)
                """,
                [(episode_uid, script_id, li, spk, tja, tzh) for (li, spk, tja, tzh) in dialogue_rows],
            )
            conn.commit()
