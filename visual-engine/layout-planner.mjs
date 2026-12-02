const COMPONENTS = new Set([
  'hero-split', 'hero-fullscreen', 'hero-editorial', 'logo-wall', 'intro-statement',
  'feature-grid', 'feature-alternating', 'bento-grid', 'image-gallery', 'project-grid',
  'product-showcase', 'process-steps', 'testimonial', 'metrics-band', 'pricing-table',
  'faq-list', 'cta-panel', 'contact-form', 'article-list', 'footer-minimal', 'footer-columns',
]);
const fail = (message) => { throw new TypeError('INVALID_PAGE_PLAN: ' + message); };
const slug = (value) => String(value).toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48);

const recipes = {
  luxury: {
    home: ['hero-fullscreen', 'intro-statement', 'project-grid', 'feature-alternating', 'testimonial', 'cta-panel'],
    about: ['hero-editorial', 'intro-statement', 'feature-alternating', 'metrics-band', 'cta-panel'],
    work: ['hero-editorial', 'project-grid', 'image-gallery', 'cta-panel'],
    contact: ['hero-split', 'contact-form', 'footer-minimal'],
  },
  saas: {
    home: ['hero-split', 'logo-wall', 'feature-grid', 'feature-alternating', 'metrics-band', 'testimonial', 'faq-list', 'cta-panel'],
    features: ['hero-editorial', 'feature-grid', 'feature-alternating', 'faq-list', 'cta-panel'],
    pricing: ['hero-editorial', 'pricing-table', 'faq-list', 'cta-panel'],
    contact: ['hero-split', 'contact-form', 'footer-columns'],
  },
  commerce: {
    home: ['hero-fullscreen', 'logo-wall', 'product-showcase', 'feature-alternating', 'testimonial', 'cta-panel'],
    collection: ['hero-editorial', 'product-showcase', 'feature-grid'],
    about: ['hero-editorial', 'intro-statement', 'image-gallery', 'cta-panel'],
    contact: ['hero-split', 'contact-form', 'footer-minimal'],
  },
  creative: {
    home: ['hero-editorial', 'intro-statement', 'project-grid', 'image-gallery', 'testimonial', 'cta-panel'],
    work: ['hero-fullscreen', 'project-grid', 'image-gallery'],
    about: ['hero-split', 'intro-statement', 'process-steps', 'testimonial'],
    contact: ['hero-editorial', 'contact-form', 'footer-minimal'],
  },
};

function section(component, index, pageId) {
  return {
    component,
    variant: index === 0 ? 'lead' : index === 1 ? 'spacious' : 'standard',
    content: { source: 'project-brief', pageId, order: index },
  };
}

export function planPages({ siteName, siteType = 'creative', pages = [] }) {
  if (typeof siteName !== 'string' || !siteName.trim() || siteName.length > 100) fail('siteName');
  const recipe = recipes[siteType];
  if (!recipe) fail('siteType');
  const requested = pages.length ? pages : [
    { name: 'Home', purpose: 'Introduce the brand and guide visitors to the primary action.' },
    { name: 'About', purpose: 'Explain the brand story, people and point of view.' },
    { name: 'Work', purpose: 'Showcase selected work, products or capabilities.' },
    { name: 'Contact', purpose: 'Make the next step clear and easy.' },
  ];
  if (!Array.isArray(requested) || requested.length > 40 || !requested.length) fail('pages');
  const usedPaths = new Set();
  const result = requested.map((page, index) => {
    if (!page || typeof page.name !== 'string' || !page.name.trim() || typeof page.purpose !== 'string') fail('page');
    const id = slug(page.name) || 'page-' + (index + 1);
    const path = index === 0 && id === 'home' ? '/' : '/' + id + '/';
    if (usedPaths.has(path)) fail('duplicate path');
    usedPaths.add(path);
    const key = id === 'home' ? 'home' : id;
    const components = recipe[key] ?? ['hero-editorial', 'intro-statement', 'feature-grid', 'cta-panel'];
    if (components.some((name) => !COMPONENTS.has(name))) fail('unknown component');
    return {
      id,
      path,
      title: page.name.trim(),
      purpose: page.purpose.trim().slice(0, 300),
      sections: components.map((name, order) => section(name, order, id)),
    };
  });
  return result;
}

export const supportedPageComponents = Object.freeze([...COMPONENTS].sort());
export const supportedSiteTypes = Object.freeze(Object.keys(recipes));
