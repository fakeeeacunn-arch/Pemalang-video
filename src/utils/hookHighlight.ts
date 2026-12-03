export type SubtitleWordEmphasis = 'normal' | 'hook-gold' | 'hook-alert';

const ALERT_WORDS = new Set([
  'hah',
  'hilang',
  'menghilang',
  'dilebur',
  'kok',
  'bisa',
  'diserahkan',
]);

const GOLD_WORDS = new Set([
  'batang',
  'peta',
  '30',
  'tahun',
  '1936',
  '1966',
  '1988',
  '2004',
  '15',
  'dimekarkan',
  'diresmikan',
  'pekalongan',
  'kota',
  'like',
  'follow',
  'komen',
  'daerahmu',
]);

export function getSubtitleWordEmphasis(
  rawWord: string,
  eraIndex: number,
  sentenceIndex: number,
): SubtitleWordEmphasis {
  const clean = rawWord
    .toLowerCase()
    .replace(/^[^a-z0-9]+|[^a-z0-9]+$/gi, '');

  if (!clean) return 'normal';

  // Handle hyphenated/em-dash tokens like "tahun—kok" or "sejarahnya!"
  const parts = clean.split(/[—–-]+/);
  for (const part of parts) {
    if (ALERT_WORDS.has(part)) return 'hook-alert';
  }
  for (const part of parts) {
    if (GOLD_WORDS.has(part)) return 'hook-gold';
  }

  // Emphasize opening greeting & mystery hook words in Era 1 Sentences 1–2
  if (eraIndex === 0 && sentenceIndex <= 1) {
    if (clean === 'tahukah' || clean === 'warga') {
      return 'hook-gold';
    }
  }

  return 'normal';
}
