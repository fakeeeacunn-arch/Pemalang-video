import { ArrayBufferTarget, Muxer } from 'mp4-muxer';
import { ACTIVE_STORY, ERAS } from '../story/activeStory';
import { LOCKED_PRESET } from '../story/lockedPreset';
import { ChimeType, Point } from '../story/types';
import { easeCinematicRiver } from './bezierMorph';
import {
  EraMorphPrecomputed,
  RenderFrameState,
  SparkleParticle,
  computeMapTransform,
  cubicBezierEase,
  precomputeEraMorph,
  renderMp4Frame,
} from './mp4Renderer';
import {
  SentenceTiming,
  analyzeAudioBufferSentenceTimings,
  computeFallbackSentenceTimings,
  fetchAiNarrationAudio,
} from './sound';

export type Mp4ExportResolution = '720p' | '1080p';

export interface Mp4ExportProgress {
  phase: 'audio' | 'render' | 'encode';
  progress: number; // 0..1
  message: string;
}

export interface Mp4ExportResult {
  blob: Blob;
  url: string;
  durationSec: number;
  width: number;
  height: number;
  usedFallbackAudio: boolean;
}

interface EraTimelinePlan {
  eraIndex: number;
  fromIndex: number;
  startMs: number;
  endMs: number;
  focusDelayMs: number;
  narrationDelayMs: number;
  narrationDurationMs: number;
  morphDurationMs: number;
  hasBoundaryMorph: boolean;
  milestoneMs: number;
  chimeType: ChimeType;
  audioBuffer: AudioBuffer | null;
  sentenceTimings: SentenceTiming[];
  ampEnvelope: Float32Array; // sampled at 30 Hz
}

const MORPH_DURATION_MS = LOCKED_PRESET.timings.morphDurationMs;
const AUDIO_SAMPLE_RATE = 48000;
const AUDIO_CHANNELS = 2;
const DEFAULT_FPS = 30;

function computeAmplitudeEnvelope(buffer: AudioBuffer, fps: number): Float32Array {
  const durationSec = Math.max(0.1, buffer.duration);
  const totalFrames = Math.max(1, Math.ceil(durationSec * fps));
  const env = new Float32Array(totalFrames);
  const channel = buffer.getChannelData(0);
  const sampleRate = buffer.sampleRate;
  const windowSamples = Math.max(1, Math.floor(sampleRate / fps));

  let smoothed = 0;
  for (let f = 0; f < totalFrames; f++) {
    const start = f * windowSamples;
    const end = Math.min(channel.length, start + windowSamples);
    let sumSq = 0;
    const count = Math.max(1, end - start);
    for (let i = start; i < end; i++) {
      const s = channel[i];
      sumSq += s * s;
    }
    const rms = Math.sqrt(sumSq / count);
    const gated = Math.max(0, rms - 0.012);
    const instantAmp = Math.min(1, Math.pow(gated * 7.2, 0.78));
    smoothed =
      instantAmp > smoothed
        ? smoothed * 0.32 + instantAmp * 0.68
        : smoothed * 0.7 + instantAmp * 0.3;
    env[f] = smoothed;
  }
  return env;
}

function scheduleOfflineChime(
  ctx: OfflineAudioContext,
  type: 'start' | 'split' | 'transfer' | 'finale',
  whenSec: number,
): void {
  const notesMap: Record<typeof type, number[]> = {
    start: [523.25, 659.25, 783.99],
    split: [587.33, 739.99, 880],
    transfer: [440, 392, 349.23],
    finale: [523.25, 659.25, 783.99, 1046.5],
  };

  notesMap[type].forEach((freq, idx) => {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = type === 'transfer' ? 'triangle' : 'sine';
    const startTime = whenSec + idx * 0.085;
    const duration = 0.36;
    osc.frequency.setValueAtTime(freq, startTime);
    gain.gain.setValueAtTime(0.001, startTime);
    gain.gain.exponentialRampToValueAtTime(0.065, startTime + 0.025);
    gain.gain.exponentialRampToValueAtTime(0.001, startTime + duration);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(startTime);
    osc.stop(startTime + duration + 0.02);
  });
}

