/**
 * Shared asset-download streaming for viewer (kv_) and human
 * (cookie) controllers: identical headers/backpressure handling,
 * authorization stays in the respective services.
 */
import type { Response } from 'express';
import type { Readable } from 'node:stream';
import type { Asset } from '../database/entities/asset.entity';

export async function streamAssetDownload(
  response: Response,
  asset: Asset,
  stream: Readable,
): Promise<void> {
  response.setHeader(
    'Content-Type', asset.detectedMimeType ?? asset.declaredMimeType);
  response.setHeader('Content-Length', String(asset.sizeBytes));
  response.setHeader(
    'Content-Disposition',
    `attachment; filename*=UTF-8''${encodeURIComponent(asset.filename)}`);
  try {
    for await (const chunk of stream) {
      if (response.destroyed || response.writableEnded) {
        stream.destroy();
        return;
      }
      if (!response.write(chunk)) {
        await new Promise<void>((resolve, reject) => {
          response.once('drain', resolve);
          response.once('error', reject);
          response.once('close', resolve);
        });
        if (response.destroyed || response.writableEnded) {
          stream.destroy();
          return;
        }
      }
    }
    response.end();
  } catch (error) {
    stream.destroy();
    if (!response.headersSent) throw error;
    response.destroy();
  }
}
