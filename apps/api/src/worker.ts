import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { WorkerModule } from './worker.module';
import { SchedulerService } from './queue/scheduler.service';
import { QuotaCollectors } from './quota/collectors.service';
import { CredentialsService } from './credentials/credentials.service';
import { AgentsService } from './agents/agents.service';

/** Worker process: runs on the host where agent CLIs and their logins live. */
async function bootstrap() {
  const app = await NestFactory.createApplicationContext(WorkerModule);
  app.enableShutdownHooks();
  await app.get(CredentialsService).primeRedactor();
  await app.get(AgentsService).discoverAll().catch((e) => new Logger('Worker').warn(`discovery: ${(e as Error).message}`));
  app.get(QuotaCollectors).start();
  await app.get(SchedulerService).start();
}

bootstrap().catch((e) => {
  console.error(e);
  process.exit(1);
});
