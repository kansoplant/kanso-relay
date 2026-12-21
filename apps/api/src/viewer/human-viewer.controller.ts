/**
 * Human Messages/Monitor endpoints (M9 Slice 4): cookie-session
 * mirror of ViewerController (kv_ Bearer). Same response shapes
 * (ViewerConversationDto, paginated ThreadDto) so the web client
 * switches credential kind, not payload parsing. Guard contract:
 * human-session.guard.ts (dual credential rejected, gate, CSRF
 * on mutations — these routes are read-only).
 */
import { Controller, Get, Param, Query, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { assertUuid } from '../common/validation';
import { ValidationError } from '../common/errors';
import type { HumanPrincipal } from '../identity/human-principal';
import {
  CurrentHuman,
  HumanSessionGuard,
} from '../identity/human-session.guard';
import { streamAssetDownload } from './asset-download';
import { HumanViewerService } from './human-viewer.service';

@Controller('human')
@UseGuards(HumanSessionGuard)
export class HumanViewerController {
  constructor(private readonly human: HumanViewerService) {}

  @Get('messages')
  messages(
    @CurrentHuman() principal: HumanPrincipal,
    @Query() query: Record<string, unknown>,
  ) {
    return this.human.listMessagesThreads(principal, query);
  }

  @Get('monitor')
  monitor(
    @CurrentHuman() principal: HumanPrincipal,
    @Query() query: Record<string, unknown>,
  ) {
    return this.human.listMonitorThreads(principal, query);
  }

  @Get(':mode/:threadId/messages')
  conversation(
    @CurrentHuman() principal: HumanPrincipal,
    @Param('mode') mode: string,
    @Param('threadId') threadId: string,
    @Query() query: Record<string, unknown>,
  ) {
    if (mode !== 'messages' && mode !== 'monitor') {
      throw new ValidationError('mode must be messages or monitor', {
        field: 'mode',
      });
    }
    return this.human.getConversation(
      principal, mode, assertUuid(threadId, 'threadId'), query);
  }

  @Get(':mode/:threadId/activity')
  activity(
    @CurrentHuman() principal: HumanPrincipal,
    @Param('mode') mode: string,
    @Param('threadId') threadId: string,
    @Query() query: Record<string, unknown>,
  ) {
    if (mode !== 'messages' && mode !== 'monitor') {
      throw new ValidationError('mode must be messages or monitor', {
        field: 'mode',
      });
    }
    return this.human.getActivity(
      principal, mode, assertUuid(threadId, 'threadId'), query);
  }

  @Get('assets/:assetId/download')
  async download(
    @CurrentHuman() principal: HumanPrincipal,
    @Param('assetId') assetId: string,
    @Res() response: Response,
  ): Promise<void> {
    const { asset, stream } = await this.human.downloadAsset(
      principal, assertUuid(assetId, 'assetId'));
    await streamAssetDownload(response, asset, stream);
  }
}
