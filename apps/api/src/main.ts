import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import cookieParser from 'cookie-parser';
import { config } from './config';
import { ApiModule } from './api.module';
import { isAllowedOrigin } from './events/realtime.gateway';
import { CredentialsService } from './credentials/credentials.service';
import { ArtifactsService } from './artifacts/artifacts.service';
import { startPreviewServer } from './artifacts/preview.server';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(ApiModule, { bufferLogs: false, rawBody: true }); // raw body: GitHub webhook HMAC
  app.disable('x-powered-by');
  app.set('trust proxy', 'loopback');
  app.useBodyParser('json', { limit: '5mb' });
  app.use(cookieParser());
  app.enableCors({ origin: (o: string | undefined, cb: (e: Error | null, ok?: boolean) => void) => cb(null, !o || isAllowedOrigin(o)), credentials: true });
  app.setGlobalPrefix('api', { exclude: [] });
  app.enableShutdownHooks();
  await app.get(CredentialsService).primeRedactor();
  startPreviewServer(app.get(ArtifactsService));
  await app.listen(config.apiPort, '0.0.0.0');
  new Logger('API').log(`Takt API on :${config.apiPort} (preview origin :${config.previewPort})`);
}

bootstrap().catch((e) => {
  console.error(e);
  process.exit(1);
});
