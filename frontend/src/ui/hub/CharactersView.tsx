import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { Download, Loader2, Search, User, Users, X } from 'lucide-preact';
import { apiClient } from '../../api/client';
import {
  pickCharacterName,
  pickCharacterProfile,
  pickCharacterTitle,
  pickLocalizedText,
  pickSkinName,
} from '../../api/i18n';
import type {
  CharacterDetail,
  CharacterSummary,
  DisplayLanguage,
  EpisodeSummary,
} from '../../types/contracts';
import { EpisodeRowCard } from './EpisodeRowCard';

const UNIONS = [
  { id: 1, label: '米雷斯加尔德', ja: 'ミレスガルド' },
  { id: 2, label: '佩尔迪昂', ja: 'ペルディオン' },
  { id: 3, label: '艾尔多拉纳', ja: 'エルドラーナ' },
  { id: 4, label: '千国联合', ja: '千国連合' },
  { id: 5, label: '卢克斯诺瓦', ja: 'ルクスノヴァ' },
];

const ELEMENTS = [
  { id: 1, label: '火', labelHant: '火', labelJa: '火', color: '#f87171' },
  { id: 2, label: '水', labelHant: '水', labelJa: '水', color: '#60a5fa' },
  { id: 3, label: '土', labelHant: '土', labelJa: '土', color: '#fbbf24' },
  { id: 4, label: '光', labelHant: '光', labelJa: '光', color: '#fde68a' },
  { id: 5, label: '暗', labelHant: '暗', labelJa: '闇', color: '#c084fc' },
  { id: 6, label: '无', labelHant: '無', labelJa: '無', color: '#6ee7b7' },
];

const RARITIES = [
  { id: 4, label: 'LE' },
  { id: 3, label: 'SSR' },
  { id: 2, label: 'SR' },
  { id: 1, label: 'R' },
];

export function rarityLabel(r?: number | null): string {
  if (r === 4) return 'LE';
  if (r === 3) return 'SSR';
  if (r === 2) return 'SR';
  if (r === 1) return 'R';
  return '';
}

type DossierTab = 'normal' | 'r18' | 'skin' | 'home';

export interface CharactersViewProps {
  language: DisplayLanguage;
  sfwMode: boolean;
  hideNtr: boolean;
  onPlayEpisode: (episode: EpisodeSummary, startPartIndex?: number) => void;
  onToggleFavorite: (episode: EpisodeSummary) => void;
  onQueueCharacterDownload: (characterId: number, name: string) => void;
  refreshTick: number;
}

