import { ACTIVE_STORY, DISTRICTS, ERAS } from '../story/activeStory';
import { LOCKED_PRESET } from '../story/lockedPreset';
import { Point, StoryDistrict, StoryEra } from '../story/types';
import {
  buildOrganicPolygonPath,
  buildSeamCubicChain,
  easeCinematicRiver,
  edgeKey,
  evalGrowingCubicSeam,
} from './bezierMorph';
import { SubtitleWordEmphasis, getSubtitleWordEmphasis } from './hookHighlight';
import { SentenceTiming } from './sound';

export interface RenderFrameState {
  globalTimeSec: number;
  eraIndex: number;
  prevEraIndex: number;
  eraLocalMs: number;
  morphEased: number;
  isMorphingNow: boolean;
  hasBoundaryMorph: boolean;
  showCallouts: boolean;
  calloutElapsedMs: number;
  narrationProgress: number;
  narrationAmplitude: number;
  isTalking: boolean;
  sentenceTimings: SentenceTiming[];
  activeSentenceIndex: number;
  activeSentence: SentenceTiming;
  localProgress: number;
  activeWordLimit: number;
  cameraFocus: { cx: number; cy: number; zoom: number };
  activeTargetPoint: Point;
  mascotPos: { x: number; y: number; angle: number; lookX: number; lookY: number };
  isOpeningShout: boolean;
  isClosingSungkem: boolean;
  closingElapsedMs: number;
  particles: SparkleParticle[];
}

export interface SparkleParticle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  radius: number;
  color: string;
  alpha: number;
  decay: number;
}

const DISTRICT_BY_ID = new Map(DISTRICTS.map((d) => [d.id, d]));
const SORTED_DISTRICTS = [...DISTRICTS].sort((a, b) => a.labelPos[1] - b.labelPos[1]);

function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace('#', '');
  const num = parseInt(clean, 16);
  return [(num >> 16) & 255, (num >> 8) & 255, num & 255];
}

function lerpHex(hexA: string, hexB: string, t: number): string {
  if (t <= 0) return hexA;
  if (t >= 1) return hexB;
  const [r1, g1, b1] = hexToRgb(hexA);
  const [r2, g2, b2] = hexToRgb(hexB);
  return `rgb(${Math.round(r1 + (r2 - r1) * t)}, ${Math.round(g1 + (g2 - g1) * t)}, ${Math.round(b1 + (b2 - b1) * t)})`;
}

function darkenColor(color: string, factor: number): string {
  if (color.startsWith('#')) {
    const [r, g, b] = hexToRgb(color);
    return `rgb(${Math.round(r * factor)}, ${Math.round(g * factor)}, ${Math.round(b * factor)})`;
  }
  const match = color.match(/\d+/g);
  if (match && match.length >= 3) {
    return `rgb(${Math.round(Number(match[0]) * factor)}, ${Math.round(Number(match[1]) * factor)}, ${Math.round(Number(match[2]) * factor)})`;
  }
  return '#071c26';
}

function getElevationFactor(dist: StoryDistrict): number {
  const latNorm = Math.min(1, Math.max(0, (dist.labelPos[1] - 195) / 365));
  const zoneBoost =
    dist.zone === 'Pegunungan Selatan' ? 0.24 : dist.zone === 'Dataran Tengah' ? 0.08 : 0;
  return Math.min(1, latNorm * 0.78 + zoneBoost);
}

function getDistrictStateAtEra(dist: StoryDistrict, idx: number) {
  const isSplit = dist.splitEra === undefined || idx >= dist.splitEra;
  const isAutonomous = dist.autonomyEra === undefined || idx >= dist.autonomyEra;
  const isTransferred = dist.exTerritoryEra !== undefined && idx >= dist.exTerritoryEra;
  const parent = dist.parentId ? DISTRICT_BY_ID.get(dist.parentId) : undefined;
  const fill = isTransferred
    ? LOCKED_PRESET.palette.externalFill
    : !isAutonomous
      ? LOCKED_PRESET.palette.mergedFill
      : isSplit
        ? dist.color
        : parent?.color ?? dist.color;
  return { isSplit, isAutonomous, isTransferred, fill };
}

function findDistrictRevealOrigin(
  dist: StoryDistrict,
  era: StoryEra,
): { origin: Point; maxRadius: number } {
  const ptSet = new Set(dist.pts.map((p) => `${p[0]},${p[1]}`));
  let origin: Point = dist.labelPos;
  for (const seam of era.splitSeams) {
    const match = seam.points.find((sp) => ptSet.has(`${sp[0]},${sp[1]}`));
    if (match) {
      origin = match;
      break;
    }
  }
  let maxRadius = 40;
  for (const pt of dist.pts) {
    const d = Math.hypot(pt[0] - origin[0], pt[1] - origin[1]);
    if (d > maxRadius) maxRadius = d;
  }
  return { origin, maxRadius: maxRadius + 16 };
}

/** Evaluates CSS cubic-bezier(p1x, p1y, p2x, p2y) accurately for smooth camera/target motion */
export function cubicBezierEase(t: number, p1x = 0.22, p1y = 1, p2x = 0.36, p2y = 1): number {
  const x = Math.max(0, Math.min(1, t));
  if (x <= 0) return 0;
  if (x >= 1) return 1;

  const sampleX = (u: number) =>
    3 * (1 - u) * (1 - u) * u * p1x + 3 * (1 - u) * u * u * p2x + u * u * u;
  const sampleDX = (u: number) =>
    3 * (1 - u) * (1 - u) * p1x + 6 * (1 - u) * u * (p2x - p1x) + 3 * u * u * (1 - p2x);
  const sampleY = (u: number) =>
    3 * (1 - u) * (1 - u) * u * p1y + 3 * (1 - u) * u * u * p2y + u * u * u;

  let u = x;
  for (let i = 0; i < 6; i++) {
    const err = sampleX(u) - x;
    const dx = sampleDX(u);
    if (Math.abs(err) < 1e-5 || Math.abs(dx) < 1e-6) break;
    u = Math.max(0, Math.min(1, u - err / dx));
  }
  return sampleY(u);
}

export function computeMapTransform(
  width: number,
  height: number,
  focus: { cx: number; cy: number; zoom: number },
) {
  const { baseFitWidth, baseFitHeight, minScale, cameraCenterYRatio } = LOCKED_PRESET.canvas;
  const baseScale = Math.min(width / baseFitWidth, height / baseFitHeight);
  const scale = Math.max(minScale, baseScale * focus.zoom);
  const tx = width / 2 - focus.cx * scale;
  const ty = height * cameraCenterYRatio - focus.cy * scale;
  return { tx, ty, scale };
}

// Precomputed Path2D geometry for static map features driven by ACTIVE_STORY
const STATIC_NEIGHBOR_DATA = ACTIVE_STORY.neighbors.map((n) => ({
  p: new Path2D(n.pathD),
  label: n.label,
  labelPos: n.labelPos,
  highlight: n.tone === 'highlight',
}));

const SEA_WAVES_A = ACTIVE_STORY.seaWavesA.map((w) => ({
  p: new Path2D(w.d),
  stroke: w.stroke,
  width: w.width,
}));

const SEA_WAVES_B = ACTIVE_STORY.seaWavesB.map((w) => ({
  p: new Path2D(w.d),
  stroke: w.stroke,
  width: w.width,
}));

const CONTOUR_PATHS = ACTIVE_STORY.contours.map((c) => ({
  p: new Path2D(c.d),
  stroke: c.stroke,
  width: c.width,
}));

const RIVER_PATHS = ACTIVE_STORY.rivers.map((r) => ({
  p: new Path2D(r.d),
  width: r.width,
}));

const STORY_LAND_CLIP = (() => {
  const combined = new Path2D();
  for (const dist of SORTED_DISTRICTS) {
    combined.addPath(new Path2D(buildOrganicPolygonPath(dist.pts, new Set(), 0)));
  }
  return combined;
})();

const STATIC_DISTRICT_PATHS = new Map<string, Path2D>(
  SORTED_DISTRICTS.map((dist) => [
    dist.id,
    new Path2D(buildOrganicPolygonPath(dist.pts, new Set(), 0)),
  ]),
);

const BOTTOM_WAVE_BACK = new Path2D(
  'M0,78 C180,44 340,108 540,76 C740,44 910,104 1110,72 C1260,48 1360,72 1440,86 L1440,180 L0,180 Z',
);
const BOTTOM_WAVE_BACK_LINE = new Path2D(
  'M0,78 C180,44 340,108 540,76 C740,44 910,104 1110,72 C1260,48 1360,72 1440,86',
);
const BOTTOM_WAVE_FRONT = new Path2D(
  'M0,108 C210,136 390,74 610,106 C820,136 1010,78 1220,108 C1330,124 1395,112 1440,100 L1440,180 L0,180 Z',
);
const BOTTOM_WAVE_FRONT_LINE = new Path2D(
  'M0,108 C210,136 390,74 610,106 C820,136 1010,78 1220,108 C1330,124 1395,112 1440,100',
);

export interface EraMorphPrecomputed {
  activeEdges: Set<string>;
  edgeSeedMap: Map<string, number>;
  districtHasActiveEdge: Set<string>;
  specs: Map<
    string,
    {
      prevState: { isSplit: boolean; isAutonomous: boolean; isTransferred: boolean; fill: string };
      nextState: { isSplit: boolean; isAutonomous: boolean; isTransferred: boolean; fill: string };
      isSplittingHere: boolean;
      startElev: number;
      endElev: number;
      origin: Point;
      maxRadius: number;
    }
  >;
}

