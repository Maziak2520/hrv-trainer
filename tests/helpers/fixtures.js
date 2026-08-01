// Loading the real RR records under tests/fixtures/.
//
// Provenance and licence for each file are in tests/fixtures/README.md. The format is
// deliberately the dullest thing that could work: one integer millisecond value per line
// under a single-column header, so it can be read by anything, including the Python
// reference, without a parser worth testing.

import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
export const FIXTURE_DIR = join(HERE, '..', 'fixtures');

export const REAL_RECORDS = [
  {
    file: 'physionet-rrihs-000-nightrest.csv',
    label: 'PhysioNet rr-interval-healthy-subjects 000 (53 y male, night rest)',
    // Stated by the source, not measured by us -- used only for plausibility bounds.
    expectMeanHrRange: [45, 75]
  },
  {
    file: 'physionet-rrihs-006-awake.csv',
    label: 'PhysioNet rr-interval-healthy-subjects 006 (32 y male, awake)',
    expectMeanHrRange: [65, 100]
  }
];

export function fixturePath(file) {
  return join(FIXTURE_DIR, file);
}

export function hasFixture(file) {
  return existsSync(fixturePath(file));
}

/** RR intervals in milliseconds. Non-numeric lines (the header) are skipped. */
export function loadRrCsv(file) {
  const text = readFileSync(fixturePath(file), 'utf8');
  const out = [];
  for (const line of text.split('\n')) {
    const cell = line.split(',')[0].trim();
    if (!cell || cell.startsWith('#')) continue;
    const v = Number(cell);
    if (Number.isFinite(v)) out.push(v);
  }
  return out;
}
