'use client';
import { useEffect, useRef } from 'react';

export type OfficeState = 'working' | 'question' | 'paused' | 'idle' | 'offline';
export interface OfficeAgent {
  id: string;
  name: string;
  state: OfficeState;
  activity: string; // reading | typing | terminal | thinking | handover | done | rest | unknown
  taskKey?: string | null;
  quota?: string | null;
}

const W = 1120;
const H = 640;
const ACT_COLOR: Record<string, number> = { typing: 0xe3a33a, terminal: 0x7fb3dc, reading: 0x4cc27c, thinking: 0x9097a1, handover: 0xe0b34c, done: 0x4cc27c, unknown: 0x6b7280, rest: 0x3a4048 };
const ACT_LABEL: Record<string, string> = { typing: 'mengetik', terminal: 'menjalankan perintah', reading: 'membaca kode', thinking: 'berpikir', handover: 'handover', done: 'selesai', rest: 'istirahat', unknown: 'aktif', question: 'menunggu jawaban' };

/** "Claude Code" → "CCo", "Codex CLI" → "CCL", "Simulator A2 (same pool)" → "SA2": short and distinct enough for an avatar. */
function shortName(name: string) {
  const w = name.replace(/\(.*?\)/g, '').trim().split(/\s+/);
  return (w[0][0] + (w[1] ? w[1].slice(0, 2) : w[0].slice(1, 3))).slice(0, 3);
}

function cssColor(name: string, fallback: number) {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return v.startsWith('#') ? parseInt(v.slice(1), 16) : fallback;
}

/**
 * Virtual Office: each agent has a desk. Working agents sit at their desk with the monitor colored by the
 * current activity; agents waiting for a human move to the Need Response table; quota-paused agents stand
 * at the quota board; idle agents rest in the lounge. Purely a view of real snapshot + event data.
 */
