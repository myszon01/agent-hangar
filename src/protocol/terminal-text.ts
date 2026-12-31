import { isInvisibleFormat } from './json.ts';

/**
 * Plain text from terminal output, for reading as a log (Open full log, section 7): escape sequences, OSC strings
 * and other controls are removed, CRLF becomes LF, and a carriage return within a line keeps only what was written
 * after it (progress bars). Bidi controls and invisible zero-width characters (isInvisibleFormat) are written out
 * as `<U+202E>`, so "\u202egnp.exe" can't display as "exe.png". Pure; no Node APIs.
 */
export function terminalText(bytes: Uint8Array): string {
  const input = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  const lines: string[] = [];
  let line = '';
  let overwrite = false;
  let i = 0;
  const n = input.length;
  // Skips a string (OSC, DCS, APC, PM, SOS) up to BEL or ST (ESC \ or U+009C).
  const skipString = (from: number, bellEnds: boolean): number => {
    let j = from;
    while (j < n) {
      const c = input.charCodeAt(j);
      if (bellEnds && c === 0x07) return j + 1;
      if (c === 0x9c) return j + 1;
      if (c === 0x1b && input.charCodeAt(j + 1) === 0x5c) return j + 2;
      if (c === 0x18 || c === 0x1a) return j + 1;
      j++;
    }
    return j;
  };
  const skipCsi = (from: number): number => {
    let j = from;
    while (j < n) {
      const c = input.charCodeAt(j);
      if (c >= 0x40 && c <= 0x7e) return j + 1;
      if (c === 0x18 || c === 0x1a || c === 0x1b) return j;
      j++;
    }
    return j;
  };
  while (i < n) {
    const c = input.charCodeAt(i);
    if (c === 0x1b) {
      const next = input.charCodeAt(i + 1);
      if (next === 0x5b) i = skipCsi(i + 2);
      else if (next === 0x5d) i = skipString(i + 2, true);
      else if (next === 0x50 || next === 0x58 || next === 0x5e || next === 0x5f) i = skipString(i + 2, false);
      else if (next >= 0x20 && next <= 0x2f) i = Math.min(n, i + 3); // ESC with an intermediate, then a final
      else i = Math.min(n, i + 2);
      continue;
    }
    if (c === 0x9b) {
      i = skipCsi(i + 1);
      continue;
    }
    if (c === 0x9d) {
      i = skipString(i + 1, true);
      continue;
    }
    if (c === 0x90 || c === 0x98 || c === 0x9e || c === 0x9f) {
      i = skipString(i + 1, false);
      continue;
    }
    i++;
    if (c === 0x0a) {
      lines.push(line);
      line = '';
      overwrite = false;
    } else if (c === 0x0d) {
      // A CR then text writes the line over (progress bars); CR LF (a PTY can make it CR CR LF) just ends it.
      overwrite = true;
    } else if (c === 0x08) line = line.slice(0, -1);
    else if (c === 0x09 || (c >= 0x20 && c !== 0x7f && !(c >= 0x80 && c <= 0x9f))) {
      if (overwrite) line = '';
      overwrite = false;
      line += isInvisibleFormat(c) ? `<U+${c.toString(16).toUpperCase().padStart(4, '0')}>` : input[i - 1];
    }
  }
  lines.push(line);
  return lines.join('\n');
}
