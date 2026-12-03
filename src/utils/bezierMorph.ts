import { Point } from '../story/types';

export interface CubicSegment {
  p0: Point;
  cp1: Point;
  cp2: Point;
  p3: Point;
  length: number;
}

export function edgeKey(a: Point, b: Point): string {
  const ka = `${a[0]},${a[1]}`;
  const kb = `${b[0]},${b[1]}`;
  return ka < kb ? `${ka}|${kb}` : `${kb}|${ka}`;
}

export function getCanonicalEndpoints(a: Point, b: Point): [Point, Point, boolean] {
  const ka = `${a[0]},${a[1]}`;
  const kb = `${b[0]},${b[1]}`;
  return ka < kb ? [a, b, false] : [b, a, true];
}

function lerpPt(a: Point, b: Point, t: number): Point {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
}

/**
 * Computes canonical S-curved cubic Bezier control points for an edge (a -> b)
 * so parent, child, and growing split-seam paths stay 100% watertight.
 */
export function getCanonicalEdgeCubic(
  a: Point,
  b: Point,
  flexAmount: number,
  seedSign = 1,
): { cp1: Point; cp2: Point; reversed: boolean } {
  const [p1, p2, reversed] = getCanonicalEndpoints(a, b);
  const dx = p2[0] - p1[0];
  const dy = p2[1] - p1[1];
  const len = Math.hypot(dx, dy) || 1;
  const nx = -dy / len;
  const ny = dx / len;

  // River-like asymmetric S-curve deflection perpendicular to segment
  const amp = flexAmount * Math.min(18, len * 0.23) * seedSign;
  const cp1: Point = [p1[0] + dx * 0.34 + nx * amp, p1[1] + dy * 0.34 + ny * amp];
  const cp2: Point = [p1[0] + dx * 0.68 - nx * amp * 0.78, p1[1] + dy * 0.68 - ny * amp * 0.78];

  return { cp1, cp2, reversed };
}

/**
 * Builds an SVG path string for a polygon where active splitting edges
 * flex organically using cubic Bezier S-curves.
 */
export function buildOrganicPolygonPath(
  pts: Point[],
  activeEdges: Set<string>,
  flexAmount: number,
  edgeSeedMap?: Map<string, number>,
): string {
  if (pts.length === 0) return '';
  let d = `M ${pts[0][0]},${pts[0][1]}`;
  const hasFlex = Math.abs(flexAmount) > 0.002;

  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    const key = edgeKey(a, b);
    if (hasFlex && activeEdges.has(key)) {
      const sign = edgeSeedMap?.get(key) ?? 1;
      const { cp1, cp2, reversed } = getCanonicalEdgeCubic(a, b, flexAmount, sign);
      const c1 = reversed ? cp2 : cp1;
      const c2 = reversed ? cp1 : cp2;
      d += ` C ${c1[0].toFixed(1)},${c1[1].toFixed(1)} ${c2[0].toFixed(1)},${c2[1].toFixed(1)} ${b[0]},${b[1]}`;
    } else {
      d += ` L ${b[0]},${b[1]}`;
    }
  }
  return `${d} Z`;
}

/**
 * Builds a chain of cubic Bezier segments along a split seam polyline,
 * sharing exact canonical control points with neighboring polygons.
 */
export function buildSeamCubicChain(
  points: Point[],
  flexAmount: number,
  edgeSeedMap?: Map<string, number>,
): CubicSegment[] {
  if (points.length < 2) return [];
  const segments: CubicSegment[] = [];

  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i];
    const b = points[i + 1];
    const key = edgeKey(a, b);
    const sign = edgeSeedMap?.get(key) ?? (i % 2 === 0 ? 1 : -1);
    const { cp1, cp2, reversed } = getCanonicalEdgeCubic(a, b, flexAmount, sign);
    const c1 = reversed ? cp2 : cp1;
    const c2 = reversed ? cp1 : cp2;

    // Approximate arc length via 4-chord subdivision for smooth constant-speed growth
    const chord1 = Math.hypot(c1[0] - a[0], c1[1] - a[1]);
    const chord2 = Math.hypot(c2[0] - c1[0], c2[1] - c1[1]);
    const chord3 = Math.hypot(b[0] - c2[0], b[1] - c2[1]);
    const direct = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const length = Math.max(1, (direct + chord1 + chord2 + chord3) * 0.5);

    segments.push({ p0: a, cp1: c1, cp2: c2, p3: b, length });
  }

  return segments;
}

/**
 * De Casteljau cubic Bezier evaluation from t=0 up to u in [0, 1],
 * returning the partial curve's control points and leading tip position.
 */
function splitCubicSegmentAt(
  seg: CubicSegment,
  u: number,
): { cp1: Point; cp2: Point; end: Point } {
  const q0 = lerpPt(seg.p0, seg.cp1, u);
  const q1 = lerpPt(seg.cp1, seg.cp2, u);
  const q2 = lerpPt(seg.cp2, seg.p3, u);
  const r0 = lerpPt(q0, q1, u);
  const r1 = lerpPt(q1, q2, u);
  const tip = lerpPt(r0, r1, u);
  return { cp1: q0, cp2: r0, end: tip };
}

/**
 * Evaluates a partial SVG path along a cubic Bezier seam chain using De Casteljau
 * subdivision so the boundary visibly grows like an organic river stream.
 */
export function evalGrowingCubicSeam(
  segments: CubicSegment[],
  progress: number,
): { d: string; tip: Point | null } {
  if (segments.length === 0 || progress <= 0.002) {
    return { d: '', tip: segments[0]?.p0 ?? null };
  }

  const totalLen = segments.reduce((sum, s) => sum + s.length, 0);
  const targetLen = Math.min(totalLen, Math.max(0, progress) * totalLen);

  let d = `M ${segments[0].p0[0].toFixed(1)},${segments[0].p0[1].toFixed(1)}`;
  let accumulated = 0;
  let tip: Point = segments[0].p0;

  for (const seg of segments) {
    if (accumulated + seg.length <= targetLen) {
      d += ` C ${seg.cp1[0].toFixed(1)},${seg.cp1[1].toFixed(1)} ${seg.cp2[0].toFixed(1)},${seg.cp2[1].toFixed(1)} ${seg.p3[0].toFixed(1)},${seg.p3[1].toFixed(1)}`;
      accumulated += seg.length;
      tip = seg.p3;
    } else {
      const localU = Math.max(0, Math.min(1, (targetLen - accumulated) / seg.length));
      if (localU > 0.003) {
        const partial = splitCubicSegmentAt(seg, localU);
        d += ` C ${partial.cp1[0].toFixed(1)},${partial.cp1[1].toFixed(1)} ${partial.cp2[0].toFixed(1)},${partial.cp2[1].toFixed(1)} ${partial.end[0].toFixed(1)},${partial.end[1].toFixed(1)}`;
        tip = partial.end;
      }
      break;
    }
  }

  return { d, tip };
}

/**
 * C2-continuous smootherstep easing for ~1.55s cinematic river-like growth.
 */
export function easeCinematicRiver(t: number): number {
  const clamped = Math.max(0, Math.min(1, t));
  return clamped * clamped * clamped * (clamped * (clamped * 6 - 15) + 10);
}
