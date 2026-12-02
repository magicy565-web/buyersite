const registry = {
  'hero-split': { component: 'HeroSplit', category: 'hero', description: 'Editorial split hero with copy and image.' },
  'hero-fullscreen': { component: 'HeroFullscreen', category: 'hero', description: 'Full-bleed image hero with overlaid copy.' },
  'hero-editorial': { component: 'HeroEditorial', category: 'hero', description: 'Large editorial headline and supporting image.' },
  'logo-wall': { component: 'LogoWall', category: 'proof', description: 'A restrained grid of customer or partner marks.' },
  'intro-statement': { component: 'IntroStatement', category: 'content', description: 'A strong positioning statement.' },
  'feature-grid': { component: 'FeatureGrid', category: 'content', description: 'A responsive grid of key features.' },
  'feature-alternating': { component: 'FeatureAlternating', category: 'content', description: 'Alternating image and text feature rows.' },
  'bento-grid': { component: 'BentoGrid', category: 'content', description: 'Asymmetric modular content grid.' },
  'image-gallery': { component: 'ImageGallery', category: 'media', description: 'A curated responsive image gallery.' },
  'project-grid': { component: 'ProjectGrid', category: 'portfolio', description: 'Portfolio or case-study grid.' },
  'product-showcase': { component: 'ProductShowcase', category: 'commerce', description: 'Product merchandising grid.' },
  'process-steps': { component: 'ProcessSteps', category: 'content', description: 'A numbered process sequence.' },
  testimonial: { component: 'Testimonial', category: 'proof', description: 'A customer quote with attribution.' },
  'metrics-band': { component: 'MetricsBand', category: 'proof', description: 'A row of supporting metrics.' },
  'pricing-table': { component: 'PricingTable', category: 'commerce', description: 'A set of pricing plans.' },
  'faq-list': { component: 'FaqList', category: 'content', description: 'Accessible expandable questions.' },
  'cta-panel': { component: 'CtaPanel', category: 'conversion', description: 'A focused next-step panel.' },
  'contact-form': { component: 'ContactPanel', category: 'conversion', description: 'A contact call-to-action panel.' },
  'article-list': { component: 'ArticleList', category: 'content', description: 'A latest articles list.' },
  'footer-minimal': { component: 'FooterMinimal', category: 'navigation', description: 'A compact footer.' },
  'footer-columns': { component: 'FooterColumns', category: 'navigation', description: 'A multi-column footer.' }
};

export const componentRegistry = Object.freeze(registry);
export const componentIds = Object.freeze(Object.keys(registry).sort());

export function getComponentDefinition(id) {
  if (typeof id !== 'string' || !Object.hasOwn(registry, id)) throw new TypeError('UNKNOWN_COMPONENT: ' + String(id));
  return registry[id];
}

export function assertComponentPlan(sections) {
  if (!Array.isArray(sections) || sections.length < 1 || sections.length > 20) throw new TypeError('INVALID_COMPONENT_PLAN');
  return sections.map((section) => {
    if (!section || typeof section !== 'object' || Array.isArray(section)) throw new TypeError('INVALID_COMPONENT_SECTION');
    const definition = getComponentDefinition(section.component);
    const variant = section.variant ?? 'standard';
    if (typeof variant !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/.test(variant)) throw new TypeError('INVALID_COMPONENT_VARIANT');
    if (!section.content || typeof section.content !== 'object' || Array.isArray(section.content)) throw new TypeError('INVALID_COMPONENT_CONTENT');
    const contentJson = JSON.stringify(section.content);
    if (contentJson.length > 12000) throw new TypeError('COMPONENT_CONTENT_TOO_LARGE');
    return { component: section.component, definition, variant, content: structuredClone(section.content) };
  });
}
