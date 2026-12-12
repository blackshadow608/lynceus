// A small terminal: replays the bytes of `claude logs` and returns what the screen shows, as text.
// It knows the cursor moves and erases that Claude Code draws with; colours and styles are dropped.

const COLS = 200;
const ROWS = 50;

export function renderScreen(text, cols = COLS, rows = ROWS) {
  let grid = Array.from({ length: rows }, () => Array(cols).fill(' '));
  let r = 0, c = 0, saved = [0, 0];
  const clamp = () => { r = Math.max(0, Math.min(rows - 1, r)); c = Math.max(0, Math.min(cols - 1, c)); };
  const scroll = () => { grid.shift(); grid.push(Array(cols).fill(' ')); };
  const down = () => { if (r === rows - 1) scroll(); else r++; };
  const erase = (row, from, to) => { for (let x = from; x < to; x++) grid[row][x] = ' '; };
  const chars = [...text];
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (ch === '\x1b') {
      const next = chars[i + 1];
      if (next === '[') {
        let j = i + 2, params = '';
        while (j < chars.length && /[0-?]/.test(chars[j])) params += chars[j++];
        while (j < chars.length && /[ -/]/.test(chars[j])) j++;
        const f = chars[j];
        i = j;
        if (params.startsWith('?') || params.startsWith('>') || params.startsWith('<')) continue;
        const n = params.split(';').map((x) => (x === '' ? 0 : parseInt(x, 10) || 0));
        const a = n[0] || 1;
        if (f === 'A') r -= a; else if (f === 'B') r += a; else if (f === 'C') c += a; else if (f === 'D') c -= a;
        else if (f === 'E') { r += a; c = 0; } else if (f === 'F') { r -= a; c = 0; }
        else if (f === 'G') c = a - 1; else if (f === 'd') r = a - 1;
        else if (f === 'H' || f === 'f') { r = (n[0] || 1) - 1; c = (n[1] || 1) - 1; }
        else if (f === 'J') {
          clamp();
          if (n[0] === 2 || n[0] === 3) grid = Array.from({ length: rows }, () => Array(cols).fill(' '));
          else if (n[0] === 1) { for (let y = 0; y < r; y++) erase(y, 0, cols); erase(r, 0, c + 1); }
          else { erase(r, c, cols); for (let y = r + 1; y < rows; y++) erase(y, 0, cols); }
        } else if (f === 'K') {
          clamp();
          if (n[0] === 2) erase(r, 0, cols); else if (n[0] === 1) erase(r, 0, c + 1); else erase(r, c, cols);
        } else if (f === 'X') { clamp(); erase(r, c, Math.min(cols, c + a)); }
        else if (f === 'L') { clamp(); for (let k = 0; k < a; k++) { grid.splice(rows - 1, 1); grid.splice(r, 0, Array(cols).fill(' ')); } }
        else if (f === 'M') { clamp(); for (let k = 0; k < a; k++) { grid.splice(r, 1); grid.push(Array(cols).fill(' ')); } }
        clamp();
      } else if (next === ']') {
        let j = i + 2;
        while (j < chars.length && chars[j] !== '\x07' && !(chars[j] === '\x1b' && chars[j + 1] === '\\')) j++;
        i = chars[j] === '\x07' ? j : j + 1;
      } else if (next === '7') { saved = [r, c]; i++; } else if (next === '8') { [r, c] = saved; i++; }
      else if ('()*+'.includes(next)) i += 2;
      else i++;
    } else if (ch === '\r') c = 0;
    else if (ch === '\n') down();
    else if (ch === '\b') c = Math.max(0, c - 1);
    else if (ch === '\t') c = Math.min(cols - 1, (Math.floor(c / 8) + 1) * 8);
    else if (ch < ' ' || ch === '\x7f') continue;
    else {
      if (c >= cols) { c = 0; down(); }
      grid[r][c++] = ch;
    }
  }
  // The screen is 50 rows high but the text sits at the top and the dialog at the bottom:
  // one blank line stands for any gap, and a rule line is cut to a readable width.
  const lines = [];
  for (const row of grid) {
    const line = row.join('').replace(/\s+$/, '').replace(/[─━╌┄┈]{30,}/g, '─'.repeat(40));
    if (line || lines.at(-1)) lines.push(line);
  }
  while (lines.length && !lines.at(-1)) lines.pop();
  return lines.join('\n');
}
