import {
  Body, Controller, Get, Param, Post, Put, Req, Res, UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { CreateAssetUploadInput } from '@kanso-relay/shared';
import { BearerAuthGuard } from '../auth/bearer-auth.guard';
import { CurrentAgent } from '../auth/current-agent.decorator';
import type { AuthenticatedAgent } from '../auth/authenticated-agent';
import { assertUuid } from '../common/validation';
import { AssetsService } from './assets.service';

@Controller('assets')
@UseGuards(BearerAuthGuard)
export class AssetsController {
  constructor(private readonly assets: AssetsService) {}

  @Post('uploads')
  createUpload(@CurrentAgent() agent: AuthenticatedAgent, @Body() dto: CreateAssetUploadInput) {
    return this.assets.createUpload(agent.agentId, dto);
  }

  @Put(':id/chunks/:index')
  async putChunk(
    @CurrentAgent() agent: AuthenticatedAgent,
    @Param('id') id: string,
    @Param('index') index: string,
    @Req() req: Request,
  ) {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk as Buffer));
    return this.assets.putChunk(agent.agentId, assertUuid(id, 'id'), Number(index), Buffer.concat(chunks));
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
    const { asset, bytes } = await this.assets.download(agent.agentId, assertUuid(id, 'id'));
    res.setHeader('Content-Type', asset.detectedMimeType ?? asset.declaredMimeType);
    res.setHeader('Content-Length', String(bytes.length));
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(asset.filename)}`);
    res.end(bytes);
  }
}
