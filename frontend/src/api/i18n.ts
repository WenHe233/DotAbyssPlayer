import type {
  AudioSettings,
  CharacterDetail,
  CharacterSkinInfo,
  CharacterSummary,
  DisplayLanguage,
  EpisodeSummary,
  I18nDisplaySettings,
  LoreEntry,
  StoryCollectionSummary,
} from '../types/contracts';

const LS_I18N_KEY = 'dotabyss.v2.i18n';
const LS_AUDIO_KEY = 'dotabyss.v2.audio';

export const DEFAULT_I18N_SETTINGS: I18nDisplaySettings = {
  language: 'zh-Hans',
  bilingualMode: 'zh_with_ja_sub',
  showRuby: true,
  enableAiFallback: true,
};

export const DEFAULT_AUDIO_SETTINGS: AudioSettings = {
  masterVolume: 1.0,
  bgmVolume: 0.7,
  seVolume: 0.8,
  voiceVolume: 0.95,
  muted: false,
  autoWaitVoice: true,
};

let twToCn: ((input: string) => string) | null = null;
let cnToTw: ((input: string) => string) | null = null;
let openccInitialized = false;

function ensureOpenCC(): void {
  if (openccInitialized) return;
  openccInitialized = true;
  try {
    if (typeof window !== 'undefined' && window.OpenCC) {
      twToCn = window.OpenCC.Converter({ from: 'tw', to: 'cn' });
      cnToTw = window.OpenCC.Converter({ from: 'cn', to: 'tw' });
    }
  } catch (err) {
    console.warn('[i18n] OpenCC initialization skipped:', err);
  }
}

export function toSimplifiedChinese(text: string): string {
  if (!text) return '';
  ensureOpenCC();
  if (twToCn) {
    try {
      return twToCn(text);
    } catch {
      return text;
    }
  }
  return text;
}

export function toTraditionalChinese(text: string): string {
  if (!text) return '';
  ensureOpenCC();
  if (cnToTw) {
    try {
      return cnToTw(text);
    } catch {
      return text;
    }
  }
  return text;
}

export function pickLocalizedText(
  lang: DisplayLanguage,
  fields: {
    ja?: string | null;
    zhHant?: string | null;
    zhHans?: string | null;
    zhFallback?: string | null;
  }
): string {
  const ja = (fields.ja ?? '').trim();
  const hant = (fields.zhHant ?? fields.zhFallback ?? '').trim();
  const hans = (fields.zhHans ?? '').trim();

  if (lang === 'ja') {
    return ja || hans || hant;
  }
  if (lang === 'zh-Hant') {
    if (hant) return hant;
    if (hans) return toTraditionalChinese(hans);
    return ja;
  }
  // zh-Hans
  if (hans) return hans;
  if (hant) return toSimplifiedChinese(hant);
  return ja;
}

export function pickCollectionTitle(col: StoryCollectionSummary, lang: DisplayLanguage): string {
  return pickLocalizedText(lang, {
    ja: col.title_ja,
    zhHant: col.title_zh_hant,
    zhHans: col.title_zh_hans,
  });
}

export function pickCollectionSubtitle(col: StoryCollectionSummary, lang: DisplayLanguage): string {
  return pickLocalizedText(lang, {
    ja: col.subtitle_ja,
    zhHant: col.subtitle_zh,
    zhHans: col.subtitle_zh ? toSimplifiedChinese(col.subtitle_zh) : null,
  });
}

export function pickEpisodeTitle(ep: EpisodeSummary, lang: DisplayLanguage): string {
  return pickLocalizedText(lang, {
    ja: ep.title_ja,
    zhHant: ep.title_zh_hant,
    zhHans: ep.title_zh_hans,
  });
}

export function pickEpisodeSynopsis(ep: EpisodeSummary, lang: DisplayLanguage): string {
  return pickLocalizedText(lang, {
    ja: ep.synopsis_ja,
    zhHant: ep.synopsis_zh_hant,
    zhHans: ep.synopsis_zh_hans,
  });
}

export function pickCharacterName(ch: CharacterSummary | CharacterDetail, lang: DisplayLanguage): string {
  return pickLocalizedText(lang, {
    ja: ch.name_ja,
    zhHant: ch.name_zh_hant,
    zhHans: ch.name_zh_hans,
  });
}

export function pickCharacterTitle(ch: CharacterSummary | CharacterDetail, lang: DisplayLanguage): string {
  return pickLocalizedText(lang, {
    ja: ch.title_ja,
    zhHant: ch.title_zh_hant,
    zhHans: ch.title_zh_hans,
  });
}

export function pickCharacterProfile(ch: CharacterDetail, lang: DisplayLanguage): string {
  return pickLocalizedText(lang, {
    ja: ch.profile_ja,
    zhHant: ch.profile_zh_hant,
    zhHans: ch.profile_zh_hans,
  });
}

export function pickSkinName(skin: CharacterSkinInfo, lang: DisplayLanguage): string {
  return pickLocalizedText(lang, {
    ja: skin.name_ja,
    zhHant: skin.name_zh_hant,
    zhHans: skin.name_zh_hans,
  });
}

export function pickLoreName(entry: LoreEntry, lang: DisplayLanguage): string {
  return pickLocalizedText(lang, {
    ja: entry.name_ja,
    zhHant: entry.name_zh_hant,
    zhHans: entry.name_zh_hans,
  });
}

export function pickLoreDescription(entry: LoreEntry, lang: DisplayLanguage): string {
  return pickLocalizedText(lang, {
    ja: entry.description_ja,
    zhHant: entry.description_zh_hant,
    zhHans: entry.description_zh_hans,
  });
}

export function loadPersistedI18nSettings(): I18nDisplaySettings {
  try {
    const raw = localStorage.getItem(LS_I18N_KEY);
    if (!raw) return { ...DEFAULT_I18N_SETTINGS };
    const parsed = JSON.parse(raw) as Partial<I18nDisplaySettings>;
    return { ...DEFAULT_I18N_SETTINGS, ...parsed };
  } catch {
    return { ...DEFAULT_I18N_SETTINGS };
  }
}

export function savePersistedI18nSettings(settings: I18nDisplaySettings): void {
  try {
    localStorage.setItem(LS_I18N_KEY, JSON.stringify(settings));
  } catch {
    // Ignore storage quota errors
  }
}

export function loadPersistedAudioSettings(): AudioSettings {
  try {
    const raw = localStorage.getItem(LS_AUDIO_KEY);
    if (!raw) return { ...DEFAULT_AUDIO_SETTINGS };
    const parsed = JSON.parse(raw) as Partial<AudioSettings>;
    return { ...DEFAULT_AUDIO_SETTINGS, ...parsed };
  } catch {
    return { ...DEFAULT_AUDIO_SETTINGS };
  }
}

export function savePersistedAudioSettings(settings: AudioSettings): void {
  try {
    localStorage.setItem(LS_AUDIO_KEY, JSON.stringify(settings));
  } catch {
    // Ignore storage quota errors
  }
}
