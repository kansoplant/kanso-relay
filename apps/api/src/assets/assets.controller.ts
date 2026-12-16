import {
  Body, Controller, Get, Param, Post, Put, Req, Res, UnprocessableEntityException,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { CreateAssetUploadInput } from '@kanso-relay/shared';
import { BearerAuthGuard } from '../auth/bearer-auth.guard';
import { CurrentAgent } from '../auth/current-agent.decorator';
import { RejectViewerGuard } from '../auth/viewer.guard';
import type { AuthenticatedAgent } from '../auth/authenticated-agent';
import { assertUuid } from '../common/validation';
import { AssetsService } from './assets.service';

@Controller('assets')
@UseGuards(BearerAuthGuard, RejectViewerGuard)
export class AssetsController {
  constructor(private readonly assets: AssetsService) {}

  @Post('uploads')
  createUpload(@CurrentAgent() agent: AuthenticatedAgent, @Body() dto: CreateAssetUploadInput) {
    return this.assets.createUpload(agent.agentId, dto);
  }

  @Put(':id/chunks/:index')
  putChunk(
    @CurrentAgent() agent: AuthenticatedAgent,
    @Param('id') id: string,
    @Param('index') index: string,
    @Req() req: Request,
  ) {
    if (!/^(0|[1-9]\d*)$/.test(index)) {
      throw new UnprocessableEntityException('chunk index is out of range');
    }
    const rawLength = req.headers['content-length'];
    const contentLength = rawLength === undefined ? undefined : Number(rawLength);
    return this.assets.putChunkStream(
      agent.agentId,
      assertUuid(id, 'id'),
      Number(index),
      req,
      contentLength,
    );
  }

  @Post(':id/complete')
  complete(@CurrentAgent() agent: AuthenticatedAgent, @Param('id') id: string) {
    return this.assets.complete(agent.agentId, assertUuid(id, 'id'));
  }

  @Get(':id')
  metadata(@CurrentAgent() agent: AuthenticatedAgent, @Param('id') id: string) {
    return this.assets.getMetadata(agent.agentId, assertUuid(id, 'id'));
  }

  @Get(':id/download')
  async download(
    @CurrentAgent() agent: AuthenticatedAgent,
    @Param('id') id: string,
    @Res() res: Response,
  ): Promise<void> {
    const { asset, stream } = await this.assets.downloadStream(
      agent.agentId,
      assertUuid(id, 'id'),
    );
    res.setHeader('Content-Type', asset.detectedMimeType ?? asset.declaredMimeType);
    res.setHeader('Content-Length', String(asset.sizeBytes));
    res.setHeader(
      'Content-Disposition',
      `attachment; filename*=UTF-8''${encodeURIComponent(asset.filename)}`,
    );
    let wrote = false;
    try {
      for await (const chunk of stream) {
        wrote = true;
        if (!res.write(chunk)) {
          await new Promise<void>((resolve, reject) => {
            res.once('drain', resolve);
            res.once('error', reject);
            res.once('close', resolve);
          });
          if (res.destroyed || res.writableEnded) {
            stream.destroy();
            return;
          }
        }
      }
      res.end();
    } catch (error) {
      stream.destroy();
      if (!wrote && !res.headersSent) throw error;
      res.destroy(error instanceof Error ? error : undefined);
    }
  }
}