export function OfficeCanvas({ agents, onSelect, reducedMotion }: { agents: OfficeAgent[]; onSelect: (id: string) => void; reducedMotion: boolean }) {
  const host = useRef<HTMLDivElement>(null);
  const gameRef = useRef<any>(null);
  const stateRef = useRef<OfficeAgent[]>(agents);
  const selectRef = useRef(onSelect);
  selectRef.current = onSelect;
  stateRef.current = agents;

  useEffect(() => {
    let destroyed = false;
    (async () => {
      const Phaser = await import('phaser');
      if (destroyed || !host.current) return;
      const panel = cssColor('--panel', 0x181b1f);
      const panel2 = cssColor('--panel-2', 0x1f2328);
      const line = cssColor('--line', 0x2c3138);
      const text = getComputedStyle(document.documentElement).getPropertyValue('--text').trim() || '#e4e6ea';
      const muted = getComputedStyle(document.documentElement).getPropertyValue('--muted').trim() || '#9097a1';

      class Office extends Phaser.Scene {
        avatars = new Map<string, any>();
        deskPos = new Map<string, { x: number; y: number; monitor: any }>();
        lastSig = '';
        constructor() {
          super('office');
        }
        create() {
          const g = this.add.graphics();
          // floor and zones
          g.fillStyle(panel, 1).fillRect(0, 0, W, H);
          const zone = (x: number, y: number, w: number, h: number, label: string) => {
            g.fillStyle(panel2, 1).fillRoundedRect(x, y, w, h, 8);
            g.lineStyle(1, line, 1).strokeRoundedRect(x, y, w, h, 8);
            this.add.text(x + 12, y + 8, label, { fontFamily: 'system-ui, sans-serif', fontSize: '13px', color: muted });
          };
          zone(20, 20, 720, 600, 'Ruang kerja');
          zone(760, 20, 340, 190, 'Meja Need Response');
          zone(760, 225, 340, 150, 'Papan quota');
          zone(760, 390, 340, 230, 'Lounge');
          // need-response table
          g.fillStyle(line, 1).fillRoundedRect(850, 95, 160, 70, 10);
          // quota board
          g.fillStyle(line, 1).fillRect(790, 260, 280, 18);
          // lounge sofa
          g.fillStyle(line, 1).fillRoundedRect(800, 560, 260, 34, 10);
          this.input.on('gameobjectdown', (_p: any, obj: any) => obj.getData('agentId') && selectRef.current(obj.getData('agentId')));
        }
        layoutDesks(list: OfficeAgent[]) {
          const cols = 3;
          list.forEach((a, i) => {
            if (this.deskPos.has(a.id)) return;
            const cx = 60 + (i % cols) * 230;
            const cy = 70 + Math.floor(i / cols) * 140;
            const g = this.add.graphics();
            g.fillStyle(line, 1).fillRoundedRect(cx, cy + 40, 190, 50, 6); // desk
            const monitor = this.add.rectangle(cx + 95, cy + 30, 70, 30, ACT_COLOR.rest).setStrokeStyle(2, line);
            // name sits on the desk's left edge so the avatar's activity label below never overlaps it
            this.add.text(cx + 6, cy + 45, a.name.replace(/\(.*?\)/g, '').trim().slice(0, 16), { fontFamily: 'system-ui, sans-serif', fontSize: '11px', color: muted });
            this.deskPos.set(a.id, { x: cx + 95, y: cy + 70, monitor });
          });
        }
        targetFor(a: OfficeAgent, idx: number) {
          if (a.state === 'working') return this.deskPos.get(a.id)!;
          if (a.state === 'question') return { x: 830 + (idx % 5) * 50, y: 185 };
          if (a.state === 'paused') return { x: 800 + (idx % 6) * 48, y: 320 };
          return { x: 815 + (idx % 6) * 45, y: 450 + Math.floor(idx / 6) * 50 };
        }
        update() {
          const list = stateRef.current;
          const sig = JSON.stringify(list);
          if (sig === this.lastSig) return;
          this.lastSig = sig;
          this.layoutDesks(list);
          const counters: Record<string, number> = {};
          for (const a of list) {
            const desk = this.deskPos.get(a.id)!;
            desk.monitor.setFillStyle(a.state === 'working' ? ACT_COLOR[a.activity] ?? ACT_COLOR.unknown : ACT_COLOR.rest);
            const n = (counters[a.state] = (counters[a.state] ?? -1) + 1);
            const t = this.targetFor(a, n);
            let av = this.avatars.get(a.id);
            if (!av) {
              const body = this.add.circle(0, 0, 15, a.state === 'offline' ? 0x555555 : 0x3d6e8f).setStrokeStyle(2, 0xffffff, 0.6);
              const initials = this.add.text(0, 0, shortName(a.name), { fontFamily: 'system-ui, sans-serif', fontSize: '10px', color: '#ffffff' }).setOrigin(0.5);
              const label = this.add.text(0, 22, '', { fontFamily: 'system-ui, sans-serif', fontSize: '11px', color: text, align: 'center' }).setOrigin(0.5, 0);
              av = this.add.container(t.x, t.y, [body, initials, label]);
              av.setSize(34, 34).setInteractive({ useHandCursor: true });
              av.setData('agentId', a.id);
              this.avatars.set(a.id, av);
            }
            const label = av.list[2];
            label.setText(a.state === 'working' ? `${a.taskKey ?? ''}\n${ACT_LABEL[a.activity] ?? a.activity}` : a.state === 'question' ? `${a.taskKey ?? ''}\n${ACT_LABEL.question}` : a.state === 'paused' ? `quota: ${a.quota ?? 'habis'}` : '');
            av.list[0].setFillStyle(a.state === 'offline' ? 0x555555 : a.state === 'question' ? 0x946200 : a.state === 'paused' ? 0x8a3b33 : 0x3d6e8f);
            if (reducedMotion) av.setPosition(t.x, t.y);
            else this.tweens.add({ targets: av, x: t.x, y: t.y, duration: 900, ease: 'Sine.easeInOut' });
          }
        }
      }

      gameRef.current = new Phaser.Game({
        type: Phaser.AUTO,
        parent: host.current,
        width: W,
        height: H,
        backgroundColor: panel,
        scale: { mode: Phaser.Scale.FIT, autoCenter: Phaser.Scale.CENTER_HORIZONTALLY },
        scene: Office,
        banner: false,
        fps: { target: 30 },
      } as any);
    })();
    return () => {
      destroyed = true;
      gameRef.current?.destroy(true);
      gameRef.current = null;
    };
  }, [reducedMotion]);

  return <div ref={host} className="w-full overflow-hidden rounded-md border border-line" style={{ aspectRatio: `${W} / ${H}` }} />;
}
