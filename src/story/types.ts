export type Point = [number, number];

export type ChimeType = 'start' | 'split' | 'transfer' | 'finale';

export interface StoryDistrict {
  id: string;
  name: string;
  color: string;
  labelPos: Point;
  /** Optional label coordinate before a child district splits off (glides smoothly to labelPos on split) */
  labelPosBeforeSplit?: { childId: string; pos: Point };
  /** Relative text scale based on district polygon size (auto-expands on zoom) */
  labelScale?: number;
  pts: Point[];
  parentId?: string;
  /** Era index when this child district splits from its parent */
  splitEra?: number;
  /** Era index when this district becomes autonomous from an external/merged administration (default 0) */
  autonomyEra?: number;
  /** Era index when this district leaves the featured regency */
  exTerritoryEra?: number;
  zone: string;
  formedLabel: string;
  legalBasis: string;
  summary: string;
}

export interface MapCallout {
  id: string;
  text: string;
  x: number;
  y: number;
  tone?: 'gold' | 'coral' | 'emerald';
}

export interface SentenceFocus {
  /** Point in 1000x720 map coordinates to point and highlight during this sentence */
  point: Point;
  /** Optional mid-sentence second target when a sentence discusses multiple districts */
  midPoint?: Point;
}

export interface StoryEra {
  id: string;
  year: string;
  shortTab: string;
  badge: string;
  subtitle: string;
  narration: string;
  voiceStyleOverride?: string;
  districtCount: number;
  /** Hide the 'N Kecamatan Aktif' counter (era where the count is unknown) */
  hideDistrictCount?: boolean;
  chimeType: ChimeType;
  /** Center point in 1000x720 SVG coordinates to focus camera on */
  focus: { cx: number; cy: number; zoom: number };
  /** Target district points per spoken sentence so Joni floats and points accurately */
  sentenceTargets: SentenceFocus[];
  highlightIds: string[];
  /** District IDs actively undergoing morphing/color transition in this era */
  morphIds: string[];
  /** Continuous SVG polyline sequences representing new/splitting boundaries to draw progressively */
  splitSeams: { points: Point[]; color: string }[];
  callouts: MapCallout[];
  burstPts: Point[];
  burstPalette?: string[];
}

export interface StoryNeighbor {
  id: string;
  label: string;
  labelPos: Point;
  pathD: string;
  tone?: 'default' | 'highlight';
  /** Warna isi & garis batas per wilayah (bila kosong pakai palet tone). */
  fill?: string;
  stroke?: string;
}

export interface StoryContourPath {
  d: string;
  stroke: string;
  width: number;
}

export interface StoryElevationLabel {
  label: string;
  x: number;
  y: number;
}

export interface StoryRiverPath {
  d: string;
  width: number;
}

export interface StorySeaWave {
  d: string;
  stroke: string;
  width: number;
  opacity?: number;
}

export interface StoryPack {
  id: string;
  title: string;
  geoHeaderLabel: string;
  mapAriaLabel: string;
  exportFilename: string;
  seaLabel: { text: string; x: number; y: number };
  intro: {
    eyebrow: string;
    title: string;
    hookTag?: string;
    hookLine?: string;
    leadBeforeName: string;
    leadAfterName: string;
    ctaLabel: string;
  };
  vertices: Record<string, Point>;
  districts: StoryDistrict[];
  eras: StoryEra[];
  neighbors: StoryNeighbor[];
  contours: StoryContourPath[];
  elevationLabels: StoryElevationLabel[];
  rivers: StoryRiverPath[];
  seaWavesA: StorySeaWave[];
  seaWavesB: StorySeaWave[];
  cloudAnchors: { cx: number; cy: number; rx: number; ry: number; period: number; offset: number }[];
}
