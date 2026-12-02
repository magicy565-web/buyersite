const directions = {
  luxury: [
    { id: 'quiet-luxury', label: 'Quiet Luxury', mood: 'Understated, tactile and architectural', palette: 'Warm stone, deep ink, muted olive and brushed brass', typography: 'Expressive serif display with a restrained neo-grotesk body', imagery: 'Large natural-light photography, material close-ups and calm negative space', layout: 'Editorial asymmetry with generous margins and full-bleed image moments' },
    { id: 'modernist-gallery', label: 'Modernist Gallery', mood: 'Precise, cultural and gallery-like', palette: 'Chalk, graphite, cobalt accent and soft grey', typography: 'Geometric sans display paired with a neutral text face', imagery: 'Architectural crops, high contrast and deliberate visual sequencing', layout: 'Modular grid, strong alignment and occasional oversized typography' },
    { id: 'organic-retreat', label: 'Organic Retreat', mood: 'Warm, human and quietly premium', palette: 'Limestone, clay, forest green and off-white', typography: 'Soft editorial serif with humanist sans labels', imagery: 'Organic forms, landscapes, natural textures and intimate details', layout: 'Layered image/text compositions and slow editorial rhythm' }
  ],
  saas: [
    { id: 'product-clarity', label: 'Product Clarity', mood: 'Confident, useful and direct', palette: 'Cool white, midnight, electric blue and slate', typography: 'Contemporary grotesk with a clear numeric scale', imagery: 'Real product UI, crisp diagrams and focused screenshots', layout: 'Structured split hero, feature sequences and clear conversion paths' },
    { id: 'technical-editorial', label: 'Technical Editorial', mood: 'Intelligent, precise and publication-led', palette: 'Paper, charcoal, signal orange and muted blue', typography: 'Editorial serif headlines with technical mono annotations', imagery: 'Product details, annotated diagrams and editorial photography', layout: 'Asymmetric columns, data-led sections and strong reading hierarchy' },
    { id: 'warm-human', label: 'Warm Human', mood: 'Approachable, collaborative and optimistic', palette: 'Warm neutral, deep plum, coral and soft lilac', typography: 'Rounded grotesk with a highly readable body face', imagery: 'Human-centered product scenes and candid team imagery', layout: 'Open sections, softer geometry and contextual proof points' }
  ],
  commerce: [
    { id: 'campaign-store', label: 'Campaign Store', mood: 'Fashion-forward and image-led', palette: 'Seasonal neutral base with one campaign accent', typography: 'High-contrast display face with compact commerce UI', imagery: 'Campaign photography, product detail and tactile close-ups', layout: 'Full-bleed campaign hero and editorial product merchandising' },
    { id: 'catalogue-modern', label: 'Modern Catalogue', mood: 'Clear, considered and product-first', palette: 'Clean white, graphite and restrained brand color', typography: 'Neutral grotesk with strong price and product hierarchy', imagery: 'Consistent product cutouts, scale and detail photography', layout: 'Balanced catalogue grid, filters and focused product pages' },
    { id: 'artisan-story', label: 'Artisan Story', mood: 'Craft-led, personal and authentic', palette: 'Natural paper, earth, ink and warm accent', typography: 'Expressive serif with practical sans navigation', imagery: 'Process, maker portraits, materials and finished objects', layout: 'Story-first editorial flow connected to product collections' }
  ],
  creative: [
    { id: 'studio-journal', label: 'Studio Journal', mood: 'Curious, expressive and editorial', palette: 'Warm paper, black ink and one vivid spot color', typography: 'Oversized editorial display with compact mono labels', imagery: 'Project photography, process frames and visual notes', layout: 'Magazine-inspired asymmetric grid and changing image scale' },
    { id: 'bold-play', label: 'Bold Play', mood: 'Energetic, experimental and memorable', palette: 'High-contrast neutrals with a vivid primary accent', typography: 'Heavy display type with deliberately varied scale', imagery: 'Graphic compositions, expressive crops and bold project imagery', layout: 'Oversized type, unexpected alignment and modular blocks' },
    { id: 'minimal-canvas', label: 'Minimal Canvas', mood: 'Calm, focused and refined', palette: 'Soft neutral, near-black and subtle secondary tones', typography: 'Elegant sans with generous line-height and measured scale', imagery: 'Large portfolio images with minimal framing', layout: 'Sparse navigation, large margins and image-led project pages' }
  ]
};

export function getArtDirectionOptions(siteType) {
  const options = directions[siteType];
  if (!options) throw new TypeError('UNSUPPORTED_SITE_TYPE');
  return options.map((option, index) => ({ ...option, rank: index + 1 }));
}

export function selectArtDirection(siteType, id) {
  const option = getArtDirectionOptions(siteType).find((item) => item.id === id);
  if (!option) throw new TypeError('UNKNOWN_ART_DIRECTION');
  return option;
}
