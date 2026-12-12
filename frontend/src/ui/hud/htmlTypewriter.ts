/**
 * Safely slices a sanitized rich HTML string (containing <br>, <span>, <b>,
 * <ruby>base<rt>furigana</rt></ruby>, and HTML entities) to at most `maxChars`
 * visible base characters without producing unclosed tags or broken entities.
 *
 * Characters inside `<rt>...</rt>` furigana annotations are revealed together
 * with their parent `<ruby>` base characters and do not consume extra base budget.
 */
export function sliceRichHtml(html: string, maxChars: number, showRuby = true): string {
  if (!html) return '';
  let processed = html;
  if (!showRuby) {
    processed = processed.replace(/<rt\b[^>]*>[\s\S]*?<\/rt>/gi, '');
  }
  if (!Number.isFinite(maxChars) || maxChars >= processed.length) {
    return processed;
  }
  if (maxChars <= 0) {
    return '';
  }

  const openStack: string[] = [];
  let out = '';
  let visibleCount = 0;
  let inRt = false;
  let i = 0;
  const len = processed.length;

  while (i < len && visibleCount < maxChars) {
    const ch = processed[i];
    if (ch === '<') {
      const closeIdx = processed.indexOf('>', i);
      if (closeIdx === -1) break;
      const fullTag = processed.slice(i, closeIdx + 1);
      out += fullTag;

      const tagMatch = /^<\s*(\/?)\s*([a-zA-Z0-9]+)\b([^>]*?)(\/?)>$/.exec(fullTag);
      if (tagMatch) {
        const isClosing = tagMatch[1] === '/';
        const tagName = tagMatch[2].toLowerCase();
        const isSelfClosing =
          tagMatch[4] === '/' || tagName === 'br' || tagName === 'img' || tagName === 'hr';

        if (!isSelfClosing) {
          if (isClosing) {
            if (tagName === 'rt') inRt = false;
            const lastIdx = openStack.lastIndexOf(tagName);
            if (lastIdx !== -1) {
              openStack.splice(lastIdx, 1);
            }
          } else {
            openStack.push(tagName);
            if (tagName === 'rt') inRt = true;
          }
        }
      }
      i = closeIdx + 1;
      continue;
    }

    if (ch === '&') {
      const semiIdx = processed.indexOf(';', i);
      if (semiIdx !== -1 && semiIdx - i <= 10) {
        out += processed.slice(i, semiIdx + 1);
        if (!inRt) visibleCount += 1;
        i = semiIdx + 1;
        continue;
      }
    }

    out += ch;
    if (!inRt) visibleCount += 1;
    i += 1;
  }

  // If we stopped right before an `<rt>` inside an open `<ruby>`, include the `<rt>...</rt>` so furigana stays attached
  if (i < len && openStack.includes('ruby')) {
    const rest = processed.slice(i);
    const rtMatch = /^(\s*<rt\b[^>]*>[\s\S]*?<\/rt>)/i.exec(rest);
    if (rtMatch) {
      out += rtMatch[1];
    }
  }

  for (let k = openStack.length - 1; k >= 0; k -= 1) {
    out += `</${openStack[k]}>`;
  }

  return out;
}
