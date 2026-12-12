from __future__ import annotations

import sqlite3


SCHEMA_SQL = """
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS meta_kv (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS characters (
    id INTEGER PRIMARY KEY,
    orig_chara_id INTEGER NOT NULL,
    asset_id TEXT NOT NULL DEFAULT '',
    name_ja TEXT NOT NULL,
    name_zh_hant TEXT,
    name_zh_hans TEXT,
    title_ja TEXT,
    title_zh_hant TEXT,
    title_zh_hans TEXT,
    union_id INTEGER,
    union_name_ja TEXT,
    union_name_zh_hant TEXT,
    union_name_zh_hans TEXT,
    union_emblem_url TEXT,
    element_id INTEGER,
    element_name_ja TEXT,
    element_name_zh_hant TEXT,
    element_name_zh_hans TEXT,
    element_icon_url TEXT,
    weapon_job_id INTEGER,
    weapon_name_ja TEXT,
    weapon_name_zh TEXT,
    rarity INTEGER,
    party_position INTEGER,
    birthday TEXT,
    likes_ja TEXT,
    likes_zh_hant TEXT,
    likes_zh_hans TEXT,
    dislikes_ja TEXT,
    dislikes_zh_hant TEXT,
    dislikes_zh_hans TEXT,
    profile_ja TEXT,
    profile_zh_hant TEXT,
    profile_zh_hans TEXT,
    icon_m_url TEXT,
    icon_l_g_url TEXT,
    icon_l_x_url TEXT,
    display_order INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_characters_union ON characters(union_id);
CREATE INDEX IF NOT EXISTS idx_characters_element ON characters(element_id);
CREATE INDEX IF NOT EXISTS idx_characters_rarity ON characters(rarity);

CREATE TABLE IF NOT EXISTS character_skins (
    id INTEGER PRIMARY KEY,
    character_id INTEGER NOT NULL,
    skin_type INTEGER NOT NULL DEFAULT 1,
    rarity INTEGER NOT NULL DEFAULT 1,
    asset_id TEXT NOT NULL,
    asset_prefix9 TEXT NOT NULL,
    name_ja TEXT NOT NULL,
    name_zh_hant TEXT,
    name_zh_hans TEXT,
    desc_ja TEXT,
    desc_zh_hant TEXT,
    desc_zh_hans TEXT,
    icon_m_url TEXT,
    icon_l_g_url TEXT,
    icon_l_x_url TEXT,
    is_default INTEGER NOT NULL DEFAULT 0,
    display_order INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_skins_chara ON character_skins(character_id);
CREATE INDEX IF NOT EXISTS idx_skins_prefix9 ON character_skins(asset_prefix9);

CREATE TABLE IF NOT EXISTS story_collections (
    id TEXT PRIMARY KEY,
    section TEXT NOT NULL,
    sub_type TEXT,
    title_ja TEXT NOT NULL,
    title_zh_hant TEXT,
    title_zh_hans TEXT,
    subtitle_ja TEXT,
    subtitle_zh_hant TEXT,
    subtitle_zh_hans TEXT,
    cover_url TEXT,
    banner_url TEXT,
    logo_url TEXT,
    bgm_cue_sheet TEXT,
    bgm_cue_id TEXT,
    open_at TEXT,
    display_order INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_collections_section ON story_collections(section, display_order);

CREATE TABLE IF NOT EXISTS episodes (
    episode_uid TEXT PRIMARY KEY,
    section TEXT NOT NULL,
    collection_id TEXT,
    sub_type TEXT,
    character_id INTEGER,
    skin_id INTEGER,
    episode_no INTEGER NOT NULL DEFAULT 1,
    display_order INTEGER NOT NULL DEFAULT 0,
    title_ja TEXT NOT NULL,
    title_zh_hant TEXT,
    title_zh_hans TEXT,
    synopsis_ja TEXT,
    synopsis_zh_hant TEXT,
    synopsis_zh_hans TEXT,
    entry_script_id TEXT NOT NULL,
    scripts_json TEXT NOT NULL,
    thumbnail_script_id TEXT,
    thumbnail_url TEXT,
    is_r18 INTEGER NOT NULL DEFAULT 0,
    rating_type TEXT NOT NULL DEFAULT 'All',
    is_ntr INTEGER NOT NULL DEFAULT 0,
    unlock_type TEXT NOT NULL DEFAULT 'None',
    unlock_value TEXT,
    unlock_label_ja TEXT,
    unlock_label_zh_hant TEXT,
    unlock_label_zh_hans TEXT,
    has_live2d INTEGER NOT NULL DEFAULT 0,
    has_dot_stage INTEGER NOT NULL DEFAULT 0,
    has_voice INTEGER NOT NULL DEFAULT 0,
    zh_script_coverage TEXT NOT NULL DEFAULT '0/1',
    is_translated INTEGER NOT NULL DEFAULT 0,
    trans_status TEXT NOT NULL DEFAULT 'untranslated',
    is_cached INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_episodes_section ON episodes(section, display_order);
CREATE INDEX IF NOT EXISTS idx_episodes_collection ON episodes(collection_id, display_order);
CREATE INDEX IF NOT EXISTS idx_episodes_character ON episodes(character_id, section, display_order);
CREATE INDEX IF NOT EXISTS idx_episodes_r18 ON episodes(is_r18, is_ntr);
CREATE INDEX IF NOT EXISTS idx_episodes_entry_script ON episodes(entry_script_id);

CREATE TABLE IF NOT EXISTS lore_entries (
    id TEXT PRIMARY KEY,
    category TEXT NOT NULL,
    sub_category TEXT,
    asset_id TEXT,
    name_ja TEXT NOT NULL,
    name_zh_hant TEXT,
    name_zh_hans TEXT,
    description_ja TEXT NOT NULL,
    description_zh_hant TEXT,
    description_zh_hans TEXT,
    image_url TEXT,
    display_order INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_lore_cat ON lore_entries(category, display_order);

CREATE TABLE IF NOT EXISTS user_state (
    episode_uid TEXT PRIMARY KEY,
    is_favorite INTEGER NOT NULL DEFAULT 0,
    is_read INTEGER NOT NULL DEFAULT 0,
    last_part_index INTEGER NOT NULL DEFAULT 0,
    last_line_index INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE VIRTUAL TABLE IF NOT EXISTS script_fts USING fts5(
    episode_uid UNINDEXED,
    script_id UNINDEXED,
    line_index UNINDEXED,
    match_source UNINDEXED,
    speaker,
    text_ja,
    text_zh,
    tokenize = 'unicode61'
);
"""


def init_db_schema(conn: sqlite3.Connection) -> None:
    conn.executescript(SCHEMA_SQL)
    conn.commit()