export function precomputeEraMorph(eraIndex: number, prevEraIndex: number): EraMorphPrecomputed {
  const era = ERAS[eraIndex];
  const activeEdges = new Set<string>();
  const edgeSeedMap = new Map<string, number>();

  era.splitSeams.forEach((seam) => {
    for (let i = 0; i < seam.points.length - 1; i++) {
      const key = edgeKey(seam.points[i], seam.points[i + 1]);
      activeEdges.add(key);
      edgeSeedMap.set(key, i % 2 === 0 ? 1 : -1);
    }
  });

  const districtHasActiveEdge = new Set<string>();
  SORTED_DISTRICTS.forEach((dist) => {
    for (let i = 0; i < dist.pts.length; i++) {
      const a = dist.pts[i];
      const b = dist.pts[(i + 1) % dist.pts.length];
      if (activeEdges.has(edgeKey(a, b))) {
        districtHasActiveEdge.add(dist.id);
        break;
      }
    }
  });

  const specs = new Map<
    string,
    {
      prevState: { isSplit: boolean; isAutonomous: boolean; isTransferred: boolean; fill: string };
      nextState: { isSplit: boolean; isAutonomous: boolean; isTransferred: boolean; fill: string };
      isSplittingHere: boolean;
      startElev: number;
      endElev: number;
      origin: Point;
      maxRadius: number;
    }
  >();

  for (const dist of SORTED_DISTRICTS) {
    const prevState = getDistrictStateAtEra(dist, prevEraIndex);
    const nextState = getDistrictStateAtEra(dist, eraIndex);
    const isSplittingHere = !prevState.isSplit && nextState.isSplit;
    const parent = dist.parentId ? DISTRICT_BY_ID.get(dist.parentId) : undefined;
    const startElev =
      !prevState.isSplit && parent ? getElevationFactor(parent) : getElevationFactor(dist);
    const endElev =
      !nextState.isSplit && parent ? getElevationFactor(parent) : getElevationFactor(dist);
    const { origin, maxRadius } = isSplittingHere
      ? findDistrictRevealOrigin(dist, era)
      : { origin: dist.labelPos, maxRadius: 80 };

    specs.set(dist.id, {
      prevState,
      nextState,
      isSplittingHere,
      startElev,
      endElev,
      origin,
      maxRadius,
    });
  }

  return { activeEdges, edgeSeedMap, districtHasActiveEdge, specs };
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
) {
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, r);
}

