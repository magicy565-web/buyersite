import { cp, mkdir, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateDesignSystem } from '../visual-engine/director.mjs';
import { emitDesignTokensCss } from '../visual-engine/css-emitter.mjs';
import { validatePagePlan } from '../visual-engine/page-plan.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const STARTER = join(ROOT, 'templates/astro-starter');
const fail = (message) => { throw new TypeError('INVALID_WEBSITE_PROJECT: ' + message); };
const plain = (value) => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);

function safeContent(value, depth = 0) {
  if (depth > 4) fail('content nesting too deep');
  if (value === null || typeof value === 'boolean' || typeof value === 'number') return value;
  if (typeof value === 'string') {
    if (value.length > 2000) fail('content string too long');
    return value;
  }
  if (Array.isArray(value)) {
    if (value.length > 20) fail('content array too large');
    return value.map((entry) => safeContent(entry, depth + 1));
  }
  if (plain(value)) {
    const entries = Object.entries(value);
    if (entries.length > 32) fail('too many content fields');
    const result = {};
    for (const [key, entry] of entries) {
      if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,40}$/.test(key)) fail('invalid content key');
      result[key] = safeContent(entry, depth + 1);
    }
    return result;
  }
  fail('content must be JSON data');
}

function safeAssetUrl(value, label) {
  if (value == null) return;
  if (typeof value !== 'string' || value.length > 2048) fail(label);
  if (/^https:\/\/[a-z0-9.-]+(?::\d+)?(?:\/[^\s]*)?$/i.test(value)) return;
  if (/^\/assets\/[a-zA-Z0-9._/-]+$/.test(value) && !value.includes('..')) return;
  fail(label + ' must be HTTPS or a project /assets path');
}

function normalizePageContent(sections) {
  return sections.map((section) => {
    const content = safeContent(section.content);
    if (content.image != null) safeAssetUrl(content.image, 'image');
    if (content.ctaHref != null) {
      if (typeof content.ctaHref !== 'string') fail('ctaHref');
      if (content.ctaHref.startsWith('/')) {
        if (!/^\/(?:[a-z0-9-]+\/)*$/.test(content.ctaHref)) fail('ctaHref');
      } else {
        safeAssetUrl(content.ctaHref, 'ctaHref');
      }
    }
    if (content.items != null && !Array.isArray(content.items)) fail('items');
    for (const item of content.items ?? []) {
      if (!plain(item)) fail('item');
      if (item.image != null) safeAssetUrl(item.image, 'item.image');
    }
    return { component: section.component, variant: section.variant, content };
  });
}

export function validateWebsiteProject(input) {
  if (!plain(input) || input.version !== '1.0.0') fail('version');
  if (typeof input.id !== 'string' || !/^[a-z0-9][a-z0-9-]{2,62}$/.test(input.id)) fail('id');
  if (typeof input.name !== 'string' || !input.name.trim() || input.name.length > 100) fail('name');
  if (!plain(input.brief) || typeof input.brief.business !== 'string' || !input.brief.business.trim() ||
      typeof input.brief.audience !== 'string' || !input.brief.audience.trim() || !Array.isArray(input.brief.goals) ||
      input.brief.goals.length > 12) fail('brief');
  const designSystem = validateDesignSystem(input.designSystem);
  const pagePlan = validatePagePlan({ pages: input.pages });
  const pages = pagePlan.pages.map((page) => ({
    id: page.id, path: page.path, title: page.title, purpose: page.purpose,
    sections: normalizePageContent(page.sections),
  }));
  const createdAt = input.createdAt ?? new Date().toISOString();
  const updatedAt = input.updatedAt ?? createdAt;
  if (Number.isNaN(Date.parse(createdAt)) || Number.isNaN(Date.parse(updatedAt))) fail('timestamps');
  const normalized = {
    version: '1.0.0',
    id: input.id,
    name: input.name.trim(),
    status: 'preview',
    brief: safeContent(input.brief),
    designSystem,
    pages,
    createdAt: new Date(createdAt).toISOString(),
    updatedAt: new Date(updatedAt).toISOString(),
    revision: Number.isInteger(input.revision) && input.revision > 0 ? input.revision : 1,
  };
  const sourceFingerprint = createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
  return { ...normalized, sourceFingerprint };
}

export async function compileWebsiteProject(input, outputDir) {
  const project = validateWebsiteProject(input);
  const css = emitDesignTokensCss(project.designSystem);
  if (typeof outputDir !== 'string' || !outputDir.trim()) fail('outputDir');
  const requested = resolve(outputDir);
  if (requested === dirname(requested)) fail('unsafe outputDir');
  await mkdir(dirname(requested), { recursive: true });
  const target = join(await realpath(dirname(requested)), basename(requested));
  try {
    await mkdir(target);
  } catch (error) {
    if (error.code === 'EEXIST') fail('output already exists');
    throw error;
  }
  try {
    for (const entry of await readdir(STARTER)) {
      await cp(join(STARTER, entry), join(target, entry), { recursive: true, errorOnExist: true, force: false });
    }
    const { fingerprint, ...designSystem } = project.designSystem;
    const dataDir = join(target, 'src/data');
    await mkdir(dataDir, { recursive: true });
    await writeFile(join(dataDir, 'site-project.json'), JSON.stringify({
      version: project.version,
      id: project.id,
      name: project.name,
      brief: project.brief,
      designSystem,
      pages: project.pages,
      revision: project.revision,
      sourceFingerprint: project.sourceFingerprint,
    }, null, 2) + '\n', { flag: 'wx' });
    await writeFile(join(target, 'src/styles/design-system.css'), css);
  } catch (error) {
    await rm(target, { recursive: true, force: true });
    throw error;
  }
  return {
    outputDir: target,
    projectId: project.id,
    revision: project.revision,
    pageCount: project.pages.length,
    sourceFingerprint: project.sourceFingerprint,
  };
}
