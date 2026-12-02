import { execFile } from 'node:child_process';
import { access, cp, mkdir, mkdtemp, readFile, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { compileWebsiteProject, validateWebsiteProject } from '../site-builder/project-compiler.mjs';
import { getArtDirectionOptions } from '../visual-engine/art-directions.mjs';
import { createVisualBrief } from '../visual-engine/director.mjs';
import { planPages } from '../visual-engine/layout-planner.mjs';

const require = createRequire(import.meta.url);
const astroEntry = join(dirname(require.resolve('astro/package.json')), 'bin', 'astro.mjs');
const modules = join(import.meta.dirname, '..', 'node_modules');
const run = promisify(execFile);

const palettes = {
  luxury: ['#f3eee5', '#242923', '#285649', '#8c482a', '#555b51', 'Georgia'],
  saas: ['#f5f8ff', '#12203c', '#234fd4', '#213eb0', '#495a76', 'Arial'],
  commerce: ['#faf4e9', '#30211b', '#793722', '#983d25', '#60534a', 'Georgia'],
  creative: ['#171816', '#efefe5', '#d9ef50', '#cedf72', '#c2c5b5', 'Arial'],
};

function defaultDesign(name, brief, siteType) {
  const direction = getArtDirectionOptions(siteType)[0];
  const [canvas, ink, brand, accent, muted, display] = palettes[siteType];
  return {
    version: '1.0.0',
    identity: {
      name, industry: siteType, audience: brief.audience.slice(0, 300),
      artDirection: `${direction.label}. ${direction.layout}`, references: brief.references,
    },
    tokens: {
      colors: { canvas, ink, brand, accent, muted },
      spacing: { xs: '0.25rem', sm: '0.5rem', md: '1rem', lg: '2rem' },
      radii: { sm: '0.25rem', md: '0.75rem', lg: '1.5rem' },
      shadows: { soft: '0px 8px 24px rgba(0,0,0,.08)', raised: '0px 20px 60px rgba(0,0,0,.12)' },
      borders: { subtle: '1px solid #d9d5ce', strong: `2px solid ${ink}` },
    },
    type: { display, heading: 'Arial', body: 'Arial', label: 'Arial', scale: ['0.75rem', '0.875rem', '1rem', '1.25rem', '1.75rem'] },
    layout: { maxWidth: '84rem', grid: siteType === 'luxury' ? 'editorial' : siteType === 'creative' ? 'portfolio' : siteType, breakpoints: { mobile: 390, tablet: 768, desktop: 1200 }, pageRhythm: direction.layout },
    components: ['hero-editorial', 'feature-grid', 'project-grid', 'cta-panel'],
    motion: { principle: 'Keep motion subtle and honor reduced motion preferences.', reducedMotion: true },
  };
}

function defaultPages(name, brief, siteType) {
  const purpose = brief.business.slice(0, 300);
  const [home] = planPages({ siteName: name, siteType, pages: [{ name: 'Home', purpose }] });
  const [hero] = home.sections;
  const goals = brief.goals.length ? [{
    component: { luxury: 'intro-statement', saas: 'feature-grid', commerce: 'feature-grid', creative: 'bento-grid' }[siteType],
    content: { anchor: 'overview', heading: 'Project focus', items: brief.goals.map((title) => ({ title })) },
  }] : [];
  return [{ ...home, title: name, sections: [{ ...hero, content: {
    heading: name, body: brief.business, ...(goals.length ? { ctaLabel: 'Explore', ctaHref: '#overview' } : {}),
  } }, ...goals] }];
}

async function builtSite(path) {
  try {
    await access(join(path, 'dist', 'index.html'));
    return true;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return false;
  }
}

export function projectStore(root) {
  const directory = (id) => join(root, `project-${id}`);
  async function read(id) {
    try {
      return JSON.parse(await readFile(join(directory(id), 'project.json'), 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') throw new Error(`Project ${id} does not exist.`);
      throw error;
    }
  }
  function prepare({ projectId, name, siteType, designSystem, pages, createdAt, ...input }) {
    const { outputContract, ...brief } = createVisualBrief(input);
    return validateWebsiteProject({
      version: '1.0.0', id: projectId, name, siteType, brief, createdAt,
      designSystem: designSystem ?? defaultDesign(name, brief, siteType),
      pages: pages ?? defaultPages(name, brief, siteType),
    });
  }
  function summary(project) {
    return { projectId: project.id, name: project.name, revision: project.revision, pages: project.pages.map(({ path }) => path) };
  }
  async function save(project, { retry = false, builtProject } = {}) {
    await mkdir(root, { recursive: true });
    const path = directory(project.id);
    const temporary = await mkdtemp(join(root, 'project-draft-'));
    try {
      await writeFile(join(temporary, 'project.json'), JSON.stringify(project, null, 2) + '\n', { flag: 'wx' });
      if (builtProject) await cp(builtProject, join(temporary, 'site'), { recursive: true, errorOnExist: true, force: false });
      try {
        await rename(temporary, path);
      } catch (error) {
        if (!['ENOTEMPTY', 'EEXIST', 'EPERM'].includes(error.code)) throw error;
        const existing = await read(project.id).catch(() => null);
        if (!existing) throw error;
        if (retry && existing.sourceFingerprint === project.sourceFingerprint) return summary(project);
        throw new Error(`Project ${project.id} already exists.`);
      }
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
    return summary(project);
  }

  async function build(project, path, signal) {
    const site = join(path, 'site');
    if (!await builtSite(site)) {
      const temporary = await mkdtemp(join(path, 'build-'));
      try {
        const compiled = join(temporary, 'site');
        await compileWebsiteProject(project, compiled);
        const link = join(compiled, 'node_modules');
        await symlink(modules, link, 'junction');
        try {
          await run(process.execPath, [astroEntry, 'build'], {
            cwd: compiled, timeout: 120_000, windowsHide: true, signal,
            env: { ...process.env, ASTRO_TELEMETRY_DISABLED: '1' },
          });
        } finally {
          await unlink(link);
        }
        await rm(join(compiled, '.astro', 'vite'), { recursive: true, force: true });
        if (!await builtSite(compiled)) throw new Error('Astro did not generate a homepage.');
        try {
          await rename(compiled, site);
        } catch (error) {
          if (!await builtSite(site)) throw error;
        }
      } finally {
        await rm(temporary, { recursive: true, force: true });
      }
    }
    return join(site, 'dist');
  }

  async function generate(projectId, signal) {
    const project = await read(projectId);
    await build(project, directory(projectId), signal);
    return { projectId, revision: project.revision, sourceFingerprint: project.sourceFingerprint, pages: project.pages.map(({ path }) => path) };
  }

  async function previewPath(projectId) {
    await read(projectId);
    const site = join(directory(projectId), 'site');
    if (!await builtSite(site)) throw new Error(`Generate ${projectId} before opening its preview.`);
    return join(site, 'dist');
  }

  async function getProject(projectId) {
    return summary(await read(projectId));
  }

  async function updateProject(projectId, patch) {
    const current = await read(projectId);
    const allowed = ['name', 'brief', 'designSystem', 'pages'];
    if (patch === null || typeof patch !== 'object' || Array.isArray(patch) ||
        Object.keys(patch).some((key) => !allowed.includes(key))) {
      throw new TypeError('INVALID_PROJECT_UPDATE: only name, brief, designSystem and pages can be updated.');
    }
    const mergedBrief = patch.brief ? { ...current.brief, ...patch.brief } : current.brief;
    const next = validateWebsiteProject({
      ...current,
      name: patch.name ?? current.name,
      brief: mergedBrief,
      designSystem: patch.designSystem ?? current.designSystem,
      pages: patch.pages ?? current.pages,
      revision: current.revision + 1,
      updatedAt: new Date().toISOString(),
    });
    const path = directory(projectId);
    const temporary = join(root, `project-${projectId}.update-${Date.now()}.json`);
    await writeFile(temporary, JSON.stringify(next, null, 2) + '\\n', { flag: 'wx' });
    await rename(temporary, join(path, 'project.json'));
    await rm(join(path, 'site'), { recursive: true, force: true });
    return summary(next);
  }

  return { create: async (input) => save(prepare(input)), get: getProject, update: updateProject, prepare, save, build, generate, previewPath };
}
