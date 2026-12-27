/**
 * Human chat mutations (ADR-0033), cookie-session only.
 * HumanSessionGuard enforces one credential kind, the session gate
 * and CSRF origin proof on every mutation; Bearer/agent tokens gain
 * nothing here, and no session is 401 before any handler runs.
 * Monitor stays read-only: no composer path exists on Monitor
 * routes, and the service rejects the monitor role. Creating a
 * thread is Owner-only in v0.1 (server-enforced in the service and
 * messaging core from the principal, never client fields);
 * sending inside an existing thread stays open to members.
 */
import {
  Body, Controller, Get, Param, Post, Put, Req, Res,
  UnprocessableEntityException, UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import type { CreateAssetUploadInput } from '@kanso-relay/shared';
import { assertUuid } from '../common/validation';
import type { HumanPrincipal } from '../identity/human-principal';
import { CurrentHuman, HumanSessionGuard } from '../identity/human-session.guard';
import { CreateHumanThreadDto } from '../messaging/dto/human-chat.dto';
import { SendMessageDto } from '../messaging/dto/messaging.dto';
import { HumanChatService } from './human-chat.service';

@Controller('human')
@UseGuards(HumanSessionGuard)
export class HumanChatController {
  constructor(private readonly chat: HumanChatService) {}

  @Post('threads')
  createThread(
    @CurrentHuman() principal: HumanPrincipal,
    @Body() dto: CreateHumanThreadDto,
  ) {
    return this.chat.createThread(principal, dto);
  }

  @Post('threads/:threadId/messages')
  async sendMessage(
    @CurrentHuman() principal: HumanPrincipal,
    @Param('threadId') threadId: string,
    @Body() dto: SendMessageDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.chat.sendMessage(
      principal, assertUuid(threadId, 'threadId'), dto);
    res.status(result.duplicate ? 200 : 201);
    return result;
  }

  @Post('assets/uploads')
  createAssetUpload(
    @CurrentHuman() principal: HumanPrincipal,
    @Body() dto: CreateAssetUploadInput,
  ) {
    return this.chat.createAssetUpload(principal, dto);
  }

  @Put('assets/:id/chunks/:index')
  putAssetChunk(
    @CurrentHuman() principal: HumanPrincipal,
    @Param('id') id: string,
    @Param('index') index: string,
    @Req() req: Request,
  ) {
    if (!/^(0|[1-9]\d*)$/.test(index)) {
      throw new UnprocessableEntityException('chunk index is out of range');
    }
    const rawLength = req.headers['content-length'];
    return this.chat.putAssetChunk(
      principal,
      assertUuid(id, 'id'),
      Number(index),
      req,
      rawLength === undefined ? undefined : Number(rawLength),
    );
  }

  @Post('assets/:id/complete')
  completeAsset(
    @CurrentHuman() principal: HumanPrincipal,
    @Param('id') id: string,
  ) {
    return this.chat.completeAsset(principal, assertUuid(id, 'id'));
  }

  @Get('assets/:id')
  assetMetadata(
    @CurrentHuman() principal: HumanPrincipal,
    @Param('id') id: string,
  ) {
    return this.chat.assetMetadata(principal, assertUuid(id, 'id'));
  }
}
