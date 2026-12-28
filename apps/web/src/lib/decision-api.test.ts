/** Decision-card contract parsing + API client (simulated data). */
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from './api';
import {
  cancelDecisionWith, decisionErrorCode, decisionFailure,
  messageDecisionView, parseDecisionRequest, parseDecisionResult,
  parseDecisionState, resolveDecisionWith,
  type DecisionMessageDto,
} from './decision-api';

export const requestData = {
  kind: 'decision_request', schema_version: 1,
  decision_id: 'dec-1', question: 'Chọn hướng nào?',
  context: 'Bối cảnh mô phỏng.',
  options: [
    { id: 'a', label: 'Phương án A', description: 'Nhanh hơn' },
    { id: 'b', label: 'Phương án B', description: 'Chắc hơn' },
  ],
  deciders: [{ kind: 'human', id: 'u1', display_name: 'Anh Trần' }],
  expires_at: '2027-01-04T00:00:00.000Z',
  correlation_id: 'task-1',
};

function message(
  parts: DecisionMessageDto['parts'], decision?: unknown,
): DecisionMessageDto {
  return {
    id: 'm1', threadId: 't1', parts, decision,
  } as unknown as DecisionMessageDto;
}

describe('parseDecisionRequest', () => {
  it('parses the v1 contract', () => {
    expect(parseDecisionRequest(requestData)).toMatchObject({
      decisionId: 'dec-1', question: 'Chọn hướng nào?',
      options: [{ id: 'a' }, { id: 'b' }],
      deciders: [{ kind: 'human', id: 'u1', displayName: 'Anh Trần' }],
      expiresAt: '2027-01-04T00:00:00.000Z',
    });
  });

  it.each([
    ['schema version', { ...requestData, schema_version: 2 }],
    ['missing expiry', { ...requestData, expires_at: undefined }],
    ['bad expiry', { ...requestData, expires_at: 'không phải ngày' }],
    ['one option', { ...requestData, options: [requestData.options[0]] }],
    ['nine options', {
      ...requestData,
      options: Array.from({ length: 9 }, (_, i) => (
        { id: `o${i}`, label: `O${i}` })),
    }],
    ['duplicate option id', {
      ...requestData,
      options: [requestData.options[0], requestData.options[0]],
    }],
    ['blank question', { ...requestData, question: '  ' }],
    ['legacy test kind', { ...requestData, kind: 'decision_choice_test' }],
  ])('rejects %s (fallback text, never a card)', (_name, data) => {
    expect(parseDecisionRequest(data)).toBeNull();
  });
});

describe('messageDecisionView', () => {
  const fallback = {
    type: 'text' as const,
    text: 'Chọn hướng nào?\n1. Phương án A\n2. Phương án B',
  };

  it('valid card suppresses fallback text, keeps server state', () => {
    const view = messageDecisionView(message(
      [fallback, { type: 'data', data: requestData }],
      {
        decision_id: 'dec-1', status: 'pending', can_resolve: true,
        expires_at: requestData.expires_at,
      }));
    expect(view.request?.decisionId).toBe('dec-1');
    expect(view.state).toMatchObject({ status: 'pending', canResolve: true });
    expect(view.suppressText).toBe(true);
  });

  it('unsupported card keeps fallback text and no state', () => {
    const view = messageDecisionView(message(
      [fallback, {
        type: 'data',
        data: { ...requestData, schema_version: 99 },
      }],
      { decision_id: 'dec-1', status: 'pending', can_resolve: true }));
    expect(view.request).toBeNull();
    expect(view.state).toBeNull();
    expect(view.suppressText).toBe(false);
  });

  it('two requests in one message render no card', () => {
    const view = messageDecisionView(message([
      fallback,
      { type: 'data', data: requestData },
      { type: 'data', data: { ...requestData, decision_id: 'dec-2' } },
    ]));
    expect(view.request).toBeNull();
    expect(view.suppressText).toBe(false);
  });

  it('mismatched DTO state is ignored (no inferred authority)', () => {
    const view = messageDecisionView(message(
      [{ type: 'data', data: requestData }],
      { decision_id: 'other', status: 'pending', can_resolve: true }));
    expect(view.request).not.toBeNull();
    expect(view.state).toBeNull();
  });

  it('decision_response parses and suppresses its fallback', () => {
    const view = messageDecisionView(message([
      { type: 'text', text: 'Đã chọn Phương án A' },
      {
        type: 'data',
        data: {
          kind: 'decision_response', schema_version: 1,
          decision_id: 'dec-1', option_id: 'a',
          resolved_by: { kind: 'human', id: 'u1', display_name: 'Anh Trần' },
          resolved_at: '2026-12-28T08:00:00.000Z',
        },
      },
    ]));
    expect(view.response).toMatchObject({
      optionId: 'a', resolvedByLabel: 'Anh Trần',
    });
    expect(view.suppressText).toBe(true);
  });
});