function audioBufferToWavArrayBuffer(buffer: AudioBuffer): ArrayBuffer {
  const numChannels = buffer.numberOfChannels;
  const sampleRate = buffer.sampleRate;
  const length = buffer.length;
  const bytesPerSample = 2;
  const blockAlign = numChannels * bytesPerSample;
  const dataByteLength = length * blockAlign;
  const wavBuffer = new ArrayBuffer(44 + dataByteLength);
  const view = new DataView(wavBuffer);

  const writeStr = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataByteLength, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, dataByteLength, true);

  const channels: Float32Array[] = [];
  for (let c = 0; c < numChannels; c++) {
    channels.push(buffer.getChannelData(c));
  }

  let offset = 44;
  for (let i = 0; i < length; i++) {
    for (let c = 0; c < numChannels; c++) {
      const sample = Math.max(-1, Math.min(1, channels[c][i]));
      view.setInt16(offset, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
      offset += 2;
    }
  }

  return wavBuffer;
}

function computeEraFrameState(
  plan: EraTimelinePlan,
  eraLocalMs: number,
  globalTimeSec: number,
  width: number,
  height: number,
  particles: SparkleParticle[],
  prevState: {
    targetPt: Point;
    mascotPos: { x: number; y: number; angle: number; lookX: number; lookY: number };
  },
  dtSec: number,
): RenderFrameState {
  const era = ERAS[plan.eraIndex];
  const prevEra = ERAS[plan.fromIndex];

  // Smooth camera pan/zoom using LOCKED_PRESET timing & easing
  const camT = Math.min(1, Math.max(0, eraLocalMs / LOCKED_PRESET.timings.cameraPanDurationMs));
  const camEase = cubicBezierEase(camT, ...LOCKED_PRESET.easings.cameraControlPoints);
  const cameraFocus = {
    cx: prevEra.focus.cx + (era.focus.cx - prevEra.focus.cx) * camEase,
    cy: prevEra.focus.cy + (era.focus.cy - prevEra.focus.cy) * camEase,
    zoom: prevEra.focus.zoom + (era.focus.zoom - prevEra.focus.zoom) * camEase,
  };

  // Boundary morph
  let morphEased = plan.hasBoundaryMorph ? 0 : 1;
  let isMorphingNow = false;
  if (plan.hasBoundaryMorph && eraLocalMs >= plan.focusDelayMs) {
    const morphRaw = Math.min(1, (eraLocalMs - plan.focusDelayMs) / plan.morphDurationMs);
    morphEased = easeCinematicRiver(morphRaw);
    isMorphingNow = morphRaw < 1;
  }

  const showCallouts = eraLocalMs >= plan.milestoneMs;
  const calloutElapsedMs = showCallouts ? eraLocalMs - plan.milestoneMs : 0;

  // Narration progress & voice amplitude
  let narrationProgress = 0;
  let narrationAmplitude = 0;
  let isTalking = false;

  if (eraLocalMs >= plan.narrationDelayMs) {
    const narrElapsedMs = eraLocalMs - plan.narrationDelayMs;
    if (narrElapsedMs < plan.narrationDurationMs) {
      narrationProgress = Math.min(1, narrElapsedMs / plan.narrationDurationMs);
      isTalking = true;
      if (plan.audioBuffer) {
        const envIdx = Math.min(
          plan.ampEnvelope.length - 1,
          Math.max(0, Math.floor((narrElapsedMs / 1000) * DEFAULT_FPS)),
        );
        narrationAmplitude = plan.ampEnvelope[envIdx] ?? 0;
      } else {
        const activeSeg = plan.sentenceTimings.find(
          (s) => narrationProgress >= s.startRatio && narrationProgress <= s.endRatio,
        );
        const nearBoundary =
          activeSeg &&
          (narrationProgress - activeSeg.startRatio < 0.015 ||
            activeSeg.endRatio - narrationProgress < 0.015);
        narrationAmplitude = nearBoundary
          ? 0.04
          : Math.min(
              0.85,
              0.28 +
                0.34 * Math.abs(Math.sin(narrElapsedMs * 0.013)) +
                0.14 * Math.sin(narrElapsedMs * 0.031),
            );
      }
    } else {
      narrationProgress = 1;
      isTalking = false;
      narrationAmplitude = 0;
    }
  }

  // Active sentence & word limit
  const timings = plan.sentenceTimings;
  let activeSentenceIndex = timings.findIndex(
    (s, i) =>
      narrationProgress >= s.startRatio &&
      (narrationProgress < s.endRatio || i === timings.length - 1),
  );
  if (activeSentenceIndex === -1) {
    activeSentenceIndex = narrationProgress >= 1 ? Math.max(0, timings.length - 1) : 0;
  }
  const activeSentence = timings[activeSentenceIndex] ?? {
    text: era.narration,
    words: era.narration.split(/\s+/).filter(Boolean),
    startRatio: 0,
    endRatio: 1,
  };
  const span = Math.max(0.001, activeSentence.endRatio - activeSentence.startRatio);
  const localProgress =
    narrationProgress <= 0
      ? 0
      : narrationProgress >= 1
        ? 1
        : Math.min(1, Math.max(0, (narrationProgress - activeSentence.startRatio) / span));
  const activeWordLimit =
    localProgress <= 0
      ? 0
      : localProgress >= 1
        ? activeSentence.words.length
        : Math.max(1, Math.ceil(localProgress * activeSentence.words.length));

  // Target point smoothing
  const targets = era.sentenceTargets;
  const entry = targets[Math.min(activeSentenceIndex, Math.max(0, targets.length - 1))];
  const desiredTarget: Point = entry
    ? entry.midPoint && localProgress >= 0.48
      ? entry.midPoint
      : entry.point
    : [era.focus.cx, era.focus.cy];

  const targetAlpha = 1 - Math.exp(-dtSec / 0.32);
  const activeTargetPoint: Point = [
    prevState.targetPt[0] + (desiredTarget[0] - prevState.targetPt[0]) * targetAlpha,
    prevState.targetPt[1] + (desiredTarget[1] - prevState.targetPt[1]) * targetAlpha,
  ];
  prevState.targetPt = activeTargetPoint;

  // Detect opening shock shout & final closing sungkem moments
  const isOpeningShout = plan.eraIndex === 0 && activeSentenceIndex === 0;
  const lastSentenceIdx = Math.max(0, timings.length - 1);
  const isClosingSungkem =
    plan.eraIndex === ERAS.length - 1 &&
    activeSentenceIndex >= lastSentenceIdx &&
    eraLocalMs >= plan.narrationDelayMs;
  const closingStartRatio = timings[lastSentenceIdx]?.startRatio ?? 0;
  const closingStartMs = plan.narrationDelayMs + closingStartRatio * plan.narrationDurationMs;
  const closingElapsedMs = isClosingSungkem ? Math.max(0, eraLocalMs - closingStartMs) : 0;

  // Compute desired Joni mascot screen placement
  const { tx, ty, scale } = computeMapTransform(width, height, cameraFocus);
  const uiScale = width / 1280;
  const targetScreenX = activeTargetPoint[0] * scale + tx;
  const targetScreenY = activeTargetPoint[1] * scale + ty;

  const placeLeft = targetScreenX > width * 0.46;
  const placeAbove = targetScreenY > height * 0.44;
  const offsetX = (placeLeft ? -96 : 96) * uiScale;
  const offsetY = (placeAbove ? -76 : 72) * uiScale;

  const minY = 138 * uiScale;
  const maxY = Math.max(minY + 40, height - 214 * uiScale);
  const maxRight = width - 58 * uiScale;
  const isCenteredPose = isOpeningShout || isClosingSungkem;
  const desiredX = isCenteredPose
    ? width * 0.5
    : Math.max(58 * uiScale, Math.min(maxRight, targetScreenX + offsetX));
  const desiredY = isOpeningShout
    ? Math.max(152 * uiScale, height - 296 * uiScale)
    : isClosingSungkem
      ? Math.max(150 * uiScale, height - 286 * uiScale)
      : Math.max(minY, Math.min(maxY, targetScreenY + offsetY));

  const mascotAlpha = 1 - Math.exp(-dtSec / 0.34);
  const mx = prevState.mascotPos.x + (desiredX - prevState.mascotPos.x) * mascotAlpha;
  const my = prevState.mascotPos.y + (desiredY - prevState.mascotPos.y) * mascotAlpha;

  const dx = targetScreenX - mx;
  const dy = targetScreenY - my;
  const angle = (Math.atan2(dy, dx) * 180) / Math.PI;
  const dist = Math.hypot(dx, dy);
  const intensity = Math.min(1, dist / (120 * uiScale));
  const lookX = isCenteredPose ? 0 : dist > 1 ? (dx / dist) * intensity : 0;
  const lookY = isOpeningShout
    ? -0.15
    : isClosingSungkem
      ? 0.28
      : dist > 1
        ? (dy / dist) * intensity
        : 0;

  prevState.mascotPos = { x: mx, y: my, angle, lookX, lookY };

  return {
    globalTimeSec,
    eraIndex: plan.eraIndex,
    prevEraIndex: plan.fromIndex,
    eraLocalMs,
    morphEased,
    isMorphingNow,
    hasBoundaryMorph: plan.hasBoundaryMorph,
    showCallouts,
    calloutElapsedMs,
    narrationProgress,
    narrationAmplitude,
    isTalking,
    sentenceTimings: timings,
    activeSentenceIndex,
    activeSentence,
    localProgress,
    activeWordLimit,
    cameraFocus,
    activeTargetPoint,
    mascotPos: { x: mx, y: my, angle, lookX, lookY },
    isOpeningShout,
    isClosingSungkem,
    closingElapsedMs,
    particles,
  };
}

