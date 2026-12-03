import { LOCKED_PRESET } from '../story/lockedPreset';

let audioCtx: AudioContext | null = null;
let activeAudioEl: HTMLAudioElement | null = null;
let activeBufferSource: AudioBufferSourceNode | null = null;

interface CachedAudioPayload {
  bytes: Uint8Array;
  mimeType: string;
  blobUrl: string;
}

export interface SentenceTiming {
  text: string;
  words: string[];
  startRatio: number;
  endRatio: number;
}

const audioPayloadCache = new Map<string, CachedAudioPayload>();
const audioFetchInFlight = new Map<string, Promise<CachedAudioPayload>>();
const decodedAudioBufferCache = new Map<string, AudioBuffer>();
const sentenceTimingsCache = new Map<string, SentenceTiming[]>();

function getTtsCacheKey(text: string, styleOverride?: string): string {
  return styleOverride ? `${text}::${styleOverride}` : text;
}

function getAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  const Ctx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctx) return null;
  if (!audioCtx) {
    audioCtx = new Ctx();
  }
  if (audioCtx.state === 'suspended') {
    audioCtx.resume().catch(() => {});
  }
  return audioCtx;
}

export function warmUpAudio(): void {
  const ctx = getAudioContext();
  if (!ctx) return;
  if (ctx.state === 'suspended') {
    ctx.resume().catch(() => {});
  }
  // Play a 1-sample silent buffer inside user gesture so Web Audio remains unlocked in iframes
  try {
    const silent = ctx.createBuffer(1, 1, 22050);
    const src = ctx.createBufferSource();
    src.buffer = silent;
    src.connect(ctx.destination);
    src.start(0);
  } catch {
    // Ignore warm-up error
  }
}

export function playChime(type: 'start' | 'split' | 'transfer' | 'finale' | 'click'): void {
  const ctx = getAudioContext();
  if (!ctx) return;

  const now = ctx.currentTime;
  const notesMap: Record<typeof type, number[]> = {
    start: [523.25, 659.25, 783.99],
    split: [587.33, 739.99, 880],
    transfer: [440, 392, 349.23],
    finale: [523.25, 659.25, 783.99, 1046.5],
    click: [698.46],
  };

  const notes = notesMap[type];
  notes.forEach((freq, idx) => {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = type === 'transfer' ? 'triangle' : 'sine';
    osc.frequency.setValueAtTime(freq, now + idx * 0.085);

    const startTime = now + idx * 0.085;
    const duration = type === 'click' ? 0.12 : 0.36;
    gain.gain.setValueAtTime(0.001, startTime);
    gain.gain.exponentialRampToValueAtTime(type === 'click' ? 0.05 : 0.065, startTime + 0.025);
    gain.gain.exponentialRampToValueAtTime(0.001, startTime + duration);

    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(startTime);
    osc.stop(startTime + duration + 0.02);
  });
}

/**
 * Splits narration prose into clean sentences while protecting common Indonesian
 * abbreviations (e.g. "No.", "PP.") and merging ultra-short exclamations like "Taraa!".
 */
export function splitIntoSentences(text: string): string[] {
  const normalized = text.trim().replace(/\s+/g, ' ');
  if (!normalized) return [];

  // Temporarily mask periods after common abbreviations so "PP No. 16" stays intact
  const masked = normalized.replace(/\b(No|PP|Kep|Perda|dl|dll|dsb|hal|th)\./gi, '$1__DOT__');
  const rawParts = masked
    .split(/(?<=[.!?])\s+/)
    .map((part) => part.replace(/__DOT__/g, '.').trim())
    .filter(Boolean);

  if (rawParts.length <= 1) return rawParts;

  // Merge single-word exclamations (like "Taraa!") into the following sentence for visual poise
  const merged: string[] = [];
  for (let i = 0; i < rawParts.length; i++) {
    const current = rawParts[i];
    const wordCount = current.split(/\s+/).filter(Boolean).length;
    if (wordCount <= 2 && i + 1 < rawParts.length) {
      rawParts[i + 1] = `${current} ${rawParts[i + 1]}`;
    } else {
      merged.push(current);
    }
  }

  return merged;
}

function computeSentenceWeights(sentences: string[]): number[] {
  return sentences.map((s) => {
    const charWeight = s.replace(/\s+/g, '').length;
    const internalPauses = (s.match(/[,;—:]/g) ?? []).length * 4;
    return Math.max(8, charWeight + internalPauses + 6);
  });
}

