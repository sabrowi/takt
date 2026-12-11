import { Module } from '@nestjs/common';
import { CoreModule } from './core.module';
import { SchedulerService } from './queue/scheduler.service';
import { RunnerService } from './runner/runner.service';
import { QuotaCollectors } from './quota/collectors.service';

@Module({ imports: [CoreModule], providers: [SchedulerService, RunnerService, QuotaCollectors] })
export class WorkerModule {}
