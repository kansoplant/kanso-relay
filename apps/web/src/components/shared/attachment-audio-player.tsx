import { useEffect, useRef, useState } from 'react';
import type { AttachmentLoadState } from '@/lib/use-attachment-preview';

/**
 * Inline audio player for AttachmentCard (Owner direction
 * 2026-12-18): audio plays directly in the card, no modal. The
 * authorised blob is fetched only on first play (loadViewer), held
 * as a same-origin object URL by useAttachmentPreview and revoked
 * on unmount. Play/pause, seek progress and elapsed/total time;
 * spacing/colour from design tokens only.
 */
interface AttachmentAudioPlayerProps {
  filename: string;
  viewerUrl: string | null;
  viewerState: AttachmentLoadState;
  loadViewer: () => Promise<void>;
}

function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const total = Math.floor(seconds);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

export function AttachmentAudioPlayer({
  filename, viewerUrl, viewerState, loadViewer,
}: AttachmentAudioPlayerProps) {
  const audioRef = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);
  const [wantPlay, setWantPlay] = useState(false);
  const [current, setCurrent] = useState(0);
  const [duration, setDuration] = useState(0);

  // First play fetches the blob; once its object URL lands, start.
  useEffect(() => {
    if (viewerUrl && wantPlay) {
      setWantPlay(false);
      void audioRef.current?.play().catch(() => setPlaying(false));
    }
  }, [viewerUrl, wantPlay]);

  const toggle = () => {
    const audio = audioRef.current;
    if (!viewerUrl) {
      setWantPlay(true);
      void loadViewer();
      return;
    }
    if (!audio) return;
    if (audio.paused) void audio.play().catch(() => setPlaying(false));
    else audio.pause();
  };

  const loading = viewerState === 'loading';
  return (
    <div className="mt-[var(--attachment-card-media-gap)] flex items-center gap-[var(--attachment-card-header-gap)] rounded-[var(--radius-md)] bg-[var(--bg-subtle)] px-[var(--space-3)] py-[var(--space-2)]">
      <button type="button" onClick={toggle} disabled={loading}
        aria-label={playing ? `Tạm dừng ${filename}` : `Phát ${filename}`}
        className="grid min-h-11 min-w-11 shrink-0 place-items-center rounded-full bg-[var(--primary-900)] text-[var(--bg-surface)] transition-opacity hover:opacity-90 disabled:bg-[var(--state-disabled-bg)] disabled:text-[var(--state-disabled-text)] focus-visible:outline-none focus-visible:shadow-[var(--focus-ring)]">
        {loading ? (
          <svg aria-hidden viewBox="0 0 24 24" className="size-5 animate-spin" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="M12 3a9 9 0 1 0 9 9" strokeLinecap="round" />
          </svg>
        ) : playing ? (
          <svg aria-hidden viewBox="0 0 24 24" className="size-5" fill="currentColor">
            <rect x="6" y="5" width="4" height="14" rx="1" /><rect x="14" y="5" width="4" height="14" rx="1" />
          </svg>
        ) : (
          <svg aria-hidden viewBox="0 0 24 24" className="size-5 translate-x-[1px]" fill="currentColor">
            <path d="M8 5.5v13l11-6.5z" />
          </svg>
        )}
      </button>
      <input type="range" min={0} max={duration || 0} step={0.1} value={Math.min(current, duration || 0)}
        disabled={!viewerUrl || duration === 0}
        aria-label={`Tiến trình ${filename}`}
        onChange={(event) => {
          const value = Number(event.target.value);
          setCurrent(value);
          if (audioRef.current) audioRef.current.currentTime = value;
        }}
        className="min-w-0 flex-1 accent-[var(--primary-900)]" />
      <span className="shrink-0 text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] tabular-nums text-[var(--text-muted)]">
        {formatTime(current)} / {formatTime(duration)}
      </span>
      {viewerUrl ? (
        <audio ref={audioRef} src={viewerUrl} preload="metadata"
          onPlay={() => setPlaying(true)}
          onPause={() => setPlaying(false)}
          onEnded={() => { setPlaying(false); setCurrent(0); }}
          onLoadedMetadata={(event) => setDuration(event.currentTarget.duration || 0)}
          onDurationChange={(event) => setDuration(event.currentTarget.duration || 0)}
          onTimeUpdate={(event) => setCurrent(event.currentTarget.currentTime)} />
      ) : null}
      {viewerState === 'error' ? (
        <span role="alert" className="shrink-0 text-[length:var(--text-caption1)] text-[var(--status-error)]">
          Không phát được
        </span>
      ) : null}
    </div>
  );
}
