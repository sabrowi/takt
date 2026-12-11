import { BadRequestException, Controller, Get, Param, Post, Query, Res, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import * as fs from 'fs';
import { ArtifactsService } from './artifacts.service';
import { PrismaService } from '../prisma.service';
import { AccessService } from '../auth/access.service';
import { CurrentUser } from '../auth/decorators';
import type { AuthUser } from '../auth/auth.types';
import { config } from '../config';

@Controller()
export class ArtifactsController {
  constructor(private artifacts: ArtifactsService, private prisma: PrismaService, private access: AccessService) {}

  private async authorize(user: AuthUser, versionId: string) {
    const v = await this.prisma.artifactVersion.findUnique({ where: { id: versionId }, include: { artifact: true } });
    if (!v) throw new BadRequestException('Artifact tidak ditemukan.');
    await this.access.requireProject(user, v.artifact.projectId, 'viewer');
    return v;
  }

  /** Authorized download (non-HTML content is always sent as attachment to avoid same-origin rendering). */
  @Get('artifacts/:versionId/download')
  async download(@CurrentUser() user: AuthUser, @Param('versionId') id: string, @Query('file') file: string | undefined, @Res() res: Response) {
    const v = await this.authorize(user, id);
    const { abs, mime } = await this.artifacts.filePath(id, file);
    const inline = /^(text\/plain|text\/markdown|text\/csv|application\/json|text\/x-diff|image\/(png|jpeg|webp))/.test(mime);
    res.setHeader('Content-Type', mime.startsWith('text/html') || mime.includes('svg') ? 'text/plain; charset=utf-8' : mime);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox");
    res.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="${(file ?? v.entryFile ?? v.artifact.name).replace(/[^\w.-]/g, '_')}"`);
    fs.createReadStream(abs).pipe(res);
  }

  @Get('artifacts/:versionId/text')
  async text(@CurrentUser() user: AuthUser, @Param('versionId') id: string) {
    await this.authorize(user, id);
    return { text: await this.artifacts.readText(id, 1_500_000) };
  }

  @Get('artifacts/:versionId/preview-url')
  async previewUrl(@CurrentUser() user: AuthUser, @Param('versionId') id: string, @Query('host') host?: string) {
    const v = await this.authorize(user, id);
    const token = this.artifacts.signPreview(id, 1800);
    const h = (host ?? 'localhost').replace(/:\d+$/, '').replace(/[^a-zA-Z0-9.-]/g, '');
    return { url: `http://${h}:${config.previewPort}/p/${token}/${v.entryFile ?? ''}`, expiresInSec: 1800 };
  }

  @Post('tasks/:id/artifacts')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 25 * 1024 * 1024 } }))
  async upload(@CurrentUser() user: AuthUser, @Param('id') taskId: string, @UploadedFile() file: Express.Multer.File) {
    const task = await this.access.requireTask(user, taskId, 'member');
    if (!file) throw new BadRequestException('File wajib.');
    const kind = /\.(png|jpe?g|webp|svg)$/i.test(file.originalname) ? 'image' : /\.csv$/i.test(file.originalname) ? 'csv' : /\.md$/i.test(file.originalname) ? 'markdown' : 'attachment';
    const { version } = await this.artifacts.storeContent({ projectId: task.projectId, taskId, stage: task.column, name: file.originalname.replace(/[^\w.-]/g, '_'), kind, content: file.buffer, createdByType: 'user', createdById: user.id });
    return version;
  }
}
