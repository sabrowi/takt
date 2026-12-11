import { Controller, Get } from '@nestjs/common';
import { Public } from './auth/decorators';
import { PrismaService } from './prisma.service';

@Controller('health')
export class HealthController {
  constructor(private prisma: PrismaService) {}

  @Public()
  @Get()
  async health() {
    await this.prisma.$queryRaw`SELECT 1`;
    const workers = await this.prisma.worker.count({ where: { status: 'online', lastHeartbeatAt: { gt: new Date(Date.now() - 60_000) } } });
    return { ok: true, db: 'up', workersOnline: workers, at: new Date().toISOString() };
  }
}
