import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { LOCKED_PRESET } from '../story/lockedPreset';
import { Point, StoryDistrict, StoryEra, StoryPack } from '../story/types';
import {
  buildOrganicPolygonPath,
  buildSeamCubicChain,
  easeCinematicRiver,
  edgeKey,
  evalGrowingCubicSeam,
} from '../utils/bezierMorph';

interface StoryMapProps {
  story: StoryPack;
  era: StoryEra;
  eraIndex: number;
  prevEraIndex: number;
  morphTriggerId: number;
  hasBoundaryMorph: boolean;
  paused?: boolean;
  showCallouts: boolean;
  activeTargetPoint?: Point | null;
  onComputedTransform?: (transform: {
    tx: number;
    ty: number;
    scale: number;
    width: number;
    height: number;
  }) => void;
  onMorphMilestone?: () => void;
  onMorphComplete?: () => void;
}

const MORPH_DURATION_MS = LOCKED_PRESET.timings.morphDurationMs;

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
  const r = Math.round(r1 + (r2 - r1) * t);
  const g = Math.round(g1 + (g2 - g1) * t);
  const b = Math.round(b1 + (b2 - b1) * t);
  return `rgb(${r}, ${g}, ${b})`;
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

function getDistrictStateAtEra(
  dist: StoryDistrict,
  idx: number,
  districtById: Map<string, StoryDistrict>,
) {
  const isSplit = dist.splitEra === undefined || idx >= dist.splitEra;
  const isAutonomous = dist.autonomyEra === undefined || idx >= dist.autonomyEra;
  const isTransferred = dist.exTerritoryEra !== undefined && idx >= dist.exTerritoryEra;
  const parent = dist.parentId ? districtById.get(dist.parentId) : undefined;
  const fill = isTransferred
    ? LOCKED_PRESET.palette.externalFill
    : !isAutonomous
      ? LOCKED_PRESET.palette.mergedFill
      : isSplit
        ? dist.color
        : parent?.color ?? dist.color;
  return { isSplit, isAutonomous, isTransferred, fill };
}

/**
 * Kecamatan yang sedang ditunjuk narator (titik target kalimat aktif).
 * Ray casting atas poligon kecamatan; bila titik di luar semua poligon
 * (mis. di laut), pakai kecamatan terdekat (label) dalam radius 150 px.
 */
function findDistrictAtPoint(
  point: Point,
  districts: StoryDistrict[],
): StoryDistrict | undefined {
  const [px, py] = point;
  const inside = districts.find((dist) => {
    const pts = dist.pts;
    let insidePoly = false;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const [xi, yi] = pts[i];
      const [xj, yj] = pts[j];
      if (yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) {
        insidePoly = !insidePoly;
      }
    }
    return insidePoly;
  });
  if (inside) return inside;
  let best: StoryDistrict | undefined;
  let bestD = 150 * 150;
  for (const dist of districts) {
    const dx = dist.labelPos[0] - px;
    const dy = dist.labelPos[1] - py;
    const d = dx * dx + dy * dy;
    if (d < bestD) {
      bestD = d;
      best = dist;
    }
  }
  return best;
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

/** Memoized static backdrop layers (neighbor regencies + sea waves) so 60 FPS morph never touches them */
const StaticRegenciesAndSea = memo(function StaticRegenciesAndSea({ story }: { story: StoryPack }) {
  return (
    <>
      <g>
        {story.neighbors.map((n) => {
          const isHighlight = n.tone === 'highlight';
          return (
            <g key={n.id}>
              <path
                fill={
                  n.fill ??
                  (isHighlight
                    ? LOCKED_PRESET.palette.neighborHighlightFill
                    : LOCKED_PRESET.palette.neighborFill)
                }
                stroke={
                  n.stroke ??
                  (isHighlight
                    ? LOCKED_PRESET.palette.neighborHighlightStroke
                    : LOCKED_PRESET.palette.neighborStroke)
                }
                strokeWidth={n.stroke ? 2 : 1.5}
                strokeLinejoin="round"
                d={n.pathD}
              />
              <text
                fill={isHighlight ? 'rgba(253,164,175,0.8)' : 'rgba(148,197,219,0.55)'}
                fontSize={11}
                fontWeight={800}
                letterSpacing={1.8}
                textAnchor="middle"
                x={n.labelPos[0]}
                y={n.labelPos[1]}
              >
                {n.label}
              </text>
            </g>
          );
        })}
      </g>

      {/* Animated sea label & drifting wave layers */}
      <g className="pointer-events-none">
        <text
          x={story.seaLabel.x}
          y={story.seaLabel.y}
          fill="rgba(186,230,253,0.45)"
          fontSize={14}
          fontWeight={800}
          letterSpacing={6}
          textAnchor="middle"
        >
          {story.seaLabel.text}
        </text>
        <g className="animate-wave-a">
          {story.seaWavesA.map((w, i) => (
            <path
              key={`wave-a-${i}`}
              d={w.d}
              fill="none"
              stroke={w.stroke}
              strokeWidth={w.width}
              strokeLinecap="round"
            />
          ))}
        </g>
        <g className="animate-wave-b">
          {story.seaWavesB.map((w, i) => (
            <path
              key={`wave-b-${i}`}
              d={w.d}
              fill="none"
              stroke={w.stroke}
              strokeWidth={w.width}
              strokeLinecap="round"
            />
          ))}
        </g>
      </g>
    </>
  );
});