function drawNarratorMascotCanvas(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  sizePx: number,
  timeSec: number,
  talking: boolean,
  amplitude: number,
  pointingAngle: number,
  lookX: number,
  lookY: number,
  pose: 'point' | 'sungkem' | 'shout' = 'point',
) {
  const isSungkem = pose === 'sungkem';
  const isShout = pose === 'shout';
  const amp = talking ? Math.min(1, Math.max(0, amplitude)) : isShout ? 0.55 : 0;
  const lx = isSungkem || isShout ? 0 : Math.max(-1, Math.min(1, lookX));
  const ly = isSungkem ? 0.28 : isShout ? -0.15 : Math.max(-1, Math.min(1, lookY));

  const floatPhase = (timeSec % 3.2) / 3.2;
  const floatWave = Math.sin(floatPhase * Math.PI * 2 - Math.PI / 2) * 0.5 + 0.5;
  const sungkemWave = Math.sin(((timeSec % 2.4) / 2.4) * Math.PI * 2 - Math.PI / 2) * 0.5 + 0.5;
  const shoutPhase = ((timeSec % 0.44) / 0.44) * Math.PI * 2;
  const shoutJump = isShout ? (Math.sin(shoutPhase * 2 - Math.PI / 2) * 0.5 + 0.5) * -9.5 : 0;
  const shoutTiltDeg = isShout ? Math.sin(shoutPhase) * 6.2 : 0;
  const shoutJitterX = isShout ? Math.sin(shoutPhase) * -2.8 : 0;
  const shoutPopScale = isShout ? 1 + (Math.sin(shoutPhase * 2 - Math.PI / 2) * 0.5 + 0.5) * 0.065 : 1;

  const floatY = isShout ? shoutJump : isSungkem ? 3 * sungkemWave : -7 * floatWave;
  const floatRot = isShout
    ? (shoutTiltDeg * Math.PI) / 180
    : isSungkem
      ? (4.5 * sungkemWave * Math.PI) / 180
      : ((-3 + 6 * floatWave) * Math.PI) / 180;

  ctx.save();
  ctx.translate(x + shoutJitterX, y + floatY);
  ctx.rotate(floatRot);
  ctx.scale(shoutPopScale, shoutPopScale);

  // Map 100x108 viewBox onto sizePx x (sizePx * 1.08)
  const scale = sizePx / 100;
  ctx.translate(-sizePx / 2, -(sizePx * 1.08) / 2);
  ctx.scale(scale, scale);

  ctx.shadowColor = 'rgba(0,0,0,0.55)';
  ctx.shadowBlur = 14 * scale;
  ctx.shadowOffsetY = 6 * scale;

  const beskapGrad = ctx.createLinearGradient(23, 71, 77, 100);
  beskapGrad.addColorStop(0, '#1b4358');
  beskapGrad.addColorStop(1, '#091f2c');

  const blangkonGrad = ctx.createLinearGradient(20, 10, 80, 38);
  blangkonGrad.addColorStop(0, '#945a37');
  blangkonGrad.addColorStop(1, '#4e2b18');

  const skinGrad = ctx.createRadialGradient(43, 38, 2, 50, 46.5, 30);
  skinGrad.addColorStop(0, '#ffe5cc');
  skinGrad.addColorStop(1, '#f0ba8e');

  // Pointing arm (hidden during sungkem and shout poses)
  if (!isSungkem && !isShout) {
    const nudge = Math.sin((timeSec / 0.85) * Math.PI * 2) * 2.25 + 2.25;
    ctx.save();
    ctx.translate(50, 76);
    ctx.rotate((pointingAngle * Math.PI) / 180);
    ctx.translate(nudge, 0);

    ctx.save();
    ctx.strokeStyle = 'rgba(255,210,63,0.72)';
    ctx.lineWidth = 2;
    ctx.lineCap = 'round';
    ctx.setLineDash([3, 4]);
    ctx.beginPath();
    ctx.moveTo(56, 0);
    ctx.lineTo(78, 0);
    ctx.stroke();
    ctx.restore();

    ctx.fillStyle = beskapGrad;
    ctx.strokeStyle = '#071e29';
    ctx.lineWidth = 2.2;
    ctx.lineJoin = 'round';
    ctx.fill(new Path2D('M 23 -5 L 47 -4.2 L 47 4.2 L 23 5 Z'));
    ctx.stroke(new Path2D('M 23 -5 L 47 -4.2 L 47 4.2 L 23 5 Z'));

    ctx.strokeStyle = '#ffd23f';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(45, -4.2);
    ctx.lineTo(45, 4.2);
    ctx.stroke();

    const handPath = new Path2D('M 47 -3.4 L 54 -2.8 C 57.5 -2.4 58.5 -0.8 58.5 0 C 58.5 0.8 57.5 2.4 54 2.8 L 47 3.4 Z');
    ctx.fillStyle = '#fbd1a7';
    ctx.strokeStyle = '#071e29';
    ctx.lineWidth = 2;
    ctx.fill(handPath);
    ctx.stroke(handPath);

    ctx.fillStyle = '#ffd23f';
    ctx.strokeStyle = '#071e29';
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.arc(58.5, 0, 3, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }

  // Torso
  ctx.save();
  ctx.translate(lx * 0.9, ly * 0.6);
  const sash = new Path2D('M 25 94 Q 50 100 75 94 L 73 101 Q 50 106 27 101 Z');
  ctx.fillStyle = '#7c4a2d';
  ctx.strokeStyle = '#ffd23f';
  ctx.lineWidth = 1.2;
  ctx.fill(sash);
  ctx.stroke(sash);

  const jacket = new Path2D('M 23 95 C 23 78 32 71 50 71 C 68 71 77 78 77 95 Q 50 100 23 95 Z');
  ctx.fillStyle = beskapGrad;
  ctx.strokeStyle = '#ffd23f';
  ctx.lineWidth = 2.2;
  ctx.lineJoin = 'round';
  ctx.fill(jacket);
  ctx.stroke(jacket);

  ctx.strokeStyle = 'rgba(255, 210, 63, 0.75)';
  ctx.lineWidth = 1.5;
  ctx.lineCap = 'round';
  ctx.stroke(new Path2D('M 41 72 L 54 79 L 54 96'));

  const collar = new Path2D('M 38 70.5 Q 50 75.5 62 70.5 L 60 76 Q 50 80.5 40 76 Z');
  ctx.fillStyle = '#0a2330';
  ctx.strokeStyle = '#ffd23f';
  ctx.lineWidth = 1.6;
  ctx.fill(collar);
  ctx.stroke(collar);

  ctx.fillStyle = '#ffd23f';
  for (const cy of [81, 87, 93]) {
    ctx.beginPath();
    ctx.arc(50, cy, 1.7, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();

  ctx.shadowColor = 'transparent';

  // Mondolan knot
  const headCheerY = (isSungkem ? 3.4 : isShout ? -2.2 : 0) - amp * (isShout ? 2.0 : 1.4);
  ctx.save();
  ctx.translate(-lx * 4.4, ly * 1.4 + (isShout ? -4.5 : 0));
  ctx.globalAlpha = Math.abs(lx) > 0.18 ? 0.94 : 0.55;
  ctx.fillStyle = '#5c341d';
  ctx.strokeStyle = '#ffd23f';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.ellipse(52 - lx * 14, 33, 8, 7, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();
  ctx.restore();

  // Ears
  ctx.save();
  ctx.translate(-lx * 1.4, ly * 0.9 + headCheerY * 0.7);
  ctx.fillStyle = '#f0ba8e';
  ctx.strokeStyle = '#071e29';
  ctx.lineWidth = 2;
  for (const ex of [20.5, 79.5]) {
    ctx.beginPath();
    ctx.arc(ex, 48, 5.3, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  }
  ctx.restore();

  // Head base
  ctx.save();
  ctx.translate(lx * 1.7, ly * 1.3 + headCheerY);
  ctx.fillStyle = skinGrad;
  ctx.strokeStyle = '#ffd23f';
  ctx.lineWidth = 2.6;
  ctx.beginPath();
  ctx.ellipse(50, 46.5, 28.5, 26.5, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();
  ctx.restore();

  // Face features
  ctx.save();
  ctx.translate(lx * 5.1, ly * 3.9 + headCheerY * 0.85);

  const blushOpacity = (isSungkem ? 0.56 : isShout ? 0.62 : 0.42) + amp * 0.32;
  const blushScale = 1 + amp * 0.14;
  for (const [cx, lines] of [
    [32.5, [[30.5, 54.8, 32, 52.4], [33.2, 54.8, 34.7, 52.4]]],
    [67.5, [[65.3, 54.8, 66.8, 52.4], [68, 54.8, 69.5, 52.4]]],
  ] as [number, number[][]][]) {
    ctx.save();
    ctx.globalAlpha = blushOpacity;
    ctx.translate(cx, 53.5);
    ctx.scale(blushScale, blushScale);
    ctx.translate(-cx, -53.5);
    ctx.fillStyle = '#ff6b81';
    ctx.beginPath();
    ctx.ellipse(cx, 53.5, 5.8, 3.8, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = 'rgba(255,255,255,0.65)';
    ctx.lineWidth = 0.9;
    ctx.lineCap = 'round';
    for (const [x1, y1, x2, y2] of lines) {
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
    }
    ctx.restore();
  }

  // Cartoon sweat drop on temple during shocked scream
  if (isShout) {
    const sweat = new Path2D('M 73.5 34.5 C 76.4 39.2 77.2 42.4 74.6 44.2 C 72.2 45.6 69.8 43.4 70.8 40.5 Z');
    ctx.fillStyle = '#7dd3fc';
    ctx.strokeStyle = '#071e29';
    ctx.lineWidth = 1.4;
    ctx.lineJoin = 'round';
    ctx.fill(sweat);
    ctx.stroke(sweat);
  }

  // Eyebrows
  const eyebrowLift = isShout ? -5.2 - amp * 2.4 : -amp * 2.8;
  const eyebrowBounce = ((isShout ? 18 : amp * 4.5) * Math.PI) / 180;
  ctx.save();
  ctx.translate(0, eyebrowLift);
  ctx.strokeStyle = '#3d2112';
  ctx.lineWidth = isShout ? 2.6 : 2.3;
  ctx.lineCap = 'round';
  ctx.save();
  ctx.translate(39, 37);
  ctx.rotate(-eyebrowBounce);
  ctx.translate(-39, -37);
  ctx.stroke(new Path2D('M 33.5 38.2 Q 39 35 44.5 37.8'));
  ctx.restore();
  ctx.save();
  ctx.translate(61, 37);
  ctx.rotate(eyebrowBounce);
  ctx.translate(-61, -37);
  ctx.stroke(new Path2D('M 55.5 37.8 Q 61 35 66.5 38.2'));
  ctx.restore();
  ctx.restore();

  // Wide bulging shock eyes (shout), warm closed smiling eyes (sungkem), or blinking eyes
  if (isSungkem) {
    ctx.save();
    ctx.strokeStyle = '#2d170c';
    ctx.lineWidth = 2.5;
    ctx.lineCap = 'round';
    ctx.stroke(new Path2D('M 33.6 46.8 Q 39 40.8 44.4 46.8'));
    ctx.stroke(new Path2D('M 55.6 46.8 Q 61 40.8 66.4 46.8'));
    ctx.restore();
  } else if (isShout) {
    ctx.save();
    for (const ex of [38.5, 61.5]) {
      ctx.fillStyle = '#ffffff';
      ctx.strokeStyle = '#071e29';
      ctx.lineWidth = 1.9;
      ctx.beginPath();
      ctx.ellipse(ex, 44.8, 6.6, 7.4, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();

      ctx.fillStyle = '#071e29';
      ctx.beginPath();
      ctx.arc(ex, 45.2, 1.8, 0, Math.PI * 2);
      ctx.fill();

      ctx.fillStyle = '#ffffff';
      ctx.beginPath();
      ctx.arc(ex + 2.1, 42.4, 1.3, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  } else {
    const blinkCycle = (timeSec % 4) / 4;
    const blinkScaleY =
      blinkCycle > 0.92 ? 1 - 0.9 * Math.sin(((blinkCycle - 0.92) / 0.08) * Math.PI) : 1;
    ctx.save();
    ctx.translate(50, 46.2);
    ctx.scale(1, blinkScaleY);
    ctx.translate(-50, -46.2);

    ctx.fillStyle = '#ffffff';
    for (const ex of [39, 61]) {
      ctx.beginPath();
      ctx.ellipse(ex, 46.2, 5.2, 5.9, 0, 0, Math.PI * 2);
      ctx.fill();
    }

    ctx.save();
    ctx.translate(lx * 1.9, ly * 1.5);
    ctx.fillStyle = '#071e29';
    for (const ex of [39, 61]) {
      ctx.beginPath();
      ctx.arc(ex, 46.6, 3.4, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.fillStyle = '#ffffff';
    for (const ex of [40.3, 62.3]) {
      ctx.beginPath();
      ctx.arc(ex, 44.9, 1.4, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.fillStyle = '#bae6fd';
    for (const ex of [37.6, 59.6]) {
      ctx.beginPath();
      ctx.arc(ex, 48.2, 0.7, 0, Math.PI * 2);
      ctx.fill();
    }

    const sparkleScale = (talking ? 0.85 + amp * 0.55 : 0.45) * 0.62;
    const sparkleOpacity = talking ? 0.55 + amp * 0.45 : 0.25;
    ctx.globalAlpha = sparkleOpacity;
    ctx.fillStyle = '#fffbeb';
    for (const ex of [39, 61]) {
      ctx.save();
      ctx.translate(ex, 44.8);
      ctx.scale(sparkleScale, sparkleScale);
      ctx.translate(-ex, -44.8);
      ctx.fill(
        new Path2D(
          `M ${ex} 42.6 L ${ex + 0.6} 44.2 L ${ex + 2.2} 44.8 L ${ex + 0.6} 45.4 L ${ex} 47 L ${ex - 0.6} 45.4 L ${ex - 2.2} 44.8 L ${ex - 0.6} 44.2 Z`,
        ),
      );
      ctx.restore();
    }
    ctx.restore();
    ctx.restore();
  }

  // Nose
  ctx.strokeStyle = '#c98b5b';
  ctx.lineWidth = 1.6;
  ctx.lineCap = 'round';
  ctx.stroke(new Path2D('M 48.8 50.8 Q 50 52.8 51.4 51.6'));

  // Screaming giant mouth (shout) OR Expressive Mouth
  if (isShout) {
    const rx = 7.2 + amp * 2.1;
    const ry = 5.4 + amp * 3.5;
    ctx.save();
    ctx.fillStyle = '#071e29';
    ctx.strokeStyle = '#071e29';
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    ctx.ellipse(50, 61.2, rx, ry, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = '#ffffff';
    ctx.fill(
      new Path2D(
        `M ${(50 - rx * 0.68).toFixed(2)} ${(61.2 - ry * 0.56).toFixed(2)} Q 50 ${(61.2 - ry * 0.88).toFixed(2)} ${(50 + rx * 0.68).toFixed(2)} ${(61.2 - ry * 0.56).toFixed(2)} L ${(50 + rx * 0.52).toFixed(2)} ${(61.2 - ry * 0.34).toFixed(2)} L ${(50 - rx * 0.52).toFixed(2)} ${(61.2 - ry * 0.34).toFixed(2)} Z`,
      ),
    );

    ctx.fillStyle = '#ff6b81';
    ctx.beginPath();
    ctx.ellipse(50, 61.2 + ry * 0.42, rx * 0.56, ry * 0.36, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  } else {
    const mouthDrop = (isSungkem ? 61.2 : 59.5) + amp * 4.2;
    const mouthWidthOffset = amp * 1.3;
    const talkPulse = talking && amp > 0.04 ? Math.sin((timeSec / 0.14) * Math.PI) * 0.5 + 0.5 : 0;
    const mouthScaleY = 1 + amp * (0.14 + talkPulse * 0.58);
    const mouthScaleX = 1 + amp * (0.03 - talkPulse * 0.09);

    ctx.save();
    ctx.translate(50, 57.5);
    ctx.scale(mouthScaleX, mouthScaleY);
    ctx.translate(-50, -57.5);
    const mouthPath = new Path2D(
      `M ${(42.2 - mouthWidthOffset).toFixed(2)} 56.2 Q 50 ${mouthDrop.toFixed(2)} ${(57.8 + mouthWidthOffset).toFixed(2)} 56.2${
        amp > 0.14 ? ` Q 50 55.2 ${(42.2 - mouthWidthOffset).toFixed(2)} 56.2 Z` : ''
      }`,
    );
    if (amp > 0.14) {
      ctx.fillStyle = '#071e29';
      ctx.fill(mouthPath);
    }
    ctx.strokeStyle = '#071e29';
    ctx.lineWidth = 2.3;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.stroke(mouthPath);
    ctx.restore();
  }

  ctx.restore(); // end face features

  // Tilted Blangkon (jumps upward in shock!)
  const blangkonShiftY = ly * 1.9 + headCheerY * 1.1 + (isShout ? -6.2 - amp * 2.6 : 0);
  const blangkonTilt =
    (((isShout ? -14.5 : isSungkem ? -4.2 : -7.5) + lx * 4.2 + amp * (isShout ? 2.8 : 1.2)) *
      Math.PI) /
    180;
  ctx.save();
  ctx.translate(lx * 2.7, blangkonShiftY);
  ctx.translate(50, 35);
  ctx.rotate(blangkonTilt);
  ctx.translate(-50, -35);

  const blangkonCrown = new Path2D(
    'M 20.5 35.5 C 19.5 16 33 9.5 50 9.5 C 67 9.5 80.5 16 79.5 35.5 Q 50 28 20.5 35.5 Z',
  );
  ctx.fillStyle = blangkonGrad;
  ctx.strokeStyle = '#ffd23f';
  ctx.lineWidth = 2;
  ctx.lineJoin = 'round';
  ctx.fill(blangkonCrown);
  ctx.stroke(blangkonCrown);

  ctx.fillStyle = 'rgba(255, 210, 63, 0.32)';
  ctx.fill(
    new Path2D(
      'M 35 21.5 L 39 17.5 L 43 21.5 L 39 25.5 Z M 46 19 L 50 15 L 54 19 L 50 23 Z M 57 21.5 L 61 17.5 L 65 21.5 L 61 25.5 Z',
    ),
  );

  const blangkonBand = new Path2D(
    'M 20.5 34.5 Q 50 26.5 79.5 34.5 L 78.2 39.2 Q 50 32 21.8 39.2 Z',
  );
  ctx.fillStyle = '#63361e';
  ctx.strokeStyle = '#ffd23f';
  ctx.lineWidth = 1.4;
  ctx.fill(blangkonBand);
  ctx.stroke(blangkonBand);

  ctx.strokeStyle = 'rgba(255, 210, 63, 0.55)';
  ctx.lineWidth = 1;
  ctx.stroke(new Path2D('M 25 33 Q 50 27.2 75 33'));

  ctx.fillStyle = '#ffd23f';
  ctx.strokeStyle = '#4e2b18';
  ctx.lineWidth = 0.9;
  ctx.beginPath();
  ctx.arc(50, 30.8, 2.4, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();
  ctx.restore();

  // Crisp comic shock starburst lines + ?! (zero radial glow)
  if (isShout) {
    ctx.save();
    ctx.lineCap = 'round';
    ctx.strokeStyle = '#ffd23f';
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    ctx.moveTo(15, 22);
    ctx.lineTo(7, 14);
    ctx.moveTo(85, 22);
    ctx.lineTo(93, 14);
    ctx.stroke();

    ctx.strokeStyle = '#ff5a5f';
    ctx.lineWidth = 2.3;
    ctx.beginPath();
    ctx.moveTo(21, 12);
    ctx.lineTo(17, 3);
    ctx.moveTo(79, 12);
    ctx.lineTo(83, 3);
    ctx.stroke();

    ctx.font = '900 16px "Plus Jakarta Sans", sans-serif';
    ctx.textAlign = 'center';
    ctx.strokeStyle = '#071e29';
    ctx.lineWidth = 3.2;
    ctx.strokeText('?!', 88, 6);
    ctx.fillStyle = '#ff5a5f';
    ctx.fillText('?!', 88, 6);
    ctx.restore();
  } else {
    ctx.font = '700 12px "Plus Jakarta Sans", sans-serif';
    ctx.textAlign = 'center';
    ctx.fillStyle = '#ffd23f';
    ctx.fillText('✦', 84, 17);
    ctx.font = '700 9.5px "Plus Jakarta Sans", sans-serif';
    ctx.fillStyle = 'rgba(186,230,253,0.78)';
    ctx.fillText('✦', 16, 22);
  }

  // Heboh Hands-on-Cheeks Shock Beskap Arms (😱)
  if (isShout) {
    ctx.save();
    ctx.lineJoin = 'round';
    ctx.fillStyle = beskapGrad;
    ctx.strokeStyle = '#071e29';
    ctx.lineWidth = 2;

    const leftArm = new Path2D('M 23.5 85.5 C 12.5 79 11 66 17.5 56.5 L 25 60 C 21 67 22.5 74.5 28 77.5 Z');
    const rightArm = new Path2D('M 76.5 85.5 C 87.5 79 89 66 82.5 56.5 L 75 60 C 79 67 77.5 74.5 72 77.5 Z');
    ctx.fill(leftArm);
    ctx.stroke(leftArm);
    ctx.fill(rightArm);
    ctx.stroke(rightArm);

    ctx.strokeStyle = '#ffd23f';
    ctx.lineWidth = 2.2;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(17.5, 56.5);
    ctx.lineTo(25, 60);
    ctx.moveTo(82.5, 56.5);
    ctx.lineTo(75, 60);
    ctx.stroke();

    const leftPalm = new Path2D('M 18.2 57.5 C 15.8 51.5 17.8 45.2 21.8 45.4 C 24.4 45.5 26 49 25.6 54.5 L 24.2 58.6 Z');
    const rightPalm = new Path2D('M 81.8 57.5 C 84.2 51.5 82.2 45.2 78.2 45.4 C 75.6 45.5 74 49 74.4 54.5 L 75.8 58.6 Z');
    ctx.fillStyle = '#ffe0c2';
    ctx.strokeStyle = '#071e29';
    ctx.lineWidth = 1.9;
    ctx.fill(leftPalm);
    ctx.stroke(leftPalm);
    ctx.fill(rightPalm);
    ctx.stroke(rightPalm);
    ctx.restore();
  }

  // Javanese Sungkem Sleeves & Pressed Sembah Palms in Front of Chest
  if (isSungkem) {
    ctx.save();
    ctx.lineJoin = 'round';
    ctx.fillStyle = beskapGrad;
    ctx.strokeStyle = '#071e29';
    ctx.lineWidth = 2;

    const leftSleeve = new Path2D('M 22.5 83.5 Q 28 93.5 44.5 86.5 L 46.2 79.2 Q 33.5 82.5 26 75.5 Z');
    const rightSleeve = new Path2D('M 77.5 83.5 Q 72 93.5 55.5 86.5 L 53.8 79.2 Q 66.5 82.5 74 75.5 Z');
    ctx.fill(leftSleeve);
    ctx.stroke(leftSleeve);
    ctx.fill(rightSleeve);
    ctx.stroke(rightSleeve);

    ctx.strokeStyle = '#ffd23f';
    ctx.lineWidth = 2.1;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(44.2, 86.5);
    ctx.lineTo(46.2, 79.2);
    ctx.moveTo(55.8, 86.5);
    ctx.lineTo(53.8, 79.2);
    ctx.stroke();

    const palms = new Path2D('M 50 65.5 C 46.2 67.2 44.2 74.5 45.2 83.2 L 50 86.2 L 54.8 83.2 C 55.8 74.5 53.8 67.2 50 65.5 Z');
    ctx.fillStyle = '#ffe0c2';
    ctx.strokeStyle = '#071e29';
    ctx.lineWidth = 1.9;
    ctx.fill(palms);
    ctx.stroke(palms);

    ctx.strokeStyle = '#c98b5b';
    ctx.lineWidth = 1.25;
    ctx.beginPath();
    ctx.moveTo(50, 66.6);
    ctx.lineTo(50, 85.2);
    ctx.stroke();
    ctx.restore();
  }

  ctx.restore();
}

function drawCompassRose(ctx: CanvasRenderingContext2D, width: number) {
  const size = Math.round(width * 0.056);
  const cx = width - Math.round(width * 0.032) - size / 2;
  const cy = Math.round(width * 0.038) + size / 2;
  const s = size / 100;

  ctx.save();
  ctx.globalAlpha = 0.8;
  ctx.translate(cx - size / 2, cy - size / 2);
  ctx.scale(s, s);

  ctx.save();
  ctx.strokeStyle = 'rgba(186,230,253,0.22)';
  ctx.lineWidth = 0.9;
  ctx.setLineDash([2, 3]);
  ctx.beginPath();
  ctx.arc(50, 50, 38, 0, Math.PI * 2);
  ctx.stroke();
  ctx.restore();

  ctx.strokeStyle = 'rgba(186,230,253,0.18)';
  ctx.lineWidth = 0.8;
  ctx.beginPath();
  ctx.arc(50, 50, 27, 0, Math.PI * 2);
  ctx.stroke();

  ctx.fillStyle = 'rgba(186,230,253,0.25)';
  ctx.fill(new Path2D('M 50 50 L 67 33 L 54 48 Z'));
  ctx.fill(new Path2D('M 50 50 L 33 67 L 46 52 Z'));
  ctx.fillStyle = 'rgba(186,230,253,0.2)';
  ctx.fill(new Path2D('M 50 50 L 67 67 L 48 54 Z'));
  ctx.fill(new Path2D('M 50 50 L 33 33 L 52 46 Z'));

  ctx.fillStyle = 'rgba(255,210,63,0.88)';
  ctx.fill(new Path2D('M 50 15 L 54.5 46 L 50 50 L 45.5 46 Z'));
  ctx.fillStyle = 'rgba(186,230,253,0.34)';
  ctx.fill(new Path2D('M 50 85 L 54.5 54 L 50 50 L 45.5 54 Z'));
  ctx.fill(new Path2D('M 85 50 L 54 54.5 L 50 50 L 54 45.5 Z'));
  ctx.fill(new Path2D('M 15 50 L 46 54.5 L 50 50 L 46 45.5 Z'));

  ctx.fillStyle = '#071e29';
  ctx.strokeStyle = '#ffd23f';
  ctx.lineWidth = 1.2;
  ctx.beginPath();
  ctx.arc(50, 50, 2.6, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();

  ctx.textAlign = 'center';
  ctx.font = '700 8px "Plus Jakarta Sans", sans-serif';
  ctx.fillStyle = '#ffd23f';
  ctx.fillText('U', 50, 10.5);
  ctx.font = '600 7px "Plus Jakarta Sans", sans-serif';
  ctx.fillStyle = 'rgba(186,230,253,0.55)';
  ctx.fillText('T', 92, 52.5);
  ctx.fillText('S', 50, 95);
  ctx.fillText('B', 8, 52.5);

  ctx.restore();
}

export function renderMp4Frame(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  state: RenderFrameState,
  precomputedEras: EraMorphPrecomputed[],
): void {
  const era = ERAS[state.eraIndex];
  const precomputed = precomputedEras[state.eraIndex];
  const { tx, ty, scale } = computeMapTransform(width, height, state.cameraFocus);
  const zoomFactor = Math.min(1, Math.max(0, (state.cameraFocus.zoom - 1.04) / 0.62));
  const uiScale = width / 1280;

  // 1. Deep Sea Backdrop + Northern Sunlight Illumination
  const seaGrad = ctx.createRadialGradient(
    width * 0.5,
    height * 0.3,
    0,
    width * 0.5,
    height * 0.3,
    Math.max(width, height) * 0.85,
  );
  seaGrad.addColorStop(0, '#103f54');
  seaGrad.addColorStop(0.56, '#092635');
  seaGrad.addColorStop(1, '#041118');
  ctx.fillStyle = seaGrad;
  ctx.fillRect(0, 0, width, height);

  const northGlow = ctx.createRadialGradient(
    width * 0.48,
    height * 0.24,
    0,
    width * 0.48,
    height * 0.24,
    Math.max(width, height) * 0.52,
  );
  northGlow.addColorStop(0, 'rgba(56, 189, 248, 0.14)');
  northGlow.addColorStop(1, 'rgba(56, 189, 248, 0)');
  ctx.fillStyle = northGlow;
  ctx.fillRect(0, 0, width, height);

  // Subtle Oceanic Grid
  ctx.save();
  ctx.strokeStyle = 'rgba(186, 230, 253, 0.028)';
  ctx.lineWidth = 1;
  const gridStep = 46 * uiScale;
  ctx.beginPath();
  for (let gx = 0; gx < width; gx += gridStep) {
    ctx.moveTo(gx, 0);
    ctx.lineTo(gx, height);
  }
  for (let gy = 0; gy < height; gy += gridStep) {
    ctx.moveTo(0, gy);
    ctx.lineTo(width, gy);
  }
  ctx.stroke();
  ctx.restore();

  // 2. Map Camera Space (1000x720 -> Viewport)
  ctx.save();
  ctx.translate(tx, ty);
  ctx.scale(scale, scale);

  // Neighboring regencies
  ctx.save();
  ctx.lineJoin = 'round';
  ctx.lineWidth = 1.5;
  for (const n of STATIC_NEIGHBOR_DATA) {
    ctx.fillStyle = n.highlight
      ? LOCKED_PRESET.palette.neighborHighlightFill
      : LOCKED_PRESET.palette.neighborFill;
    ctx.strokeStyle = n.highlight
      ? LOCKED_PRESET.palette.neighborHighlightStroke
      : LOCKED_PRESET.palette.neighborStroke;
    ctx.fill(n.p);
    ctx.stroke(n.p);
  }

  ctx.font = '800 11px "Plus Jakarta Sans", sans-serif';
  ctx.textAlign = 'center';
  for (const n of STATIC_NEIGHBOR_DATA) {
    ctx.fillStyle = n.highlight ? 'rgba(253,164,175,0.8)' : 'rgba(148,197,219,0.55)';
    ctx.fillText(n.label, n.labelPos[0], n.labelPos[1]);
  }
  ctx.restore();

  // Sea label & animated waves
  ctx.save();
  ctx.font = '800 14px "Plus Jakarta Sans", sans-serif';
  ctx.textAlign = 'center';
  ctx.fillStyle = 'rgba(186,230,253,0.45)';
  const spacedSeaText = ACTIVE_STORY.seaLabel.text.split('').join(' ').replace(/   /g, '   ');
  ctx.fillText(spacedSeaText, ACTIVE_STORY.seaLabel.x, ACTIVE_STORY.seaLabel.y);

  const wavePhaseA = Math.sin((state.globalTimeSec / 6.5) * Math.PI * 2);
  ctx.save();
  ctx.translate(2 + wavePhaseA * 16, -1.5 - wavePhaseA * 1.5);
  ctx.globalAlpha = 0.35 + wavePhaseA * 0.1;
  ctx.lineCap = 'round';
  for (const w of SEA_WAVES_A) {
    ctx.strokeStyle = w.stroke;
    ctx.lineWidth = w.width;
    ctx.stroke(w.p);
  }
  ctx.restore();

  const wavePhaseB = Math.sin((state.globalTimeSec / 8) * Math.PI * 2);
  ctx.save();
  ctx.translate(-wavePhaseB * 16, wavePhaseB * 1.5);
  ctx.globalAlpha = 0.29 - wavePhaseB * 0.09;
  ctx.lineCap = 'round';
  for (const w of SEA_WAVES_B) {
    ctx.strokeStyle = w.stroke;
    ctx.lineWidth = w.width;
    ctx.stroke(w.p);
  }
  ctx.restore();
  ctx.restore();

  // Coastal continental-shelf halo behind Pemalang landmass
  ctx.save();
  ctx.translate(0, 1.5);
  ctx.lineJoin = 'round';
  ctx.strokeStyle = 'rgba(56, 189, 248, 0.14)';
  ctx.lineWidth = 10;
  for (const dist of SORTED_DISTRICTS) {
    ctx.stroke(STATIC_DISTRICT_PATHS.get(dist.id)!);
  }
  ctx.strokeStyle = 'rgba(255, 210, 63, 0.12)';
  ctx.lineWidth = 3.2;
  for (const dist of SORTED_DISTRICTS) {
    ctx.stroke(STATIC_DISTRICT_PATHS.get(dist.id)!);
  }
  ctx.restore();

  // District polygons with 2.5D relief + organic Bezier morph
  const eased = state.morphEased;
  const flexAmount =
    state.hasBoundaryMorph && eased > 0 && eased < 1
      ? Math.sin(eased * Math.PI) * (1 - eased * 0.16)
      : 0;

  const districtRuntimeCache = new Map<string, { path2d: Path2D; liftY: number }>();

  for (const dist of SORTED_DISTRICTS) {
    const spec = precomputed.specs.get(dist.id)!;
    const { prevState, nextState, isSplittingHere, startElev, endElev, origin, maxRadius } = spec;
    const touchesSeam = precomputed.districtHasActiveEdge.has(dist.id);

    const path2d =
      touchesSeam && Math.abs(flexAmount) > 0.002
        ? new Path2D(
            buildOrganicPolygonPath(
              dist.pts,
              precomputed.activeEdges,
              flexAmount,
              precomputed.edgeSeedMap,
            ),
          )
        : STATIC_DISTRICT_PATHS.get(dist.id)!;

    const isGainingAutonomy = !prevState.isAutonomous && nextState.isAutonomous;
    const waveOffset = isGainingAutonomy
      ? Math.max(0, Math.min(0.28, ((dist.labelPos[0] - 190) / 560) * 0.28))
      : 0;
    const localEased = isGainingAutonomy
      ? easeCinematicRiver(Math.max(0, Math.min(1, (eased - waveOffset) / (1 - waveOffset))))
      : eased;

    const splitAlpha =
      prevState.isSplit === nextState.isSplit
        ? nextState.isSplit
          ? 1
          : 0
        : prevState.isSplit
          ? 1 - localEased
          : localEased;

    const autonomyAlpha =
      prevState.isAutonomous === nextState.isAutonomous
        ? nextState.isAutonomous
          ? 1
          : 0
        : prevState.isAutonomous
          ? 1 - localEased
          : localEased;

    const transferredAlpha =
      prevState.isTransferred === nextState.isTransferred
        ? nextState.isTransferred
          ? 1
          : 0
        : prevState.isTransferred
          ? 1 - localEased
          : localEased;

    const currentElev = startElev + (endElev - startElev) * localEased;
    const statusReliefScale = (1 - transferredAlpha * 0.52) * (0.5 + 0.5 * autonomyAlpha);
    const liftY = (1.4 + currentElev * 6.2) * statusReliefScale;
    const shadowDx = 1.6 + currentElev * 4.2;
    const shadowDy = 2.6 + currentElev * 6.0;

    districtRuntimeCache.set(dist.id, { path2d, liftY });

    const effectiveFill = isSplittingHere
      ? prevState.fill
      : lerpHex(prevState.fill, nextState.fill, localEased);
    const cliffColor = darkenColor(
      isSplittingHere ? lerpHex(prevState.fill, nextState.fill, localEased) : effectiveFill,
      0.41,
    );

    let strokeColor = `rgba(255,255,255,${(0.92 * splitAlpha).toFixed(2)})`;
    let strokeWidth = 1.5;

    if (isSplittingHere) {
      strokeColor = prevState.fill;
      strokeWidth = 1.2;
    } else if (splitAlpha < 0.05) {
      strokeColor = effectiveFill;
      strokeWidth = 1.2;
    } else if (era.highlightIds.includes(dist.id) && localEased > 0.25 && localEased < 0.99) {
      strokeColor = LOCKED_PRESET.palette.gold;
      strokeWidth = 2.4;
    } else if (transferredAlpha > 0.35) {
      strokeColor = `rgba(255, 90, 95, ${(0.38 + 0.16 * transferredAlpha).toFixed(2)})`;
      strokeWidth = 1.4;
    } else if (autonomyAlpha < 0.99) {
      const sr = Math.round(148 + (255 - 148) * autonomyAlpha);
      const sg = Math.round(197 + (255 - 197) * autonomyAlpha);
      const sb = Math.round(219 + (255 - 219) * autonomyAlpha);
      const sa = 0.38 + 0.54 * splitAlpha * autonomyAlpha;
      strokeColor = `rgba(${sr}, ${sg}, ${sb}, ${sa.toFixed(2)})`;
      strokeWidth = 1.25 + 0.25 * autonomyAlpha;
    } else {
      strokeColor = `rgba(255,255,255,${(0.92 * splitAlpha).toFixed(2)})`;
    }

    // Shadow
    ctx.save();
    ctx.translate(shadowDx, shadowDy);
    const baseShadowOpacity = state.isMorphingNow
      ? 0.18 + currentElev * 0.2
      : 0.26 + currentElev * 0.34;
    ctx.fillStyle = `rgba(2, 9, 16, ${baseShadowOpacity.toFixed(2)})`;
    ctx.fill(path2d);
    ctx.restore();

    // Cliff
    ctx.save();
    ctx.translate(0, Math.max(0.5, 1.8 - liftY * 0.2));
    ctx.globalAlpha = 0.94;
    ctx.fillStyle = cliffColor;
    ctx.fill(path2d);
    ctx.restore();

    // Raised base polygon
    ctx.save();
    ctx.translate(0, -liftY);
    const restOpacity = 0.88 + 0.04 * autonomyAlpha * (1 - transferredAlpha);
    const highlightBoost = era.highlightIds.includes(dist.id)
      ? 0.06 * Math.min(1, Math.max(0, (localEased - 0.2) / 0.3))
      : 0;
    ctx.globalAlpha = Math.min(0.98, restOpacity + highlightBoost);
    ctx.fillStyle = effectiveFill;
    ctx.fill(path2d);

    ctx.globalAlpha = 1;
    ctx.strokeStyle = strokeColor;
    ctx.lineWidth = strokeWidth;
    ctx.lineJoin = 'round';
    if (transferredAlpha > 0.5 || autonomyAlpha < 0.45) {
      ctx.setLineDash([5, 3]);
    }
    ctx.stroke(path2d);
    ctx.restore();

    // Radial clipped color reveal for splitting child district
    if (isSplittingHere && localEased > 0.015) {
      const revealSpan = Math.min(1, Math.max(0, (localEased - 0.05) / 0.9));
      const revealEase = 1 - Math.pow(1 - revealSpan, 3);
      const radius = maxRadius * revealEase;

      ctx.save();
      ctx.beginPath();
      ctx.arc(origin[0], origin[1], Math.max(0.1, radius), 0, Math.PI * 2);
      ctx.clip();
      ctx.translate(0, -liftY);
      ctx.globalAlpha = nextState.isTransferred ? 0.88 : 0.94;
      ctx.fillStyle = nextState.fill;
      ctx.fill(path2d);
      ctx.globalAlpha = 1;
      ctx.strokeStyle = nextState.isTransferred
        ? `rgba(255, 90, 95, ${(0.54 * Math.min(1, localEased * 1.15)).toFixed(2)})`
        : `rgba(255,255,255,${(0.92 * Math.min(1, localEased * 1.15)).toFixed(2)})`;
      ctx.lineWidth = nextState.isTransferred ? 1.4 : 1.5;
      ctx.lineJoin = 'round';
      if (nextState.isTransferred) {
        ctx.setLineDash([5, 3]);
      }
      ctx.stroke(path2d);
      ctx.restore();
    }
  }

  // Golden Shimmer Borders on Highlighted Districts
  const shimmerOffset = -((state.globalTimeSec / 3.6) * 120);
  for (const dist of SORTED_DISTRICTS) {
    const spec = precomputed.specs.get(dist.id)!;
    const showShimmer =
      era.highlightIds.includes(dist.id) &&
      eased >= 0.72 &&
      (spec.nextState.isSplit || eased < 0.8);
    if (!showShimmer) continue;

    const cached = districtRuntimeCache.get(dist.id)!;
    ctx.save();
    ctx.translate(0, -cached.liftY);
    ctx.globalAlpha = 0.72;
    const g = ctx.createLinearGradient(140, 140, 820, 610);
    g.addColorStop(0, 'rgba(255,210,63,0.95)');
    g.addColorStop(0.5, 'rgba(255,255,255,0.95)');
    g.addColorStop(1, 'rgba(52,211,153,0.95)');
    ctx.strokeStyle = g;
    ctx.lineWidth = 2.5;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.setLineDash([24, 96]);
    ctx.lineDashOffset = shimmerOffset;
    ctx.stroke(cached.path2d);
    ctx.restore();
  }

  // Topographic Contours + Directional Sunlit Landmass Sheen (clipped to story landmass)
  ctx.save();
  ctx.translate(0, -3.8);
  ctx.clip(STORY_LAND_CLIP);
  const sheen = ctx.createLinearGradient(230, 140, 770, 620);
  sheen.addColorStop(0, 'rgba(255, 248, 220, 0.09)');
  sheen.addColorStop(0.48, 'rgba(255, 255, 255, 0)');
  sheen.addColorStop(1, 'rgba(4, 17, 24, 0.08)');
  ctx.fillStyle = sheen;
  ctx.fillRect(120, 140, 760, 480);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  for (const c of CONTOUR_PATHS) {
    ctx.strokeStyle = c.stroke;
    ctx.lineWidth = c.width;
    ctx.stroke(c.p);
  }
  ctx.font = '700 6.8px "JetBrains Mono", monospace';
  ctx.textAlign = 'center';
  ctx.lineWidth = 1.4;
  ctx.strokeStyle = 'rgba(48, 22, 6, 0.65)';
  ctx.fillStyle = 'rgba(245, 206, 118, 0.62)';
  for (const e of ACTIVE_STORY.elevationLabels) {
    ctx.strokeText(e.label, e.x, e.y);
    ctx.fillText(e.label, e.x, e.y);
  }
  ctx.restore();

  // Growing Cubic Bezier River Split Seams
  if (state.isMorphingNow && eased > 0.002 && eased < 1) {
    const growRatio = Math.min(1, eased * 1.16);
    const fadeOut =
      eased > 0.78 ? Math.max(0, 1 - (eased - 0.78) / 0.22) : Math.min(1, eased * 5);

    ctx.save();
    ctx.translate(0, -3.5);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    for (const seam of era.splitSeams) {
      const chain = buildSeamCubicChain(seam.points, flexAmount, precomputed.edgeSeedMap);
      const { d, tip } = evalGrowingCubicSeam(chain, growRatio);
      if (!d) continue;
      const seamPath = new Path2D(d);

      ctx.save();
      ctx.globalAlpha = fadeOut * 0.44;
      ctx.strokeStyle = seam.color;
      ctx.lineWidth = 7;
      ctx.stroke(seamPath);
      ctx.restore();

      ctx.save();
      ctx.globalAlpha = fadeOut;
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 2.6;
      ctx.stroke(seamPath);
      ctx.restore();

      if (tip) {
        const tipFade = growRatio < 0.96 ? fadeOut : fadeOut * (1 - (growRatio - 0.96) / 0.04);
        ctx.save();
        ctx.globalAlpha = Math.max(0, tipFade);
        ctx.fillStyle = '#ffffff';
        ctx.strokeStyle = seam.color;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(tip[0], tip[1], 4.2, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        ctx.restore();
      }
    }
    ctx.restore();
  }

  // Rivers & Drifting Clouds
  ctx.save();
  ctx.translate(0, -3.2);
  ctx.globalAlpha = 0.48;
  ctx.strokeStyle = '#7dd3fc';
  ctx.lineCap = 'round';
  for (const r of RIVER_PATHS) {
    ctx.lineWidth = r.width;
    ctx.stroke(r.p);
  }
  ctx.restore();

  const drawSoftCloud = (cx: number, cy: number, rx: number, ry: number, period: number, offset: number) => {
    const p = ((state.globalTimeSec + offset) % period) / period;
    const dx = -80 + 240 * p;
    const alpha = p < 0.15 ? p / 0.15 : p > 0.85 ? (1 - p) / 0.15 : 1;
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.translate(cx + dx, cy);
    ctx.scale(1, ry / rx);
    const cg = ctx.createRadialGradient(0, 0, 0, 0, 0, rx);
    cg.addColorStop(0, 'rgba(224,242,254,0.08)');
    cg.addColorStop(0.65, 'rgba(224,242,254,0.03)');
    cg.addColorStop(1, 'rgba(224,242,254,0)');
    ctx.fillStyle = cg;
    ctx.beginPath();
    ctx.arc(0, 0, rx, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  };
  for (const cloud of ACTIVE_STORY.cloudAnchors) {
    drawSoftCloud(cloud.cx, cloud.cy, cloud.rx, cloud.ry, cloud.period, cloud.offset);
    drawSoftCloud(
      cloud.cx + 36,
      cloud.cy + 7,
      Math.round(cloud.rx * 0.68),
      Math.round(cloud.ry * 0.72),
      cloud.period,
      cloud.offset,
    );
  }

  // District Labels
  ctx.save();
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';
  for (const dist of SORTED_DISTRICTS) {
    const spec = precomputed.specs.get(dist.id)!;
    const { prevState, nextState } = spec;
    const labelOpacity =
      prevState.isSplit === nextState.isSplit
        ? nextState.isSplit
          ? 1
          : 0
        : nextState.isSplit
          ? Math.max(0, (eased - 0.32) / 0.68)
          : Math.max(0, 1 - eased * 1.4);

    if (labelOpacity <= 0.01) continue;

    const isGainingAutonomy = !prevState.isAutonomous && nextState.isAutonomous;
    const waveOffset = isGainingAutonomy
      ? Math.max(0, Math.min(0.28, ((dist.labelPos[0] - 190) / 560) * 0.28))
      : 0;
    const localEased = isGainingAutonomy
      ? easeCinematicRiver(Math.max(0, Math.min(1, (eased - waveOffset) / (1 - waveOffset))))
      : eased;

    const autonomyAlpha =
      prevState.isAutonomous === nextState.isAutonomous
        ? nextState.isAutonomous
          ? 1
          : 0
        : prevState.isAutonomous
          ? 1 - localEased
          : localEased;

    const isTransferred =
      nextState.isTransferred && (prevState.isTransferred || localEased > 0.55);
    const isMerged = autonomyAlpha < 0.55;
    const baseScale = dist.labelScale ?? 0.9;
    const adaptiveFontSize = 9.8 * (baseScale + (1.02 - baseScale) * zoomFactor);
    const liftY = districtRuntimeCache.get(dist.id)?.liftY ?? 2;

    let rawLabelX = dist.labelPos[0];
    let rawLabelY = dist.labelPos[1];
    if (dist.labelPosBeforeSplit) {
      const childSpec = precomputed.specs.get(dist.labelPosBeforeSplit.childId);
      const childRatio = childSpec
        ? childSpec.prevState.isSplit === childSpec.nextState.isSplit
          ? childSpec.nextState.isSplit
            ? 1
            : 0
          : childSpec.nextState.isSplit
            ? eased
            : 1 - eased
        : 1;
      rawLabelX =
        dist.labelPosBeforeSplit.pos[0] +
        (dist.labelPos[0] - dist.labelPosBeforeSplit.pos[0]) * childRatio;
      rawLabelY =
        dist.labelPosBeforeSplit.pos[1] +
        (dist.labelPos[1] - dist.labelPosBeforeSplit.pos[1]) * childRatio;
    }

    ctx.globalAlpha = labelOpacity * (isMerged ? 0.82 : 1);
    ctx.font = `800 ${adaptiveFontSize.toFixed(2)}px "Plus Jakarta Sans", sans-serif`;
    ctx.lineWidth = 2.5;
    ctx.strokeStyle =
      isTransferred || isMerged ? 'rgba(6, 24, 34, 0.95)' : 'rgba(255, 255, 255, 0.94)';
    ctx.fillStyle = isTransferred ? '#fda4af' : isMerged ? '#cbd5e1' : '#061822';
    ctx.strokeText(dist.name, rawLabelX, rawLabelY - liftY);
    ctx.fillText(dist.name, rawLabelX, rawLabelY - liftY);
  }
  ctx.restore();

  // Glowing Spotlight Target Ring
  ctx.save();
  ctx.translate(state.activeTargetPoint[0], state.activeTargetPoint[1] - 4);
  ctx.fillStyle = 'rgba(255, 210, 63, 0.16)';
  ctx.beginPath();
  ctx.arc(0, 0, 28, 0, Math.PI * 2);
  ctx.fill();

  const pulseCycle = (state.globalTimeSec % 2.1) / 2.1;
  const pulseEase = cubicBezierEase(pulseCycle, 0.16, 1, 0.3, 1);
  const ringScale = 0.76 + (1.62 - 0.76) * pulseEase;
  const ringAlpha = pulseEase < 0.7 ? 0.9 - (pulseEase / 0.7) * 0.74 : 0.16 * (1 - (pulseEase - 0.7) / 0.3);
  ctx.save();
  ctx.scale(ringScale, ringScale);
  ctx.globalAlpha = Math.max(0, ringAlpha);
  ctx.strokeStyle = '#ffd23f';
  ctx.lineWidth = 2.2;
  ctx.beginPath();
  ctx.arc(0, 0, 22, 0, Math.PI * 2);
  ctx.stroke();
  ctx.restore();

  ctx.save();
  ctx.globalAlpha = 0.85;
  ctx.strokeStyle = '#ffffff';
  ctx.lineWidth = 1.6;
  ctx.setLineDash([4, 3]);
  ctx.beginPath();
  ctx.arc(0, 0, 13, 0, Math.PI * 2);
  ctx.stroke();
  ctx.restore();

  ctx.fillStyle = '#ffd23f';
  ctx.strokeStyle = '#071e29';
  ctx.lineWidth = 1.3;
  ctx.beginPath();
  ctx.arc(0, 0, 3.6, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();
  ctx.restore();

  // Callout Speech Bubbles (map space)
  if (state.showCallouts && era.callouts.length > 0) {
    const popT = Math.min(1, state.calloutElapsedMs / 620);
    const popEase = cubicBezierEase(popT, 0.22, 1, 0.36, 1);
    const midEase = cubicBezierEase(0.58, 0.22, 1, 0.36, 1);
    const popScale =
      popT < 0.58
        ? 0.78 + (1.035 - 0.78) * (popEase / Math.max(0.001, midEase))
        : 1.035 - 0.035 * ((popT - 0.58) / 0.42);
    const popAlpha = Math.min(1, popT / 0.35);

    ctx.save();
    ctx.font = '800 11.5px "Plus Jakarta Sans", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    for (const c of era.callouts) {
      const textW = ctx.measureText(c.text).width;
      const boxW = textW + 24;
      const boxH = 26;
      const bg = c.tone === 'coral' ? '#ff5a5f' : c.tone === 'emerald' ? '#34d399' : '#ffd23f';
      const fg = c.tone === 'coral' ? '#ffffff' : c.tone === 'emerald' ? '#041017' : '#071e29';

      ctx.save();
      ctx.globalAlpha = popAlpha;
      ctx.translate(c.x, c.y - boxH / 2);
      ctx.scale(popScale, popScale);

      // Solid comic drop shadow
      ctx.fillStyle = '#071e29';
      drawRoundedRect(ctx, -boxW / 2, -boxH / 2 + 4, boxW, boxH, 12);
      ctx.fill();

      ctx.fillStyle = bg;
      ctx.strokeStyle = '#071e29';
      ctx.lineWidth = 2;
      drawRoundedRect(ctx, -boxW / 2, -boxH / 2, boxW, boxH, 12);
      ctx.fill();
      ctx.stroke();

      ctx.fillStyle = fg;
      ctx.fillText(c.text, 0, 0.5);
      ctx.restore();
    }
    ctx.restore();
  }

  ctx.restore(); // End Map Camera Transform

  // 3. Atmospheric Viewport Layers (Bottom Sea Waves + Vignette)
  ctx.save();
  const waveH = height * 0.24;
  const waveBaseY = height - waveH;
  const swayB = Math.sin((state.globalTimeSec / 14.5) * Math.PI * 2);
  ctx.save();
  ctx.translate((-0.06 + 0.022 * swayB) * width, waveBaseY + (1 - swayB) * 3 * uiScale);
  ctx.scale((width * 1.12) / 1440, waveH / 180);
  const wgBack = ctx.createLinearGradient(0, 0, 0, 180);
  wgBack.addColorStop(0, 'rgba(56,189,248,0.11)');
  wgBack.addColorStop(0.55, 'rgba(12,74,110,0.16)');
  wgBack.addColorStop(1, 'rgba(4,17,24,0.24)');
  ctx.fillStyle = wgBack;
  ctx.fill(BOTTOM_WAVE_BACK);
  ctx.strokeStyle = 'rgba(186,230,253,0.18)';
  ctx.lineWidth = 1.2;
  ctx.stroke(BOTTOM_WAVE_BACK_LINE);
  ctx.restore();

  const swayA = Math.sin((state.globalTimeSec / 11) * Math.PI * 2);
  ctx.save();
  ctx.translate((-0.06 - 0.025 * swayA) * width, waveBaseY + (1 + swayA) * 2.5 * uiScale);
  ctx.scale((width * 1.12) / 1440, waveH / 180);
  const wgFront = ctx.createLinearGradient(0, 0, 0, 180);
  wgFront.addColorStop(0, 'rgba(125,211,252,0.12)');
  wgFront.addColorStop(0.48, 'rgba(7,89,133,0.2)');
  wgFront.addColorStop(1, 'rgba(3,11,16,0.32)');
  ctx.fillStyle = wgFront;
  ctx.fill(BOTTOM_WAVE_FRONT);
  ctx.strokeStyle = 'rgba(125,211,252,0.22)';
  ctx.lineWidth = 1.4;
  ctx.stroke(BOTTOM_WAVE_FRONT_LINE);
  ctx.restore();

  // Map Vignette
  const vig = ctx.createLinearGradient(0, 0, 0, height);
  vig.addColorStop(0, 'rgba(4, 13, 19, 0.85)');
  vig.addColorStop(0.22, 'rgba(4, 13, 19, 0)');
  vig.addColorStop(0.72, 'rgba(4, 13, 19, 0)');
  vig.addColorStop(1, 'rgba(4, 13, 19, 0.9)');
  ctx.fillStyle = vig;
  ctx.fillRect(0, 0, width, height);
  ctx.restore();

  // 4. Sparkle Particles
  for (const p of state.particles) {
    if (p.alpha <= 0.01) continue;
    ctx.save();
    ctx.globalAlpha = Math.max(0, p.alpha);
    ctx.fillStyle = p.color;
    ctx.beginPath();
    ctx.arc(p.x, p.y, p.radius, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  // 5. Floating Map-Roaming Joni Mascot (Opening Shout, Map Roam, or Sungkem Closing Pose)
  const joniSizePx = (state.isOpeningShout ? 92 : state.isClosingSungkem ? 86 : 74) * uiScale;
  drawNarratorMascotCanvas(
    ctx,
    state.mascotPos.x,
    state.mascotPos.y,
    joniSizePx,
    state.globalTimeSec,
    state.isTalking,
    state.narrationAmplitude,
    state.mascotPos.angle,
    state.mascotPos.lookX,
    state.mascotPos.lookY,
    state.isClosingSungkem ? 'sungkem' : state.isOpeningShout ? 'shout' : 'point',
  );

  // 5a. Opening Mystery Hook Banner above Subtitles (Era 1 Hook Sentences)
  if (state.eraIndex === 0 && state.activeSentenceIndex <= 1) {
    const hookT = Math.min(1, Math.max(0, state.eraLocalMs / 480));
    const hookEase = cubicBezierEase(hookT, ...LOCKED_PRESET.easings.cameraControlPoints);
    if (hookEase > 0.01) {
      ctx.save();
      ctx.globalAlpha = hookEase;
      const boxW = 468 * uiScale;
      const boxH = 54 * uiScale;
      const boxX = (width - boxW) / 2;
      const boxY = height - (218 - 10 * (1 - hookEase)) * uiScale - boxH / 2;

      ctx.fillStyle = 'rgba(6, 24, 34, 0.94)';
      ctx.strokeStyle = 'rgba(255, 210, 63, 0.55)';
      ctx.lineWidth = 1.5 * uiScale;
      drawRoundedRect(ctx, boxX, boxY, boxW, boxH, 12 * uiScale);
      ctx.fill();
      ctx.stroke();

      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      ctx.font = `700 ${(10 * uiScale).toFixed(1)}px "Plus Jakarta Sans", sans-serif`;
      ctx.fillStyle = '#ff8589';
      ctx.fillText('M I S T E R I   S E J A R A H   P E M A L A N G', width / 2, boxY + 9 * uiScale);

      ctx.font = `800 ${(16.5 * uiScale).toFixed(1)}px "Plus Jakarta Sans", sans-serif`;
      ctx.fillStyle = '#ffd23f';
      ctx.fillText('Tunggu dulu, seriusan?! Dulu Pemalang itu cuma 5 distrik?!', width / 2, boxY + 25 * uiScale);
      ctx.restore();
    }
  }

  // 5b. Closing Like · Follow · Comment Prompt Bar above Subtitles
  if (state.isClosingSungkem) {
    const ctaT = Math.min(1, Math.max(0, state.closingElapsedMs / 550));
    const ctaEase = cubicBezierEase(ctaT, ...LOCKED_PRESET.easings.cameraControlPoints);
    if (ctaEase > 0.01) {
      ctx.save();
      ctx.globalAlpha = ctaEase;
      const boxW = 372 * uiScale;
      const boxH = 34 * uiScale;
      const boxX = (width - boxW) / 2;
      const boxY = height - (208 - 10 * (1 - ctaEase)) * uiScale - boxH / 2;

      ctx.fillStyle = 'rgba(6, 24, 34, 0.92)';
      ctx.strokeStyle = 'rgba(255, 210, 63, 0.5)';
      ctx.lineWidth = 1.4 * uiScale;
      drawRoundedRect(ctx, boxX, boxY, boxW, boxH, 10 * uiScale);
      ctx.fill();
      ctx.stroke();

      ctx.font = `700 ${(13 * uiScale).toFixed(1)}px "Plus Jakarta Sans", sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = '#ffd23f';
      ctx.fillText('♥ Like   ·   + Follow   ·   Komen Daerahmu!', width / 2, boxY + boxH / 2 + 0.5 * uiScale);
      ctx.restore();
    }
  }

  // 6. Top Progress Hairline Bar
  const progressFraction = (state.eraIndex + 1) / ERAS.length;
  ctx.fillStyle = 'rgba(255,255,255,0.1)';
  ctx.fillRect(0, 0, width, 3 * uiScale);
  const barGrad = ctx.createLinearGradient(0, 0, width, 0);
  barGrad.addColorStop(0, '#38bdf8');
  barGrad.addColorStop(0.35, '#34d399');
  barGrad.addColorStop(0.7, '#ffd23f');
  barGrad.addColorStop(1, '#ff5a5f');
  ctx.fillStyle = barGrad;
  ctx.fillRect(0, 0, width * progressFraction, 3 * uiScale);

  // 7. Top-Right Compass Rose
  drawCompassRose(ctx, width);

  // 8. Top-Left Editorial Header with Smooth Cinematic Glide
  const headerT = Math.min(1, Math.max(0, state.eraLocalMs / 620));
  const headerEase = cubicBezierEase(headerT, ...LOCKED_PRESET.easings.cameraControlPoints);
  ctx.save();
  ctx.globalAlpha = headerEase;
  const hx = 28 * uiScale;
  const hy = (26 + 8 * (1 - headerEase)) * uiScale;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';

  ctx.font = `600 ${(12 * uiScale).toFixed(1)}px "Plus Jakarta Sans", sans-serif`;
  ctx.fillStyle = 'rgba(186, 230, 253, 0.85)';
  const metaPrefix = `Geografi · ${ACTIVE_STORY.geoHeaderLabel} · `;
  ctx.fillText(metaPrefix, hx, hy);
  const prefixW = ctx.measureText(metaPrefix).width;
  ctx.font = `700 ${(12 * uiScale).toFixed(1)}px "JetBrains Mono", monospace`;
  ctx.fillStyle = '#6ee7b7';
  ctx.fillText(era.badge, hx + prefixW, hy);

  const titleY = hy + 20 * uiScale;
  ctx.font = `800 ${(36 * uiScale).toFixed(1)}px "Plus Jakarta Sans", sans-serif`;
  ctx.shadowColor = 'rgba(0,0,0,0.8)';
  ctx.shadowBlur = 12 * uiScale;
  ctx.shadowOffsetY = 3 * uiScale;
  ctx.fillStyle = '#ffd23f';
  ctx.fillText(era.year, hx, titleY);
  const yearW = ctx.measureText(era.year).width;

  ctx.shadowBlur = 6 * uiScale;
  ctx.font = `700 ${(14 * uiScale).toFixed(1)}px "JetBrains Mono", monospace`;
  ctx.fillStyle = '#e2e8f0';
  if (!era.hideDistrictCount) {
    ctx.fillText(`${era.districtCount} Kecamatan Aktif`, hx + yearW + 12 * uiScale, titleY + 17 * uiScale);
  }

  ctx.shadowColor = 'rgba(0,0,0,0.9)';
  ctx.shadowBlur = 8 * uiScale;
  ctx.shadowOffsetY = 2 * uiScale;
  ctx.font = `500 ${(14 * uiScale).toFixed(1)}px "Plus Jakarta Sans", sans-serif`;
  ctx.fillStyle = 'rgba(241, 245, 249, 0.92)';
  ctx.fillText(era.subtitle, hx, titleY + 46 * uiScale);
  ctx.restore();

  // 9. Bottom Cinematic Word-by-Word Karaoke Subtitles
  ctx.save();
  const footerScrimH = 228 * uiScale;
  const footerGrad = ctx.createLinearGradient(0, height - footerScrimH, 0, height);
  footerGrad.addColorStop(0, 'rgba(3, 13, 20, 0)');
  footerGrad.addColorStop(0.35, 'rgba(3, 13, 20, 0.82)');
  footerGrad.addColorStop(1, 'rgba(2, 8, 13, 0.98)');
  ctx.fillStyle = footerGrad;
  ctx.fillRect(0, height - footerScrimH, width, footerScrimH);

  const subMaxW = Math.min(768 * uiScale, width - 64 * uiScale);
  const subLeft = (width - subMaxW) / 2;

  const fontSize = 21 * uiScale;
  const lineHeight = fontSize * 1.52;
  const baseFont = `600 ${fontSize.toFixed(1)}px "Plus Jakarta Sans", sans-serif`;
  const boldFont = `800 ${fontSize.toFixed(1)}px "Plus Jakarta Sans", sans-serif`;
  ctx.font = baseFont;

  // Word-wrap active sentence into lines (measuring exact hook font & uppercase transform)
  const words = state.activeSentence.words;
  const spaceW = ctx.measureText(' ').width;
  const lines: { word: string; idx: number; width: number; emphasis: SubtitleWordEmphasis }[][] = [[]];
  let curLineW = 0;

  words.forEach((word, idx) => {
    const emphasis = getSubtitleWordEmphasis(word, state.eraIndex, state.activeSentenceIndex);
    const displayWord =
      emphasis === 'hook-alert' && state.eraIndex === 0 && state.activeSentenceIndex <= 1
        ? word.toUpperCase()
        : word;
    ctx.font = emphasis !== 'normal' ? boldFont : baseFont;
    const w = ctx.measureText(displayWord).width;
    const needed = curLineW === 0 ? w : spaceW + w;
    if (curLineW > 0 && curLineW + needed > subMaxW) {
      lines.push([{ word: displayWord, idx, width: w, emphasis }]);
      curLineW = w;
    } else {
      lines[lines.length - 1].push({ word: displayWord, idx, width: w, emphasis });
      curLineW += needed;
    }
  });

  const bottomPad = 66 * uiScale;
  const barY = height - bottomPad;
  const textBottomY = barY - 14 * uiScale;
  const textTopY = textBottomY - lines.length * lineHeight;
  const kickerY = textTopY - 22 * uiScale;

  // Kicker
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  ctx.font = `600 ${(11 * uiScale).toFixed(1)}px "Plus Jakarta Sans", sans-serif`;
  ctx.fillStyle = 'rgba(186, 230, 253, 0.75)';
  ctx.fillText(
    `${LOCKED_PRESET.voice.mascotName} · ${LOCKED_PRESET.voice.mascotRole}`,
    subLeft,
    kickerY,
  );

  // Karaoke words with Hook Keyword Emphasis
  lines.forEach((line, lIdx) => {
    let cursorX = subLeft;
    const ly = textTopY + lIdx * lineHeight;
    line.forEach((token, wPos) => {
      const spoken = token.idx < state.activeWordLimit;
      const isCurrentWord = token.idx === state.activeWordLimit - 1 && state.isTalking;

      ctx.save();
      ctx.font = token.emphasis !== 'normal' || isCurrentWord ? boldFont : baseFont;
      if (isCurrentWord) {
        ctx.shadowColor =
          token.emphasis === 'hook-alert' ? 'rgba(255,90,95,0.55)' : 'rgba(255,210,63,0.48)';
        ctx.shadowBlur = 12 * uiScale;
        ctx.fillStyle = token.emphasis === 'hook-alert' ? '#ff9a9e' : '#ffe680';
      } else if (spoken) {
        if (token.emphasis === 'hook-alert') {
          ctx.shadowColor = 'rgba(255,90,95,0.42)';
          ctx.shadowBlur = 10 * uiScale;
          ctx.fillStyle = '#ff8589';
        } else if (token.emphasis === 'hook-gold') {
          ctx.shadowColor = 'rgba(255,210,63,0.32)';
          ctx.shadowBlur = 10 * uiScale;
          ctx.fillStyle = '#ffd23f';
        } else {
          ctx.shadowColor = 'rgba(0,0,0,0.96)';
          ctx.shadowBlur = 10 * uiScale;
          ctx.fillStyle = '#ffffff';
        }
      } else {
        ctx.shadowColor = 'rgba(0,0,0,0.96)';
        ctx.shadowBlur = 10 * uiScale;
        ctx.fillStyle =
          token.emphasis === 'hook-alert'
            ? 'rgba(255, 133, 137, 0.7)'
            : token.emphasis === 'hook-gold'
              ? 'rgba(255, 210, 63, 0.65)'
              : 'rgba(226, 232, 240, 0.45)';
      }
      ctx.fillText(token.word, cursorX, ly);
      ctx.restore();

      cursorX += token.width + (wPos < line.length - 1 ? spaceW : 0);
    });
  });

  // Segmented sentence progress hairlines
  const segCount = Math.max(1, state.sentenceTimings.length);
  const segGap = 6 * uiScale;
  const segW = (subMaxW - segGap * (segCount - 1)) / segCount;
  const segH = 2.2 * uiScale;

  state.sentenceTimings.forEach((_seg, sIdx) => {
    const sx = subLeft + sIdx * (segW + segGap);
    ctx.fillStyle = 'rgba(255,255,255,0.12)';
    ctx.fillRect(sx, barY, segW, segH);

    const fill =
      sIdx < state.activeSentenceIndex
        ? 1
        : sIdx === state.activeSentenceIndex
          ? state.localProgress
          : 0;
    if (fill > 0) {
      const sg = ctx.createLinearGradient(sx, barY, sx + segW, barY);
      sg.addColorStop(0, 'rgba(52,211,153,0.9)');
      sg.addColorStop(0.5, '#ffd23f');
      sg.addColorStop(1, 'rgba(56,189,248,0.9)');
      ctx.fillStyle = sg;
      ctx.fillRect(sx, barY, segW * fill, segH);
    }
  });

  ctx.restore();
}
