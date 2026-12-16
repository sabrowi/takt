import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { CoreModule } from './core.module';
import { AuthGuard } from './auth/auth.guard';
import { AuthController } from './auth/auth.controller';
import { TasksController } from './tasks/tasks.controller';
import { ProjectsController } from './projects/projects.controller';
import { CredentialsController } from './credentials/credentials.controller';
import { ArtifactsController } from './artifacts/artifacts.controller';
import { QuotaController } from './quota/quota.controller';
import { AgentsController } from './agents/agents.controller';
import { CliToolsService } from './agents/cli-tools.service';
import { RegistryController } from './registry/registry.controller';
import { DataSourcesController } from './datasources/datasources.controller';
import { WebhookController } from './gitlab/webhook.controller';
import { InternalSessionController } from './mcp/internal.controller';
import { MissionController } from './workers/mission.controller';
import { RealtimeGateway } from './events/realtime.gateway';
import { HealthController } from './health.controller';

@Module({
  imports: [CoreModule],
  controllers: [
    HealthController,
    AuthController,
    TasksController,
    ProjectsController,
    CredentialsController,
    ArtifactsController,
    QuotaController,
    AgentsController,
    RegistryController,
    DataSourcesController,
    WebhookController,
    InternalSessionController,
    MissionController,
  ],
  providers: [RealtimeGateway, CliToolsService, { provide: APP_GUARD, useClass: AuthGuard }],
})
export class ApiModule {}
