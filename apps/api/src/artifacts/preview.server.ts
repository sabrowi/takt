import express from 'express';
import * as fs from 'fs';
import { Logger } from '@nestjs/common';
import { ArtifactsService } from './artifacts.service';
import { config } from '../config';

/**
 * Isolated preview origin (PRD §7 preview safety): a separate port/process-level server that only
 * serves artifact files for valid signed tokens. It never reads cookies, exposes no API, and sets a
 * CSP that blocks network egress (connect-src 'none'). The dashboard embeds it in a sandboxed iframe
 * without allow-same-origin.
 */
export function startPreviewServer(artifacts: ArtifactsService) {
  const log = new Logger('Preview');
  const app = express();
  app.disable('x-powered-by');
  app.get(['/p/:token', '/p/:token/{*path}'], async (req, res) => {
    try {
      const versionId = artifacts.verifyPreview(String(req.params.token));
      if (!versionId) return res.status(403).type('text/plain').send('Preview token tidak valid atau kedaluwarsa.');
      const raw = (req.params as unknown as { path?: string[] | string }).path;
      const rel = Array.isArray(raw) ? raw.join('/') : (raw ?? '');
      const { abs, mime } = await artifacts.filePath(versionId, rel);
      if (!fs.existsSync(abs) || fs.statSync(abs).isDirectory()) return res.status(404).send('Not found');
      res.setHeader('Content-Type', mime);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('Cache-Control', 'private, max-age=60');
      res.setHeader(
        'Content-Security-Policy',
        [
          "default-src 'none'",
          "script-src 'self' 'unsafe-inline'",
          "style-src 'self' 'unsafe-inline'",
          "img-src 'self' data: blob:",
          "font-src 'self' data:",
          "connect-src 'none'",
          "form-action 'none'",
          "base-uri 'none'",
          `frame-ancestors http://*:${new URL(config.webOrigin).port || 80} https://*:${new URL(config.webOrigin).port || 443}`,
        ].join('; '),
      );
      fs.createReadStream(abs).pipe(res);
    } catch (e) {
      res.status(404).type('text/plain').send('Not found');
    }
  });
  app.use((_req, res) => res.status(404).type('text/plain').send('Not found'));
  app.listen(config.previewPort, '0.0.0.0', () => log.log(`preview origin on :${config.previewPort}`));
}
