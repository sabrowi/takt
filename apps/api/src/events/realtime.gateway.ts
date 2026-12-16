import { Logger, OnModuleInit } from '@nestjs/common';
import { OnGatewayConnection, WebSocketGateway, WebSocketServer, SubscribeMessage, ConnectedSocket, MessageBody } from '@nestjs/websockets';
import type { Server, Socket } from 'socket.io';
import { config } from '../config';
import { AuthService } from '../auth/auth.service';
import { AccessService } from '../auth/access.service';
import { PrismaService } from '../prisma.service';
import { EventsService, toEnvelope } from './events.service';
import { PgListener } from './pg-listener';
import { LEGACY_SESSION_COOKIE, SESSION_COOKIE } from '../auth/auth.guard';
import { MissionService } from '../workers/mission.service';
import type { AuthUser } from '../auth/auth.types';

function parseCookies(header?: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

/**
 * Realtime gateway (PRD §10): snapshot + delta over WebSocket, reconnect with a cursor,
 * dedupe by sequence on the client, and resync when the gap is too large.
 * Clients only join rooms of projects they can access, so unauthorized project events are never sent.
 */
@WebSocketGateway({
  cors: { origin: (origin: string | undefined, cb: (e: Error | null, ok?: boolean) => void) => cb(null, !origin || isAllowedOrigin(origin)), credentials: true },
  path: '/socket.io',
})
export class RealtimeGateway implements OnGatewayConnection, OnModuleInit {
  @WebSocketServer() server: Server;
  private log = new Logger('Realtime');

  constructor(
    private auth: AuthService,
    private access: AccessService,
    private events: EventsService,
    private prisma: PrismaService,
    private listener: PgListener,
    private mission: MissionService,
  ) {}

  onModuleInit() {
    this.listener.on('hw_events', (seq) => void this.broadcast(seq));
  }

  private async broadcast(seq: string) {
    const row = await this.prisma.event.findUnique({ where: { sequence: BigInt(seq) } });
    if (!row || !this.server) return;
    const env = toEnvelope(row);
    if (env.projectId) this.server.to(`project:${env.projectId}`).to('admin').emit('event', env);
    else this.server.to('global').emit('event', env);
  }

  async handleConnection(client: Socket) {
    // subscribe can arrive before this async auth finishes; it awaits this promise instead of failing
    client.data.ready = this.authenticate(client);
    await client.data.ready;
  }

  private async authenticate(client: Socket) {
    try {
      const cookies = parseCookies(client.handshake.headers.cookie);
      const token = (client.handshake.auth?.token as string | undefined) ?? cookies[SESSION_COOKIE] ?? cookies[LEGACY_SESSION_COOKIE];
      if (!token) throw new Error('no token');
      const principal = await this.auth.verify(token);
      if (principal.kind !== 'user') throw new Error('users only');
      client.data.user = principal;
      await this.joinRooms(client, principal);
    } catch {
      client.emit('auth_error', { message: 'Login diperlukan' });
      client.disconnect(true);
    }
  }

  private async joinRooms(client: Socket, user: AuthUser) {
    for (const room of client.rooms) if (room !== client.id) await client.leave(room);
    await client.join('global');
    const ids = await this.access.projectIds(user);
    if (ids === 'all') await client.join('admin');
    else for (const id of ids) await client.join(`project:${id}`);
    return ids;
  }

  /** Client sends its last seen sequence; we replay the gap or ask for a full resync. */
  @SubscribeMessage('subscribe')
  async onSubscribe(@ConnectedSocket() client: Socket, @MessageBody() body: { cursor?: number }) {
    await client.data.ready;
    const user = client.data.user as AuthUser | undefined;
    if (!user) return { ok: false };
    const ids = await this.joinRooms(client, user);
    const latest = await this.events.latestSequence();
    const snapshot = await this.mission.snapshot(ids);
    const cursor = Number(body?.cursor ?? 0);
    if (!cursor || cursor <= 0) return { ok: true, latest, snapshot, events: [], resync: false };
    const { events, hasMore } = await this.events.since(cursor, ids, 500);
    return { ok: true, latest, snapshot, events, resync: hasMore };
  }
}

export function isAllowedOrigin(origin: string): boolean {
  if (origin === config.webOrigin || config.extraOrigins.includes(origin)) return true;
  try {
    const u = new URL(origin);
    // Same host on the web port is the dashboard; the preview origin (different port) is never allowed.
    return u.port === new URL(config.webOrigin).port && u.port !== String(config.previewPort);
  } catch {
    return false;
  }
}