export function computeFallbackSentenceTimings(text: string): SentenceTiming[] {
  const sentences = splitIntoSentences(text);
  if (sentences.length === 0) return [];

  const weights = computeSentenceWeights(sentences);
  const total = weights.reduce((sum, w) => sum + w, 0);

  let cursor = 0;
  return sentences.map((sentence, idx) => {
    const startRatio = cursor;
    const share = weights[idx] / total;
    const endRatio = idx === sentences.length - 1 ? 1 : Math.min(1, cursor + share);
    cursor = endRatio;
    return {
      text: sentence,
      words: sentence.split(/\s+/).filter(Boolean),
      startRatio,
      endRatio,
    };
  });
}

/**
 * Scans decoded AudioBuffer energy in 20ms frames to detect actual silence/breath pauses
 * near expected sentence boundaries, snapping subtitle switches to natural AI breathing rhythm.
 */
export function analyzeAudioBufferSentenceTimings(
  text: string,
  buffer: AudioBuffer,
): SentenceTiming[] {
  const cached = sentenceTimingsCache.get(text);
  if (cached) return cached;

  const fallback = computeFallbackSentenceTimings(text);
  if (fallback.length <= 1 || buffer.duration <= 0.4) {
    sentenceTimingsCache.set(text, fallback);
    return fallback;
  }

  const channel = buffer.getChannelData(0);
  const sampleRate = buffer.sampleRate;
  const frameSize = Math.max(1, Math.floor(sampleRate * 0.02)); // 20ms frames
  const frameCount = Math.floor(channel.length / frameSize);
  if (frameCount < 20) {
    sentenceTimingsCache.set(text, fallback);
    return fallback;
  }

  const rmsFrames = new Float32Array(frameCount);
  let peakRms = 0;
  for (let f = 0; f < frameCount; f++) {
    let sumSq = 0;
    const offset = f * frameSize;
    for (let i = 0; i < frameSize; i++) {
      const sample = channel[offset + i];
      sumSq += sample * sample;
    }
    const rms = Math.sqrt(sumSq / frameSize);
    rmsFrames[f] = rms;
    if (rms > peakRms) peakRms = rms;
  }

  if (peakRms <= 0.002) {
    sentenceTimingsCache.set(text, fallback);
    return fallback;
  }

  const speechThreshold = Math.max(0.008, peakRms * 0.065);
  let firstSpeechFrame = 0;
  let lastSpeechFrame = frameCount - 1;

  for (let f = 0; f < frameCount; f++) {
    if (rmsFrames[f] >= speechThreshold) {
      firstSpeechFrame = f;
      break;
    }
  }
  for (let f = frameCount - 1; f >= firstSpeechFrame; f--) {
    if (rmsFrames[f] >= speechThreshold) {
      lastSpeechFrame = f;
      break;
    }
  }

  const speechStartRatio = Math.max(0, (firstSpeechFrame - 1) / frameCount);
  const speechEndRatio = Math.min(1, (lastSpeechFrame + 2) / frameCount);
  const activeSpan = Math.max(0.2, speechEndRatio - speechStartRatio);

  // Locate quiet breath pauses (at least ~100ms = 5 frames of low energy)
  const pauseThreshold = Math.max(0.01, peakRms * 0.095);
  const breathCenters: { ratio: number; score: number }[] = [];
  let runStart = -1;

  for (let f = firstSpeechFrame; f <= lastSpeechFrame; f++) {
    if (rmsFrames[f] < pauseThreshold) {
      if (runStart === -1) runStart = f;
    } else if (runStart !== -1) {
      const runLen = f - runStart;
      if (runLen >= 5) {
        const centerFrame = (runStart + f - 1) / 2;
        const avgEnergy =
          rmsFrames.slice(runStart, f).reduce((a, b) => a + b, 0) / Math.max(1, runLen);
        breathCenters.push({
          ratio: centerFrame / frameCount,
          score: runLen / Math.max(0.001, avgEnergy + 0.005),
        });
      }
      runStart = -1;
    }
  }

  const sentences = splitIntoSentences(text);
  const weights = computeSentenceWeights(sentences);
  const totalWeight = weights.reduce((sum, w) => sum + w, 0);

  const boundaries: number[] = [0];
  let cumulativeWeight = 0;

  for (let i = 0; i < sentences.length - 1; i++) {
    cumulativeWeight += weights[i];
    const targetRatio = speechStartRatio + (cumulativeWeight / totalWeight) * activeSpan;
    const prevBoundary = boundaries[boundaries.length - 1];
    const minAllowed = Math.max(prevBoundary + 0.08, targetRatio - 0.14);
    const maxAllowed = Math.min(speechEndRatio - 0.08, targetRatio + 0.14);

    let bestPauseRatio = targetRatio;
    let bestScore = -1;

    for (const pause of breathCenters) {
      if (pause.ratio >= minAllowed && pause.ratio <= maxAllowed) {
        const proximityBoost = 1 - Math.abs(pause.ratio - targetRatio) / 0.18;
        const combined = pause.score * (0.45 + 0.55 * proximityBoost);
        if (combined > bestScore) {
          bestScore = combined;
          bestPauseRatio = pause.ratio;
        }
      }
    }

    boundaries.push(Math.max(prevBoundary + 0.06, Math.min(0.94, bestPauseRatio)));
  }

  boundaries.push(1);

  const calibrated = sentences.map((sentence, idx) => ({
    text: sentence,
    words: sentence.split(/\s+/).filter(Boolean),
    startRatio: boundaries[idx],
    endRatio: boundaries[idx + 1],
  }));

  sentenceTimingsCache.set(text, calibrated);
  return calibrated;
}

