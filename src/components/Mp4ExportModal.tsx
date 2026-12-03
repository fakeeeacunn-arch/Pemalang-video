import { Download, Film, Loader2, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { ACTIVE_STORY, ERAS } from '../story/activeStory';
import { LOCKED_PRESET } from '../story/lockedPreset';
import {
  Mp4ExportProgress,
  Mp4ExportResolution,
  Mp4ExportResult,
  exportStoryToMp4,
} from '../utils/mp4Exporter';

interface Mp4ExportModalProps {
  open: boolean;
  onClose: () => void;
}

export function Mp4ExportModal({ open, onClose }: Mp4ExportModalProps) {
  const [resolution, setResolution] = useState<Mp4ExportResolution>('720p');
  const [status, setStatus] = useState<'idle' | 'exporting' | 'done' | 'error'>('idle');
  const [progress, setProgress] = useState<Mp4ExportProgress>({
    phase: 'audio',
    progress: 0,
    message: `Siap menyusun video sejarah ${ACTIVE_STORY.geoHeaderLabel}...`,
  });
  const [result, setResult] = useState<Mp4ExportResult | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const resultUrlRef = useRef<string | null>(null);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      if (resultUrlRef.current) {
        URL.revokeObjectURL(resultUrlRef.current);
        resultUrlRef.current = null;
      }
    };
  }, []);

  if (!open) return null;

  const triggerDownload = (url: string) => {
    const a = document.createElement('a');
    a.href = url;
    a.download = ACTIVE_STORY.exportFilename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  };

  const handleStartExport = async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    if (resultUrlRef.current) {
      URL.revokeObjectURL(resultUrlRef.current);
      resultUrlRef.current = null;
    }

    setResult(null);
    setErrorMsg(null);
    setStatus('exporting');
    setProgress({
      phase: 'audio',
      progress: 0.02,
      message: 'Memulai persiapan video MP4...',
    });

    try {
      const exported = await exportStoryToMp4({
        resolution,
        fps: 30,
        onProgress: setProgress,
        signal: controller.signal,
      });

      resultUrlRef.current = exported.url;
      setResult(exported);
      setStatus('done');
      triggerDownload(exported.url);
    } catch (err) {
      if ((err as Error)?.name === 'AbortError') {
        setStatus('idle');
        return;
      }
      setErrorMsg(err instanceof Error ? err.message : 'Gagal mengekspor video MP4.');
      setStatus('error');
    }
  };

  const handleCancelOrClose = () => {
    if (status === 'exporting') {
      abortRef.current?.abort();
      setStatus('idle');
      return;
    }
    onClose();
  };

  const pct = Math.round(Math.min(1, Math.max(0, progress.progress)) * 100);
  const fileSizeMb = result ? (result.blob.size / (1024 * 1024)).toFixed(1) : null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="mp4-export-title"
      onClick={(e) => {
        e.stopPropagation();
        if (status !== 'exporting') onClose();
      }}
      onDoubleClick={(e) => e.stopPropagation()}
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#02080d]/80 p-4 backdrop-blur-md"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        onDoubleClick={(e) => e.stopPropagation()}
        className="w-full max-w-lg rounded-2xl border border-sky-200/20 bg-[#061822] p-6 text-slate-100 shadow-2xl"
      >
        <div className="flex items-start justify-between gap-4">
          <div>
            <div className="flex items-center gap-2 text-xs font-medium text-sky-200/75">
              <span>Video H.264 + AAC</span>
              <span aria-hidden="true">·</span>
              <span>30 FPS</span>
              <span aria-hidden="true">·</span>
              <span>{ERAS.length} Era Lengkap</span>
            </div>
            <h2 id="mp4-export-title" className="mt-1 text-xl font-extrabold text-[#ffd23f]">
              Ekspor ke Video MP4
            </h2>
          </div>

          <button
            type="button"
            onClick={handleCancelOrClose}
            aria-label="Tutup dialog ekspor"
            className="inline-flex h-10 w-10 shrink-0 cursor-pointer items-center justify-center rounded-lg border border-white/10 bg-white/5 text-slate-300 transition-colors hover:border-white/25 hover:text-white focus-visible:ring-2 focus-visible:ring-[#ffd23f] focus-visible:outline-none"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {status === 'idle' && (
          <div className="mt-5 space-y-5">
            <p className="text-sm leading-relaxed text-slate-200/90">
              Merender seluruh perjalanan pemekaran {ACTIVE_STORY.geoHeaderLabel}—lengkap dengan
              animasi batas wilayah, pemandu {LOCKED_PRESET.voice.mascotName}, subtitle kata demi
              kata, efek suara, dan narasi AI—menjadi satu berkas MP4.
            </p>

            <div>
              <p className="mb-2 text-xs font-semibold text-sky-200/80">Resolusi Video</p>
              <div className="grid grid-cols-2 gap-2.5">
                <button
                  type="button"
                  onClick={() => setResolution('720p')}
                  className={`cursor-pointer rounded-xl border px-4 py-3 text-left transition-colors focus-visible:ring-2 focus-visible:ring-[#ffd23f] focus-visible:outline-none ${
                    resolution === '720p'
                      ? 'border-[#ffd23f] bg-[#ffd23f]/10 text-white'
                      : 'border-white/15 bg-white/5 text-slate-300 hover:border-white/30'
                  }`}
                >
                  <div className="text-sm font-bold">720p HD</div>
                  <div className="mt-0.5 font-mono text-[11px] text-sky-200/75 tabular-nums">
                    1280 × 720 · Cepat
                  </div>
                </button>

                <button
                  type="button"
                  onClick={() => setResolution('1080p')}
                  className={`cursor-pointer rounded-xl border px-4 py-3 text-left transition-colors focus-visible:ring-2 focus-visible:ring-[#ffd23f] focus-visible:outline-none ${
                    resolution === '1080p'
                      ? 'border-[#ffd23f] bg-[#ffd23f]/10 text-white'
                      : 'border-white/15 bg-white/5 text-slate-300 hover:border-white/30'
                  }`}
                >
                  <div className="text-sm font-bold">1080p Full HD</div>
                  <div className="mt-0.5 font-mono text-[11px] text-sky-200/75 tabular-nums">
                    1920 × 1080 · Tajam
                  </div>
                </button>
              </div>
            </div>

            <div className="flex items-center justify-end gap-3 pt-1">
              <button
                type="button"
                onClick={onClose}
                className="cursor-pointer rounded-xl border border-white/15 px-4 py-2.5 text-sm font-semibold text-slate-300 transition-colors hover:border-white/30 hover:text-white focus-visible:ring-2 focus-visible:ring-[#ffd23f] focus-visible:outline-none"
              >
                Tutup
              </button>
              <button
                type="button"
                onClick={handleStartExport}
                className="inline-flex cursor-pointer items-center gap-2 rounded-xl bg-[#ffd23f] px-5 py-2.5 text-sm font-extrabold text-[#061822] transition-opacity hover:opacity-90 focus-visible:ring-2 focus-visible:ring-white focus-visible:outline-none"
              >
                <Film className="h-4 w-4" />
                <span>Mulai Ekspor MP4</span>
              </button>
            </div>
          </div>
        )}

        {status === 'exporting' && (
          <div className="mt-6 space-y-4">
            <div className="flex items-center justify-between text-xs font-semibold">
              <span className="flex items-center gap-2 text-sky-100">
                <Loader2 className="h-4 w-4 animate-spin text-[#ffd23f]" />
                <span>{progress.message}</span>
              </span>
              <span className="font-mono text-[#ffd23f] tabular-nums">{pct}%</span>
            </div>

            <div className="h-2.5 w-full overflow-hidden rounded-full bg-white/10">
              <div
                className="h-full origin-left rounded-full transition-transform duration-150 ease-out"
                style={{
                  transform: `scaleX(${Math.max(0.02, progress.progress)})`,
                  background: 'linear-gradient(90deg, #34d399, #ffd23f, #38bdf8)',
                }}
              />
            </div>

            <div className="flex justify-end pt-2">
              <button
                type="button"
                onClick={handleCancelOrClose}
                className="cursor-pointer rounded-xl border border-white/15 px-4 py-2 text-xs font-semibold text-slate-300 transition-colors hover:border-white/30 hover:text-white focus-visible:ring-2 focus-visible:ring-[#ffd23f] focus-visible:outline-none"
              >
                Batalkan
              </button>
            </div>
          </div>
        )}

        {status === 'done' && result && (
          <div className="mt-5 space-y-4">
            <div className="overflow-hidden rounded-xl border border-white/15 bg-black">
              <video
                src={result.url}
                controls
                playsInline
                className="aspect-video w-full bg-black"
              />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-sky-200/80">
              <span className="font-mono tabular-nums">
                {result.width}×{result.height} · {Math.round(result.durationSec)} detik · {fileSizeMb}{' '}
                MB
              </span>
              {result.usedFallbackAudio && (
                <span className="text-amber-300">
                  Sebagian narasi suara AI diganti efek suara karena batas kuota API
                </span>
              )}
            </div>

            <div className="flex flex-wrap items-center justify-end gap-3 pt-1">
              <button
                type="button"
                onClick={() => setStatus('idle')}
                className="cursor-pointer rounded-xl border border-white/15 px-4 py-2.5 text-sm font-semibold text-slate-300 transition-colors hover:border-white/30 hover:text-white focus-visible:ring-2 focus-visible:ring-[#ffd23f] focus-visible:outline-none"
              >
                Ekspor Ulang
              </button>
              <button
                type="button"
                onClick={() => triggerDownload(result.url)}
                className="inline-flex cursor-pointer items-center gap-2 rounded-xl bg-[#ffd23f] px-5 py-2.5 text-sm font-extrabold text-[#061822] transition-opacity hover:opacity-90 focus-visible:ring-2 focus-visible:ring-white focus-visible:outline-none"
              >
                <Download className="h-4 w-4" />
                <span>Unduh MP4</span>
              </button>
            </div>
          </div>
        )}

        {status === 'error' && (
          <div className="mt-5 space-y-4">
            <p className="rounded-xl border border-rose-400/30 bg-rose-500/10 p-3.5 text-sm text-rose-200">
              {errorMsg || 'Terjadi kesalahan saat membuat video MP4.'}
            </p>
            <div className="flex justify-end gap-3">
              <button
                type="button"
                onClick={onClose}
                className="cursor-pointer rounded-xl border border-white/15 px-4 py-2.5 text-sm font-semibold text-slate-300 transition-colors hover:border-white/30 hover:text-white"
              >
                Tutup
              </button>
              <button
                type="button"
                onClick={handleStartExport}
                className="cursor-pointer rounded-xl bg-[#ffd23f] px-5 py-2.5 text-sm font-extrabold text-[#061822] transition-opacity hover:opacity-90"
              >
                Coba Lagi
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
