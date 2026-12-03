/**
 * Locked Signature Engine Preset — preserves every hallmark of the storytelling animation
 * (color palette, 2.5D relief math, Bezier morph timing, camera curves, Joni mascot persona,
 * Gemini Puck TTS voice/style, and subtitle choreography) regardless of which StoryPack is loaded.
 */
export const LOCKED_PRESET = {
  canvas: {
    width: 1000,
    height: 720,
    viewBox: '0 0 1000 720',
    baseFitWidth: 820,
    baseFitHeight: 620,
    minScale: 0.45,
    cameraCenterYRatio: 0.48,
  },
  timings: {
    focusDelayMs: 680,
    morphDurationMs: 1850,
    narrationDelayMorphMs: 840,
    narrationDelayStaticMs: 650,
    eraAdvanceDelayMs: 950,
    normalEraTailHoldMs: 950,
    finalEraTailHoldMs: 2200,
    cameraPanDurationMs: 1200,
    milestoneRatio: 0.72,
    fallbackCharsPerMs: 64,
    fallbackMinDurationMs: 6000,
  },
  easings: {
    cameraCss: 'cubic-bezier(0.16, 1, 0.3, 1)',
    cameraControlPoints: [0.16, 1, 0.3, 1] as const,
  },
  voice: {
    voiceName: 'Puck',
    style:
      'Warm, friendly, expressive young Indonesian male tour guide storytelling with natural conversational cadence, clear Indonesian pronunciation, and lighthearted warmth.',
    mascotName: 'Joni',
    mascotRole: 'Pemandu Wisata',
  },
  palette: {
    seaTop: '#103f54',
    seaMid: '#092635',
    seaAbyss: '#041118',
    gold: '#ffd23f',
    coral: '#ff5a5f',
    emerald: '#34d399',
    sky: '#38bdf8',
    externalFill: '#153140',
    mergedFill: '#1b3e50',
    neighborFill: '#0b222e',
    neighborStroke: 'rgba(125,211,252,0.22)',
    neighborHighlightFill: '#132d3b',
    neighborHighlightStroke: 'rgba(255,90,95,0.34)',
    riverStroke: '#7dd3fc',
    progressGradient: 'linear-gradient(90deg, #38bdf8, #34d399, #ffd23f, #ff5a5f)',
  },
  burstPalettes: {
    default: ['#ffd23f', '#34d399', '#38bdf8', '#ffffff'],
    transfer: ['#ff5a5f', '#fda4af', '#ffd23f', '#ffffff'],
  },
} as const;