function decodeBase64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function fetchTtsOnce(text: string, styleOverride?: string): Promise<CachedAudioPayload> {
  const res = await fetch('/api/tts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      text,
      voiceName: LOCKED_PRESET.voice.voiceName,
      style: styleOverride || LOCKED_PRESET.voice.style,
    }),
  });

  const data = (await res.json().catch(() => ({}))) as {
    audioBase64?: string;
    mimeType?: string;
    error?: string;
  };

  if (!res.ok || !data.audioBase64) {
    const err = new Error(data.error || `Gagal memuat suara AI (HTTP ${res.status}).`) as Error & {
      status?: number;
    };
    err.status = res.status;
    throw err;
  }

  const mimeType = data.mimeType || 'audio/wav';
  const bytes = decodeBase64ToBytes(data.audioBase64);
  const blob = new Blob([bytes.buffer as ArrayBuffer], { type: mimeType });
  const blobUrl = URL.createObjectURL(blob);

  return { bytes, mimeType, blobUrl };
}

export async function fetchAiNarrationAudio(
  text: string,
  styleOverride?: string,
): Promise<CachedAudioPayload> {
  const cacheKey = getTtsCacheKey(text, styleOverride);
  const cached = audioPayloadCache.get(cacheKey);
  if (cached) return cached;

  const existing = audioFetchInFlight.get(cacheKey);
  if (existing) return existing;

  const job = (async () => {
    let lastErr: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const payload = await fetchTtsOnce(text, styleOverride);
        audioPayloadCache.set(cacheKey, payload);
        return payload;
      } catch (err) {
        lastErr = err;
        const status = (err as { status?: number })?.status;
        if (status === 429 || status === 401 || status === 403 || status === 400) {
          break;
        }
        if (attempt === 0) {
          await new Promise((r) => setTimeout(r, 700));
        }
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error('Gagal menghubungi layanan suara AI.');
  })();

  audioFetchInFlight.set(cacheKey, job);
  try {
    return await job;
  } finally {
    audioFetchInFlight.delete(cacheKey);
  }
}

export function prefetchAiNarration(text: string, styleOverride?: string): void {
  const cacheKey = getTtsCacheKey(text, styleOverride);
  if (!text || audioPayloadCache.has(cacheKey) || audioFetchInFlight.has(cacheKey)) return;
  fetchAiNarrationAudio(text, styleOverride)
    .then(async (payload) => {
      const ctx = getAudioContext();
      if (ctx && !decodedAudioBufferCache.has(cacheKey)) {
        try {
          const decoded = await ctx.decodeAudioData(payload.bytes.slice().buffer);
          decodedAudioBufferCache.set(cacheKey, decoded);
          analyzeAudioBufferSentenceTimings(text, decoded);
        } catch {
          // Will decode or fall back when played
        }
      }
    })
    .catch(() => {});
}

