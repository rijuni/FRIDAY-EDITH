/**
 * Normalizes LLM Markdown/code/URL text into natural spoken text preserving English,
 * Hindi Devanagari script (\u0900-\u097F), and Hindi sentence delimiters (।, ॥).
 */
export function detectTextLanguage(text) {
  const s = String(text || '');
  const devanagariMatches = s.match(/[\u0900-\u097F]/g) || [];
  const latinMatches = s.match(/[A-Za-z]/g) || [];
  const dCount = devanagariMatches.length;
  const lCount = latinMatches.length;
  if (dCount === 0 && lCount === 0) return 'en';
  if (dCount > 0 && lCount > 0) {
    const ratio = dCount / (dCount + lCount);
    if (ratio >= 0.15 && ratio <= 0.85) return 'mixed';
    return ratio > 0.5 ? 'hi' : 'en';
  }
  return dCount > 0 ? 'hi' : 'en';
}

export function normalizeSpeechText(rawText) {
  let text = String(rawText || '');
  // Replace fenced code blocks with concise spoken summary
  text = text.replace(/```[\s\S]*?```/g, ' code snippet omitted. ');
  // Keep link labels, drop URLs cleanly
  text = text.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '$1');
  text = text.replace(/https?:\/\/\S+/g, ' link ');
  // Remove inline code ticks and common Markdown markers while preserving words/punctuation
  text = text.replace(/`([^`]+)`/g, '$1');
  text = text.replace(/^\s{0,3}#{1,6}\s+/gm, '');
  text = text.replace(/(\*\*|__|\*|~~)/g, '');
  text = text.replace(/^\s*[-*+]\s+/gm, '');
  // Collapse repeated whitespace without destroying Devanagari characters or danda
  return text.replace(/[ \t\r\n]+/g, ' ').trim();
}

const BOUNDARY_RE = /([.?!।॥]+(?:\s+|$)|[;:]\s+|\n+)/;

export class SpeechSentenceChunker {
  constructor({ minChunkChars = 24, maxChunkChars = 220 } = {}) {
    this.minChunkChars = minChunkChars;
    this.maxChunkChars = maxChunkChars;
    this._rawBuffer = '';
    this._emittedSegments = [];
  }

  /**
   * Appends a streaming token/text delta and returns complete ready speech segments.
   * Incomplete words or short trailing fragments remain buffered cleanly until punctuation or flush().
   * @param {string} delta
   * @returns {Array<{ text: string, language: 'en'|'hi'|'mixed' }>}
   */
  push(delta) {
    if (typeof delta !== 'string' || !delta) return [];
    this._rawBuffer += delta;

    // Normalize while protecting trailing whitespace/incomplete code blocks
    const normalized = normalizeSpeechText(this._rawBuffer);
    const endsWithSpace = /\s$/.test(this._rawBuffer);

    const ready = [];
    let remaining = normalized;

    while (remaining.length > 0) {
      const match = BOUNDARY_RE.exec(remaining);
      if (match) {
        const endIdx = match.index + match[0].length;
        const candidate = remaining.slice(0, endIdx).trim();
        const rest = remaining.slice(endIdx).trim();

        // Avoid emitting ultra-short standalone fragments when more text is already buffered
        if (candidate.length < this.minChunkChars && rest.length > 0) {
          const nextMatch = BOUNDARY_RE.exec(rest);
          if (!nextMatch) break;
          const combined = `${candidate} ${rest.slice(0, nextMatch.index + nextMatch[0].length)}`.trim();
          remaining = rest.slice(nextMatch.index + nextMatch[0].length).trim();
          ready.push(this._wrapSegment(combined));
          continue;
        }

        // Only emit punctuation boundary cleanly if followed by text or whitespace (avoids splitting URLs/decimals like 3.14)
        const endsAtWordEdge = endIdx < remaining.length || endsWithSpace || /[?!।॥]$/.test(candidate);
        if (candidate.length >= this.minChunkChars && endsAtWordEdge) {
          ready.push(this._wrapSegment(candidate));
          remaining = rest;
          continue;
        }
      }

      // Soft word-safe split if an unpunctuated clause exceeds maxChunkChars
      if (remaining.length >= this.maxChunkChars) {
        const sliceWindow = remaining.slice(0, this.maxChunkChars);
        const lastSpace = sliceWindow.lastIndexOf(' ');
        if (lastSpace >= this.minChunkChars) {
          const head = remaining.slice(0, lastSpace).trim();
          remaining = remaining.slice(lastSpace + 1).trim();
          if (head) {
            ready.push(this._wrapSegment(head));
            continue;
          }
        }
      }
      break;
    }

    // Preserve trailing space context when buffer wasn't completely consumed
    this._rawBuffer = remaining ? (endsWithSpace ? `${remaining} ` : remaining) : '';
    return ready;
  }

  /**
   * Flushes any trailing buffered text at end-of-response.
   * @returns {Array<{ text: string, language: 'en'|'hi'|'mixed' }>}
   */
  flush() {
    const tail = normalizeSpeechText(this._rawBuffer);
    this._rawBuffer = '';
    if (!tail) return [];
    return [this._wrapSegment(tail)];
  }

  _wrapSegment(text) {
    const seg = { text, language: detectTextLanguage(text) };
    this._emittedSegments.push(seg);
    return seg;
  }

  reset() {
    this._rawBuffer = '';
    this._emittedSegments = [];
  }
}
