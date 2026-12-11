import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { Client } from 'pg';

type Handler = (payload: string) => void;

/** Thin LISTEN/NOTIFY client with automatic reconnect, shared by API (events) and worker (jobs). */
@Injectable()
export class PgListener implements OnModuleDestroy {
  private log = new Logger('PgListener');
  private client: Client | null = null;
  private handlers = new Map<string, Handler[]>();
  private stopped = false;

  on(channel: string, handler: Handler) {
    const list = this.handlers.get(channel) ?? [];
    list.push(handler);
    this.handlers.set(channel, list);
    if (this.client) this.client.query(`LISTEN ${channel}`).catch(() => undefined);
    else void this.connect();
  }

  private async connect() {
    if (this.stopped || this.client) return;
    const client = new Client({ connectionString: process.env.DATABASE_URL?.replace(/\?schema=.*$/, '') });
    this.client = client;
    client.on('notification', (msg) => {
      for (const h of this.handlers.get(msg.channel) ?? []) {
        try {
          h(msg.payload ?? '');
        } catch (e) {
          this.log.error(e);
        }
      }
    });
    client.on('error', (err) => {
      this.log.warn(`listener error: ${err.message}`);
      this.reconnect();
    });
    client.on('end', () => this.reconnect());
    try {
      await client.connect();
      for (const ch of this.handlers.keys()) await client.query(`LISTEN ${ch}`);
    } catch (e) {
      this.log.warn(`listener connect failed: ${(e as Error).message}`);
      this.reconnect();
    }
  }

  private reconnect() {
    if (this.stopped) return;
    const old = this.client;
    this.client = null;
    old?.removeAllListeners();
    old?.end().catch(() => undefined);
    setTimeout(() => void this.connect(), 2000).unref();
  }

  async onModuleDestroy() {
    this.stopped = true;
    await this.client?.end().catch(() => undefined);
  }
}
