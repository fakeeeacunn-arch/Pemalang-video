import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Film, Heart, Maximize, MessageCircle, Minimize, Pause, Play, RotateCcw, SkipForward, UserPlus } from 'lucide-react';
import { AtmosphericBackdrop } from './components/AtmosphericBackdrop';
import { Mp4ExportModal } from './components/Mp4ExportModal';
import { NarratorMascot } from './components/NarratorMascot';
import { BurstRequest, SparkleCanvas } from './components/SparkleCanvas';
import { StoryMap } from './components/StoryMap';
import { ACTIVE_STORY, ERAS } from './story/activeStory';
import { LOCKED_PRESET } from './story/lockedPreset';
import { Point } from './story/types';
import { getSubtitleWordEmphasis } from './utils/hookHighlight';
import {
  NarrationController,
  SentenceTiming,
  computeFallbackSentenceTimings,
  playChime,
  prefetchAiNarration,
  startAiNarration,
  startTimedSubtitlePlayback,
  stopAiAudio,
  warmUpAudio,
} from './utils/sound';

interface PausableTimer {
  id: number;
  fn: () => void;
  startedAt: number;
  remainingMs: number;
}

export default function App() {
  const [started, setStarted] = useState(false);
  const [eraIndex, setEraIndex] = useState(0);
  const [prevEraIndex, setPrevEraIndex] = useState(0);
  const [morphTriggerId, setMorphTriggerId] = useState(0);
  const [hasBoundaryMorph, setHasBoundaryMorph] = useState(false);
  const [showCallouts, setShowCallouts] = useState(false);
  const [isTalking, setIsTalking] = useState(false);
  const [narrationProgress, setNarrationProgress] = useState(0);
  const [narrationAmplitude, setNarrationAmplitude] = useState(0);
  const [sentenceTimings, setSentenceTimings] = useState<SentenceTiming[]>(() =>
    computeFallbackSentenceTimings(ERAS[0].narration),
  );
  const [audioError, setAudioError] = useState<string | null>(null);
  const [isPaused, setIsPaused] = useState(false);
  const [replayNotice, setReplayNotice] = useState(false);
  const [mp4ModalOpen, setMp4ModalOpen] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [burst, setBurst] = useState<BurstRequest | null>(null);
  const [mapView, setMapView] = useState<{
    tx: number;
    ty: number;
    scale: number;
    width: number;
    height: number;
  }>({
    tx: 0,
    ty: 0,
    scale: 1,
    width: 1000,
    height: 700,
  });

  const transformRef = useRef(mapView);
  const replayToastTimerRef = useRef<number>(0);
  const burstCounterRef = useRef(0);
  const runTokenRef = useRef(0);
  const eraIndexRef = useRef(0);
  const isPausedRef = useRef(false);

  const pausableTimersRef = useRef<PausableTimer[]>([]);
  const narrationControllerRef = useRef<NarrationController | null>(null);
  const stageRef = useRef<HTMLElement | null>(null);

  eraIndexRef.current = eraIndex;
  const currentEra = ERAS[eraIndex];
  const progressFraction = (eraIndex + 1) / ERAS.length;

  const triggerBurstForEra = useCallback((index: number) => {
    const era = ERAS[index];
    if (!era || era.burstPts.length === 0) return;
    const { tx, ty, scale } = transformRef.current;
    const screenPts = era.burstPts.map(([x, y]) => ({
      x: x * scale + tx,
      y: y * scale + ty,
    }));
    burstCounterRef.current += 1;
    setBurst({
      id: burstCounterRef.current,
      points: screenPts,
      palette: [
        ...(era.burstPalette ??
          (era.chimeType === 'transfer'
            ? LOCKED_PRESET.burstPalettes.transfer
            : LOCKED_PRESET.burstPalettes.default)),
      ],
    });
  }, []);

  const cleanupChoreography = useCallback(() => {
    pausableTimersRef.current.forEach((t) => {
      if (t.id) window.clearTimeout(t.id);
    });
    pausableTimersRef.current = [];
    narrationControllerRef.current?.cancel();
    narrationControllerRef.current = null;
    stopAiAudio();
    setIsTalking(false);
    setNarrationAmplitude(0);
  }, []);

  const scheduleTimeout = useCallback((fn: () => void, ms: number) => {
    const entry: PausableTimer = {
      id: 0,
      fn,
      startedAt: performance.now(),
      remainingMs: Math.max(0, ms),
    };

    const fire = () => {
      pausableTimersRef.current = pausableTimersRef.current.filter((t) => t !== entry);
      entry.fn();
    };

    if (!isPausedRef.current) {
      entry.id = window.setTimeout(fire, entry.remainingMs);
    }
    pausableTimersRef.current.push(entry);
    return entry.id;
  }, []);

  const pausePlayback = useCallback(() => {
    if (isPausedRef.current) return;
    isPausedRef.current = true;
    setIsPaused(true);

    const now = performance.now();
    pausableTimersRef.current.forEach((entry) => {
      if (entry.id) {
        window.clearTimeout(entry.id);
        entry.id = 0;
        entry.remainingMs = Math.max(0, entry.remainingMs - (now - entry.startedAt));
      }
    });

    narrationControllerRef.current?.pause();
    setIsTalking(false);
    setNarrationAmplitude(0);
  }, []);

  const resumePlayback = useCallback(() => {
    if (!isPausedRef.current) return;
    isPausedRef.current = false;
    setIsPaused(false);

    const now = performance.now();
    pausableTimersRef.current.forEach((entry) => {
      if (!entry.id) {
        entry.startedAt = now;
        entry.id = window.setTimeout(() => {
          pausableTimersRef.current = pausableTimersRef.current.filter((t) => t !== entry);
          entry.fn();
        }, entry.remainingMs);
      }
    });

    narrationControllerRef.current?.resume();
  }, []);

  const togglePause = useCallback(() => {
    if (isPausedRef.current) {
      resumePlayback();
    } else {
      pausePlayback();
    }
  }, [pausePlayback, resumePlayback]);

  useEffect(() => {
    const onFullscreenChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    document.addEventListener('fullscreenchange', onFullscreenChange);
    return () => document.removeEventListener('fullscreenchange', onFullscreenChange);
  }, []);

  const toggleFullscreen = useCallback(() => {
    if (document.fullscreenElement) {
      void document.exitFullscreen();
      return;
    }
    const el = stageRef.current;
    if (el && el.requestFullscreen) {
      void el.requestFullscreen();
    }
  }, []);

  const runEraChoreography = useCallback(
    (fromIdx: number, toIdx: number, options?: { jumpToEndMoment?: boolean }) => {
      const clampedTo = Math.max(0, Math.min(ERAS.length - 1, toIdx));
      const era = ERAS[clampedTo];
      const jumpToEnd = Boolean(options?.jumpToEndMoment);

      runTokenRef.current += 1;
      const token = runTokenRef.current;

      isPausedRef.current = false;
      setIsPaused(false);
      cleanupChoreography();
      setAudioError(null);
      setPrevEraIndex(fromIdx);
      setEraIndex(clampedTo);
      setShowCallouts(jumpToEnd);
      const initialTimings = computeFallbackSentenceTimings(era.narration);
      const jumpRatio =
        jumpToEnd && initialTimings.length > 1
          ? initialTimings[initialTimings.length - 1].startRatio
          : 0;
      setSentenceTimings(initialTimings);
      setNarrationProgress(jumpRatio);
      setNarrationAmplitude(0);

      // Prefetch next era AI audio immediately in background for seamless transition
      if (clampedTo + 1 < ERAS.length) {
        const nextEra = ERAS[clampedTo + 1];
        prefetchAiNarration(nextEra.narration, nextEra.voiceStyleOverride);
      }

      const boundaryChanges = !jumpToEnd && fromIdx !== clampedTo;
      setHasBoundaryMorph(boundaryChanges);
      setMorphTriggerId(0);

      const focusDelayMs = jumpToEnd ? 180 : LOCKED_PRESET.timings.focusDelayMs;
      const narrationDelayMs = jumpToEnd
        ? 240
        : boundaryChanges
          ? LOCKED_PRESET.timings.narrationDelayMorphMs
          : LOCKED_PRESET.timings.narrationDelayStaticMs;

      scheduleTimeout(() => {
        if (runTokenRef.current !== token) return;

        playChime(era.chimeType);

        if (!boundaryChanges) {
          setShowCallouts(true);
          triggerBurstForEra(clampedTo);
          return;
        }

        setMorphTriggerId((id) => id + 1);
      }, focusDelayMs);

      scheduleTimeout(() => {
        if (runTokenRef.current !== token) return;

        narrationControllerRef.current = startAiNarration(era.narration, {
          startAtLastSentence: jumpToEnd,
          styleOverride: era.voiceStyleOverride,
          onStart: () => {
            if (runTokenRef.current !== token) return;
            if (!isPausedRef.current) setIsTalking(true);
          },
          onTimingsReady: (timings) => {
            if (runTokenRef.current !== token) return;
            setSentenceTimings(timings);
            if (jumpToEnd && timings.length > 1) {
              setNarrationProgress((prev) =>
                Math.max(prev, timings[timings.length - 1].startRatio),
              );
            }
          },
          onProgress: (pct, amp) => {
            if (runTokenRef.current !== token) return;
            setNarrationProgress(pct);
            setNarrationAmplitude(isPausedRef.current ? 0 : amp);
          },
          onComplete: () => {
            if (runTokenRef.current !== token) return;
            setIsTalking(false);
            setNarrationAmplitude(0);
            setNarrationProgress(1);

            if (clampedTo < ERAS.length - 1) {
              scheduleTimeout(() => {
                if (runTokenRef.current !== token) return;
                runEraChoreography(clampedTo, clampedTo + 1);
              }, LOCKED_PRESET.timings.eraAdvanceDelayMs);
            }
          },
          onError: (msg) => {
            if (runTokenRef.current !== token) return;
            setAudioError(msg);
            narrationControllerRef.current = startTimedSubtitlePlayback(era.narration, {
              startAtLastSentence: jumpToEnd,
              onStart: () => {
                if (runTokenRef.current !== token) return;
                if (!isPausedRef.current) setIsTalking(true);
              },
              onTimingsReady: (timings) => {
                if (runTokenRef.current !== token) return;
                setSentenceTimings(timings);
              },
              onProgress: (pct, amp) => {
                if (runTokenRef.current !== token) return;
                setNarrationProgress(pct);
                setNarrationAmplitude(isPausedRef.current ? 0 : amp);
              },
              onComplete: () => {
                if (runTokenRef.current !== token) return;
                setIsTalking(false);
                setNarrationAmplitude(0);
                setNarrationProgress(1);

                if (clampedTo < ERAS.length - 1) {
                  scheduleTimeout(() => {
                    if (runTokenRef.current !== token) return;
                    runEraChoreography(clampedTo, clampedTo + 1);
                  }, LOCKED_PRESET.timings.eraAdvanceDelayMs);
                }
              },
            });
            if (isPausedRef.current) {
              narrationControllerRef.current.pause();
            }
          },
        });
      }, narrationDelayMs);
    },
    [cleanupChoreography, scheduleTimeout, triggerBurstForEra],
  );

  const handleStart = () => {
    warmUpAudio();
    setStarted(true);
    runEraChoreography(0, 0);
  };

  const handleJumpToEnd = useCallback(() => {
    warmUpAudio();
    setStarted(true);
    const lastIdx = ERAS.length - 1;
    runEraChoreography(lastIdx, lastIdx, { jumpToEndMoment: true });
  }, [runEraChoreography]);

  const handleReplay = useCallback(() => {
    warmUpAudio();
    setReplayNotice(true);
    if (replayToastTimerRef.current) {
      window.clearTimeout(replayToastTimerRef.current);
    }
    replayToastTimerRef.current = window.setTimeout(() => {
      setReplayNotice(false);
      replayToastTimerRef.current = 0;
    }, 1350);
    runEraChoreography(0, 0);
  }, [runEraChoreography]);

  const handleMorphMilestone = useCallback(() => {
    setShowCallouts(true);
    triggerBurstForEra(eraIndexRef.current);
  }, [triggerBurstForEra]);

  const handleComputedTransform = useCallback(
    (next: { tx: number; ty: number; scale: number; width: number; height: number }) => {
      transformRef.current = next;
      setMapView(next);
    },
    [],
  );

  // Prefetch the first and final era AI voices on mount and clean up timers on unmount
  useEffect(() => {
    prefetchAiNarration(ERAS[0].narration, ERAS[0].voiceStyleOverride);
    if (ERAS.length > 1) {
      const lastEra = ERAS[ERAS.length - 1];
      prefetchAiNarration(lastEra.narration, lastEra.voiceStyleOverride);
    }
    return () => {
      if (replayToastTimerRef.current) {
        window.clearTimeout(replayToastTimerRef.current);
      }
      cleanupChoreography();
    };
  }, [cleanupChoreography]);

  const { activeSentenceIndex, activeSentence, localProgress, activeWordLimit } = useMemo(() => {
    if (sentenceTimings.length === 0) {
      return {
        activeSentenceIndex: 0,
        activeSentence: {
          text: currentEra.narration,
          words: currentEra.narration.split(' '),
          startRatio: 0,
          endRatio: 1,
        },
        localProgress: narrationProgress,
        activeWordLimit: 0,
      };
    }

    let idx = sentenceTimings.findIndex(
      (s, i) =>
        narrationProgress >= s.startRatio &&
        (narrationProgress < s.endRatio || i === sentenceTimings.length - 1),
    );
    if (idx === -1) {
      idx = narrationProgress >= 1 ? sentenceTimings.length - 1 : 0;
    }

    const sentence = sentenceTimings[idx];
    const span = Math.max(0.001, sentence.endRatio - sentence.startRatio);
    const local =
      narrationProgress <= 0
        ? 0
        : narrationProgress >= 1
          ? 1
          : Math.min(1, Math.max(0, (narrationProgress - sentence.startRatio) / span));

    const limit =
      local <= 0
        ? 0
        : local >= 1
          ? sentence.words.length
          : Math.max(1, Math.ceil(local * sentence.words.length));

    return {
      activeSentenceIndex: idx,
      activeSentence: sentence,
      localProgress: local,
      activeWordLimit: limit,
    };
  }, [currentEra.narration, narrationProgress, sentenceTimings]);

  // Active target coordinate on the 1000x720 map for Joni + glowing spotlight ring
  const activeTargetPoint: Point | null = useMemo(() => {
    if (!started) return null;
    const targets = currentEra.sentenceTargets;
    if (!targets || targets.length === 0) {
      return [currentEra.focus.cx, currentEra.focus.cy];
    }
    const entry = targets[Math.min(activeSentenceIndex, targets.length - 1)];
    if (entry.midPoint && localProgress >= 0.48) {
      return entry.midPoint;
    }
    return entry.point;
  }, [started, currentEra, activeSentenceIndex, localProgress]);

  const isOpeningShout = started && eraIndex === 0 && activeSentenceIndex === 0;

  const isClosingSungkem =
    started &&
    eraIndex === ERAS.length - 1 &&
    sentenceTimings.length > 0 &&
    activeSentenceIndex >= sentenceTimings.length - 1 &&
    narrationProgress >= sentenceTimings[sentenceTimings.length - 1].startRatio;

  // Project target point to screen coords, place Joni nearby (or center-stage for shout/sungkem)
  const mascotPlacement = useMemo(() => {
    if (!started || !activeTargetPoint) {
      const originX = mapView.width * 0.5;
      const originY = mapView.height * 0.34;
      return { x: originX, y: originY, angle: 0, lookX: 0, lookY: 0 };
    }

    if (isOpeningShout) {
      const centerX = mapView.width * 0.5;
      const centerY = Math.max(152, mapView.height - 296);
      return { x: centerX, y: centerY, angle: 0, lookX: 0, lookY: -0.15 };
    }

    if (isClosingSungkem) {
      const centerX = mapView.width * 0.5;
      const centerY = Math.max(150, mapView.height - 286);
      return { x: centerX, y: centerY, angle: 0, lookX: 0, lookY: 0.28 };
    }

    const targetScreenX = activeTargetPoint[0] * mapView.scale + mapView.tx;
    const targetScreenY = activeTargetPoint[1] * mapView.scale + mapView.ty;

    const placeLeft = targetScreenX > mapView.width * 0.46;
    const placeAbove = targetScreenY > mapView.height * 0.44;
    const offsetX = placeLeft ? -96 : 96;
    const offsetY = placeAbove ? -76 : 72;

    const rawX = targetScreenX + offsetX;
    const rawY = targetScreenY + offsetY;

    const minY = mapView.width < 640 ? 152 : 138;
    const maxY = Math.max(minY + 40, mapView.height - 214);
    const maxRight = mapView.width - 58;
    const clampedX = Math.max(58, Math.min(maxRight, rawX));
    const clampedY = Math.max(minY, Math.min(maxY, rawY));

    const dx = targetScreenX - clampedX;
    const dy = targetScreenY - clampedY;
    const angle = (Math.atan2(dy, dx) * 180) / Math.PI;

    const dist = Math.hypot(dx, dy);
    const intensity = Math.min(1, dist / 120);
    const lookX = dist > 1 ? (dx / dist) * intensity : 0;
    const lookY = dist > 1 ? (dy / dist) * intensity : 0;

    return { x: clampedX, y: clampedY, angle, lookX, lookY };
  }, [started, activeTargetPoint, mapView, isOpeningShout, isClosingSungkem]);

  return (
    <main ref={stageRef} className="sea-backdrop relative h-full w-full overflow-hidden text-slate-50 select-none">
      {/* Top hairline progress bar */}
      <div className="pointer-events-none absolute top-0 right-0 left-0 z-30 h-[3px] bg-white/10">
        <div
          className="h-full origin-left transition-transform duration-1000 ease-out"
          style={{
            transform: `scaleX(${progressFraction})`,
            background: LOCKED_PRESET.palette.progressGradient,
          }}
        />
      </div>

      {/* Oceanic grid & purely non-interactive 60 FPS map canvas */}
      <div className="sea-grid pointer-events-none absolute inset-0 opacity-20" />
      <div className="pointer-events-none relative h-full w-full">
        <StoryMap
          story={ACTIVE_STORY}
          era={currentEra}
          eraIndex={eraIndex}
          prevEraIndex={prevEraIndex}
          morphTriggerId={morphTriggerId}
          hasBoundaryMorph={hasBoundaryMorph}
          paused={isPaused}
          showCallouts={showCallouts}
          activeTargetPoint={activeTargetPoint}
          onComputedTransform={handleComputedTransform}
          onMorphMilestone={handleMorphMilestone}
        />
      </div>

      {/* GPU-composited drifting clouds, bottom sea waves & compass rose */}
      <AtmosphericBackdrop />

      <div className="map-vignette pointer-events-none absolute inset-0 z-10" />
      <SparkleCanvas burst={burst} />

      {/* Floating Map-Roaming Joni (or Javanese Sungkem Closing Pose) */}
      {started && (
        <div
          className="pointer-events-none absolute top-0 left-0 z-20 will-change-transform"
          style={{
            transform: `translate3d(${mascotPlacement.x.toFixed(1)}px, ${mascotPlacement.y.toFixed(1)}px, 0) translate(-50%, -50%)`,
            transition: `transform 1.15s ${LOCKED_PRESET.easings.cameraCss}`,
          }}
        >
          <NarratorMascot
            visible={started}
            talking={isTalking}
            amplitude={narrationAmplitude}
            pointingAngle={mascotPlacement.angle}
            lookX={mascotPlacement.lookX}
            lookY={mascotPlacement.lookY}
            pose={isClosingSungkem ? 'sungkem' : isOpeningShout ? 'shout' : 'point'}
          />
        </div>
      )}

      {/* Opening Mystery Hook Banner above Subtitles (Era 1 Hook Sentences) */}
      {started && eraIndex === 0 && activeSentenceIndex <= 1 && (
        <div className="pointer-events-none fixed right-4 bottom-[188px] left-4 z-20 flex justify-center sm:bottom-[198px]">
          <div className="animate-cta-reveal max-w-md rounded-xl border border-[#ffd23f]/55 bg-[#061822]/94 px-4 py-2 text-center shadow-2xl">
            <p className="text-[10px] font-bold tracking-[0.16em] text-[#ff8589] uppercase">
              Misteri Sejarah Pemalang
            </p>
            <p className="mt-0.5 text-sm font-extrabold tracking-tight text-[#ffd23f] sm:text-base">
              Tunggu dulu, seriusan?! Dulu Pemalang itu cuma 5 distrik?!
            </p>
          </div>
        </div>
      )}

      {/* Closing Like · Follow · Komen Prompt Bar above Subtitles during Sungkem */}
      {isClosingSungkem && (
        <div className="pointer-events-none fixed right-4 bottom-[196px] left-4 z-20 flex justify-center sm:bottom-[198px]">
          <div className="animate-cta-reveal inline-flex flex-wrap items-center justify-center gap-3 rounded-xl border border-[#ffd23f]/50 bg-[#061822]/92 px-4 py-1.5 text-xs font-bold text-[#ffd23f] shadow-xl">
            <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
              <Heart className="h-3.5 w-3.5 fill-[#ff5a5f] text-[#ff5a5f]" />
              <span>Like</span>
            </span>
            <span className="text-sky-200/40" aria-hidden="true">·</span>
            <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
              <UserPlus className="h-3.5 w-3.5 text-[#34d399]" />
              <span>Follow</span>
            </span>
            <span className="text-sky-200/40" aria-hidden="true">·</span>
            <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
              <MessageCircle className="h-3.5 w-3.5 text-[#ffd23f]" />
              <span>Komen Daerahmu!</span>
            </span>
          </div>
        </div>
      )}

      {/* Top-Left Editorial Header with Smooth Chapter Entry + Lightweight Controls */}
      <header className="pointer-events-none absolute top-5 right-20 left-5 z-20 sm:top-6 sm:right-28 sm:left-7">
        <div key={currentEra.id} className="animate-header-reveal max-w-xl">
          <div className="flex items-center gap-2 text-xs font-semibold tracking-wide text-sky-200/85">
            <span>Geografi</span>
            <span aria-hidden="true">·</span>
            <span>{ACTIVE_STORY.geoHeaderLabel}</span>
            <span aria-hidden="true">·</span>
            <span className="font-mono text-emerald-300 tabular-nums">{currentEra.badge}</span>
          </div>

          <div className="mt-1 flex flex-wrap items-baseline gap-3">
            <h1 className="text-2xl font-extrabold tracking-tight text-[#ffd23f] drop-shadow-[0_3px_12px_rgba(0,0,0,0.8)] sm:text-4xl">
              {currentEra.year}
            </h1>
            {!currentEra.hideDistrictCount && (
              <span className="font-mono text-xs font-bold text-slate-200 tabular-nums sm:text-sm">
                {currentEra.districtCount} Kecamatan Aktif
              </span>
            )}
          </div>

          <p className="mt-1 text-xs leading-relaxed font-medium text-slate-100/90 drop-shadow-[0_2px_8px_rgba(0,0,0,0.9)] sm:text-sm">
            {currentEra.subtitle}
          </p>
        </div>

        {started && (
          <div className="pointer-events-auto mt-2.5 flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={togglePause}
              className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border border-sky-200/25 bg-[#061822]/90 px-2.5 py-1 text-[11px] font-semibold whitespace-nowrap text-sky-100 transition-colors duration-150 hover:border-[#ffd23f]/60 hover:text-[#ffd23f] focus-visible:ring-2 focus-visible:ring-[#ffd23f] focus-visible:outline-none"
            >
              {isPaused ? (
                <Play className="h-3 w-3 text-[#ffd23f]" />
              ) : (
                <Pause className="h-3 w-3 text-[#ffd23f]" />
              )}
              <span>{isPaused ? 'Lanjut' : 'Jeda'}</span>
            </button>

            <button
              type="button"
              onClick={handleReplay}
              className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border border-sky-200/25 bg-[#061822]/90 px-2.5 py-1 text-[11px] font-semibold whitespace-nowrap text-sky-100 transition-colors duration-150 hover:border-[#ffd23f]/60 hover:text-[#ffd23f] focus-visible:ring-2 focus-visible:ring-[#ffd23f] focus-visible:outline-none"
            >
              <RotateCcw className="h-3 w-3 text-sky-300" />
              <span>Ulang</span>
            </button>

            <button
              type="button"
              onClick={handleJumpToEnd}
              className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border border-sky-200/25 bg-[#061822]/90 px-2.5 py-1 text-[11px] font-semibold whitespace-nowrap text-sky-100 transition-colors duration-150 hover:border-[#ffd23f]/60 hover:text-[#ffd23f] focus-visible:ring-2 focus-visible:ring-[#ffd23f] focus-visible:outline-none"
            >
              <SkipForward className="h-3 w-3 text-[#34d399]" />
              <span>Ke Akhir</span>
            </button>

            <button
              type="button"
              onClick={() => {
                if (!isPausedRef.current) {
                  pausePlayback();
                }
                setMp4ModalOpen(true);
              }}
              className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border border-[#ffd23f]/45 bg-[#061822]/90 px-2.5 py-1 text-[11px] font-bold whitespace-nowrap text-[#ffd23f] transition-colors duration-150 hover:border-[#ffd23f] hover:bg-[#ffd23f]/15 focus-visible:ring-2 focus-visible:ring-[#ffd23f] focus-visible:outline-none"
            >
              <Film className="h-3 w-3" />
              <span>Unduh MP4</span>
            </button>

            <button
              type="button"
              onClick={toggleFullscreen}
              className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border border-[#ffd23f]/45 bg-[#061822]/90 px-2.5 py-1 text-[11px] font-bold whitespace-nowrap text-[#ffd23f] transition-colors duration-150 hover:border-[#ffd23f] hover:bg-[#ffd23f]/15 focus-visible:ring-2 focus-visible:ring-[#ffd23f] focus-visible:outline-none"
            >
              {isFullscreen ? (
                <Minimize className="h-3 w-3" />
              ) : (
                <Maximize className="h-3 w-3" />
              )}
              <span>{isFullscreen ? 'Keluar Layar Penuh' : 'Layar Penuh'}</span>
            </button>
          </div>
        )}
      </header>

      {/* Paused Overlay Indicator */}
      {started && isPaused && (
        <div className="pointer-events-none absolute inset-0 z-[25] flex items-center justify-center">
          <div className="rounded-xl border border-sky-200/25 bg-[#061822]/92 px-5 py-3 text-center shadow-2xl">
            <div className="mx-auto mb-1 flex h-8 w-8 items-center justify-center rounded-full bg-[#ffd23f]/15 text-[#ffd23f]">
              <Pause className="h-4 w-4" />
            </div>
            <p className="text-sm font-bold text-white">Dijeda</p>
            <p className="mt-0.5 text-[11px] font-medium text-sky-200/80">
              Tekan Lanjut di kiri atas untuk meneruskan
            </p>
          </div>
        </div>
      )}

      {/* Brief Replay Feedback Toast */}
      {started && replayNotice && (
        <div className="pointer-events-none absolute top-5 left-1/2 z-30 -translate-x-1/2">
          <div className="inline-flex items-center gap-1.5 rounded-lg border border-[#ffd23f]/40 bg-[#061822]/92 px-3 py-1.5 text-xs font-semibold text-[#ffd23f] shadow-lg">
            <RotateCcw className="h-3.5 w-3.5" />
            <span>Mengulang dari awal</span>
          </div>
        </div>
      )}

      {/* Bottom Cinematic Sentence-by-Sentence Borderless Subtitle Scrim */}
      <footer className="pointer-events-none absolute right-0 bottom-0 left-0 z-20 bg-gradient-to-t from-[#02080d]/98 via-[#030d14]/82 to-transparent px-5 pt-24 pb-14 sm:px-8 sm:pb-16">
        <div className="mx-auto max-w-3xl text-center sm:text-left">
          {audioError && (
            <p className="mb-1.5 text-[11px] font-medium text-amber-200/85">
              Subtitle otomatis aktif · {audioError}
            </p>
          )}

          <p className="mb-1.5 text-[11px] font-semibold tracking-wide text-sky-200/75">
            {LOCKED_PRESET.voice.mascotName} · {LOCKED_PRESET.voice.mascotRole}
          </p>

          <p
            key={`${currentEra.id}-sentence-${activeSentenceIndex}`}
            className="animate-sentence-reveal m-0 text-base leading-relaxed font-semibold tracking-[-0.01em] text-balance drop-shadow-[0_2px_12px_rgba(0,0,0,0.96)] sm:text-[21px] sm:leading-[1.55]"
          >
            {activeSentence.words.map((word, idx) => {
              const spoken = idx < activeWordLimit;
              const isCurrentWord = idx === activeWordLimit - 1 && isTalking;
              const emphasis = getSubtitleWordEmphasis(word, eraIndex, activeSentenceIndex);
              const displayWord =
                emphasis === 'hook-alert' && eraIndex === 0 && activeSentenceIndex <= 1
                  ? word.toUpperCase()
                  : word;

              let wordClass = 'text-slate-200/45';
              if (isCurrentWord) {
                wordClass =
                  emphasis === 'hook-alert'
                    ? 'font-extrabold text-[#ff9a9e] drop-shadow-[0_0_12px_rgba(255,90,95,0.55)]'
                    : 'font-extrabold text-[#ffe680] drop-shadow-[0_0_12px_rgba(255,210,63,0.48)]';
              } else if (spoken) {
                wordClass =
                  emphasis === 'hook-alert'
                    ? 'font-extrabold text-[#ff8589] drop-shadow-[0_2px_10px_rgba(255,90,95,0.42)]'
                    : emphasis === 'hook-gold'
                      ? 'font-extrabold text-[#ffd23f] drop-shadow-[0_2px_10px_rgba(255,210,63,0.32)]'
                      : 'text-white drop-shadow-[0_0_8px_rgba(255,210,63,0.16)]';
              } else if (emphasis === 'hook-alert') {
                wordClass = 'font-bold text-[#ff8589]/70';
              } else if (emphasis === 'hook-gold') {
                wordClass = 'font-bold text-[#ffd23f]/65';
              }

              return (
                <span
                  key={`${currentEra.id}-${activeSentenceIndex}-w-${idx}`}
                  className={`transition-colors duration-200 ${wordClass}`}
                >
                  {displayWord}
                  {idx < activeSentence.words.length - 1 ? ' ' : ''}
                </span>
              );
            })}
          </p>

          {/* Sleek segmented sentence progress hairlines */}
          <div className="mt-3 flex items-center gap-1.5" aria-hidden="true">
            {sentenceTimings.map((seg, sIdx) => {
              const fill =
                sIdx < activeSentenceIndex
                  ? 1
                  : sIdx === activeSentenceIndex
                    ? localProgress
                    : 0;
              return (
                <div
                  key={`${currentEra.id}-seg-${seg.startRatio}-${sIdx}`}
                  className="h-[2px] flex-1 overflow-hidden rounded-full bg-white/12"
                >
                  <div
                    className="h-full origin-left bg-gradient-to-r from-[#34d399]/90 via-[#ffd23f] to-[#38bdf8]/90 transition-transform duration-100 ease-linear"
                    style={{ transform: `scaleX(${fill})` }}
                  />
                </div>
              );
            })}
          </div>
        </div>
      </footer>

      {/* Single-Tap Intro Curtain featuring Joni's greeting & mystery hook */}
      {!started && (
        <div
          role="button"
          tabIndex={0}
          onClick={handleStart}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              handleStart();
            }
          }}
          className="sea-backdrop absolute inset-0 z-40 flex cursor-pointer items-center justify-center p-6 focus-visible:ring-2 focus-visible:ring-[#ffd23f] focus-visible:outline-none"
        >
          <div className="w-full max-w-md text-center">
            <div className="mx-auto mb-3 flex justify-center">
              <NarratorMascot
                visible={true}
                talking={false}
                amplitude={0}
                lookX={mascotPlacement.lookX}
                lookY={mascotPlacement.lookY}
                size="lg"
              />
            </div>
            <p className="text-xs font-bold tracking-[0.2em] text-sky-300 uppercase">
              {ACTIVE_STORY.intro.eyebrow}
            </p>
            <h2 className="mt-2 text-3xl font-extrabold tracking-tight text-[#ffd23f] drop-shadow-[0_4px_18px_rgba(0,0,0,0.6)] sm:text-4xl">
              {ACTIVE_STORY.intro.title}
            </h2>
            {ACTIVE_STORY.intro.hookLine && (
              <div className="mt-3.5 rounded-xl border border-[#ffd23f]/45 bg-[#061822]/90 px-4 py-2.5 text-center shadow-lg">
                {ACTIVE_STORY.intro.hookTag && (
                  <p className="text-[10px] font-bold tracking-[0.16em] text-[#ff8589] uppercase">
                    {ACTIVE_STORY.intro.hookTag}
                  </p>
                )}
                <p className="mt-0.5 text-sm leading-snug font-extrabold text-[#ffd23f] sm:text-base">
                  {ACTIVE_STORY.intro.hookLine}
                </p>
              </div>
            )}
            <p className="mt-3 text-sm leading-relaxed font-medium text-sky-100/90 sm:text-base">
              {ACTIVE_STORY.intro.leadBeforeName}
              <span className="font-bold text-[#ffd23f]">{LOCKED_PRESET.voice.mascotName}</span>
              {ACTIVE_STORY.intro.leadAfterName}
            </p>

            <p className="mt-7 inline-block border-b border-[#ffd23f]/60 pb-1 text-sm font-bold tracking-wide text-[#ffd23f] transition-opacity hover:opacity-85">
              {ACTIVE_STORY.intro.ctaLabel}
            </p>

            <div className="mt-5 flex flex-wrap items-center justify-center gap-2.5">
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  handleJumpToEnd();
                }}
                className="inline-flex cursor-pointer items-center gap-2 rounded-xl border border-sky-200/30 bg-[#061822]/90 px-4 py-2.5 text-xs font-bold whitespace-nowrap text-sky-100 transition-colors hover:border-[#ffd23f]/60 hover:text-[#ffd23f] focus-visible:ring-2 focus-visible:ring-[#ffd23f] focus-visible:outline-none"
              >
                <SkipForward className="h-3.5 w-3.5 text-[#34d399]" />
                <span>Langsung ke Akhir</span>
              </button>

              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setMp4ModalOpen(true);
                }}
                className="inline-flex cursor-pointer items-center gap-2 rounded-xl border border-[#ffd23f]/40 bg-[#061822]/90 px-4 py-2.5 text-xs font-bold whitespace-nowrap text-[#ffd23f] transition-colors hover:border-[#ffd23f] hover:bg-[#ffd23f]/15 focus-visible:ring-2 focus-visible:ring-[#ffd23f] focus-visible:outline-none"
              >
                <Film className="h-3.5 w-3.5" />
                <span>Ekspor Video MP4</span>
              </button>
            </div>
          </div>
        </div>
      )}

      <Mp4ExportModal open={mp4ModalOpen} onClose={() => setMp4ModalOpen(false)} />
    </main>
  );
}