export function CharactersView({
  language,
  sfwMode,
  hideNtr,
  onPlayEpisode,
  onToggleFavorite,
  onQueueCharacterDownload,
  refreshTick,
}: CharactersViewProps) {
  const [characters, setCharacters] = useState<CharacterSummary[]>([]);
  const [hasLeRarity, setHasLeRarity] = useState(false);
  const fullCatalogTickRef = useRef<number | null>(null);
  const [loading, setLoading] = useState(false);

  const [unionId, setUnionId] = useState<number | null>(null);
  const [elementId, setElementId] = useState<number | null>(null);
  const [rarity, setRarity] = useState<number | null>(null);
  const [onlyR18, setOnlyR18] = useState(false);
  const [onlySkin, setOnlySkin] = useState(false);
  const [onlyTranslated, setOnlyTranslated] = useState(false);
  const [search, setSearch] = useState('');

  // Dossier modal state
  const [activeCharaId, setActiveCharaId] = useState<number | null>(null);
  const [dossier, setDossier] = useState<CharacterDetail | null>(null);
  const [dossierLoading, setDossierLoading] = useState(false);
  const [selectedSkinIdx, setSelectedSkinIdx] = useState(0);
  const [standVariant, setStandVariant] = useState<'G' | 'X'>('G');
  const [dossierTab, setDossierTab] = useState<DossierTab>('normal');

  useEffect(() => {
    let cancelled = false;
    const isUnfiltered =
      unionId === null &&
      elementId === null &&
      rarity === null &&
      !onlyR18 &&
      !onlySkin &&
      !onlyTranslated;
    if (isUnfiltered) {
      fullCatalogTickRef.current = refreshTick;
    }
    setLoading(true);
    apiClient
      .listCharacters({
        union_id: unionId,
        element_id: elementId,
        rarity,
        has_r18: !sfwMode && onlyR18 ? true : undefined,
        has_skin_story: onlySkin ? true : undefined,
        only_translated: onlyTranslated ? true : undefined,
      })
      .then((res) => {
        if (!cancelled) {
          setCharacters(res.items);
          if (isUnfiltered) {
            const nextHasLe = res.items.some((c) => c.rarity === 4);
            setHasLeRarity(nextHasLe);
            if (!nextHasLe) {
              setRarity((prev) => (prev === 4 ? null : prev));
            }
          }
        }
      })
      .catch((err) => console.error('[CharactersView] list failed:', err))
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [unionId, elementId, rarity, onlyR18, onlySkin, onlyTranslated, sfwMode, refreshTick]);

  // Keep full-roster rarity availability synced even when refreshTick fires while filters are active
  useEffect(() => {
    if (fullCatalogTickRef.current === refreshTick) return;
    let cancelled = false;
    fullCatalogTickRef.current = refreshTick;
    apiClient
      .listCharacters({})
      .then((res) => {
        if (!cancelled) {
          const nextHasLe = res.items.some((c) => c.rarity === 4);
          setHasLeRarity(nextHasLe);
          if (!nextHasLe) {
            setRarity((prev) => (prev === 4 ? null : prev));
          }
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [refreshTick]);

  useEffect(() => {
    if (rarity === 4 && !hasLeRarity) {
      setRarity(null);
    }
  }, [rarity, hasLeRarity]);

  const visibleRarities = useMemo(
    () => RARITIES.filter((r) => r.id !== 4 || hasLeRarity),
    [hasLeRarity]
  );

  const visibleCharacters = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return characters;
    return characters.filter((c) => {
      const hay = `${c.id} ${c.name_ja} ${c.name_zh_hans || ''} ${c.name_zh_hant || ''} ${
        c.title_ja || ''
      } ${c.title_zh_hans || ''} ${c.title_zh_hant || ''}`.toLowerCase();
      return hay.includes(q);
    });
  }, [characters, search]);

  useEffect(() => {
    if (activeCharaId === null) {
      setDossier(null);
      return;
    }
    let cancelled = false;
    setDossierLoading(true);
    setSelectedSkinIdx(0);
    setStandVariant('G');
    setDossierTab('normal');
    apiClient
      .getCharacterDetail(activeCharaId)
      .then((detail) => {
        if (!cancelled) setDossier(detail);
      })
      .catch((err) => console.error('[CharactersView] detail failed:', err))
      .finally(() => {
        if (!cancelled) setDossierLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeCharaId, refreshTick]);

  useEffect(() => {
    if (sfwMode) {
      setStandVariant('G');
      if (dossierTab === 'r18') setDossierTab('normal');
    }
  }, [sfwMode, dossierTab]);

  const dossierEpisodes = useMemo(() => {
    if (!dossier) return [];
    return (dossier.episodes || []).filter((ep) => {
      if (sfwMode && ep.is_r18) return false;
      if (hideNtr && ep.is_ntr) return false;
      if (dossierTab === 'normal') return ep.section === 'character' && !ep.is_r18;
      if (dossierTab === 'r18') return ep.section === 'character' && ep.is_r18;
      if (dossierTab === 'skin') return ep.section === 'character_skin';
      if (dossierTab === 'home') return ep.section === 'home_mini';
      return true;
    });
  }, [dossier, dossierTab, sfwMode, hideNtr]);

  const activeSkin = dossier?.skins?.[selectedSkinIdx] ?? null;
  const standImgUrl = useMemo(() => {
    if (!dossier) return '';
    if (activeSkin) {
      if (!sfwMode && standVariant === 'X' && activeSkin.icon_l_x_url) {
        return activeSkin.icon_l_x_url;
      }
      return activeSkin.icon_l_g_url || activeSkin.icon_m_url || dossier.icon_l_g_url || '';
    }
    if (!sfwMode && standVariant === 'X' && dossier.icon_l_x_url) {
      return dossier.icon_l_x_url;
    }
    return dossier.icon_l_g_url || dossier.icon_m_url || '';
  }, [dossier, activeSkin, standVariant, sfwMode]);

  return (
    <div>
      {/* Multi-Dimensional Filter Bar */}
      <div className="hub-filter-bar" style={{ flexDirection: 'column', alignItems: 'stretch', gap: '10px' }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', gap: '10px' }}>
          <div className="hub-chip-group">
            <span style={{ fontSize: '12px', color: 'var(--abyss-text-muted)', marginRight: '4px' }}>阵营:</span>
            <button
              type="button"
              className={`hub-chip${unionId === null ? ' active' : ''}`}
              onClick={() => setUnionId(null)}
            >
              全部
            </button>
            {UNIONS.map((u) => (
              <button
                key={u.id}
                type="button"
                className={`hub-chip${unionId === u.id ? ' active' : ''}`}
                onClick={() => setUnionId(unionId === u.id ? null : u.id)}
              >
                {language === 'ja' ? u.ja : u.label}
              </button>
            ))}
          </div>

          <div style={{ position: 'relative', minWidth: '220px' }}>
            <Search
              size={14}
              style={{
                position: 'absolute',
                left: '10px',
                top: '50%',
                transform: 'translateY(-50%)',
                color: 'var(--abyss-text-muted)',
              }}
            />
            <input
              type="search"
              className="ab-input"
              style={{ width: '100%', paddingLeft: '30px', paddingTop: '6px', paddingBottom: '6px' }}
              placeholder="搜索角色名 / 称号…"
              value={search}
              onInput={(e) => setSearch((e.currentTarget as HTMLInputElement).value)}
            />
          </div>
        </div>

        <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', gap: '10px' }}>
          <div className="hub-chip-group">
            <span style={{ fontSize: '12px', color: 'var(--abyss-text-muted)', marginRight: '4px' }}>属性:</span>
            {ELEMENTS.map((el) => (
              <button
                key={el.id}
                type="button"
                className={`hub-chip${elementId === el.id ? ' active' : ''}`}
                onClick={() => setElementId(elementId === el.id ? null : el.id)}
              >
                <span
                  style={{
                    width: '8px',
                    height: '8px',
                    borderRadius: '50%',
                    background: el.color,
                    display: 'inline-block',
                  }}
                />
                {language === 'ja' ? el.labelJa : language === 'zh-Hant' ? el.labelHant : el.label}
              </button>
            ))}

            <span style={{ fontSize: '12px', color: 'var(--abyss-text-muted)', marginLeft: '10px' }}>稀有度:</span>
            {visibleRarities.map((r) => (
              <button
                key={r.id}
                type="button"
                className={`hub-chip${rarity === r.id ? ' active' : ''}`}
                onClick={() => setRarity(rarity === r.id ? null : r.id)}
              >
                {r.label}
              </button>
            ))}
          </div>

          <div className="hub-chip-group">
            {!sfwMode && (
              <button
                type="button"
                className={`hub-chip${onlyR18 ? ' active' : ''}`}
                onClick={() => setOnlyR18((v) => !v)}
              >
                含寝室剧情
              </button>
            )}
            <button
              type="button"
              className={`hub-chip${onlySkin ? ' active' : ''}`}
              onClick={() => setOnlySkin((v) => !v)}
            >
              含换装剧情
            </button>
            <button
              type="button"
              className={`hub-chip${onlyTranslated ? ' active' : ''}`}
              onClick={() => setOnlyTranslated((v) => !v)}
            >
              已汉化
            </button>
          </div>
        </div>
      </div>

      {/* Character Grid */}
      {loading ? (
        <div className="hub-empty-box">
          <Loader2 size={28} className="ab-spin" color="var(--abyss-gold)" />
          <span>正在读取角色档案…</span>
        </div>
      ) : visibleCharacters.length === 0 ? (
        <div className="hub-empty-box">
          <Users size={34} color="var(--abyss-gold)" />
          <span>未找到符合筛选条件的角色。</span>
        </div>
      ) : (
        <div className="chara-grid">
          {visibleCharacters.map((ch) => {
            const name = pickCharacterName(ch, language);
            const title = pickCharacterTitle(ch, language);
            const rLabel = rarityLabel(ch.rarity);
            return (
              <div key={ch.id} className="chara-card" onClick={() => setActiveCharaId(ch.id)}>
                <div className="chara-avatar-box">
                  {ch.icon_m_url ? (
                    <img
                      className="chara-avatar-img"
                      src={ch.icon_m_url}
                      alt={name}
                      loading="lazy"
                      onError={(e) => {
                        (e.currentTarget as HTMLImageElement).style.display = 'none';
                      }}
                    />
                  ) : (
                    <User size={40} color="var(--abyss-text-muted)" />
                  )}

                  <div className="chara-corner-icons">
                    {ch.union_emblem_url && (
                      <img
                        src={ch.union_emblem_url}
                        alt=""
                        onError={(e) => {
                          (e.currentTarget as HTMLImageElement).style.display = 'none';
                        }}
                      />
                    )}
                    {ch.element_icon_url && (
                      <img
                        src={ch.element_icon_url}
                        alt=""
                        onError={(e) => {
                          (e.currentTarget as HTMLImageElement).style.display = 'none';
                        }}
                      />
                    )}
                  </div>

                  {rLabel && <span className="chara-rarity-tag">{rLabel}</span>}
                </div>

                <div className="chara-card-info">
                  <div className="chara-card-name">{name}</div>
                  {title && <div className="chara-card-title">{title}</div>}
                  <div className="chara-card-counts">
                    {(ch.episode_count_normal || 0) > 0 && (
                      <span className="ab-badge">好感 {ch.episode_count_normal}</span>
                    )}
                    {!sfwMode && (ch.episode_count_r18 || 0) > 0 && (
                      <span className="ab-badge ab-badge-r18">寝室 {ch.episode_count_r18}</span>
                    )}
                    {(ch.episode_count_skin || 0) > 0 && (
                      <span className="ab-badge ab-badge-violet">换装 {ch.episode_count_skin}</span>
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Character Dossier Slide-Over / Modal */}
      {activeCharaId !== null && (
        <div
          className="ab-modal-backdrop"
          onClick={(e) => {
            if (e.target === e.currentTarget) setActiveCharaId(null);
          }}
        >
          <div className="ab-modal-panel dossier-modal">
            <div className="ab-modal-header">
              <div className="ab-modal-title">
                <span>
                  {dossier ? pickCharacterName(dossier, language) : `角色 #${activeCharaId}`}
                </span>
                {dossier && pickCharacterTitle(dossier, language) && (
                  <span className="ab-badge ab-badge-gold">
                    {pickCharacterTitle(dossier, language)}
                  </span>
                )}
                {dossier && language !== 'ja' && (
                  <span style={{ fontSize: '12px', color: 'var(--abyss-text-muted)', fontWeight: 500 }}>
                    {dossier.name_ja}
                  </span>
                )}
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                {dossier && (
                  <button
                    type="button"
                    className="ab-btn ab-btn-sm"
                    onClick={() =>
                      onQueueCharacterDownload(dossier.id, pickCharacterName(dossier, language))
                    }
                  >
                    <Download size={13} />
                    <span>离线缓存该角色全部剧情</span>
                  </button>
                )}
                <button
                  type="button"
                  className="ab-btn ab-btn-ghost ab-btn-sm"
                  onClick={() => setActiveCharaId(null)}
                >
                  <X size={16} />
                </button>
              </div>
            </div>

            <div className="ab-modal-body" style={{ overflow: 'hidden' }}>
              {dossierLoading || !dossier ? (
                <div className="hub-empty-box" style={{ border: 'none', height: '100%', justifyContent: 'center' }}>
                  <Loader2 size={28} className="ab-spin" color="var(--abyss-gold)" />
                  <span>正在展开角色卷宗…</span>
                </div>
              ) : (
                <div className="dossier-layout">
                  {/* Left Column: Stand Portrait + Skin Switcher + Profile Table */}
                  <div className="dossier-left">
                    <div className="dossier-stand-card">
                      {standImgUrl ? (
                        <img
                          className="dossier-stand-img"
                          src={standImgUrl}
                          alt={pickCharacterName(dossier, language)}
                          onError={(e) => {
                            (e.currentTarget as HTMLImageElement).style.display = 'none';
                          }}
                        />
                      ) : (
                        <User size={64} color="var(--abyss-text-muted)" />
                      )}

                      {!sfwMode && (activeSkin?.icon_l_x_url || dossier.icon_l_x_url) && (
                        <div className="dossier-gx-toggle">
                          <button
                            type="button"
                            className={`hub-lang-btn${standVariant === 'G' ? ' active' : ''}`}
                            onClick={() => setStandVariant('G')}
                          >
                            常服 G
                          </button>
                          <button
                            type="button"
                            className={`hub-lang-btn${standVariant === 'X' ? ' active' : ''}`}
                            onClick={() => setStandVariant('X')}
                          >
                            酒馆 X
                          </button>
                        </div>
                      )}
                    </div>

                    {dossier.skins && dossier.skins.length > 1 && (
                      <div className="hub-chip-group">
                        {dossier.skins.map((sk, idx) => (
                          <button
                            key={sk.id}
                            type="button"
                            className={`hub-chip${selectedSkinIdx === idx ? ' active' : ''}`}
                            onClick={() => setSelectedSkinIdx(idx)}
                          >
                            {pickSkinName(sk, language)}
                          </button>
                        ))}
                      </div>
                    )}

                    <div className="dossier-profile-box">
                      {dossier.union_name_ja && (
                        <div className="dossier-kv">
                          <span>所属阵营</span>
                          <span>
                            {pickLocalizedText(language, {
                              ja: dossier.union_name_ja,
                              zhHant: dossier.union_name_zh,
                            })}
                          </span>
                        </div>
                      )}
                      {dossier.element_name_ja && (
                        <div className="dossier-kv">
                          <span>元素属性</span>
                          <span>
                            {pickLocalizedText(language, {
                              ja: dossier.element_name_ja,
                              zhHant: dossier.element_name_zh_hant,
                              zhHans: dossier.element_name_zh_hans,
                              zhFallback: dossier.element_name_zh,
                            })}
                          </span>
                        </div>
                      )}
                      {dossier.birthday && (
                        <div className="dossier-kv">
                          <span>生日</span>
                          <span>{dossier.birthday}</span>
                        </div>
                      )}
                      {(dossier.likes_ja || dossier.likes_zh) && (
                        <div className="dossier-kv">
                          <span>喜好</span>
                          <span>
                            {pickLocalizedText(language, {
                              ja: dossier.likes_ja,
                              zhHant: dossier.likes_zh,
                            })}
                          </span>
                        </div>
                      )}
                      {(dossier.dislikes_ja || dossier.dislikes_zh) && (
                        <div className="dossier-kv">
                          <span>厌恶</span>
                          <span>
                            {pickLocalizedText(language, {
                              ja: dossier.dislikes_ja,
                              zhHant: dossier.dislikes_zh,
                            })}
                          </span>
                        </div>
                      )}
                      {pickCharacterProfile(dossier, language) && (
                        <div style={{ marginTop: '4px', lineHeight: 1.6, color: 'var(--abyss-text-secondary)' }}>
                          {pickCharacterProfile(dossier, language)}
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Right Column: 4 Categorized Episode Sub-Tabs */}
                  <div className="dossier-right">
                    <div className="hub-chip-group" style={{ marginBottom: '14px' }}>
                      <button
                        type="button"
                        className={`hub-chip${dossierTab === 'normal' ? ' active' : ''}`}
                        onClick={() => setDossierTab('normal')}
                      >
                        好感剧情 (hmn)
                      </button>
                      {!sfwMode && (
                        <button
                          type="button"
                          className={`hub-chip${dossierTab === 'r18' ? ' active' : ''}`}
                          onClick={() => setDossierTab('r18')}
                        >
                          寝室回想 (hmr)
                        </button>
                      )}
                      <button
                        type="button"
                        className={`hub-chip${dossierTab === 'skin' ? ' active' : ''}`}
                        onClick={() => setDossierTab('skin')}
                      >
                        换装专属 (skin)
                      </button>
                      <button
                        type="button"
                        className={`hub-chip${dossierTab === 'home' ? ' active' : ''}`}
                        onClick={() => setDossierTab('home')}
                      >
                        主页日常 (men)
                      </button>
                    </div>

                    <div className="dossier-episodes-scroll">
                      {dossierEpisodes.length === 0 ? (
                        <div className="hub-empty-box">
                          <span>该分类下暂无剧集。</span>
                        </div>
                      ) : (
                        <div className="hub-episode-list">
                          {dossierEpisodes.map((ep) => (
                            <EpisodeRowCard
                              key={ep.episode_uid}
                              episode={ep}
                              language={language}
                              sfwMode={sfwMode}
                              onPlay={(target, partIdx) => {
                                setActiveCharaId(null);
                                onPlayEpisode(target, partIdx);
                              }}
                              onToggleFavorite={onToggleFavorite}
                            />
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
