import type { DisplayLanguage } from '../types/contracts';

/**
 * Exact Ruby regex verified from IL2CPP `Project.Novel.NovelCommandUtility::ConvertRubyFormat`:
 *   `<ruby=([^>]+)>([^<]+)</>`
 * Also accepts `</ruby>` closing tag for translated scripts.
 */
const RUBY_TAG_RE = /<ruby=([^>]+)>([^<]+)<\/(?:ruby)?>/gi;

let converterTwToCn: ((s: string) => string) | null = null;
let converterCnToTw: ((s: string) => string) | null = null;

export function convertChineseVariant(text: string, target: DisplayLanguage): string {
  if (!text || target === 'ja') return text;
  if (typeof window === 'undefined' || !window.OpenCC) return text;
  try {
    if (target === 'zh-Hans') {
      if (!converterTwToCn) {
        converterTwToCn = window.OpenCC.Converter({ from: 'tw', to: 'cn' });
      }
      return converterTwToCn(text);
    }
    if (target === 'zh-Hant') {
      if (!converterCnToTw) {
        converterCnToTw = window.OpenCC.Converter({ from: 'cn', to: 'tw' });
      }
      return converterCnToTw(text);
    }
  } catch {
    return text;
  }
  return text;
}

export function replaceAdvPlaceholders(raw: string): string {
  if (!raw) return '';
  return raw.replace(/<user>/gi, '主人公');
}

export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sanitizeCssColor(color: string): string | null {
  const c = color.trim();
  if (/^#[0-9a-fA-F]{3,8}$/.test(c)) return c;
  if (/^[a-zA-Z]{3,20}$/.test(c)) return c;
  return null;
}

function sanitizeFontSize(sizeArg: string, basePx = 24): string | null {
  const s = sizeArg.trim();
  if (/^[+-]\d+(\.\d+)?$/.test(s)) {
    const delta = parseFloat(s);
    const ratio = Math.max(0.5, Math.min(2.5, (basePx + delta) / basePx));
    return `${(ratio * 100).toFixed(1)}%`;
  }
  if (/^\d+(\.\d+)?%?$/.test(s)) {
    if (s.endsWith('%')) {
      const pct = Math.max(50, Math.min(250, parseFloat(s)));
      return `${pct}%`;
    }
    const px = parseFloat(s);
    const ratio = Math.max(0.55, Math.min(2.4, px / basePx));
    return `${(ratio * 100).toFixed(1)}%`;
  }
  return null;
}

export interface ParsedAdvRichText {
  /** Safe HTML string ready for innerHTML / dangerouslySetInnerHTML */
  html: string;
  /** Plain text without formatting tags (ruby base characters only) */
  plainText: string;
  /** Backlog plain text matching Unity `ConvertRubyFormat` `$2($1)` */
  backlogText: string;
  /** Number of visible characters (used for typewriter timing) */
  charCount: number;
}

/**
 * Parses DotAbyss ADV rich text (`<ruby=yomi>kanji</>`, `<br>`, `<color=...>`, `<size=...>`, `<b>`, `<i>`)
 * into sanitized HTML and accurate typewriter character counts.
 */
export function parseAdvRichText(
  rawInput: string,
  options?: { showRuby?: boolean; baseFontSizePx?: number }
): ParsedAdvRichText {
  if (!rawInput) {
    return { html: '', plainText: '', backlogText: '', charCount: 0 };
  }
  const showRuby = options?.showRuby ?? true;
  const basePx = options?.baseFontSizePx ?? 28;

  // Normalise <user> placeholder and escaped literal `\n` / `<br>` variants first
  const normalized = replaceAdvPlaceholders(rawInput).replace(/\\n/g, '\n').replace(/\r\n/g, '\n');

  const backlogText = stripAdvRichText(normalized, true);
  const plainText = stripAdvRichText(normalized, false);

  // Tokenize safely so arbitrary user/script `<` cannot inject HTML
  const tokens: Array<{ kind: 'text'; value: string } | { kind: 'html'; value: string; plainLen: number }> = [];

  // Replace ruby blocks with sentinel placeholders first
  const rubyBlocks: Array<{ base: string; rt: string }> = [];
  const withRubyTokens = normalized.replace(RUBY_TAG_RE, (_m, rtRaw: string, baseRaw: string) => {
    const idx = rubyBlocks.push({ base: baseRaw, rt: rtRaw }) - 1;
    return `\u0000RUBY_${idx}\u0000`;
  });

  // Match allowed formatting tags or ruby sentinels
  const TAG_RE =
    /\u0000RUBY_(\d+)\u0000|<br\s*\/?>|\n|<(b|i)>|<\/(b|i|color|size)>|<color=([^>]+)>|<size=([^>]+)>/gi;

  const openStack: string[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = TAG_RE.exec(withRubyTokens)) !== null) {
    if (match.index > lastIndex) {
      tokens.push({ kind: 'text', value: withRubyTokens.slice(lastIndex, match.index) });
    }
    lastIndex = TAG_RE.lastIndex;

    const full = match[0];
    if (match[1] !== undefined) {
      const rb = rubyBlocks[Number(match[1])];
      const safeBase = escapeHtml(rb.base);
      const safeRt = escapeHtml(rb.rt);
      const rubyHtml = showRuby
        ? `<ruby class="adv-ruby">${safeBase}<rt>${safeRt}</rt></ruby>`
        : safeBase;
      tokens.push({ kind: 'html', value: rubyHtml, plainLen: Array.from(rb.base).length });
    } else if (full === '\n' || /^<br/i.test(full)) {
      tokens.push({ kind: 'html', value: '<br/>', plainLen: 0 });
    } else if (match[2]) {
      const tag = match[2].toLowerCase();
      openStack.push(tag);
      tokens.push({ kind: 'html', value: `<${tag}>`, plainLen: 0 });
    } else if (match[3]) {
      const closeName = match[3].toLowerCase();
      const mapped = closeName === 'color' || closeName === 'size' ? 'span' : closeName;
      const topIdx = openStack.lastIndexOf(mapped);
      if (topIdx !== -1) {
        // Close any nested tags up to topIdx
        while (openStack.length > topIdx) {
          const popped = openStack.pop()!;
          tokens.push({ kind: 'html', value: `</${popped}>`, plainLen: 0 });
        }
      }
    } else if (match[4]) {
      const cssColor = sanitizeCssColor(match[4]);
      if (cssColor) {
        openStack.push('span');
        tokens.push({ kind: 'html', value: `<span style="color:${cssColor}">`, plainLen: 0 });
      }
    } else if (match[5]) {
      const cssSize = sanitizeFontSize(match[5], basePx);
      if (cssSize) {
        openStack.push('span');
        tokens.push({ kind: 'html', value: `<span style="font-size:${cssSize}">`, plainLen: 0 });
      }
    }
  }

  if (lastIndex < withRubyTokens.length) {
    tokens.push({ kind: 'text', value: withRubyTokens.slice(lastIndex) });
  }

  while (openStack.length > 0) {
    const popped = openStack.pop()!;
    tokens.push({ kind: 'html', value: `</${popped}>`, plainLen: 0 });
  }

  let html = '';
  let charCount = 0;
  for (const tok of tokens) {
    if (tok.kind === 'text') {
      html += escapeHtml(tok.value);
      charCount += Array.from(tok.value).length;
    } else {
      html += tok.value;
      charCount += tok.plainLen;
    }
  }

  return {
    html,
    plainText,
    backlogText,
    charCount,
  };
}

