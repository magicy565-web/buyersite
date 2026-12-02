import { createHash } from 'node:crypto';

const HEX = /^#[0-9a-f]{6}$/i;
const LENGTH = /^(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)(px|rem|em)$/;
const SLUG = /^[a-z][a-z0-9-]{1,48}$/;
const GRIDS = new Set(['editorial', 'bento', 'asymmetric', 'commerce', 'portfolio', 'saas']);
const SHADOW = /^(?:-?(?:\d+(?:\.\d+)?|\.\d+)(?:px|rem|em) +){3,4}(?:rgba?\([0-9.,% ]+\)|#[0-9a-f]{6,8})$/i;
const BORDER = /^(?:\d+(?:\.\d+)?|\.\d+)px +(?:solid|dashed) +#[0-9a-f]{6}$/i;
const FONT = /^[a-zA-Z0-9 ,'-]{1,100}$/;

const fail = (message) => { throw new TypeError('INVALID_DESIGN_SYSTEM: ' + message); };
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const boundedString = (value, max, label) => {
  if (typeof value !== 'string' || value.length > max || !value.trim()) fail(label);
  return value.trim();
};
const cssValue = (value, max, pattern, label) => {
  if (typeof value !== 'string' || value.length > max || /[\r\n]/.test(value) || !pattern.test(value)) fail(label);
  return value;
};
const validMap = (value, pattern, label, min, maxValueLength = 64) => {
  if (!isRecord(value) || Object.keys(value).length < min || Object.keys(value).length > 32) fail(label);
  for (const [key, entry] of Object.entries(value)) {
    if (!/^[a-z][a-zA-Z0-9-]{0,40}$/.test(key) || /[\r\n]/.test(key)) fail(label + '.' + key);
    cssValue(entry, maxValueLength, pattern, label + '.' + key);
  }
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)));
};

export function validateDesignSystem(input) {
  if (!isRecord(input) || input.version !== '1.0.0') fail('version');
  const identity = input.identity;
  if (!isRecord(identity)) fail('identity');
  const tokens = input.tokens;
  if (!isRecord(tokens)) fail('tokens');
  const typography = input.type;
  if (!isRecord(typography)) fail('type');
  const layout = input.layout;
  if (!isRecord(layout)) fail('layout');
  if (!GRIDS.has(layout.grid)) fail('layout.grid');
  if (!isRecord(layout.breakpoints)) fail('layout.breakpoints');
  const breakpoints = {};
  for (const key of ['mobile', 'tablet', 'desktop']) {
    const n = layout.breakpoints[key];
    if (!Number.isInteger(n) || n < 320 || n > 2560) fail('layout.breakpoints.' + key);
    breakpoints[key] = n;
  }
  if (!(breakpoints.mobile < breakpoints.tablet && breakpoints.tablet < breakpoints.desktop)) fail('breakpoint order');
  const scale = typography.scale;
  if (!Array.isArray(scale) || scale.length < 5 || scale.length > 9 || scale.some((x) => typeof x !== 'string' || !LENGTH.test(x))) fail('type.scale');
  if (!Array.isArray(input.components) || input.components.length < 4 || input.components.length > 32 || input.components.some((x) => typeof x !== 'string' || !SLUG.test(x))) fail('components');
  if (!isRecord(input.motion) || input.motion.reducedMotion !== true) fail('motion');
  const references = identity.references ?? [];
  if (!Array.isArray(references) || references.length > 8 || references.some((x) => typeof x !== 'string' || !/^https:\/\//.test(x))) fail('identity.references');
  const normalized = {
    version: '1.0.0',
    identity: {
      name: boundedString(identity.name, 100, 'identity.name'),
      industry: boundedString(identity.industry, 100, 'identity.industry'),
      audience: boundedString(identity.audience, 300, 'identity.audience'),
      artDirection: boundedString(identity.artDirection, 1200, 'identity.artDirection'),
      references: [...references],
    },
    tokens: {
      colors: validMap(tokens.colors, HEX, 'tokens.colors', 5),
      spacing: validMap(tokens.spacing, LENGTH, 'tokens.spacing', 4),
      radii: validMap(tokens.radii, LENGTH, 'tokens.radii', 3),
      shadows: validMap(tokens.shadows, SHADOW, 'tokens.shadows', 2, 240),
      borders: validMap(tokens.borders, BORDER, 'tokens.borders', 2, 120),
    },
    type: {
      display: cssValue(boundedString(typography.display, 100, 'type.display'), 100, FONT, 'type.display'),
      heading: cssValue(boundedString(typography.heading, 100, 'type.heading'), 100, FONT, 'type.heading'),
      body: cssValue(boundedString(typography.body, 100, 'type.body'), 100, FONT, 'type.body'),
      label: cssValue(boundedString(typography.label, 100, 'type.label'), 100, FONT, 'type.label'),
      scale: scale.map((value) => cssValue(value, 20, LENGTH, 'type.scale')),
    },
    layout: {
      maxWidth: cssValue(layout.maxWidth, 20, LENGTH, 'layout.maxWidth'),
      grid: layout.grid,
      breakpoints,
      pageRhythm: boundedString(layout.pageRhythm, 500, 'layout.pageRhythm'),
    },
    components: [...new Set(input.components)].sort(),
    motion: {
      principle: boundedString(input.motion.principle, 400, 'motion.principle'),
      reducedMotion: true,
    },
  };
  const fingerprint = createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
  return Object.freeze({ ...normalized, fingerprint });
}

export function createVisualBrief({ business, audience, goals, references = [], constraints = [] }) {
  return {
    business: boundedString(business, 500, 'business'),
    audience: boundedString(audience, 500, 'audience'),
    goals: (Array.isArray(goals) ? goals : []).map((x) => boundedString(x, 240, 'goal')).slice(0, 8),
    references: (Array.isArray(references) ? references : []).filter((x) => typeof x === 'string' && /^https:\/\//.test(x)).slice(0, 8),
    constraints: (Array.isArray(constraints) ? constraints : []).map((x) => boundedString(x, 240, 'constraint')).slice(0, 12),
    outputContract: 'Return a DesignSystem v1 JSON object. Do not return executable code, HTML, CSS, or unbounded component names.',
  };
}