async function checkWebCodecsMp4Support(
  width: number,
  height: number,
  fps: number,
): Promise<string | null> {
  if (typeof VideoEncoder === 'undefined' || typeof AudioEncoder === 'undefined') {
    return null;
  }

  const videoCodecs = [
    width >= 1920 ? 'avc1.4d002a' : 'avc1.42001f',
    'avc1.420028',
    'avc1.42E01E',
  ];

  let supportedVideoCodec: string | null = null;
  for (const codec of videoCodecs) {
    try {
      const check = await VideoEncoder.isConfigSupported({
        codec,
        width,
        height,
        bitrate: width >= 1920 ? 6_000_000 : 3_500_000,
        framerate: fps,
      });
      if (check.supported) {
        supportedVideoCodec = codec;
        break;
      }
    } catch {
      // Try next profile
    }
  }
  if (!supportedVideoCodec) return null;

  try {
    const audioCheck = await AudioEncoder.isConfigSupported({
      codec: 'mp4a.40.2',
      sampleRate: AUDIO_SAMPLE_RATE,
      numberOfChannels: AUDIO_CHANNELS,
      bitrate: 128_000,
    });
    if (!audioCheck.supported) return null;
  } catch {
    return null;
  }

  return supportedVideoCodec;
}

async function encodeViaWebCodecs(
  canvas: HTMLCanvasElement,
  width: number,
  height: number,
  fps: number,
  videoCodec: string,
  mixedAudio: AudioBuffer,
  totalFrames: number,
  drawFrameAt: (frameIdx: number) => void,
  onProgress: (p: Mp4ExportProgress) => void,
  signal?: AbortSignal,
): Promise<Blob> {
  const muxer = new Muxer({
    target: new ArrayBufferTarget(),
    video: { codec: 'avc', width, height, frameRate: fps },
    audio: { codec: 'aac', numberOfChannels: AUDIO_CHANNELS, sampleRate: AUDIO_SAMPLE_RATE },
    fastStart: 'in-memory',
  });

  let encodeError: Error | null = null;

  const videoEncoder = new VideoEncoder({
    output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
    error: (err) => {
      encodeError = err instanceof Error ? err : new Error(String(err));
    },
  });

  const audioEncoder = new AudioEncoder({
    output: (chunk, meta) => muxer.addAudioChunk(chunk, meta),
    error: (err) => {
      encodeError = err instanceof Error ? err : new Error(String(err));
    },
  });

  videoEncoder.configure({
    codec: videoCodec,
    width,
    height,
    bitrate: width >= 1920 ? 6_000_000 : 3_500_000,
    framerate: fps,
  });

  audioEncoder.configure({
    codec: 'mp4a.40.2',
    sampleRate: AUDIO_SAMPLE_RATE,
    numberOfChannels: AUDIO_CHANNELS,
    bitrate: 128_000,
  });

  // Encode stereo AudioBuffer in 1024-frame planar chunks
  const left = mixedAudio.getChannelData(0);
  const right = mixedAudio.numberOfChannels > 1 ? mixedAudio.getChannelData(1) : left;
  const chunkFrames = 1024;
  for (let offset = 0; offset < mixedAudio.length; offset += chunkFrames) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    if (encodeError) throw encodeError;

    const count = Math.min(chunkFrames, mixedAudio.length - offset);
    const planar = new Float32Array(count * AUDIO_CHANNELS);
    planar.set(left.subarray(offset, offset + count), 0);
    planar.set(right.subarray(offset, offset + count), count);

    const audioData = new AudioData({
      format: 'f32-planar',
      sampleRate: AUDIO_SAMPLE_RATE,
      numberOfFrames: count,
      numberOfChannels: AUDIO_CHANNELS,
      timestamp: Math.round((offset / AUDIO_SAMPLE_RATE) * 1_000_000),
      data: planar,
    });
    audioEncoder.encode(audioData);
    audioData.close();
  }

  const frameDurationUs = Math.round(1_000_000 / fps);
  for (let f = 0; f < totalFrames; f++) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    if (encodeError) throw encodeError;

    drawFrameAt(f);

    const frame = new VideoFrame(canvas, {
      timestamp: f * frameDurationUs,
      duration: frameDurationUs,
    });
    videoEncoder.encode(frame, { keyFrame: f % (fps * 2) === 0 });
    frame.close();

    if (videoEncoder.encodeQueueSize > 16) {
      await videoEncoder.flush();
    }

    if (f % 8 === 0 || f === totalFrames - 1) {
      onProgress({
        phase: 'render',
        progress: (f + 1) / totalFrames,
        message: `Merender & mengodekan frame ${f + 1} / ${totalFrames}...`,
      });
      await new Promise((r) => setTimeout(r, 0));
    }
  }

  onProgress({ phase: 'encode', progress: 0.96, message: 'Menyelesaikan file MP4...' });
  await Promise.all([videoEncoder.flush(), audioEncoder.flush()]);
  if (encodeError) throw encodeError;

  videoEncoder.close();
  audioEncoder.close();
  muxer.finalize();

  return new Blob([muxer.target.buffer], { type: 'video/mp4' });
}

