import { execFile } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { compileWebsiteProject, validateWebsiteProject } from '../site-builder/project-compiler.mjs';
import { getArtDirectionOptions } from '../visual-engine/art-directions.mjs';
import { createVisualBrief } from '../visual-engine/director.mjs';

const require = createRequire(import.meta.url);
const astroEntry = join(dirname(require.resolve('astro/package.json')), 'bin', 'astro.mjs');
const modules = join(import.meta.dirname, '..', 'node_modules');
const run = promisify(execFile);

const palettes = {
  luxury: ['#f5f2ec', '#1e2524', '#315a50', '#a65435', '#555e57', 'Georgia'],
  saas: ['#f5f8ff', '#14253d', '#194699', '#333fa4', '#4d5c71', 'Arial'],
  commerce: ['#faf5ed', '#2c231e', '#603f2d', '#963b20', '#5d534a', 'Georgia'],
  creative: ['#f8f4ea', '#221e2c', '#463070', '#99413c', '#514858', 'Georgia'],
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

function defaultPages(name, brief) {
  return [{
    id: 'home', path: '/', title: name, purpose: brief.business.slice(0, 300),
    sections: [{ component: 'hero-editorial', content: { heading: name, body: brief.business } }],
  }];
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
  async function create({ projectId, name, siteType, designSystem, pages, ...input }) {
    const { outputContract, ...brief } = createVisualBrief(input);
    const project = validateWebsiteProject({
      version: '1.0.0', id: projectId, name, brief,
      designSystem: designSystem ?? defaultDesign(name, brief, siteType),
      pages: pages ?? defaultPages(name, brief),
    });
    await mkdir(root, { recursive: true });
    const path = directory(projectId);
    try {
      await mkdir(path);
    } catch (error) {
      if (error.code === 'EEXIST') throw new Error(`Project ${projectId} already exists.`);
      throw error;
    }
    try {
      await writeFile(join(path, 'project.json'), JSON.stringify(project, null, 2) + '\n', { flag: 'wx' });
    } catch (error) {
      await rm(path, { recursive: true, force: true });
      throw error;
    }
    return { projectId, name: project.name, revision: project.revision, pages: project.pages.map(({ path }) => path) };
  }

  async function generate(projectId, signal) {
    const project = await read(projectId);
    const path = directory(projectId);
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
    return { projectId, revision: project.revision, sourceFingerprint: project.sourceFingerprint, pages: project.pages.map(({ path }) => path) };
  }

  async function previewPath(projectId) {
    await read(projectId);
    const site = join(directory(projectId), 'site');
    if (!await builtSite(site)) throw new Error(`Generate ${projectId} before opening its preview.`);
    return join(site, 'dist');
  }

  return { create, generate, previewPath };
}
