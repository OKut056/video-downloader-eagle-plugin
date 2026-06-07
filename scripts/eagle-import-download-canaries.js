#!/usr/bin/env node
'use strict';

const childProcess = require('child_process');
const fs = require('fs');
const path = require('path');

const DEFAULT_ROOT_FOLDER = '__Eagle Plugin Tests';

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) {
      args._.push(token);
      continue;
    }
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith('--')) {
      args[key] = next;
      i += 1;
    } else {
      args[key] = true;
    }
  }
  return args;
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
}

function readOptionalJson(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return readJson(filePath);
  } catch (_) {
    return null;
  }
}

function readInfoForMedia(filePath) {
  const parsed = path.parse(filePath);
  return readOptionalJson(path.join(parsed.dir, parsed.name + '.info.json'));
}

function findPluginDir(startDir) {
  let current = path.resolve(startDir);
  while (true) {
    if (fs.existsSync(path.join(current, 'manifest.json'))) return current;
    const parent = path.dirname(current);
    if (parent === current) throw new Error('Could not find manifest.json from ' + startDir);
    current = parent;
  }
}

function normalizeBool(value) {
  return value === true || value === 'true' || value === '1';
}

function safeName(value) {
  return String(value || 'canary')
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .substring(0, 180) || 'canary';
}

function buildEvalSource(options) {
  const payload = JSON.stringify(options);
  return `
(async () => {
  const options = ${payload};
  if (typeof eagle === 'undefined' || !eagle.folder || !eagle.item) {
    throw new Error('Eagle folder/item APIs are not available in this plugin window.');
  }

  const parentIdOf = (folder) => folder.parent || folder.parentId || '';
  const toView = (folder) => folder ? {
    id: folder.id,
    name: folder.name,
    parent: parentIdOf(folder) || null,
    description: folder.description || ''
  } : null;

  let folders = await eagle.folder.getAll();
  const findFolder = (name, parentId) => folders.find((folder) => (
    folder.name === name && (parentIdOf(folder) || '') === (parentId || '')
  ));

  const createChildFolder = async (parentFolder, name, description) => {
    if (typeof eagle.folder.createSubfolder === 'function') {
      return eagle.folder.createSubfolder(parentFolder.id, { name, description });
    }
    const child = await eagle.folder.create({ name, parent: parentFolder.id, description });
    if ((parentIdOf(child) || '') !== parentFolder.id && typeof child.save === 'function') {
      child.parent = parentFolder.id;
      await child.save();
      if (typeof eagle.folder.getById === 'function') return eagle.folder.getById(child.id);
    }
    return child;
  };

  const getChildFolders = async (parentFolder) => {
    if (typeof eagle.folder.getById === 'function') {
      const fullParent = await eagle.folder.getById(parentFolder.id);
      return fullParent.children || [];
    }
    return folders.filter((folder) => (parentIdOf(folder) || '') === parentFolder.id);
  };

  let root = findFolder(options.rootName, '');
  if (!root) {
    root = await eagle.folder.create({
      name: options.rootName,
      description: 'Dedicated parent for automated Eagle plugin test folders.'
    });
    folders = await eagle.folder.getAll();
  }

  let childFolders = await getChildFolders(root);
  let folder = childFolders.find((child) => child.name === options.folderName) || null;
  if (!folder) {
    const created = await createChildFolder(root, options.folderName, options.description);
    childFolders = await getChildFolders(root);
    folder = childFolders.find((child) => child.id === created.id) ||
      childFolders.find((child) => child.name === options.folderName) ||
      created;
  }

  const imported = [];
  for (const file of options.files) {
    const itemId = await eagle.item.addFromPath(file.filePath, {
      name: file.name,
      website: file.url || '',
      tags: ['video-downloader-canary', file.site].filter(Boolean),
      folders: [folder.id],
      annotation: [
        'Video Downloader kept download canary.',
        'Fixture: ' + file.id,
        'Source: ' + (file.url || ''),
        'Original file: ' + file.fileName
      ].join('\\n')
    });
    let eagleName = file.name;
    try {
      const item = await eagle.item.getById(itemId);
      if (item && item.name !== file.name) {
        item.name = file.name;
        if (typeof item.setDirty === 'function') item.setDirty();
        if (typeof item.save === 'function') await item.save();
      }
      if (item && item.name) eagleName = item.name;
    } catch (_) {}
    imported.push({
      id: file.id,
      site: file.site,
      fileName: file.fileName,
      name: file.name,
      eagleName,
      filePath: file.filePath,
      eagleItemId: itemId
    });
  }

  let itemCount = null;
  if (typeof eagle.item.count === 'function') {
    try {
      itemCount = await eagle.item.count({ folders: [folder.id] });
    } catch (error) {
      itemCount = { error: error.message };
    }
  }

  if (options.open) {
    if (typeof folder.open === 'function') await folder.open();
    else if (typeof eagle.folder.open === 'function') await eagle.folder.open(folder.id);
  }

  return {
    ok: true,
    root: toView(root),
    folder: toView(folder),
    itemCount,
    imported
  };
})()
`;
}

