'use client';
import { useMemo, useState } from 'react';
import { eventToActivity } from '@takt/shared';
import { useEvents, useRealtime } from '@/lib/realtime';
import { ActivityStream, eventActor, useActivityLog, useRunIndex } from '@/lib/activity';
import { agentColor } from '@/lib/palette';
import { AgentMark, Badge, KV, LinkButton, ListRow, Loading, PageHeader, Panel, RowText, cx } from '@/components/ui';
import { QuotaBadge, roleLabel, QUOTA_BLOCKED } from '@/components/status';

type State = 'working' | 'question' | 'blocked' | 'idle' | 'offline';

/** Screen color per live activity; the legend below lists the same pairs. */
const SCREEN: Record<string, { color: string; label: string }> = {
  typing: { color: 'var(--warn)', label: 'Mengubah file' },
  terminal: { color: 'var(--info)', label: 'Menjalankan perintah' },
  reading: { color: 'var(--ok)', label: 'Membaca kode' },
  thinking: { color: 'var(--accent)', label: 'Berpikir' },
};
const ROOM_BY_ROLE: Record<string, string> = { planner: 'Planning Room', designer: 'Design Studio', developer: 'Development', reviewer: 'Review Room', researcher: 'Research Lab', data_analyst: 'Data Lab' };
const STATE_TAG: Record<State, { label: string; color: string }> = {
  working: { label: 'Bekerja', color: 'var(--ok)' },
  question: { label: 'Menunggu jawaban', color: 'var(--warn)' },
  blocked: { label: 'Quota habis', color: 'var(--bad)' },
  idle: { label: 'Idle', color: 'var(--muted)' },
  offline: { label: 'Offline', color: 'var(--muted)' },
};

interface Room {
  id: string;
  name: string;
  room: string;
  state: State;
  line: string;
  screen?: string;
  run?: any;
  agent?: any;
}