/**
 * Strips ADV tags into plain text. When `includeRubyParens` is true, matches Unity's
 * `ConvertRubyFormat` (`<ruby=yomi>base</>` -> `base(yomi)`).
 */
export function stripAdvRichText(rawInput: string, includeRubyParens = false): string {
  if (!rawInput) return '';
  let s = replaceAdvPlaceholders(rawInput).replace(/\\n/g, '\n').replace(/\r\n/g, '\n');
  s = s.replace(RUBY_TAG_RE, (_m, rt: string, base: string) =>
    includeRubyParens ? `${base}(${rt})` : base
  );
  s = s.replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(/<\/?(?:b|i|color(?:=[^>]+)?|size(?:=[^>]+)?|)>/gi, '');
  return s;
}

/**
 * Slices a sanitized rich-text HTML string to `maxChars` visible glyphs while preserving
 * atomic `<ruby>base<rt>yomi</rt></ruby>` elements and closing all open HTML tags cleanly.
 */
export function sliceRichHtml(html: string, maxChars: number): string {
  if (!Number.isFinite(maxChars) || maxChars >= 1e6) return html;
  if (maxChars <= 0) return '';

  let out = '';
  let count = 0;
  let i = 0;
  const openTags: string[] = [];

  while (i < html.length && count < maxChars) {
    if (html[i] === '<') {
      // Atomic <ruby ...>...</ruby> block
      if (html.startsWith('<ruby', i)) {
        const endRuby = html.indexOf('</ruby>', i);
        if (endRuby !== -1) {
          const block = html.slice(i, endRuby + 7);
          const rtStart = block.indexOf('<rt>');
          const gtFirst = block.indexOf('>');
          const baseText =
            rtStart !== -1 && gtFirst !== -1 ? block.slice(gtFirst + 1, rtStart) : '';
          const decodedLen = Array.from(baseText.replace(/&[a-z0-9#]+;/gi, 'X')).length;
          out += block;
          count += Math.max(1, decodedLen);
          i = endRuby + 7;
          continue;
        }
      }
      const gt = html.indexOf('>', i);
      if (gt === -1) break;
      const tagToken = html.slice(i, gt + 1);
      out += tagToken;
      if (tagToken.startsWith('</')) {
        openTags.pop();
      } else if (!tagToken.endsWith('/>') && !tagToken.startsWith('<br')) {
        const nameMatch = /^<([a-z0-9]+)/i.exec(tagToken);
        if (nameMatch) openTags.push(nameMatch[1]);
      }
      i = gt + 1;
      continue;
    }

    if (html[i] === '&') {
      const semi = html.indexOf(';', i);
      if (semi !== -1 && semi - i <= 10) {
        out += html.slice(i, semi + 1);
        count += 1;
        i = semi + 1;
        continue;
      }
    }

    const cp = html.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    out += ch;
    count += 1;
    i += ch.length;
  }

  for (let k = openTags.length - 1; k >= 0; k--) {
    out += `</${openTags[k]}>`;
  }
  return out;
}