function canvasToJpegBytes(canvas: HTMLCanvasElement, quality = 0.92): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      async (blob) => {
        if (!blob) {
          reject(new Error('Gagal mengonversi frame canvas ke JPEG.'));
          return;
        }
        const buf = await blob.arrayBuffer();
        resolve(new Uint8Array(buf));
      },
      'image/jpeg',
      quality,
    );
  });
}

function packFrameBatch(frames: Uint8Array[]): ArrayBuffer {
  let totalBytes = 4;
  for (const f of frames) {
    totalBytes += 4 + f.byteLength;
  }
  const out = new Uint8Array(totalBytes);
  const view = new DataView(out.buffer);
  view.setUint32(0, frames.length, true);
  let offset = 4;
  for (const f of frames) {
    view.setUint32(offset, f.byteLength, true);
    offset += 4;
    out.set(f, offset);
    offset += f.byteLength;
  }
  return out.buffer;
}

async function encodeViaServerFfmpeg(
  canvas: HTMLCanvasElement,
  fps: number,
  mixedAudio: AudioBuffer,
  totalFrames: number,
  drawFrameAt: (frameIdx: number) => void,
  onProgress: (p: Mp4ExportProgress) => void,
  signal?: AbortSignal,
): Promise<Blob> {
  const startRes = await fetch('/api/mp4/start', { method: 'POST', signal });
  if (!startRes.ok) {
    throw new Error('Gagal memulai sesi konversi MP4 pada server.');
  }
  const { jobId } = (await startRes.json()) as { jobId: string };

  try {
    // Upload mixed stereo WAV audio
    const wavBuf = audioBufferToWavArrayBuffer(mixedAudio);
    const audioRes = await fetch(`/api/mp4/audio/${jobId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav' },
      body: wavBuf,
      signal,
    });
    if (!audioRes.ok) {
      throw new Error('Gagal mengunggah audio ke server FFmpeg.');
    }

    // Render and upload frames in batches of 20
    const batchSize = 20;
    let batch: Uint8Array[] = [];
    let batchStartIdx = 0;

    for (let f = 0; f < totalFrames; f++) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      drawFrameAt(f);
      const jpeg = await canvasToJpegBytes(canvas, 0.92);
      batch.push(jpeg);

      if (batch.length === batchSize || f === totalFrames - 1) {
        const payload = packFrameBatch(batch);
        const res = await fetch(`/api/mp4/frames/${jobId}?startIndex=${batchStartIdx}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: payload,
          signal,
        });
        if (!res.ok) {
          throw new Error('Gagal mengirim batch frame ke server FFmpeg.');
        }
        batchStartIdx = f + 1;
        batch = [];

        onProgress({
          phase: 'render',
          progress: (f + 1) / totalFrames,
          message: `Merender frame ${f + 1} / ${totalFrames}...`,
        });
      }
    }

    onProgress({
      phase: 'encode',
      progress: 0.9,
      message: 'Menyusun video H.264 MP4 dengan FFmpeg...',
    });

    const encodeRes = await fetch(
      `/api/mp4/encode/${jobId}?fps=${fps}&filename=${encodeURIComponent(ACTIVE_STORY.exportFilename)}`,
      {
        method: 'POST',
        signal,
      },
    );
    if (!encodeRes.ok) {
      const errData = (await encodeRes.json().catch(() => ({}))) as { error?: string };
      throw new Error(errData.error || 'Gagal menyusun video MP4.');
    }

    return await encodeRes.blob();
  } catch (err) {
    fetch(`/api/mp4/${jobId}`, { method: 'DELETE' }).catch(() => {});
    throw err;
  }
}