export function stopAiAudio(): void {
  if (activeBufferSource) {
    activeBufferSource.onended = null;
    try {
      activeBufferSource.stop();
    } catch {
      // Ignore already stopped source
    }
    try {
      activeBufferSource.disconnect();
    } catch {
      // Ignore disconnect error
    }
    activeBufferSource = null;
  }

  if (activeAudioEl) {
    activeAudioEl.onplay = null;
    activeAudioEl.onended = null;
    activeAudioEl.onerror = null;
    activeAudioEl.pause();
    activeAudioEl.currentTime = 0;
    activeAudioEl.removeAttribute('src');
    activeAudioEl.load();
    activeAudioEl = null;
  }
}

export interface NarrationCallbacks {
  startAtLastSentence?: boolean;
  styleOverride?: string;
  onStart?: () => void;
  onTimingsReady?: (timings: SentenceTiming[]) => void;
  onProgress?: (progress: number, amplitude: number) => void;
  onComplete?: () => void;
  onError?: (message: string) => void;
}

export interface NarrationController {
  cancel: () => void;
  pause: () => void;
  resume: () => void;
}

/**
 * Fallback timed subtitle choreography when AI TTS quota is exhausted:
 * paces words naturally per sentence and supports clean pause/resume.
 */
export function startTimedSubtitlePlayback(
  text: string,
  callbacks: Omit<NarrationCallbacks, 'onError'>,
): NarrationController {
  stopAiAudio();

  const timings = computeFallbackSentenceTimings(text);
  callbacks.onTimingsReady?.(timings);
  callbacks.onStart?.();

  const totalDurationMs = Math.max(
    LOCKED_PRESET.timings.fallbackMinDurationMs,
    text.trim().length * LOCKED_PRESET.timings.fallbackCharsPerMs,
  );
  const startRatio =
    callbacks.startAtLastSentence && timings.length > 1
      ? timings[timings.length - 1].startRatio
      : 0;
  let elapsedBeforePauseMs = startRatio * totalDurationMs;
  let segmentStartMs = performance.now();
  let paused = false;
  let cancelled = false;
  let completed = false;
  let rafId = 0;

  const tick = (now: number) => {
    if (cancelled || paused || completed) return;
    const elapsed = elapsedBeforePauseMs + (now - segmentStartMs);
    const ratio = Math.min(1, elapsed / totalDurationMs);

    const activeSeg = timings.find((s) => ratio >= s.startRatio && ratio <= s.endRatio);
    const nearBoundary =
      activeSeg &&
      (ratio - activeSeg.startRatio < 0.015 || activeSeg.endRatio - ratio < 0.015);
    const amp =
      ratio >= 1 || nearBoundary
        ? 0.04
        : 0.28 + 0.34 * Math.abs(Math.sin(elapsed * 0.013)) + 0.14 * Math.sin(elapsed * 0.031);

    callbacks.onProgress?.(ratio, Math.min(0.85, Math.max(0, amp)));

    if (ratio < 1) {
      rafId = requestAnimationFrame(tick);
    } else {
      completed = true;
      callbacks.onProgress?.(1, 0);
      callbacks.onComplete?.();
    }
  };

  rafId = requestAnimationFrame(tick);

  return {
    cancel: () => {
      cancelled = true;
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
    },
    pause: () => {
      if (cancelled || paused || completed) return;
      paused = true;
      elapsedBeforePauseMs += performance.now() - segmentStartMs;
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      const ratio = Math.min(1, elapsedBeforePauseMs / totalDurationMs);
      callbacks.onProgress?.(ratio, 0);
    },
    resume: () => {
      if (cancelled || !paused || completed) return;
      paused = false;
      segmentStartMs = performance.now();
      callbacks.onStart?.();
      rafId = requestAnimationFrame(tick);
    },
  };
}

/**
 * Plays natural human-like Gemini TTS audio via /api/tts using unlocked Web Audio API
 * connected to an AnalyserNode for real-time voice amplitude tracking and breath-pause
 * sentence segmentation, with full pause/resume and HTMLAudioElement fallback.
 */
