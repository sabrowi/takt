export interface DiffLine {
  op: '+' | '-' | ' ';
  text: string;
}

const lines = (s: string) => s.replace(/\n$/, '').split('\n');

/**
 * Line diff of two texts (longest common subsequence). Past `maxCells` comparisons it gives up on alignment and
 * shows the old text removed and the new one added, so a huge document cannot freeze the page.
 */
export function lineDiff(before: string, after: string, maxCells = 4_000_000): DiffLine[] {
  const b = after.trim() ? lines(after) : [];
  if (!before.trim()) return b.map((text) => ({ op: '+', text }));
  const a = lines(before);
  const n = a.length;
  const m = b.length;
  if (n * m > maxCells) return [...a.map((text) => ({ op: '-' as const, text })), ...b.map((text) => ({ op: '+' as const, text }))];
  // lcs[i][j]: length of the longest common subsequence of a[i..] and b[j..]
  const lcs = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ op: ' ', text: a[i] });
      i++;
      j++;
    } else if (lcs[i + 1][j] >= lcs[i][j + 1]) out.push({ op: '-', text: a[i++] });
    else out.push({ op: '+', text: b[j++] });
  }
  while (i < n) out.push({ op: '-', text: a[i++] });
  while (j < m) out.push({ op: '+', text: b[j++] });
  return out;
}
