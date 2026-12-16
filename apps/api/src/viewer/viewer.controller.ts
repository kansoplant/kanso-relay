import { Controller, Get, Param, Query, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { BearerAuthGuard } from '../auth/bearer-auth.guard';
import { CurrentAgent } from '../auth/current-agent.decorator';
import type { AuthenticatedAgent } from '../auth/authenticated-agent';
import { ViewerGuard } from '../auth/viewer.guard';
import { assertUuid } from '../common/validation';
import { ValidationError } from '../common/errors';
import { ViewerService } from './viewer.service';

@Controller('viewer')
@UseGuards(BearerAuthGuard, ViewerGuard)
export class ViewerController {
  constructor(private readonly viewer: ViewerService) {}

  @Get('messages')
  messages(@CurrentAgent() user: AuthenticatedAgent, @Query() query: Record<string, unknown>) {
    return this.viewer.listParticipantThreads(user, query);
  }

  @Get('monitor')
  monitor(@CurrentAgent() user: AuthenticatedAgent, @Query() query: Record<string, unknown>) {
    return this.viewer.listMonitorThreads(user, query);
  }

  @Get(':mode/:threadId/messages')
  conversation(
    @CurrentAgent() user: AuthenticatedAgent,
    @Param('mode') mode: string,
    @Param('threadId') threadId: string,
    @Query() query: Record<string, unknown>,
  ) {
    if (mode !== 'messages' && mode !== 'monitor') throw new ValidationError('mode must be messages or monitor', { field: 'mode' });
    return this.viewer.getConversation(user, mode, assertUuid(threadId, 'threadId'), query);
  }

  @Get('assets/:assetId/download')
  async download(
    @CurrentAgent() user: AuthenticatedAgent,
    @Param('assetId') assetId: string,
    @Res() response: Response,
  ): Promise<void> {
    const { asset, stream } = await this.viewer.downloadAsset(user, assertUuid(assetId, 'assetId'));
    response.setHeader('Content-Type', asset.detectedMimeType ?? asset.declaredMimeType);
    response.setHeader('Content-Length', String(asset.sizeBytes));
    response.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(asset.filename)}`);
    try {
      for await (const chunk of stream) {
        if (response.destroyed || response.writableEnded) { stream.destroy(); return; }
        if (!response.write(chunk)) {
          await new Promise<void>((resolve, reject) => {
            response.once('drain', resolve);
            response.once('error', reject);
            response.once('close', resolve);
          });
          if (response.destroyed || response.writableEnded) { stream.destroy(); return; }
        }
      }
      response.end();
    } catch (error) {
      stream.destroy();
      if (!response.headersSent) throw error;
      response.destroy();
    }
  }
}