export async function exportStoryToMp4(options: {
  resolution?: Mp4ExportResolution;
  fps?: number;
  onProgress: (p: Mp4ExportProgress) => void;
  signal?: AbortSignal;
}): Promise<Mp4ExportResult> {
  const resolution = options.resolution ?? '720p';
  const fps = options.fps ?? DEFAULT_FPS;
  const width = resolution === '1080p' ? 1920 : 1280;
  const height = resolution === '1080p' ? 1080 : 720;

  if (typeof document !== 'undefined' && document.fonts?.ready) {
    await document.fonts.ready;
  }

  options.onProgress({
    phase: 'audio',
    progress: 0.05,
    message: `Memuat suara narasi AI ${LOCKED_PRESET.voice.mascotName} untuk semua era...`,
  });

  // 1. Decode AudioBuffers for all eras
  const decodeCtx = new AudioContext({ sampleRate: AUDIO_SAMPLE_RATE });
  let usedFallbackAudio = false;
  const eraPlans: EraTimelinePlan[] = [];
  let cursorMs = 0;

  try {
    for (let i = 0; i < ERAS.length; i++) {
      if (options.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      const era = ERAS[i];
      const fromIndex = i === 0 ? 0 : i - 1;
      const hasBoundaryMorph = fromIndex !== i;
      const focusDelayMs = LOCKED_PRESET.timings.focusDelayMs;
      const narrationDelayMs = hasBoundaryMorph
        ? LOCKED_PRESET.timings.narrationDelayMorphMs
        : LOCKED_PRESET.timings.narrationDelayStaticMs;

      let audioBuffer: AudioBuffer | null = null;
      let sentenceTimings = computeFallbackSentenceTimings(era.narration);

      try {
        const payload = await fetchAiNarrationAudio(era.narration, era.voiceStyleOverride);
        audioBuffer = await decodeCtx.decodeAudioData(payload.bytes.slice().buffer);
        sentenceTimings = analyzeAudioBufferSentenceTimings(era.narration, audioBuffer);
      } catch {
        usedFallbackAudio = true;
      }

      const narrationDurationMs = audioBuffer
        ? Math.ceil(audioBuffer.duration * 1000)
        : Math.max(
            LOCKED_PRESET.timings.fallbackMinDurationMs,
            era.narration.trim().length * LOCKED_PRESET.timings.fallbackCharsPerMs,
          );

      const ampEnvelope = audioBuffer
        ? computeAmplitudeEnvelope(audioBuffer, fps)
        : new Float32Array(0);

      const morphEndMs = hasBoundaryMorph ? focusDelayMs + MORPH_DURATION_MS : focusDelayMs;
      const milestoneMs = hasBoundaryMorph ? focusDelayMs + Math.round(MORPH_DURATION_MS * 0.63) : focusDelayMs;
      const tailHoldMs =
        i === ERAS.length - 1
          ? LOCKED_PRESET.timings.finalEraTailHoldMs
          : LOCKED_PRESET.timings.normalEraTailHoldMs;
      const eraTotalMs = Math.max(narrationDelayMs + narrationDurationMs, morphEndMs) + tailHoldMs;

      const chimeType = era.chimeType;

      eraPlans.push({
        eraIndex: i,
        fromIndex,
        startMs: cursorMs,
        endMs: cursorMs + eraTotalMs,
        focusDelayMs,
        narrationDelayMs,
        narrationDurationMs,
        morphDurationMs: MORPH_DURATION_MS,
        hasBoundaryMorph,
        milestoneMs,
        chimeType,
        audioBuffer,
        sentenceTimings,
        ampEnvelope,
      });

      cursorMs += eraTotalMs;
      options.onProgress({
        phase: 'audio',
        progress: 0.1 + 0.7 * ((i + 1) / ERAS.length),
        message: `Menyiapkan audio era ${i + 1} / ${ERAS.length} (${era.shortTab})...`,
      });
    }
  } finally {
    decodeCtx.close().catch(() => {});
  }

  const totalDurationSec = cursorMs / 1000;
  const totalFrames = Math.max(1, Math.ceil(totalDurationSec * fps));

  // 2. Mix chimes + AI narration into a single stereo OfflineAudioContext buffer
  options.onProgress({
    phase: 'audio',
    progress: 0.9,
    message: 'Menggabungkan trek audio narasi & efek suara...',
  });

  const offlineCtx = new OfflineAudioContext(
    AUDIO_CHANNELS,
    Math.ceil(totalDurationSec * AUDIO_SAMPLE_RATE),
    AUDIO_SAMPLE_RATE,
  );

  for (const plan of eraPlans) {
    scheduleOfflineChime(offlineCtx, plan.chimeType, (plan.startMs + plan.focusDelayMs) / 1000);
    if (plan.audioBuffer) {
      const src = offlineCtx.createBufferSource();
      src.buffer = plan.audioBuffer;
      src.connect(offlineCtx.destination);
      src.start((plan.startMs + plan.narrationDelayMs) / 1000);
    }
  }

  const mixedAudio = await offlineCtx.startRendering();

  // 3. Prepare offscreen rendering canvas & deterministic simulation state
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Browser tidak mendukung Canvas 2D untuk merender video.');
  }

  const precomputedEras: EraMorphPrecomputed[] = eraPlans.map((p) =>
    precomputeEraMorph(p.eraIndex, p.fromIndex),
  );

  const particles: SparkleParticle[] = [];
  const firedBursts = new Set<number>();
  const initialTarget: Point = ERAS[0].sentenceTargets[0]?.point ?? [ERAS[0].focus.cx, ERAS[0].focus.cy];
  const initialCam = computeMapTransform(width, height, ERAS[0].focus);
  const uiScale = width / 1280;
  const simState = {
    targetPt: [...initialTarget] as Point,
    mascotPos: {
      x: width * 0.5,
      y: Math.max(152 * uiScale, height - 296 * uiScale),
      angle: 0,
      lookX: 0,
      lookY: -0.15,
    },
  };

  // Deterministic pseudo-random generator for identical crisp sparkles
  let rngState = 133742;
  const rand = () => {
    rngState = (rngState * 1664525 + 1013904223) >>> 0;
    return rngState / 4294967296;
  };

  const dtSec = 1 / fps;
  const dtFrameScale = 60 / fps;

  const drawFrameAt = (frameIdx: number) => {
    const timeMs = (frameIdx / fps) * 1000;
    const globalTimeSec = frameIdx / fps;
    let plan = eraPlans[eraPlans.length - 1];
    for (const p of eraPlans) {
      if (timeMs < p.endMs) {
        plan = p;
        break;
      }
    }
    const eraLocalMs = Math.max(0, timeMs - plan.startMs);

    // Step existing sparkle particles
    for (let i = particles.length - 1; i >= 0; i--) {
      const p = particles[i];
      p.x += p.vx * dtFrameScale;
      p.y += p.vy * dtFrameScale;
      p.vy += 0.08 * dtFrameScale;
      p.vx *= Math.pow(0.985, dtFrameScale);
      p.alpha -= p.decay * dtFrameScale;
      if (p.alpha <= 0) particles.splice(i, 1);
    }

    const frameState = computeEraFrameState(
      plan,
      eraLocalMs,
      globalTimeSec,
      width,
      height,
      particles,
      simState,
      dtSec,
    );

    // Trigger burst particles once when era milestone arrives
    if (frameState.showCallouts && !firedBursts.has(plan.eraIndex)) {
      firedBursts.add(plan.eraIndex);
      const era = ERAS[plan.eraIndex];
      if (era.burstPts.length > 0) {
        const { tx, ty, scale } = computeMapTransform(width, height, frameState.cameraFocus);
        const palette =
          era.burstPalette ??
          (era.chimeType === 'transfer'
            ? LOCKED_PRESET.burstPalettes.transfer
            : LOCKED_PRESET.burstPalettes.default);

        for (const [bx, by] of era.burstPts) {
          const sx = bx * scale + tx;
          const sy = by * scale + ty;
          for (let i = 0; i < 24; i++) {
            const angle = (Math.PI * 2 * i) / 24 + (rand() - 0.5) * 0.3;
            const speed = (1.6 + rand() * 4.2) * uiScale;
            particles.push({
              x: sx,
              y: sy,
              vx: Math.cos(angle) * speed,
              vy: Math.sin(angle) * speed - 0.8 * uiScale,
              radius: (2 + rand() * 3) * uiScale,
              color: palette[Math.floor(rand() * palette.length)],
              alpha: 1,
              decay: 0.016 + rand() * 0.015,
            });
          }
        }
      }
    }

    renderMp4Frame(ctx, width, height, frameState, precomputedEras);
  };

  // 4. Try fast client-side WebCodecs H.264/AAC first; fall back seamlessly to server FFmpeg
  let blob: Blob;
  const webCodecsCodec = await checkWebCodecsMp4Support(width, height, fps);

  if (webCodecsCodec) {
    try {
      blob = await encodeViaWebCodecs(
        canvas,
        width,
        height,
        fps,
        webCodecsCodec,
        mixedAudio,
        totalFrames,
        drawFrameAt,
        options.onProgress,
        options.signal,
      );
    } catch (err) {
      if ((err as Error)?.name === 'AbortError') throw err;
      // Reset particle/sim state before server fallback
      particles.length = 0;
      firedBursts.clear();
      rngState = 133742;
      simState.targetPt = [...initialTarget];
      simState.mascotPos = {
        x: width * 0.5,
        y: Math.max(152 * uiScale, height - 296 * uiScale),
        angle: 0,
        lookX: 0,
        lookY: -0.15,
      };
      blob = await encodeViaServerFfmpeg(
        canvas,
        fps,
        mixedAudio,
        totalFrames,
        drawFrameAt,
        options.onProgress,
        options.signal,
      );
    }
  } else {
    blob = await encodeViaServerFfmpeg(
      canvas,
      fps,
      mixedAudio,
      totalFrames,
      drawFrameAt,
      options.onProgress,
      options.signal,
    );
  }

  options.onProgress({ phase: 'encode', progress: 1, message: 'Video MP4 siap diunduh!' });

  const url = URL.createObjectURL(blob);
  return {
    blob,
    url,
    durationSec: totalDurationSec,
    width,
    height,
    usedFallbackAudio,
  };
}
