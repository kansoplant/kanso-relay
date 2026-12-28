/**
 * Simulated decision-card screenshot harness (plan v0.1 UI
 * evidence): renders the real DecisionCard in every state
 * with labelled simulated data only. Never shipped in the app
 * bundle (nothing in main.tsx imports it). Capture with
 * scripts/decision-card-screenshots.mjs (desktop + 390px).
 */
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource-variable/inter';
import { DecisionCard } from '@/components/shared/decision-card';
import type { DecisionCardView } from '@/components/shared/use-decision-card';
import type { DecisionRequest } from '@/lib/decision-api';
import '../index.css';

const request: DecisionRequest = {
  decisionId: 'simulated-decision-1',
  question: 'Chọn hướng triển khai nào cho vòng này?',
  context: 'Dữ liệu mô phỏng: hai hướng đều khả thi, '
    + 'khác nhau ở thời gian và rủi ro vận hành.',
  options: [
    {
      id: 'a', label: 'Phương án A — làm ngay',
      description: 'Nhanh hơn, cần theo dõi sát tuần đầu.',
    },
    {
      id: 'b', label: 'Phương án B — làm từng bước',
      description: 'Chậm hơn, rủi ro thấp hơn.',
    },
  ],
  deciders: [{ kind: 'human', id: 'u1', displayName: 'Anh Trần' }],
  expiresAt: '2027-01-04T02:00:00.000Z',
};

const longRequest: DecisionRequest = {
  ...request,
  decisionId: 'simulated-decision-long',
  question: 'Câu hỏi dài mô phỏng: khi nội dung, bối cảnh và '
    + 'tên phương án đều dài hơn bình thường thì thẻ có giữ '
    + 'được bố cục, không tràn ngang và vẫn bấm được không?',
  context: 'Bối cảnh dài mô phỏng '.repeat(8)
    + 'Từ-rất-dài-không-có-khoảng-trắng-để-kiểm-tra-xuống-dòng.',
  options: Array.from({ length: 8 }, (_, i) => ({
    id: `o${i + 1}`,
    label: `Phương án ${i + 1} với nhãn dài mô phỏng để kiểm tra xuống dòng trong nút`,
    description: 'Mô tả chi tiết mô phỏng, dài vừa đủ để '
      + 'xuống hai dòng trên màn hình hẹp.',
  })),
};

function view(
  partial: Partial<DecisionCardView>,
): DecisionCardView {
  return {
    request, phase: 'pending', expiresAt: request.expiresAt,
    cancelling: false, canResolve: true, canCancel: false,
    retryable: false, ...partial,
  };
}

const states: { title: string; view: DecisionCardView }[] = [
  { title: 'Đang chờ — được quyết định', view: view({}) },
  {
    title: 'Đang gửi',
    view: view({
      phase: 'sending', pendingOptionId: 'a', canResolve: false,
    }),
  },
  {
    title: 'Đã chốt',
    view: view({
      phase: 'resolved', canResolve: false, selectedOptionId: 'a',
      resolvedByLabel: 'Anh Trần',
      resolvedAt: '2026-12-28T07:30:00.000Z',
    }),
  },
  {
    title: 'Đã hết hạn',
    view: view({ phase: 'expired', canResolve: false }),
  },
  {
    title: 'Đã hủy',
    view: view({ phase: 'cancelled', canResolve: false }),
  },
  {
    title: 'Lỗi gửi — thử lại',
    view: view({
      phase: 'error', pendingOptionId: 'b', retryable: true,
      errorMessage: 'Chưa gửi được lựa chọn. '
        + 'Kiểm tra kết nối rồi thử lại.',
    }),
  },
  {
    title: 'Không được ủy quyền',
    view: view({
      canResolve: false,
      unauthorizedReason:
        'Bạn không thuộc nhóm được quyết định của thẻ này.',
    }),
  },
  {
    title: 'Chữ dài + 8 phương án',
    view: view({
      request: longRequest, expiresAt: longRequest.expiresAt,
    }),
  },
];

function Harness() {
  return (
    <main data-conversation-surface
      className="min-h-screen bg-[var(--bg-canvas)] px-4 py-6 text-[var(--text-primary)] md:px-8">
      <header className="mx-auto max-w-[1180px]">
        <p className="text-[length:var(--text-label-sm)] leading-[var(--leading-label-sm)] font-semibold tracking-[var(--tracking-wide)] text-[var(--text-secondary)] uppercase">
          Dữ liệu mô phỏng — simulated data
        </p>
        <h1 className="mt-1 text-[length:var(--text-title-lg)] leading-[var(--leading-title-lg)] font-semibold">
          Thẻ quyết định — các trạng thái
        </h1>
        <p className="mt-1 text-[length:var(--text-body-sm)] leading-[var(--leading-body-sm)] text-[var(--text-secondary)]">
          Component dùng chung Messenger + Monitor. Monitor không
          có ô soạn tin; nút phương án là ngoại lệ ghi duy nhất.
        </p>
      </header>
      <div className="mx-auto mt-6 grid max-w-[1180px] grid-cols-1 items-start gap-6 lg:grid-cols-2">
        {states.map((state) => (
          <section key={state.title} className="min-w-0">
            <h2 className="mb-2 text-[length:var(--text-title-sm)] leading-[var(--leading-title-sm)] font-semibold">
              {state.title}
            </h2>
            <div className="rounded-[var(--radius-bubble)] rounded-bl-[var(--radius-xs)] bg-[var(--message-incoming)] px-3 py-3 md:px-4">
              <DecisionCard view={state.view}
                onChoose={() => undefined}
                onRetry={() => undefined}
                onCancel={() => undefined} />
            </div>
          </section>
        ))}
      </div>
    </main>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode><Harness /></StrictMode>,
);