/** Memoized static coastal continental-shelf halo behind the 2.5D landmass */
const StaticCoastalHalo = memo(function StaticCoastalHalo({
  paths,
}: {
  paths: { id: string; d: string }[];
}) {
  return (
    <g className="pointer-events-none" transform="translate(0, 1.5)">
      {paths.map((item) => (
        <path
          key={`shelf-outer-${item.id}`}
          d={item.d}
          fill="none"
          stroke="rgba(56, 189, 248, 0.14)"
          strokeWidth={10}
          strokeLinejoin="round"
        />
      ))}
      {paths.map((item) => (
        <path
          key={`shelf-inner-${item.id}`}
          d={item.d}
          fill="none"
          stroke="rgba(255, 210, 63, 0.12)"
          strokeWidth={3.2}
          strokeLinejoin="round"
        />
      ))}
    </g>
  );
});

/** Memoized classic thin brown-gold curved topographic contours + directional sunlight sheen */
const StaticTopographicContours = memo(function StaticTopographicContours({
  story,
  clipId,
}: {
  story: StoryPack;
  clipId: string;
}) {
  return (
    <g className="pointer-events-none" transform="translate(0, -3.8)">
      <g clipPath={`url(#${clipId})`}>
        <rect x="120" y="140" width="760" height="480" fill="url(#landSunSheenGrad)" />
        <g fill="none" strokeLinecap="round" strokeLinejoin="round">
          {story.contours.map((c, i) => (
            <path key={`contour-${i}`} d={c.d} stroke={c.stroke} strokeWidth={c.width} />
          ))}
        </g>

        <g
          fill="rgba(245, 206, 118, 0.62)"
          stroke="rgba(48, 22, 6, 0.65)"
          strokeWidth={1.4}
          style={{ paintOrder: 'stroke fill' }}
          fontSize={6.8}
          fontWeight={700}
          fontFamily="JetBrains Mono, monospace"
          textAnchor="middle"
        >
          {story.elevationLabels.map((e, i) => (
            <text key={`elev-${i}`} x={e.x} y={e.y}>
              {e.label}
            </text>
          ))}
        </g>
      </g>
    </g>
  );
});

/** Memoized river curves & GPU-friendly radial-gradient clouds */
const StaticRiversAndClouds = memo(function StaticRiversAndClouds({ story }: { story: StoryPack }) {
  return (
    <>
      <g opacity={0.48} className="pointer-events-none" transform="translate(0, -3.2)">
        {story.rivers.map((r, i) => (
          <path
            key={`river-${i}`}
            d={r.d}
            fill="none"
            stroke={LOCKED_PRESET.palette.riverStroke}
            strokeWidth={r.width}
            strokeLinecap="round"
          />
        ))}
      </g>

      <g className="pointer-events-none">
        {story.cloudAnchors.map((cloud, i) => (
          <g key={`cloud-${i}`} className={i % 2 === 0 ? 'animate-cloud-slow' : 'animate-cloud-slower'}>
            <ellipse
              cx={cloud.cx}
              cy={cloud.cy}
              rx={cloud.rx}
              ry={cloud.ry}
              fill="url(#softCloudGrad)"
            />
            <ellipse
              cx={cloud.cx + 36}
              cy={cloud.cy + 7}
              rx={Math.round(cloud.rx * 0.68)}
              ry={Math.round(cloud.ry * 0.72)}
              fill="url(#softCloudGrad)"
            />
          </g>
        ))}
      </g>
    </>
  );
});

