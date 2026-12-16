import { Global, Module } from '@nestjs/common';
import { PrismaService } from './prisma.service';
import { EventsService } from './events/events.service';
import { PgListener } from './events/pg-listener';
import { AuditService } from './audit/audit.service';
import { AuthService } from './auth/auth.service';
import { AccessService } from './auth/access.service';
import { JobsService } from './queue/jobs.service';
import { WorkflowService } from './workflow/workflow.service';
import { QuestionsService } from './workflow/questions.service';
import { NotificationsService } from './workflow/notifications.service';
import { OrchestratorService } from './workflow/orchestrator.service';
import { ResponsesService } from './workflow/responses.service';
import { TriageService } from './workflow/triage.service';
import { TasksService } from './tasks/tasks.service';
import { ProjectsService } from './projects/projects.service';
import { ContextRefreshService } from './projects/context-refresh.service';
import { CredentialsService } from './credentials/credentials.service';
import { ArtifactsService } from './artifacts/artifacts.service';
import { QuotaService } from './quota/quota.service';
import { AgentsService } from './agents/agents.service';
import { SkillsService } from './registry/skills.service';
import { McpService } from './registry/mcp.service';
import { ManifestService } from './registry/manifest.service';
import { DataSourcesService } from './datasources/datasources.service';
import { HermesService } from './hermes/hermes.service';
import { WorkspaceService } from './runner/workspace.service';
import { ReportService } from './runner/report.service';
import { MrService } from './gitlab/mr.service';
import { MissionService } from './workers/mission.service';

const providers = [
  PrismaService,
  EventsService,
  PgListener,
  AuditService,
  AuthService,
  AccessService,
  JobsService,
  WorkflowService,
  QuestionsService,
  NotificationsService,
  OrchestratorService,
  ResponsesService,
  TriageService,
  TasksService,
  ProjectsService,
  ContextRefreshService,
  CredentialsService,
  ArtifactsService,
  QuotaService,
  AgentsService,
  SkillsService,
  McpService,
  ManifestService,
  DataSourcesService,
  HermesService,
  WorkspaceService,
  ReportService,
  MrService,
  MissionService,
];

/** Shared domain services used by both the API process and the worker process. */
@Global()
@Module({ providers, exports: providers })
export class CoreModule {}
