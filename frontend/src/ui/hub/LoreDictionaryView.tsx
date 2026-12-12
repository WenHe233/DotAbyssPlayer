import { useEffect, useMemo, useState } from 'preact/hooks';
import { Library, Loader2, Search } from 'lucide-preact';
import { apiClient } from '../../api/client';
import { pickLoreDescription, pickLoreName } from '../../api/i18n';
import type { DisplayLanguage, LoreEntry } from '../../types/contracts';

export interface LoreDictionaryViewProps {
  language: DisplayLanguage;
  bilingual: boolean;
  refreshTick: number;
}

export function LoreDictionaryView({ language, bilingual, refreshTick }: LoreDictionaryViewProps) {
  const [entries, setEntries] = useState<LoreEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [category, setCategory] = useState<'all' | 'world' | 'npc'>('all');
  const [search, setSearch] = useState('');
  const [selectedId, setSelectedId] = useState<string>('');

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    apiClient
      .listLore({
        category: category === 'all' ? undefined : category,
      })
      .then((res) => {
        if (!cancelled) setEntries(res.items);
      })
      .catch((err) => console.error('[LoreDictionaryView] load failed:', err))
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [category, refreshTick]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return entries;
    return entries.filter((e) => {
      const hay = `${e.name_ja} ${e.name_zh_hans || ''} ${e.name_zh_hant || ''} ${
        e.description_ja
      } ${e.description_zh_hans || ''} ${e.description_zh_hant || ''}`.toLowerCase();
      return hay.includes(q);
    });
  }, [entries, search]);

  useEffect(() => {
    if (filtered.length > 0 && !filtered.some((e) => e.id === selectedId)) {
      setSelectedId(filtered[0].id);
    }
  }, [filtered, selectedId]);

  const activeEntry = filtered.find((e) => e.id === selectedId) ?? null;

  return (
    <div>
      <div className="hub-filter-bar">
        <div className="hub-chip-group">
          <button
            type="button"
            className={`hub-chip${category === 'all' ? ' active' : ''}`}
            onClick={() => setCategory('all')}
          >
            全部词条
          </button>
          <button
            type="button"
            className={`hub-chip${category === 'world' ? ' active' : ''}`}
            onClick={() => setCategory('world')}
          >
            世界与五大国设定
          </button>
          <button
            type="button"
            className={`hub-chip${category === 'npc' ? ' active' : ''}`}
            onClick={() => setCategory('npc')}
          >
            NPC 人物档案
          </button>
        </div>

        <div style={{ position: 'relative', width: '250px' }}>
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
            placeholder="搜索辞典词条…"
            value={search}
            onInput={(e) => setSearch((e.currentTarget as HTMLInputElement).value)}
          />
        </div>
      </div>

      {loading ? (
        <div className="hub-empty-box">
          <Loader2 size={28} className="ab-spin" color="var(--abyss-gold)" />
          <span>正在翻阅深渊世界观辞典…</span>
        </div>
      ) : filtered.length === 0 ? (
        <div className="hub-empty-box">
          <Library size={34} color="var(--abyss-gold)" />
          <span>暂无匹配的设定集词条。</span>
        </div>
      ) : (
        <div className="lore-layout">
          <aside className="lore-list-box">
            {filtered.map((item) => {
              const name = pickLoreName(item, language);
              return (
                <button
                  key={item.id}
                  type="button"
                  className={`lore-list-item${item.id === selectedId ? ' active' : ''}`}
                  onClick={() => setSelectedId(item.id)}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
                    <span style={{ fontWeight: 700, fontSize: '13.5px', color: 'var(--abyss-text)' }}>
                      {name}
                    </span>
                    <span className="ab-badge" style={{ fontSize: '10px' }}>
                      {item.category === 'npc' ? 'NPC' : '世界'}
                    </span>
                  </div>
                  {language !== 'ja' && item.name_ja !== name && (
                    <div style={{ fontSize: '11px', color: 'var(--abyss-text-muted)', marginTop: '2px' }}>
                      {item.name_ja}
                    </div>
                  )}
                </button>
              );
            })}
          </aside>

          <section className="lore-reader-box">
            {activeEntry && (
              <div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                  <span className="ab-badge ab-badge-gold">
                    {activeEntry.category === 'npc' ? 'NPC 人物图鉴' : '世界观 / 国家设定'}
                  </span>
                  {activeEntry.sub_category && (
                    <span className="ab-badge">{activeEntry.sub_category}</span>
                  )}
                </div>

                <h2 style={{ margin: '12px 0 4px', fontSize: '22px', color: 'var(--abyss-gold-bright)' }}>
                  {pickLoreName(activeEntry, language)}
                </h2>
                {language !== 'ja' && (
                  <div style={{ fontSize: '13px', color: 'var(--abyss-text-muted)', marginBottom: '18px' }}>
                    {activeEntry.name_ja}
                  </div>
                )}

                {activeEntry.image_url && (
                  <div style={{ margin: '16px 0', maxWidth: '420px', borderRadius: '10px', overflow: 'hidden' }}>
                    <img
                      src={activeEntry.image_url}
                      alt={pickLoreName(activeEntry, language)}
                      style={{ width: '100%', display: 'block', objectFit: 'contain' }}
                      onError={(e) => {
                        (e.currentTarget.parentElement as HTMLElement).style.display = 'none';
                      }}
                    />
                  </div>
                )}

                <div
                  style={{
                    fontSize: '15px',
                    lineHeight: 1.85,
                    color: 'var(--abyss-text)',
                    whiteSpace: 'pre-wrap',
                  }}
                >
                  {pickLoreDescription(activeEntry, language)}
                </div>

                {bilingual && language !== 'ja' && activeEntry.description_ja && (
                  <div
                    style={{
                      marginTop: '20px',
                      paddingTop: '16px',
                      borderTop: '1px solid var(--abyss-border-subtle)',
                      fontSize: '13.5px',
                      lineHeight: 1.75,
                      color: 'var(--abyss-text-muted)',
                      whiteSpace: 'pre-wrap',
                    }}
                  >
                    {activeEntry.description_ja}
                  </div>
                )}
              </div>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
