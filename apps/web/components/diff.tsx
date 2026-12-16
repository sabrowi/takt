'use client';
import { useMemo, useState } from 'react';
import { useApi } from '@/lib/hooks';
import { lineDiff } from '@/lib/line-diff';
import { cx, Loading } from './ui';

interface FileDiff {
  path: string;
  lines: string[];
  add: number;
  del: number;
}

function parse(text: string): FileDiff[] {
  const files: FileDiff[] = [];
  let cur: FileDiff | null = null;
  for (const l of text.split('\n')) {
    if (l.startsWith('diff --git ')) {
      const m = l.match(/ b\/(.+)$/);
      cur = { path: m?.[1] ?? l, lines: [], add: 0, del: 0 };
      files.push(cur);
      continue;
    }
    if (!cur) continue;
    if (l.startsWith('index ') || l.startsWith('--- ') || l.startsWith('+++ ') || l.startsWith('new file mode') || l.startsWith('deleted file mode') || l.startsWith('similarity index')) continue;
    if (l.startsWith('+')) cur.add++;
    else if (l.startsWith('-')) cur.del++;
    cur.lines.push(l);
  }
  return files;
}

export function DiffView({ versionId }: { versionId: string }) {
  const { data, loading, error } = useApi<{ text: string }>(`/artifacts/${versionId}/text`);
  const files = useMemo(() => parse(data?.text ?? ''), [data]);
  const [closed, setClosed] = useState<Record<string, boolean>>({});
  if (loading) return <Loading what="diff" />;
  if (error) return <p className="text-[13px] text-bad">{error}</p>;
  if (!files.length) return <p className="text-[13px] text-muted">Diff kosong.</p>;
  return (
    <div className="space-y-2">
      {files.map((f) => (
        <div key={f.path} className="overflow-hidden rounded-md border border-line">
          <button className="flex w-full items-center justify-between bg-panel-2 px-3 py-1.5 text-left font-mono text-[12px]" onClick={() => setClosed((c) => ({ ...c, [f.path]: !c[f.path] }))} aria-expanded={!closed[f.path]}>
            <span className="truncate">{f.path}</span>
            <span className="shrink-0">
              <span className="text-ok">+{f.add}</span> <span className="text-bad">-{f.del}</span>
            </span>
          </button>
          {!closed[f.path] && (
            <pre className="max-h-[480px] overflow-auto bg-code text-[12px] leading-5 scroll-thin">
              {f.lines.map((l, i) => (
                <div key={i} className={cx('px-3 whitespace-pre', l.startsWith('+') && 'bg-ok/10 text-ok', l.startsWith('-') && 'bg-bad/10 text-bad', l.startsWith('@@') && 'text-info')}>
                  {l || ' '}
                </div>
              ))}
            </pre>
          )}
        </div>
      ))}
    </div>
  );
}

/** Line diff of two texts held in memory (e.g. a context document and the AI's proposal for it). */
export function TextDiff({ before, after, maxH = 480 }: { before: string; after: string; maxH?: number }) {
  const lines = useMemo(() => lineDiff(before, after), [before, after]);
  const add = lines.filter((l) => l.op === '+').length;
  const del = lines.filter((l) => l.op === '-').length;
  return (
    <div className="overflow-hidden rounded-md border border-line">
      <div className="bg-panel-2 px-3 py-1.5 text-right font-mono text-[12px]">
        <span className="text-ok">+{add}</span> <span className="text-bad">-{del}</span>
      </div>
      <pre className="overflow-auto bg-code text-[12px] leading-5 scroll-thin" style={{ maxHeight: maxH }}>
        {lines.map((l, i) => (
          <div key={i} className={cx('px-3 whitespace-pre-wrap break-words', l.op === '+' && 'bg-ok/10 text-ok', l.op === '-' && 'bg-bad/10 text-bad')}>
            {`${l.op} ${l.text}`}
          </div>
        ))}
      </pre>
    </div>
  );
}

export function TextArtifact({ versionId, maxH = 420 }: { versionId: string; maxH?: number }) {
  const { data, loading, error } = useApi<{ text: string }>(`/artifacts/${versionId}/text`);
  if (loading) return <Loading what="isi" />;
  if (error) return <p className="text-[13px] text-bad">{error}</p>;
  return (
    <pre className="overflow-auto rounded-md border border-line bg-code p-3 text-[12px] leading-5 whitespace-pre-wrap scroll-thin" style={{ maxHeight: maxH }}>
      {data?.text}
    </pre>
  );
}
