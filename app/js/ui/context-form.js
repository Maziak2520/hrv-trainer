// The short form that turns a reading into an interpretable reading.
//
// Every field is optional and nothing is pre-filled. A guessed number here is worse than a blank
// one: the whole point of the covariates is that a morning value cannot be read without them, and
// an invented "7 hours" would quietly become part of the record.

import { el } from './dom.js';

const FIELDS = {
  posture: {
    label: 'Posture',
    hint: 'Same one every morning, or the trend is not a trend.',
    kind: 'select',
    options: ['', 'seated', 'supine', 'reclined']
  },
  wake_to_read_min: {
    label: 'Minutes since waking',
    hint: 'Before caffeine and before the phone.',
    kind: 'number', min: 0, max: 600, step: 1
  },
  sleep_hours: {
    label: 'Sleep last night (hours)',
    kind: 'number', min: 0, max: 16, step: 0.25
  },
  alcohol_units_prev_evening: {
    label: 'Alcohol yesterday evening (units)',
    hint: 'The fastest reversible suppressor of overnight HRV there is.',
    kind: 'number', min: 0, max: 30, step: 0.5
  },
  training_load: {
    label: 'Training yesterday',
    kind: 'select',
    options: ['', 'none', 'light', 'moderate', 'hard']
  },
  illness: {
    label: 'Illness or symptoms',
    kind: 'select',
    options: ['', 'none', 'mild', 'unwell']
  },
  medication: {
    label: 'Medication',
    hint: 'Record any change — a beta-blocker or a switch in anticoagulation puts a step in every number below it.',
    kind: 'text',
    wide: true
  },
  annotation: {
    label: 'Annotation',
    hint: 'Anything that makes this reading not comparable to the others.',
    kind: 'text',
    wide: true
  },
  notes: {
    label: 'Notes',
    kind: 'textarea',
    wide: true
  }
};

/**
 * @param {string[]} fieldNames from protocol.contextFields
 * @returns {{node: HTMLElement, values: () => Object}}
 */
export function contextForm(fieldNames) {
  const names = fieldNames.slice();
  // A dose change belongs next to the medication field or it never gets written down.
  if (names.includes('medication') && !names.includes('annotation')) {
    names.splice(names.indexOf('medication') + 1, 0, 'annotation');
  }

  const inputs = new Map();
  const grid = el('div', { class: 'form-grid' });

  for (const name of names) {
    const spec = FIELDS[name];
    if (!spec) continue;
    let input;
    if (spec.kind === 'select') {
      input = el('select', { name }, spec.options.map((o) => el('option', { value: o, text: o === '' ? '—' : o })));
    } else if (spec.kind === 'textarea') {
      input = el('textarea', { name, rows: 3 });
    } else if (spec.kind === 'number') {
      input = el('input', { type: 'number', name, min: spec.min, max: spec.max, step: spec.step, inputMode: 'decimal' });
    } else {
      input = el('input', { type: 'text', name });
    }
    inputs.set(name, input);
    grid.appendChild(el('label', { class: `field${spec.wide ? ' field-wide' : ''}` },
      el('span', { text: spec.label }),
      input,
      spec.hint ? el('span', { class: 'hint', text: spec.hint }) : null
    ));
  }

  return {
    node: grid,
    values() {
      const out = {};
      for (const [name, input] of inputs) {
        const raw = String(input.value ?? '').trim();
        if (!raw) continue;
        if (FIELDS[name].kind === 'number') {
          const n = Number(raw);
          if (Number.isFinite(n)) out[name] = n;
        } else {
          out[name] = raw;
        }
      }
      return out;
    }
  };
}
