import { mkdir, mkdtemp, readFile, writeFile, copyFile, access } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createHash } from 'node:crypto';

const [artifactParent, debugTemplate, releaseTemplate] = process.argv.slice(2);
if (!artifactParent || !debugTemplate || !releaseTemplate) {
  throw new Error('Usage: node prepare.mjs <artifact-parent> <debug-template.zip> <release-template.zip>');
}

const source = path.dirname(fileURLToPath(import.meta.url));
const parent = path.resolve(artifactParent);
await mkdir(parent, { recursive: true });
const output = await mkdtemp(path.join(parent, 'dummy-driver-'));
const templatePaths = { debug: path.resolve(debugTemplate), release: path.resolve(releaseTemplate) };
const manifest = { source, output, templates: {}, cases: [] };
for (const [variant, file] of Object.entries(templatePaths)) {
  const bytes = await readFile(file);
  manifest.templates[variant] = { path: file, sha256: createHash('sha256').update(bytes).digest('hex') };
}

const originalProject = await readFile(path.join(source, 'project.godot'), 'utf8');
if (!originalProject.includes('driver/mix_rate=0\n') || !originalProject.includes('driver/mix_rate.web=0\n')) {
  throw new Error('Canonical fixture no longer supplies the automatic zero input');
}

for (const [name, rate] of [['automatic', 0], ['explicit', 48000]]) {
  const project = path.join(output, name);
  await mkdir(project);
  for (const file of ['main.gd', 'main.tscn', 'tone.ogg']) await copyFile(path.join(source, file), path.join(project, file));
  try {
    await access(path.join(source, 'main.gd.uid'));
    await copyFile(path.join(source, 'main.gd.uid'), path.join(project, 'main.gd.uid'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const configuration = originalProject
    .replace('driver/mix_rate=0\n', `driver/mix_rate=${rate}\n`)
    .replace('driver/mix_rate.web=0\n', `driver/mix_rate.web=${rate}\n`);
  await writeFile(path.join(project, 'project.godot'), configuration);
  const presets = [];
  for (const [index, variant] of ['debug', 'release'].entries()) {
    presets.push(`[preset.${index}]
name="Web ${variant}"
platform="Web"
export_filter="all_resources"
include_filter=""
exclude_filter=""
export_path=""

[preset.${index}.options]
custom_template/debug=${JSON.stringify(templatePaths.debug)}
custom_template/release=${JSON.stringify(templatePaths.release)}
variant/extensions_support=true
variant/thread_support=true
html/canvas_resize_policy=0
`);
  }
  await writeFile(path.join(project, 'export_presets.cfg'), presets.join('\n'));
  manifest.cases.push({ name, configuredMixRate: rate, expectedMixRate: rate || 44100, project });
}
await writeFile(path.join(output, 'manifest.json'), JSON.stringify(manifest, null, 2));
console.log(JSON.stringify(manifest, null, 2));