export function startAiNarration(
  text: string,
  callbacks: NarrationCallbacks,
): NarrationController {
  stopAiAudio();

  let cancelled = false;
  let completed = false;
  let paused = false;
  let rafId = 0;
  let smoothedAmplitude = 0;

  let activeCtx: AudioContext | null = null;
  let decodedBuffer: AudioBuffer | null = null;
  let offsetSec = 0;
  let segmentStartCtxTime = 0;
  let activeAnalyser: AnalyserNode | null = null;
  let htmlAudioEl: HTMLAudioElement | null = null;
  let pendingBlobUrl: string | null = null;

  const cleanupRaf = () => {
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
  };

  const finish = () => {
    if (cancelled || completed) return;
    completed = true;
    cleanupRaf();
    callbacks.onProgress?.(1, 0);
    callbacks.onComplete?.();
  };

  const startWebAudioFromOffset = (ctx: AudioContext, buffer: AudioBuffer, startOffset: number) => {
    if (cancelled || completed || paused) return;
    const duration = Math.max(0.1, buffer.duration);
    if (startOffset >= duration - 0.02) {
      finish();
      return;
    }

    const source = ctx.createBufferSource();
    source.buffer = buffer;

    const analyser = ctx.createAnalyser();
    analyser.fftSize = 256;
    analyser.smoothingTimeConstant = 0.55;

    source.connect(analyser);
    analyser.connect(ctx.destination);
    activeBufferSource = source;
    activeAnalyser = analyser;

    const timeDomainData = new Uint8Array(analyser.fftSize);
    segmentStartCtxTime = ctx.currentTime;

    const tickWebAudio = () => {
      if (cancelled || completed || paused || activeBufferSource !== source) return;
      const elapsed = offsetSec + Math.max(0, ctx.currentTime - segmentStartCtxTime);
      const ratio = Math.min(0.99, elapsed / duration);

      analyser.getByteTimeDomainData(timeDomainData);
      let sumSq = 0;
      for (let i = 0; i < timeDomainData.length; i++) {
        const centered = (timeDomainData[i] - 128) / 128;
        sumSq += centered * centered;
      }
      const rms = Math.sqrt(sumSq / timeDomainData.length);
      const gated = Math.max(0, rms - 0.012);
      const instantAmp = Math.min(1, Math.pow(gated * 7.2, 0.78));

      smoothedAmplitude =
        instantAmp > smoothedAmplitude
          ? smoothedAmplitude * 0.32 + instantAmp * 0.68
          : smoothedAmplitude * 0.7 + instantAmp * 0.3;

      callbacks.onProgress?.(ratio, smoothedAmplitude);
      if (elapsed < duration) {
        rafId = requestAnimationFrame(tickWebAudio);
      }
    };

    source.onended = () => {
      if (activeBufferSource === source) {
        activeBufferSource = null;
      }
      try {
        analyser.disconnect();
      } catch {
        // Ignore disconnect error
      }
      if (activeAnalyser === analyser) {
        activeAnalyser = null;
      }
      if (!paused && !cancelled) {
        finish();
      }
    };

    source.start(0, Math.max(0, startOffset));
    callbacks.onStart?.();
    rafId = requestAnimationFrame(tickWebAudio);
  };

  const playWithHtmlAudio = (blobUrl: string) => {
    if (cancelled) return;
    const audio = new Audio(blobUrl);
    activeAudioEl = audio;
    htmlAudioEl = audio;

    const fallbackTimings = computeFallbackSentenceTimings(text);
    const htmlStartRatio =
      callbacks.startAtLastSentence && fallbackTimings.length > 1
        ? fallbackTimings[fallbackTimings.length - 1].startRatio
        : 0;

    if (htmlStartRatio > 0) {
      audio.onloadedmetadata = () => {
        if (audio.duration && Number.isFinite(audio.duration)) {
          audio.currentTime = Math.min(audio.duration - 0.15, htmlStartRatio * audio.duration);
        }
      };
    }

    const tickProgress = (now: number) => {
      if (cancelled || completed || paused || activeAudioEl !== audio) return;
      if (audio.duration && Number.isFinite(audio.duration) && audio.duration > 0) {
        const ratio = Math.min(0.99, Math.max(0, audio.currentTime / audio.duration));
        const syntheticAmp =
          !audio.paused && !audio.ended
            ? 0.35 + 0.35 * Math.abs(Math.sin(now * 0.014))
            : 0;
        callbacks.onProgress?.(ratio, syntheticAmp);
      }
      if (!audio.paused && !audio.ended) {
        rafId = requestAnimationFrame(tickProgress);
      }
    };

    audio.onplay = () => {
      if (cancelled || paused) return;
      callbacks.onStart?.();
      rafId = requestAnimationFrame(tickProgress);
    };

    audio.onended = () => {
      if (activeAudioEl === audio) {
        activeAudioEl = null;
      }
      if (htmlAudioEl === audio) {
        htmlAudioEl = null;
      }
      finish();
    };

    audio.onerror = () => {
      if (activeAudioEl === audio) {
        activeAudioEl = null;
      }
      if (htmlAudioEl === audio) {
        htmlAudioEl = null;
      }
      if (!cancelled) {
        callbacks.onError?.('Pemutaran audio AI gagal pada perangkat.');
      }
    };

    if (!paused) {
      audio.play().catch((err) => {
        if (!cancelled) {
          const msg = err instanceof Error ? err.message : 'Browser memblokir pemutaran audio.';
          callbacks.onError?.(msg);
        }
      });
    }
  };

  (async () => {
    try {
      const cacheKey = getTtsCacheKey(text, callbacks.styleOverride);
      const payload = await fetchAiNarrationAudio(text, callbacks.styleOverride);
      if (cancelled) return;

      const ctx = getAudioContext();
      if (ctx) {
        if (ctx.state === 'suspended') {
          await ctx.resume().catch(() => {});
        }
        if (cancelled) return;

        if (ctx.state === 'running') {
          try {
            let audioBuffer = decodedAudioBufferCache.get(cacheKey);
            if (!audioBuffer) {
              audioBuffer = await ctx.decodeAudioData(payload.bytes.slice().buffer);
              decodedAudioBufferCache.set(cacheKey, audioBuffer);
            }
            if (cancelled) return;

            const breathTimings = analyzeAudioBufferSentenceTimings(text, audioBuffer);
            callbacks.onTimingsReady?.(breathTimings);

            const startRatio =
              callbacks.startAtLastSentence && breathTimings.length > 1
                ? breathTimings[breathTimings.length - 1].startRatio
                : 0;
            offsetSec =
              startRatio > 0
                ? Math.max(0, Math.min(audioBuffer.duration - 0.15, startRatio * audioBuffer.duration))
                : 0;

            activeCtx = ctx;
            decodedBuffer = audioBuffer;
            if (!paused) {
              startWebAudioFromOffset(ctx, audioBuffer, offsetSec);
            }
            return;
          } catch {
            // Fall through to HTMLAudioElement if decodeAudioData fails
          }
        }
      }

      pendingBlobUrl = payload.blobUrl;
      playWithHtmlAudio(payload.blobUrl);
    } catch (err) {
      if (cancelled) return;
      const msg = err instanceof Error ? err.message : 'Gagal menghubungi layanan suara AI.';
      callbacks.onError?.(msg);
    }
  })();

  return {
    cancel: () => {
      cancelled = true;
      cleanupRaf();
      stopAiAudio();
    },
    pause: () => {
      if (cancelled || completed || paused) return;
      paused = true;
      cleanupRaf();

      if (activeBufferSource && activeCtx && decodedBuffer) {
        const segElapsed = Math.max(0, activeCtx.currentTime - segmentStartCtxTime);
        offsetSec = Math.min(decodedBuffer.duration, offsetSec + segElapsed);
        activeBufferSource.onended = null;
        try {
          activeBufferSource.stop();
        } catch {
          // Ignore already stopped
        }
        try {
          activeBufferSource.disconnect();
        } catch {
          // Ignore disconnect
        }
        activeBufferSource = null;
        if (activeAnalyser) {
          try {
            activeAnalyser.disconnect();
          } catch {
            // Ignore disconnect
          }
          activeAnalyser = null;
        }
        callbacks.onProgress?.(Math.min(0.99, offsetSec / Math.max(0.1, decodedBuffer.duration)), 0);
      } else if (htmlAudioEl) {
        htmlAudioEl.pause();
        const ratio =
          htmlAudioEl.duration && Number.isFinite(htmlAudioEl.duration)
            ? Math.min(0.99, htmlAudioEl.currentTime / htmlAudioEl.duration)
            : 0;
        callbacks.onProgress?.(ratio, 0);
      }
    },
    resume: () => {
      if (cancelled || completed || !paused) return;
      paused = false;
      if (decodedBuffer && activeCtx) {
        if (activeCtx.state === 'suspended') {
          activeCtx.resume().catch(() => {});
        }
        startWebAudioFromOffset(activeCtx, decodedBuffer, offsetSec);
      } else if (htmlAudioEl) {
        htmlAudioEl.play().catch(() => {});
      } else if (pendingBlobUrl) {
        playWithHtmlAudio(pendingBlobUrl);
      }
    },
  };
}