export default function OfficePage() {
  const { snapshot, connected } = useRealtime();
  const [activity, setActivity] = useState<Record<string, string>>({});
  const [selected, setSelected] = useState('takt');
  const events = useActivityLog(120);
  const { agents: runAgent } = useRunIndex();

  useEvents((e) => {
    const agentId = e.payload?.agentId as string | undefined;
    const a = eventToActivity(e.type);
    if (agentId && a) setActivity((m) => ({ ...m, [agentId]: a }));
  });

  const rooms: Room[] = useMemo(() => {
    if (!snapshot) return [];
    const runs = snapshot.activeRuns ?? [];
    const orchestrating = ['thinking', 'reading', 'typing', 'terminal'].includes(activity.takt ?? activity.hermes ?? '');
    const triageInfo = snapshot.orchestrator?.active ? `Triage: ${snapshot.orchestrator.active.agentName}` : 'Triage: Heuristik Takt';
    const taktRoom: Room = {
      id: 'takt',
      name: 'Takt',
      room: 'Command Center',
      state: runs.length || orchestrating ? 'working' : 'idle',
      line: runs.length
        ? `Mengatur ${runs.length} sesi · ${snapshot.needResponse} menunggu respons`
        : orchestrating
          ? 'Triage dan dispatch berjalan'
          : snapshot.needResponse
            ? `${snapshot.needResponse} keputusan menunggu Anda`
            : `Standby · ${triageInfo}`,
      screen: runs.length || orchestrating ? 'var(--accent)' : undefined,
    };
    const agents = (snapshot.agents ?? [])
      .filter((a: any) => a.enabled && a.runtime !== 'hermes')
      .map((a: any): Room => {
        const run = runs.find((r: any) => r.agentId === a.id);
        const act = activity[a.id];
        const state: State = a.health === 'offline' ? 'offline' : run ? (act === 'question' ? 'question' : 'working') : QUOTA_BLOCKED.includes(a.quotaStatus) ? 'blocked' : 'idle';
        const screen = state === 'working' ? SCREEN[act ?? '']?.color ?? SCREEN.thinking.color : state === 'question' ? 'var(--warn)' : undefined;
        const room = state === 'blocked' ? 'Rest Area' : state === 'offline' ? 'Offline' : run ? ROOM_BY_ROLE[run.role] ?? 'Development' : 'Lounge';
        const line =
          state === 'working'
            ? `${run.taskKey} · ${run.phase ?? SCREEN[act ?? '']?.label ?? roleLabel(run.role)}`
            : state === 'question'
              ? `${run.taskKey} · menunggu jawaban Anda`
              : state === 'blocked'
                ? a.quotaLabel ?? 'Quota habis'
                : state === 'offline'
                  ? 'Runtime tidak terdeteksi'
                  : 'Tidak ada sesi';
        return { id: a.id, name: a.name, room, state, line, screen, run, agent: a };
      });
    return [taktRoom, ...agents];
  }, [snapshot, activity]);

  if (!snapshot) return <Loading what="snapshot" />;
  const sel = rooms.find((r) => r.id === selected) ?? rooms[0];
  const selEvents = events.filter((e) => {
    const actor = eventActor(e, runAgent);
    return sel.id === 'takt' ? actor === 'takt' || actor === 'hermes' : actor === sel.id;
  });

  return (
    <div>
      <PageHeader title="Virtual Office" subtitle="Representasi visual aktivitas agent dari data live. Pilih ruangan untuk memeriksa agent." actions={<LinkButton href="/mission" icon="pulse">Mission Control</LinkButton>} />
      <div className="grid gap-3.5 xl:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)]">
        <Panel title="Lantai engineering" actions={<Badge color={connected ? 'var(--ok)' : 'var(--bad)'}>{connected ? 'Live' : 'Terputus'}</Badge>}>
          <div className="office-floor grid grid-cols-2 gap-4 lg:grid-cols-3">
            {rooms.map((r) => (
              <button
                key={r.id}
                type="button"
                aria-pressed={r.id === sel.id}
                aria-label={`${r.name}, ${r.room}: ${STATE_TAG[r.state].label}. ${r.line}`}
                onClick={() => setSelected(r.id)}
                className={cx('office-room', (r.state === 'blocked' || r.state === 'offline') && 'away', r.state === 'offline' && 'offline')}
                style={{ '--c': agentColor(r.id), ...(r.screen ? { '--screen': r.screen } : {}) } as React.CSSProperties}
              >
                <span className="office-room-label">{r.room}</span>
                <span className="office-desk block">
                  <span className={cx('office-monitor block', r.state === 'working' && r.screen && 'on')} />
                  <span className="office-person block" />
                </span>
                <b className="mt-[23px] block truncate text-xs">{r.name}</b>
                <span className="block truncate text-[10px] text-muted">{r.line}</span>
              </button>
            ))}
          </div>
          <ul className="mt-3 flex flex-wrap gap-x-4 gap-y-1.5 text-[11px] text-muted" aria-label="Legenda warna monitor">
            {Object.values(SCREEN).map((s) => (
              <li key={s.label} className="flex items-center gap-1.5">
                <span className="inline-block h-1.5 w-4 rounded-sm" style={{ background: s.color }} />
                {s.label}
              </li>
            ))}
            <li className="flex items-center gap-1.5">
              <span className="inline-block h-1.5 w-4 rounded-sm bg-[#626a76]" />
              Tidak ada sesi
            </li>
            <li>Kursi kosong = quota habis / offline</li>
          </ul>
        </Panel>

        <div className="grid content-start gap-3.5">
          <Panel title="Inspektur agent">
            <ListRow>
              <AgentMark id={sel.id} name={sel.name} />
              <RowText title={sel.name} sub={sel.room} />
              <Badge color={STATE_TAG[sel.state].color}>{STATE_TAG[sel.state].label}</Badge>
            </ListRow>
            <p className="mt-2 text-xs text-muted">{sel.line}</p>
            {sel.run && (
              <ListRow>
                <RowText title={sel.run.title} sub={`${sel.run.taskKey} · ${roleLabel(sel.run.role)}`} />
                <LinkButton href={`/tasks/${sel.run.taskId}`} icon="chev">
                  Periksa
                </LinkButton>
              </ListRow>
            )}
            {sel.agent && (
              <div className="mt-3">
                <KV
                  items={[
                    ['Runtime', sel.agent.runtime],
                    ['Slot', `${sel.agent.activeRuns}/${sel.agent.maxConcurrency}`],
                    ['Quota', <QuotaBadge key="q" status={sel.agent.quotaStatus} title={sel.agent.quotaReason ?? undefined} />],
                  ]}
                />
              </div>
            )}
          </Panel>
          <Panel title={sel.id === 'takt' ? 'Event terbaru' : `Event terbaru · ${sel.name}`}>
            <ActivityStream events={selEvents.slice(0, 30)} empty={sel.id === 'takt' ? 'Belum ada event orkestrasi.' : 'Belum ada event dari agent ini sejak halaman dibuka.'} />
          </Panel>
        </div>
      </div>
    </div>
  );
}