export const StoryMap = memo(function StoryMap({
  story,
  era,
  eraIndex,
  prevEraIndex,
  morphTriggerId,
  hasBoundaryMorph,
  paused = false,
  showCallouts,
  activeTargetPoint = null,
  onComputedTransform,
  onMorphMilestone,
  onMorphComplete,
}: StoryMapProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [size, setSize] = useState({ width: 1000, height: 700 });

  const shadowRefs = useRef<Record<string, SVGPathElement | null>>({});
  const cliffRefs = useRef<Record<string, SVGPathElement | null>>({});
  const basePathRefs = useRef<Record<string, SVGPathElement | null>>({});
  const revealPathRefs = useRef<Record<string, SVGPathElement | null>>({});
  const revealCircleRefs = useRef<Record<string, SVGCircleElement | null>>({});
  const shimmerRefs = useRef<Record<string, SVGPathElement | null>>({});
  const labelRefs = useRef<Record<string, SVGTextElement | null>>({});
  const seamGlowRefs = useRef<(SVGPathElement | null)[]>([]);
  const seamCoreRefs = useRef<(SVGPathElement | null)[]>([]);
  const seamTipRefs = useRef<(SVGCircleElement | null)[]>([]);

  const progressRef = useRef(hasBoundaryMorph ? 0 : 1);
  const morphingActiveRef = useRef(false);
  const morphLoopStateRef = useRef({
    elapsedMs: 0,
    lastNow: 0,
    milestoneSent: false,
    running: false,
  });
  const rafRef = useRef<number>(0);
  const callbacksRef = useRef({ onMorphMilestone, onMorphComplete });
  callbacksRef.current = { onMorphMilestone, onMorphComplete };

  const { districtById, sortedDistricts, staticClipPaths } = useMemo(() => {
    const byId = new Map(story.districts.map((d) => [d.id, d]));
    const sorted = [...story.districts].sort((a, b) => a.labelPos[1] - b.labelPos[1]);
    const clips = sorted.map((dist) => ({
      id: dist.id,
      d: buildOrganicPolygonPath(dist.pts, new Set(), 0),
    }));
    return { districtById: byId, sortedDistricts: sorted, staticClipPaths: clips };
  }, [story]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const update = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setSize({ width: rect.width, height: rect.height });
      }
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const transform = useMemo(() => {
    const { baseFitWidth, baseFitHeight, minScale, cameraCenterYRatio } = LOCKED_PRESET.canvas;
    const baseScale = Math.min(size.width / baseFitWidth, size.height / baseFitHeight);
    const scale = Math.max(minScale, baseScale * era.focus.zoom);
    const tx = size.width / 2 - era.focus.cx * scale;
    const ty = size.height * cameraCenterYRatio - era.focus.cy * scale;
    return { tx, ty, scale, width: size.width, height: size.height };
  }, [size, era.focus]);

  useEffect(() => {
    onComputedTransform?.(transform);
  }, [transform, onComputedTransform]);

  const zoomFactor = Math.min(1, Math.max(0, (era.focus.zoom - 1.04) / 0.62));

  const { activeEdges, edgeSeedMap, districtHasActiveEdge, districtMorphSpecs } = useMemo(() => {
    const edges = new Set<string>();
    const seeds = new Map<string, number>();

    era.splitSeams.forEach((seam) => {
      for (let i = 0; i < seam.points.length - 1; i++) {
        const key = edgeKey(seam.points[i], seam.points[i + 1]);
        edges.add(key);
        seeds.set(key, i % 2 === 0 ? 1 : -1);
      }
    });

    const touchedIds = new Set<string>();
    sortedDistricts.forEach((dist) => {
      for (let i = 0; i < dist.pts.length; i++) {
        const a = dist.pts[i];
        const b = dist.pts[(i + 1) % dist.pts.length];
        if (edges.has(edgeKey(a, b))) {
          touchedIds.add(dist.id);
          break;
        }
      }
    });

    const specs = new Map(
      sortedDistricts.map((dist) => {
        const prevState = getDistrictStateAtEra(dist, prevEraIndex, districtById);
        const nextState = getDistrictStateAtEra(dist, eraIndex, districtById);
        const isSplittingHere = !prevState.isSplit && nextState.isSplit;
        const isTransferringHere = !prevState.isTransferred && nextState.isTransferred;
        const parent = dist.parentId ? districtById.get(dist.parentId) : undefined;
        const startElev =
          !prevState.isSplit && parent ? getElevationFactor(parent) : getElevationFactor(dist);
        const endElev =
          !nextState.isSplit && parent ? getElevationFactor(parent) : getElevationFactor(dist);
        const { origin, maxRadius } = isSplittingHere
          ? findDistrictRevealOrigin(dist, era)
          : { origin: dist.labelPos, maxRadius: 80 };

        return [
          dist.id,
          {
            prevState,
            nextState,
            isSplittingHere,
            isTransferringHere,
            startElev,
            endElev,
            origin,
            maxRadius,
            staticPathD: buildOrganicPolygonPath(dist.pts, edges, 0, seeds),
          },
        ];
      }),
    );

    return {
      activeEdges: edges,
      edgeSeedMap: seeds,
      districtHasActiveEdge: touchedIds,
      districtMorphSpecs: specs,
    };
  }, [era, eraIndex, prevEraIndex, sortedDistricts, districtById]);

  const applyMorphFrameRef = useRef<(eased: number, isMorphingNow: boolean) => void>(() => {});

  applyMorphFrameRef.current = (eased: number, isMorphingNow: boolean) => {
    progressRef.current = eased;

    const flexAmount =
      hasBoundaryMorph && eased > 0 && eased < 1
        ? Math.sin(eased * Math.PI) * (1 - eased * 0.16)
        : 0;

    // Kecamatan yang sedang ditunjuk narator: petanya diwarnai walau eranya masih gelap.
    const narratorTargetId = activeTargetPoint
      ? findDistrictAtPoint(activeTargetPoint, sortedDistricts)?.id
      : undefined;

    for (const dist of sortedDistricts) {
      const spec = districtMorphSpecs.get(dist.id);
      if (!spec) continue;

      const { prevState, nextState, isSplittingHere, startElev, endElev, maxRadius } = spec;
      const touchesSeam = districtHasActiveEdge.has(dist.id);
      const pathD =
        touchesSeam && Math.abs(flexAmount) > 0.002
          ? buildOrganicPolygonPath(dist.pts, activeEdges, flexAmount, edgeSeedMap)
          : spec.staticPathD;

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
      const statusReliefScale =
        (1 - transferredAlpha * 0.52) * (0.5 + 0.5 * autonomyAlpha);
      const liftY = (1.4 + currentElev * 6.2) * statusReliefScale;

      const shadowDx = 1.6 + currentElev * 4.2;
      const shadowDy = 2.6 + currentElev * 6.0;

      const effectiveFill = isSplittingHere
        ? prevState.fill
        : lerpHex(prevState.fill, nextState.fill, localEased);
      // Kecamatan yang sedang ditunjuk narator diwarnai walau eranya masih gelap.
      const isNarratorTarget =
        narratorTargetId === dist.id &&
        !isSplittingHere &&
        nextState.fill === LOCKED_PRESET.palette.mergedFill;
      const displayFill = isNarratorTarget ? dist.color : effectiveFill;
      const cliffColor = darkenColor(
        isSplittingHere ? lerpHex(prevState.fill, nextState.fill, localEased) : displayFill,
        0.41,
      );

      let strokeColor = `rgba(255,255,255,${(0.92 * splitAlpha).toFixed(2)})`;
      let strokeWidth = 1.5;

      if (isSplittingHere) {
        strokeColor = prevState.fill;
        strokeWidth = 1.2;
      } else if (splitAlpha < 0.05) {
        // Video referensi: di era gelap batas kecamatan tetap kelihatan (garis tipis terang).
        // Kecamatan yang sedang ditunjuk narator: garis putih seperti kecamatan berwarna.
        strokeColor = isNarratorTarget
          ? 'rgba(255,255,255,0.92)'
          : autonomyAlpha < 0.55
            ? 'rgba(148,197,219,0.55)'
            : effectiveFill;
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

      const shadowEl = shadowRefs.current[dist.id];
      if (shadowEl) {
        if (touchesSeam) shadowEl.setAttribute('d', pathD);
        const baseShadowOpacity = isMorphingNow ? 0.18 + currentElev * 0.2 : 0.26 + currentElev * 0.34;
        shadowEl.setAttribute('fill', `rgba(2, 9, 16, ${baseShadowOpacity.toFixed(2)})`);
        shadowEl.setAttribute('transform', `translate(${shadowDx.toFixed(1)}, ${shadowDy.toFixed(1)})`);
      }

      const cliffEl = cliffRefs.current[dist.id];
      if (cliffEl) {
        if (touchesSeam) cliffEl.setAttribute('d', pathD);
        cliffEl.setAttribute('fill', cliffColor);
        cliffEl.setAttribute(
          'transform',
          `translate(0, ${Math.max(0.5, 1.8 - liftY * 0.2).toFixed(1)})`,
        );
      }

      const baseEl = basePathRefs.current[dist.id];
      if (baseEl) {
        if (touchesSeam) baseEl.setAttribute('d', pathD);
        baseEl.setAttribute('fill', displayFill);
        const restOpacity = 0.88 + 0.04 * autonomyAlpha * (1 - transferredAlpha);
        const highlightBoost = era.highlightIds.includes(dist.id)
          ? 0.06 * Math.min(1, Math.max(0, (localEased - 0.2) / 0.3))
          : 0;
        baseEl.setAttribute(
          'fill-opacity',
          Math.min(0.98, restOpacity + highlightBoost).toFixed(2),
        );
        baseEl.setAttribute('stroke', strokeColor);
        baseEl.setAttribute('stroke-width', String(strokeWidth));
        if (transferredAlpha > 0.5 || autonomyAlpha < 0.45) {
          baseEl.setAttribute('stroke-dasharray', '5 3');
        } else {
          baseEl.removeAttribute('stroke-dasharray');
        }
        baseEl.setAttribute('transform', `translate(0, ${(-liftY).toFixed(1)})`);
      }

      if (isSplittingHere) {
        const revealEl = revealPathRefs.current[dist.id];
        const circleEl = revealCircleRefs.current[dist.id];
        const revealSpan = Math.min(1, Math.max(0, (localEased - 0.05) / 0.9));
        const revealEase = 1 - Math.pow(1 - revealSpan, 3);
        const radius = maxRadius * revealEase;

        if (circleEl) {
          circleEl.setAttribute('r', radius.toFixed(1));
        }
        if (revealEl) {
          if (touchesSeam) revealEl.setAttribute('d', pathD);
          revealEl.setAttribute('fill', nextState.fill);
          revealEl.setAttribute('fill-opacity', nextState.isTransferred ? '0.88' : '0.94');
          revealEl.setAttribute('transform', `translate(0, ${(-liftY).toFixed(1)})`);
          const revealStroke = nextState.isTransferred
            ? `rgba(255, 90, 95, ${(0.54 * Math.min(1, localEased * 1.15)).toFixed(2)})`
            : `rgba(255,255,255,${(0.92 * Math.min(1, localEased * 1.15)).toFixed(2)})`;
          revealEl.setAttribute('stroke', revealStroke);
          revealEl.setAttribute('stroke-width', nextState.isTransferred ? '1.4' : '1.5');
          if (nextState.isTransferred) {
            revealEl.setAttribute('stroke-dasharray', '5 3');
          } else {
            revealEl.removeAttribute('stroke-dasharray');
          }
          revealEl.style.opacity = localEased <= 0.015 ? '0' : '1';
        }
      }

      const shimmerEl = shimmerRefs.current[dist.id];
      if (shimmerEl) {
        if (touchesSeam) shimmerEl.setAttribute('d', pathD);
        shimmerEl.setAttribute('transform', `translate(0, ${(-liftY).toFixed(1)})`);
        const showShimmer =
          era.highlightIds.includes(dist.id) &&
          eased >= LOCKED_PRESET.timings.milestoneRatio &&
          (nextState.isSplit || eased < 0.8);
        shimmerEl.setAttribute('opacity', showShimmer ? '0.72' : '0');
      }

      const labelEl = labelRefs.current[dist.id];
      if (labelEl) {
        const labelOpacity =
          prevState.isSplit === nextState.isSplit
            ? nextState.isSplit
              ? 1
              : 0.75 // Video referensi: label kecamatan tetap terbaca di era gelap.
            : nextState.isSplit
              ? Math.max(0, (eased - 0.32) / 0.68)
              : Math.max(0, 1 - eased * 1.4);

        const isTransferred =
          nextState.isTransferred && (prevState.isTransferred || eased > 0.55);
        // Kecamatan yang sedang ditunjuk narator memakai gaya label kecamatan berwarna.
        const isMerged = autonomyAlpha < 0.55 && narratorTargetId !== dist.id;

        let rawLabelX = dist.labelPos[0];
        let rawLabelY = dist.labelPos[1];
        if (dist.labelPosBeforeSplit) {
          const childSpec = districtMorphSpecs.get(dist.labelPosBeforeSplit.childId);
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

        labelEl.setAttribute('x', rawLabelX.toFixed(1));
        labelEl.setAttribute('y', (rawLabelY - liftY).toFixed(1));
        labelEl.setAttribute('opacity', (labelOpacity * (isMerged ? 0.82 : 1)).toFixed(2));
        labelEl.setAttribute(
          'fill',
          isTransferred ? '#fda4af' : isMerged ? '#cbd5e1' : '#061822',
        );
        labelEl.setAttribute(
          'stroke',
          isTransferred || isMerged
            ? 'rgba(6, 24, 34, 0.95)'
            : 'rgba(255, 255, 255, 0.94)',
        );
      }
    }

    era.splitSeams.forEach((seam, idx) => {
      const glowEl = seamGlowRefs.current[idx];
      const coreEl = seamCoreRefs.current[idx];
      const tipEl = seamTipRefs.current[idx];

      if (!isMorphingNow || eased <= 0.002 || eased >= 1) {
        if (glowEl) glowEl.setAttribute('d', '');
        if (coreEl) coreEl.setAttribute('d', '');
        if (tipEl) tipEl.setAttribute('opacity', '0');
        return;
      }

      const growRatio = Math.min(1, eased * 1.16);
      const fadeOut =
        eased > 0.78 ? Math.max(0, 1 - (eased - 0.78) / 0.22) : Math.min(1, eased * 5);

      const chain = buildSeamCubicChain(seam.points, flexAmount, edgeSeedMap);
      const { d, tip } = evalGrowingCubicSeam(chain, growRatio);

      if (glowEl) {
        glowEl.setAttribute('d', d);
        glowEl.style.opacity = fadeOut.toFixed(3);
      }
      if (coreEl) {
        coreEl.setAttribute('d', d);
        coreEl.style.opacity = fadeOut.toFixed(3);
      }
      if (tipEl && tip) {
        const tipFade = growRatio < 0.96 ? fadeOut : fadeOut * (1 - (growRatio - 0.96) / 0.04);
        tipEl.setAttribute('cx', tip[0].toFixed(1));
        tipEl.setAttribute('cy', tip[1].toFixed(1));
        tipEl.setAttribute('opacity', Math.max(0, tipFade).toFixed(2));
      }
    });
  };

  useLayoutEffect(() => {
    if (rafRef.current) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = 0;
    }
    morphLoopStateRef.current = { elapsedMs: 0, lastNow: 0, milestoneSent: false, running: false };
    morphingActiveRef.current = false;
    progressRef.current = hasBoundaryMorph ? 0 : 1;
    applyMorphFrameRef.current(progressRef.current, false);
  }, [eraIndex, prevEraIndex, hasBoundaryMorph]);

  useLayoutEffect(() => {
    applyMorphFrameRef.current(progressRef.current, morphingActiveRef.current);
  }, [showCallouts, activeTargetPoint, zoomFactor]);

  useEffect(() => {
    if (!hasBoundaryMorph || morphTriggerId === 0) return;

    const prefersReducedMotion =
      typeof window !== 'undefined' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    if (prefersReducedMotion) {
      morphLoopStateRef.current.running = false;
      morphingActiveRef.current = false;
      progressRef.current = 1;
      applyMorphFrameRef.current(1, false);
      callbacksRef.current.onMorphMilestone?.();
      callbacksRef.current.onMorphComplete?.();
      return;
    }

    morphLoopStateRef.current = {
      elapsedMs: 0,
      lastNow: performance.now(),
      milestoneSent: false,
      running: true,
    };
    morphingActiveRef.current = true;

    return () => {
      morphLoopStateRef.current.running = false;
      morphingActiveRef.current = false;
    };
  }, [morphTriggerId, hasBoundaryMorph]);

  useEffect(() => {
    const state = morphLoopStateRef.current;
    if (!state.running || paused) {
      if (rafRef.current) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = 0;
      }
      return;
    }

    let cancelled = false;
    state.lastNow = performance.now();

    const step = (now: number) => {
      if (cancelled || !state.running) return;
      state.elapsedMs += Math.max(0, now - state.lastNow);
      state.lastNow = now;

      const raw = Math.min(1, state.elapsedMs / MORPH_DURATION_MS);
      const eased = easeCinematicRiver(raw);

      applyMorphFrameRef.current(eased, raw < 1);

      if (!state.milestoneSent && eased >= LOCKED_PRESET.timings.milestoneRatio) {
        state.milestoneSent = true;
        callbacksRef.current.onMorphMilestone?.();
      }

      if (raw < 1) {
        rafRef.current = requestAnimationFrame(step);
      } else {
        rafRef.current = 0;
        state.running = false;
        morphingActiveRef.current = false;
        applyMorphFrameRef.current(1, false);
        callbacksRef.current.onMorphComplete?.();
      }
    };

    rafRef.current = requestAnimationFrame(step);

    return () => {
      cancelled = true;
      if (rafRef.current) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = 0;
      }
    };
  }, [morphTriggerId, hasBoundaryMorph, paused]);

  const clipId = `storyLandClip-${story.id}`;

  return (
    <div
      ref={containerRef}
      className="pointer-events-none relative h-full w-full overflow-hidden select-none"
      style={{ contain: 'layout style paint' }}
    >
      <div
        className="absolute top-0 left-0 h-[720px] w-[1000px] origin-top-left will-change-transform"
        style={{
          transform: `translate3d(${transform.tx}px, ${transform.ty}px, 0) scale(${transform.scale})`,
          transition: `transform ${(LOCKED_PRESET.timings.cameraPanDurationMs / 1000).toFixed(2)}s ${LOCKED_PRESET.easings.cameraCss}`,
        }}
      >
        <svg
          className="block h-[720px] w-[1000px] overflow-visible"
          viewBox={LOCKED_PRESET.canvas.viewBox}
          width={LOCKED_PRESET.canvas.width}
          height={LOCKED_PRESET.canvas.height}
          role="img"
          aria-label={story.mapAriaLabel}
        >
          <defs>
            <radialGradient id="softCloudGrad" cx="50%" cy="50%" r="50%">
              <stop offset="0%" stopColor="rgba(224,242,254,0.08)" />
              <stop offset="65%" stopColor="rgba(224,242,254,0.03)" />
              <stop offset="100%" stopColor="rgba(224,242,254,0)" />
            </radialGradient>
            <linearGradient id="goldGlowGrad" x1="0%" y1="0%" x2="100%" y2="100%">
              <stop offset="0%" stopColor="#ffd23f" stopOpacity="0.95" />
              <stop offset="50%" stopColor="#ffffff" stopOpacity="0.95" />
              <stop offset="100%" stopColor="#34d399" stopOpacity="0.95" />
            </linearGradient>
            <linearGradient id="landSunSheenGrad" x1="15%" y1="0%" x2="85%" y2="100%">
              <stop offset="0%" stopColor="rgba(255, 248, 220, 0.09)" />
              <stop offset="48%" stopColor="rgba(255, 255, 255, 0)" />
              <stop offset="100%" stopColor="rgba(4, 17, 24, 0.08)" />
            </linearGradient>
            <clipPath id={clipId} clipPathUnits="userSpaceOnUse">
              {staticClipPaths.map((item) => (
                <path key={`clip-${item.id}`} d={item.d} />
              ))}
            </clipPath>
            {sortedDistricts.map((dist) => {
              const spec = districtMorphSpecs.get(dist.id);
              if (!spec?.isSplittingHere) return null;
              return (
                <clipPath
                  key={`reveal-clip-${dist.id}`}
                  id={`reveal-clip-${dist.id}`}
                  clipPathUnits="userSpaceOnUse"
                >
                  <circle
                    ref={(el) => {
                      revealCircleRefs.current[dist.id] = el;
                    }}
                    cx={spec.origin[0]}
                    cy={spec.origin[1]}
                    r={0}
                  />
                </clipPath>
              );
            })}
          </defs>

          <StaticRegenciesAndSea story={story} />
          <StaticCoastalHalo paths={staticClipPaths} />

          {/* Morphed District Paths with 2.5D Geographic Elevation Relief (North -> South) */}
          <g>
            {sortedDistricts.map((dist) => {
              const spec = districtMorphSpecs.get(dist.id)!;
              const { prevState, isSplittingHere, startElev, staticPathD } = spec;
              const initLift = 1.4 + startElev * 6.2;
              const initShadowDx = 1.6 + startElev * 4.2;
              const initShadowDy = 2.6 + startElev * 6.0;

              return (
                <g key={dist.id}>
                  <path
                    ref={(el) => {
                      shadowRefs.current[dist.id] = el;
                    }}
                    d={staticPathD}
                    fill={`rgba(2, 9, 16, ${(0.26 + startElev * 0.34).toFixed(2)})`}
                    transform={`translate(${initShadowDx.toFixed(1)}, ${initShadowDy.toFixed(1)})`}
                  />
                  <path
                    ref={(el) => {
                      cliffRefs.current[dist.id] = el;
                    }}
                    d={staticPathD}
                    fill={darkenColor(prevState.fill, 0.41)}
                    fillOpacity={0.94}
                    transform={`translate(0, ${Math.max(0.5, 1.8 - initLift * 0.2).toFixed(1)})`}
                  />
                  <path
                    ref={(el) => {
                      basePathRefs.current[dist.id] = el;
                    }}
                    d={staticPathD}
                    fill={prevState.fill}
                    fillOpacity={0.92}
                    stroke={
                      prevState.isSplit
                        ? 'rgba(255,255,255,0.92)'
                        : prevState.isAutonomous
                          ? prevState.fill
                          : 'rgba(148,197,219,0.55)'
                    }
                    strokeWidth={1.5}
                    strokeLinejoin="round"
                    transform={`translate(0, ${(-initLift).toFixed(1)})`}
                  />
                  {isSplittingHere && (
                    <path
                      ref={(el) => {
                        revealPathRefs.current[dist.id] = el;
                      }}
                      d={staticPathD}
                      fill={spec.nextState.fill}
                      fillOpacity={spec.nextState.isTransferred ? 0.88 : 0.94}
                      stroke={
                        spec.nextState.isTransferred
                          ? 'rgba(255, 90, 95, 0.54)'
                          : 'rgba(255,255,255,0.92)'
                      }
                      strokeWidth={spec.nextState.isTransferred ? 1.4 : 1.5}
                      strokeDasharray={spec.nextState.isTransferred ? '5 3' : undefined}
                      strokeLinejoin="round"
                      clipPath={`url(#reveal-clip-${dist.id})`}
                      transform={`translate(0, ${(-initLift).toFixed(1)})`}
                      style={{ opacity: 0 }}
                    />
                  )}
                </g>
              );
            })}
          </g>

          {/* Animated Golden Shimmer Borders on Highlighted Districts */}
          <g className="pointer-events-none">
            {sortedDistricts.map((dist) => {
              const spec = districtMorphSpecs.get(dist.id)!;
              return (
                <path
                  key={`shimmer-${dist.id}`}
                  ref={(el) => {
                    shimmerRefs.current[dist.id] = el;
                  }}
                  d={spec.staticPathD}
                  fill="none"
                  stroke="url(#goldGlowGrad)"
                  strokeWidth={2.5}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeDasharray="24 96"
                  className="animate-gold-shimmer"
                  opacity={0}
                />
              );
            })}
          </g>

          <StaticTopographicContours story={story} clipId={clipId} />

          {/* Growing Cubic Bezier River-Like Split Seam Overlay */}
          <g className="pointer-events-none" transform="translate(0, -3.5)">
            {era.splitSeams.map((seam, idx) => (
              <g key={`${era.id}-seam-${idx}`}>
                <path
                  ref={(el) => {
                    seamGlowRefs.current[idx] = el;
                  }}
                  d=""
                  fill="none"
                  stroke={seam.color}
                  strokeWidth={7}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeOpacity={0.44}
                />
                <path
                  ref={(el) => {
                    seamCoreRefs.current[idx] = el;
                  }}
                  d=""
                  fill="none"
                  stroke="#ffffff"
                  strokeWidth={2.6}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
                <circle
                  ref={(el) => {
                    seamTipRefs.current[idx] = el;
                  }}
                  cx={seam.points[0][0]}
                  cy={seam.points[0][1]}
                  r={4.2}
                  fill="#ffffff"
                  stroke={seam.color}
                  strokeWidth={2}
                  opacity={0}
                />
              </g>
            ))}
          </g>

          <StaticRiversAndClouds story={story} />

          {/* Zoom-Adaptive District Labels aligned to 2.5D elevation lift */}
          <g className="pointer-events-none">
            {sortedDistricts.map((dist) => {
              const baseScale = dist.labelScale ?? 0.9;
              const adaptiveFontSize = 9.8 * (baseScale + (1.02 - baseScale) * zoomFactor);

              return (
                <text
                  key={`label-${dist.id}`}
                  ref={(el) => {
                    labelRefs.current[dist.id] = el;
                  }}
                  x={dist.labelPos[0]}
                  y={dist.labelPos[1]}
                  textAnchor="middle"
                  dominantBaseline="central"
                  fontSize={adaptiveFontSize}
                  fontWeight={800}
                  fill="#061822"
                  stroke="rgba(255, 255, 255, 0.94)"
                  strokeWidth={2.5}
                  strokeLinejoin="round"
                  opacity={0}
                    style={{
                      paintOrder: 'stroke fill',
                      transition: 'font-size 0.85s cubic-bezier(0.16, 1, 0.3, 1)',
                    }}
                  >
                    {dist.name}
                  </text>
                );
              })}
            </g>

            {/* Glowing Spotlight Target Ring where Joni is pointing */}
            {activeTargetPoint && (
              <g
                className="pointer-events-none"
                style={{
                  transform: `translate(${activeTargetPoint[0]}px, ${(activeTargetPoint[1] - 4).toFixed(1)}px)`,
                  transition: `transform 0.95s ${LOCKED_PRESET.easings.cameraCss}`,
                }}
              >
              <circle r={28} fill="rgba(255, 210, 63, 0.16)" />
              <circle
                r={22}
                fill="none"
                stroke="#ffd23f"
                strokeWidth={2.2}
                className="animate-target-ring"
              />
              <circle
                r={13}
                fill="none"
                stroke="#ffffff"
                strokeWidth={1.6}
                strokeDasharray="4 3"
                opacity={0.85}
              />
              <circle r={3.6} fill="#ffd23f" stroke="#071e29" strokeWidth={1.3} />
            </g>
          )}
        </svg>

        {/* Callout speech bubbles inside map coordinate space */}
        {showCallouts && (
          <div className="pointer-events-none absolute top-0 left-0 h-[720px] w-[1000px] overflow-visible">
            {era.callouts.map((c) => {
              const bg =
                c.tone === 'coral'
                  ? 'bg-[#ff5a5f] text-white'
                  : c.tone === 'emerald'
                    ? 'bg-[#34d399] text-[#041017]'
                    : 'bg-[#ffd23f] text-[#071e29]';

              return (
                <div
                  key={`${era.id}-${c.id}`}
                  className="animate-callout-pop absolute z-20"
                  style={{ left: `${c.x}px`, top: `${c.y}px` }}
                >
                  <div
                    className={`relative whitespace-nowrap rounded-xl border-2 border-[#071e29] px-3 py-1.5 text-[11.5px] font-extrabold shadow-[0_4px_0_#071e29,0_10px_22px_rgba(0,0,0,0.45)] ${bg}`}
                  >
                    {c.text}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
});
