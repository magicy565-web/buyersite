import { createHash } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { componentRegistry } from '../visual-engine/component-registry.mjs';

const fail = (message) => { throw new TypeError('INVALID_DESIGN_BATCH: ' + message); };
const hasText = (value) => typeof value === 'string' && Boolean(value.trim());

function visibleMode({ component, variant, content }) {
  const items = content.items ?? [];
  const hero = component.startsWith('hero-');
  if (hero && variant === 'interactive' && items.filter((item) => hasText(item.title)).length >= 2) return component + ':tabs';
  if (component === 'hero-fullscreen' && variant === 'case-study' && items.filter((item) => item.image && hasText(item.title)).length >= 2) {
    return component + ':photo-essay';
  }
  if (component === 'image-gallery' && items.filter((item) => item.image).length >= 2) return component + ':lightbox';
  if (['feature-grid', 'bento-grid', 'project-grid', 'product-showcase', 'article-list'].includes(component) &&
      new Set(items.map(({ category }) => category).filter(Boolean)).size >= 2) return component + ':filters';
  return component;
}

function visibleContent({ component, content }) {
  const items = content.items ?? [];
  if (component.startsWith('hero-')) return hasText(content.heading);
  if (component === 'testimonial') return hasText(content.quote);
  if (component === 'image-gallery') return items.some(({ image }) => Boolean(image));
  return hasText(content.heading) || hasText(content.body) || items.some(({ title }) => hasText(title));
}

function checkLinks(pages) {
  const anchorsByRoute = new Map(pages.map((page) => [
    page.path,
    new Set(['main-content', ...page.sections.map(({ content }) => content.anchor).filter(Boolean)]),
  ]));
  function check(record, source) {
    for (const key of ['href', 'ctaHref']) {
      const link = record[key];
      if (typeof link !== 'string' || (!link.startsWith('/') && !link.startsWith('#'))) continue;
      const [route, anchor] = link.split('#');
      const anchors = anchorsByRoute.get(route || source);
      if (!anchors || (anchor && !anchors.has(anchor))) fail('Link ' + link + ' from ' + source + ' has no matching page or anchor.');
    }
  }
  for (const page of pages) {
    for (const { content } of page.sections) {
      check(content, page.path);
      for (const item of content.items ?? []) {
        check(item, page.path);
        for (const link of item.links ?? []) check(link, page.path);
      }
    }
  }
}

function opening(project) {
  const home = project.pages.find(({ path }) => path === '/');
  const sections = home.sections.filter(({ component }) => componentRegistry[component].category !== 'navigation');
  if (sections.length < 2 || sections.some((section) => !visibleContent(section))) {
    fail('Give the homepage at least two visible sections with usable copy or media.');
  }
  return sections.slice(0, 3).map(visibleMode);
}

export function designBrief() {
  return {
    requirements: [
      'Write one real visitor task shared by all three directions.',
      'Provide three buildable homepage structures that differ in section order, opening composition or working interaction. Color, copy and unused variants alone do not count.',
      'Explain what each direction emphasizes and what it gives up. Include actual copy and supplied media in the page plan.',
      'Open the candidate previews at desktop and mobile widths before selecting a direction.',
    ],
    componentOptions: Object.entries(componentRegistry).map(([id, definition]) => ({ id, description: definition.description })),
    interactions: [
      'hero-fullscreen with variant case-study and at least two titled images, for a photo essay.',
      'A hero with variant interactive and at least two titled items, for keyboard-operable tabs.',
      'Image gallery items with images, for a lightbox.',
      'Grid or article items with different category values, for filters.',
    ],
  };
}

function manifestSummary(manifest) {
  return {
    projectId: manifest.projectId,
    batchId: manifest.batchId,
    visitorTask: manifest.visitorTask,
    directions: manifest.directions.map(({ directionId, title, rationale, tradeoff, opening, project }) => ({
      directionId, title, rationale, tradeoff, opening,
      pages: project.pages.map(({ path }) => path),
      sourceFingerprint: project.sourceFingerprint,
    })),
  };
}

export function designStore(root, projects) {
  const projectDir = (id) => join(root, 'designs', id);

  async function get(projectId, batchId) {
    const path = join(projectDir(projectId), batchId);
    try {
      const manifest = JSON.parse(await readFile(join(path, 'batch.json'), 'utf8'));
      return { manifest, path };
    } catch (error) {
      if (error.code === 'ENOENT') fail('Design batch does not exist.');
      throw error;
    }
  }

  async function propose({ visitorTask, directions, ...brief }) {
    const createdAt = new Date().toISOString();
    const seenIds = new Set();
    const seenLayouts = new Set();
    const proposals = directions.map(({ directionId, title, rationale, tradeoff, pages, designSystem }) => {
      if (seenIds.has(directionId)) fail('Direction identifiers must be unique.');
      seenIds.add(directionId);
      const project = projects.prepare({ ...brief, pages, designSystem, createdAt });
      checkLinks(project.pages);
      const lead = opening(project);
      const key = JSON.stringify(lead);
      if (seenLayouts.has(key)) fail('Direction ' + directionId + ' repeats an opening. Change the composition or working interaction.');
      seenLayouts.add(key);
      return { directionId, title, rationale, tradeoff, opening: lead, project };
    });
    const content = {
      projectId: brief.projectId, visitorTask,
      directions: proposals.map(({ project, ...option }) => {
        const { createdAt, updatedAt, sourceFingerprint, ...spec } = project;
        return { ...option, project: spec };
      }),
    };
    const batchId = createHash('sha256').update(JSON.stringify(content)).digest('hex');
    const parent = projectDir(brief.projectId);
    const destination = join(parent, batchId);
    await mkdir(parent, { recursive: true });
    const temporary = await mkdtemp(join(parent, 'draft-'));
    const manifest = { projectId: brief.projectId, batchId, visitorTask, directions: proposals };
    try {
      await writeFile(join(temporary, 'batch.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' });
      try {
        await rename(temporary, destination);
      } catch (error) {
        if (!['ENOTEMPTY', 'EEXIST', 'EPERM'].includes(error.code)) throw error;
        const existing = await get(brief.projectId, batchId);
        return manifestSummary(existing.manifest);
      }
      return manifestSummary(manifest);
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  }

  async function find({ projectId, batchId, directionId }) {
    const { manifest, path } = await get(projectId, batchId);
    const direction = manifest.directions.find((entry) => entry.directionId === directionId);
    if (!direction) fail('Direction does not exist in this batch.');
    return { direction, path: join(path, 'direction-' + directionId) };
  }

  async function build(input, signal) {
    const { direction, path } = await find(input);
    await mkdir(path, { recursive: true });
    const dist = await projects.build(direction.project, path, signal);
    return { dist, sourceFingerprint: direction.project.sourceFingerprint };
  }

  async function select(input) {
    const { direction, path } = await find(input);
    const builtProject = join(path, 'site');
    try {
      await access(join(builtProject, 'dist', 'index.html'));
    } catch (error) {
      if (error.code === 'ENOENT') fail('Build a preview for this direction before selecting it.');
      throw error;
    }
    const project = await projects.save(direction.project, { retry: true, builtProject });
    return { ...project, batchId: input.batchId, directionId: input.directionId, sourceFingerprint: direction.project.sourceFingerprint };
  }

  return { propose, build, select };
}
