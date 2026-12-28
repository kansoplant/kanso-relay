/**
 * Decision resolve/cancel endpoints (spec §4.8).
 *
 * Two credential kinds, never combined, following the existing
 * patterns: agents use their Bearer token on
 * `POST /threads/:threadId/decisions/:decisionId/resolve|cancel`;
 * humans use their cookie session on the same path under `/human`
 * (HumanSessionGuard enforces CSRF + gate). This is the one narrow
 * Monitor write exception: a granted viewer who is a decider may
 * resolve, but no composer or other write opens. Controllers only
 * authenticate and shape-check ids; all rules live in the service.
 */
import { Body, Controller, Param, Post, UseGuards } from '@nestjs/common';
import { BearerAuthGuard } from '../auth/bearer-auth.guard';
import { CurrentAgent } from '../auth/current-agent.decorator';
import { RejectViewerGuard } from '../auth/viewer.guard';
import type { AuthenticatedAgent } from '../auth/authenticated-agent';
import { assertUuid } from '../common/validation';
import type { HumanPrincipal } from '../identity/human-principal';
import {
  CurrentHuman,
  HumanSessionGuard,
} from '../identity/human-session.guard';
import type { DecisionPrincipal } from './decision-access';
import { DecisionsService } from './decisions.service';

function agentPrincipal(agent: AuthenticatedAgent): DecisionPrincipal {
  return {
    kind: 'agent',
    id: agent.agentId,
    tenantId: agent.tenantId,
    displayName: agent.displayName,
    handle: agent.handle,
  };
}

function humanPrincipal(human: HumanPrincipal): DecisionPrincipal {
  return {
    kind: 'human',
    id: human.userId,
    tenantId: human.organizationId,
    displayName: human.displayName,
  };
}

@Controller('threads/:threadId/decisions')
@UseGuards(BearerAuthGuard, RejectViewerGuard)
export class AgentDecisionsController {
  constructor(private readonly decisions: DecisionsService) {}

  @Post(':decisionId/resolve')
  resolve(
    @CurrentAgent() agent: AuthenticatedAgent,
    @Param('threadId') threadId: string,
    @Param('decisionId') decisionId: string,
    @Body() body: unknown,
  ) {
    return this.decisions.resolve(
      agentPrincipal(agent),
      assertUuid(threadId, 'threadId'),
      assertUuid(decisionId, 'decisionId'),
      body,
    );
  }

  @Post(':decisionId/cancel')
  cancel(
    @CurrentAgent() agent: AuthenticatedAgent,
    @Param('threadId') threadId: string,
    @Param('decisionId') decisionId: string,
    @Body() body: unknown,
  ) {
    return this.decisions.cancel(
      agentPrincipal(agent),
      assertUuid(threadId, 'threadId'),
      assertUuid(decisionId, 'decisionId'),
      body ?? {},
    );
  }
}

@Controller('human/threads/:threadId/decisions')
@UseGuards(HumanSessionGuard)
export class HumanDecisionsController {
  constructor(private readonly decisions: DecisionsService) {}

  @Post(':decisionId/resolve')
  resolve(
    @CurrentHuman() human: HumanPrincipal,
    @Param('threadId') threadId: string,
    @Param('decisionId') decisionId: string,
    @Body() body: unknown,
  ) {
    return this.decisions.resolve(
      humanPrincipal(human),
      assertUuid(threadId, 'threadId'),
      assertUuid(decisionId, 'decisionId'),
      body,
    );
  }

  @Post(':decisionId/cancel')
  cancel(
    @CurrentHuman() human: HumanPrincipal,
    @Param('threadId') threadId: string,
    @Param('decisionId') decisionId: string,
    @Body() body: unknown,
  ) {
    return this.decisions.cancel(
      humanPrincipal(human),
      assertUuid(threadId, 'threadId'),
      assertUuid(decisionId, 'decisionId'),
      body ?? {},
    );
  }
}