function run() {
  const args = parseArgs(process.argv.slice(2));
  const pluginDir = path.resolve(args['plugin-dir'] || findPluginDir(process.cwd()));
  const manifest = readJson(path.join(pluginDir, 'manifest.json'));
  const engine = require(path.join(pluginDir, 'modules', 'download-engine'));
  const reportPath = path.resolve(pluginDir, String(args.report || path.join('.test-output', 'download-canary-report.json')));
  const report = readJson(reportPath);
  const runnerPath = path.join(pluginDir, 'scripts', 'eagle-live-test.js');
  const evalPath = path.join(pluginDir, '.test-output', 'eagle-import-download-canaries.eval.js');
  const pluginName = String(args.plugin || manifest.name || path.basename(pluginDir));
  const folderName = String(args.folder || pluginName);
  const rootName = String(args.root || DEFAULT_ROOT_FOLDER);

  const files = (report.fixtures || [])
    .filter((fixture) => fixture.result && fixture.result.code === 0 && fixture.result.filePath)
    .map((fixture) => {
      const filePath = path.resolve(String(fixture.result.filePath));
      if (!fs.existsSync(filePath)) throw new Error('Downloaded file is missing: ' + filePath);
      const sidecarInfo = readInfoForMedia(filePath) || {};
      const titleSource = fixture.result.cleanTitle || fixture.result.title || path.basename(filePath, path.extname(filePath));
      const resultTitle = engine.selectBestVideoTitle(fixture.result, titleSource);
      const sidecarTitle = engine.selectBestVideoTitle(sidecarInfo, titleSource);
      const bestTitle = resultTitle
        || sidecarTitle
        || titleSource;
      return {
        id: fixture.id,
        site: fixture.site,
        url: fixture.url,
        fileName: fixture.result.fileName || path.basename(filePath),
        filePath,
        name: safeName(bestTitle)
      };
    });

  if (!files.length) throw new Error('No successful downloaded files found in ' + reportPath);

  fs.mkdirSync(path.dirname(evalPath), { recursive: true });
  fs.writeFileSync(evalPath, buildEvalSource({
    rootName,
    folderName,
    description: 'Automated test folder for ' + pluginName + '. Keep live test downloads and canaries here.',
    files,
    open: normalizeBool(args.open)
  }));

  const runnerArgs = [runnerPath, 'eval', '--file', evalPath, '--plugin', pluginName];
  if (args.timeout) runnerArgs.push('--timeout', String(args.timeout));
  const result = childProcess.spawnSync(process.execPath, runnerArgs, {
    cwd: pluginDir,
    encoding: 'utf8',
    windowsHide: true
  });

  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.error) throw result.error;
  process.exit(result.status == null ? 1 : result.status);
}

try {
  run();
} catch (error) {
  console.error('[eagle-import-download-canaries] ' + error.message);
  process.exit(1);
}