describe('decision API client', () => {
  it('resolve posts option_id + idempotency_key to the contract path', async () => {
    const request = vi.fn(async () => ({ ok: true }));
    await resolveDecisionWith(request as never)(
      'thread/1', 'dec 1', 'a', 'key-1');
    expect(request).toHaveBeenCalledWith(
      '/threads/thread%2F1/decisions/dec%201/resolve',
      {
        method: 'POST',
        body: JSON.stringify({
          option_id: 'a', idempotency_key: 'key-1',
        }),
      });
  });

  it('cancel posts to the contract path', async () => {
    const request = vi.fn(async () => ({}));
    await cancelDecisionWith(request as never)('t1', 'dec-1');
    expect(request).toHaveBeenCalledWith(
      '/threads/t1/decisions/dec-1/cancel',
      { method: 'POST', body: JSON.stringify({}) });
  });

  it('parses bare, nested and response-shaped results', () => {
    expect(parseDecisionState({
      decision_id: 'dec-1', status: 'resolved', can_resolve: false,
      selected_option_id: 'b',
    })).toMatchObject({ status: 'resolved', selectedOptionId: 'b' });
    expect(parseDecisionResult({
      decision: {
        decision_id: 'dec-1', status: 'resolved',
        can_resolve: false, selected_option_id: 'a',
      },
    }, 'dec-1')).toMatchObject({ selectedOptionId: 'a' });
    expect(parseDecisionResult({
      kind: 'decision_response', schema_version: 1,
      decision_id: 'dec-1', option_id: 'b', resolved_by: 'u1',
      resolved_at: '2026-12-28T08:00:00.000Z',
    }, 'dec-1')).toMatchObject({
      status: 'resolved', selectedOptionId: 'b',
    });
    expect(parseDecisionResult({ ok: true }, 'dec-1')).toBeNull();
  });
});

describe('decisionFailure mapping', () => {
  const err = (code: string, status = 409) => new ApiError(
    code as never, status, 'x');

  it('terminal codes map to terminal phases', () => {
    expect(decisionFailure(err('decision_already_resolved'), false))
      .toEqual({ kind: 'terminal', status: 'resolved' });
    expect(decisionFailure(err('decision_expired'), false))
      .toEqual({ kind: 'terminal', status: 'expired' });
    expect(decisionFailure(err('decision_cancelled'), false))
      .toEqual({ kind: 'terminal', status: 'cancelled' });
  });

  it('forbidden and retryable network errors stay distinct', () => {
    expect(decisionFailure(err('decision_forbidden', 403), false))
      .toEqual({ kind: 'forbidden' });
    expect(decisionFailure(err('NETWORK_ERROR', 0), false))
      .toMatchObject({ kind: 'error', retryable: true });
    expect(decisionFailure(err('decision_not_found', 404), false))
      .toMatchObject({ kind: 'error', retryable: false });
    expect(decisionErrorCode(err('decision_expired'))).toBe('decision_expired');
  });
});
