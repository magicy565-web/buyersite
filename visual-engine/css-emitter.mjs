import { validateDesignSystem } from './director.mjs';

const FONT = /^[a-zA-Z0-9 ,'-]{1,100}$/;
const kebab = (value) => value.replace(/[A-Z]/g, (letter) => '-' + letter.toLowerCase());

export function emitDesignTokensCss(input) {
  const design = validateDesignSystem(input);
  for (const key of ['display', 'heading', 'body', 'label']) {
    if (!FONT.test(design.type[key])) throw new TypeError('INVALID_DESIGN_SYSTEM: type.' + key);
  }
  const lines = [':root {'];
  for (const [key, value] of Object.entries(design.tokens.colors)) lines.push('  --color-' + kebab(key) + ': ' + value + ';');
  for (const [key, value] of Object.entries(design.tokens.spacing)) lines.push('  --space-' + kebab(key) + ': ' + value + ';');
  for (const [key, value] of Object.entries(design.tokens.radii)) lines.push('  --radius-' + kebab(key) + ': ' + value + ';');
  for (const [key, value] of Object.entries(design.tokens.shadows)) lines.push('  --shadow-' + kebab(key) + ': ' + value + ';');
  for (const [key, value] of Object.entries(design.tokens.borders)) lines.push('  --border-' + kebab(key) + ': ' + value + ';');
  lines.push('  --font-display: ' + design.type.display + ';');
  lines.push('  --font-heading: ' + design.type.heading + ';');
  lines.push('  --font-body: ' + design.type.body + ';');
  lines.push('  --font-label: ' + design.type.label + ';');
  design.type.scale.forEach((value, index) => lines.push('  --type-' + (index + 1) + ': ' + value + ';'));
  lines.push('  --site-max-width: ' + design.layout.maxWidth + ';');
  lines.push('}', '@media (prefers-reduced-motion: reduce) { *, *::before, *::after { animation-duration: .01ms !important; transition-duration: .01ms !important; scroll-behavior: auto !important; } }');
  return lines.join('\n') + '\n';
}
