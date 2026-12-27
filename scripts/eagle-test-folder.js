#!/usr/bin/env node
'use strict';

const childProcess = require('child_process');
const fs = require('fs');
const path = require('path');

const DEFAULT_ROOT_FOLDER = '__Eagle Plugin Tests';
const MEDIA_EXTS = new Set(['mp4', 'webm', 'mkv', 'mov', 'avi', 'flv', 'mp3', 'm4a', 'wav', 'ogg', 'aac']);

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) {
      args._.push(token);
      continue;
    }

    const eq = token.indexOf('=');
    if (eq !== -1) {
      args[token.slice(2, eq)] = token.slice(eq + 1);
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
  const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
  return JSON.parse(raw);
}

function findPluginDir(startDir) {
  let current = path.resolve(startDir);
  while (true) {
    if (fs.existsSync(path.join(current, 'manifest.json'))) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      throw new Error('Could not find manifest.json from ' + startDir);
    }
    current = parent;
  }
}

function normalizeBool(value) {
  return value === true || value === 'true' || value === '1';
}

function buildEvalSource(options) {
  const payload = JSON.stringify(options);
  return `
(async () => {
  const options = ${payload};
  if (typeof eagle === 'undefined' || !eagle.folder) {
    throw new Error('Eagle folder API is not available in this plugin window.');
  }

  const parentIdOf = (folder) => folder.parent || folder.parentId || '';
  const mediaExts = new Set(${JSON.stringify(Array.from(MEDIA_EXTS))});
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
    const child = await eagle.folder.create({
      name,
      parent: parentFolder.id,
      description
    });
    if ((parentIdOf(child) || '') !== parentFolder.id && typeof child.save === 'function') {
      child.parent = parentFolder.id;
      await child.save();
      if (typeof eagle.folder.getById === 'function') {
        return eagle.folder.getById(child.id);
      }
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

  const tagsOf = (item) => {
    if (!item || typeof item !== 'object') return [];
    if (Array.isArray(item.tags)) return item.tags;
    if (Array.isArray(item.tag)) return item.tag;
    return [];
  };

  const extOf = (item) => {
    if (!item || typeof item !== 'object') return '';
    const direct = item.ext || item.extension || item.fileExtension;
    if (direct) return String(direct).replace(/^\\./, '').toLowerCase();
    const name = item.filePath || item.name || item.fileName || '';
    const match = String(name).match(/\\.([A-Za-z0-9]+)$/);
    return match ? match[1].toLowerCase() : '';
  };

  const isCanaryItem = (item) => {
    const tags = tagsOf(item).map((tag) => String(tag).toLowerCase());
    const annotation = String((item && (item.annotation || item.description)) || '').toLowerCase();
    return tags.includes('video-downloader-canary') ||
      annotation.includes('video downloader kept download canary') ||
      annotation.includes('fixture:');
  };

  const shouldDeleteItem = (item) => {
    if (options.allItems) return true;
    return isCanaryItem(item) || mediaExts.has(extOf(item));
  };

  const deleteItem = async (item) => {
    let target = item;
    if ((!target || typeof target.moveToTrash !== 'function') && item && item.id && eagle.item.getById) {
      target = await eagle.item.getById(item.id);
    }
    if (!target || typeof target.moveToTrash !== 'function') {
      throw new Error('Item does not support moveToTrash: ' + (item && item.id ? item.id : 'unknown'));
    }
    if (!options.dryRun) await target.moveToTrash();
  };

  const created = [];
  let duplicates = [];
  let root = null;
  let folder = null;

  if (options.clean) {
    if (options.flat) {
      folder = findFolder(options.folderName, '');
    } else {
      root = findFolder(options.rootName, '');
      if (root) {
        const childFolders = await getChildFolders(root);
        const matchingChildren = childFolders.filter((child) => child.name === options.folderName);
        folder = matchingChildren[0] || null;
        duplicates = matchingChildren.slice(1).map(toView);
      }
    }

    if (!folder) {
      return {
        ok: true,
        mode: options.mode,
        root: toView(root),
        folder: null,
        dryRun: Boolean(options.dryRun),
        deleted: [],
        skipped: [],
        duplicates,
        missing: true
      };
    }

    const items = await eagle.item.get({ folders: [folder.id] });
    const deleted = [];
    const skipped = [];
    for (const item of items) {
      const view = {
        id: item.id,
        name: item.name || item.fileName || '',
        ext: extOf(item),
        tags: tagsOf(item)
      };
      if (!shouldDeleteItem(item)) {
        skipped.push(Object.assign({}, view, { reason: 'not canary/media item' }));
        continue;
      }
      await deleteItem(item);
      deleted.push(view);
    }

    let itemCount = null;
    if (eagle.item && typeof eagle.item.count === 'function') {
      try {
        itemCount = await eagle.item.count({ folders: [folder.id] });
      } catch (error) {
        itemCount = { error: error.message };
      }
    }

    if (options.open) {
      if (typeof folder.open === 'function') {
        await folder.open();
      } else {
        await eagle.folder.open(folder.id);
      }
    }

    return {
      ok: true,
      mode: options.mode,
      root: toView(root),
      folder: toView(folder),
      dryRun: Boolean(options.dryRun),
      allItems: Boolean(options.allItems),
      deleted,
      skipped,
      duplicates,
      itemCount,
      opened: Boolean(options.open)
    };
  }

  if (options.flat) {
    folder = findFolder(options.folderName, '');
    if (!folder) {
      folder = await eagle.folder.create({
        name: options.folderName,
        description: options.description
      });
      created.push(toView(folder));
      folders = await eagle.folder.getAll();
    }
  } else {
    root = findFolder(options.rootName, '');
    if (!root) {
      root = await eagle.folder.create({
        name: options.rootName,
        description: 'Dedicated parent for automated Eagle plugin test folders.'
      });
      created.push(toView(root));
      folders = await eagle.folder.getAll();
    }

    let childFolders = await getChildFolders(root);
    const matchingChildren = childFolders.filter((child) => child.name === options.folderName);
    folder = matchingChildren[0] || null;
    duplicates = matchingChildren.slice(1).map(toView);
    if (!folder) {
      const createdFolder = await createChildFolder(root, options.folderName, options.description);
      childFolders = await getChildFolders(root);
      const refreshedMatches = childFolders.filter((child) => child.name === options.folderName);
      folder = childFolders.find((child) => child.id === createdFolder.id) ||
        refreshedMatches[0] ||
        createdFolder;
      duplicates = refreshedMatches.filter((child) => child.id !== folder.id).map(toView);
      created.push(toView(folder));
      folders = await eagle.folder.getAll();
    }
  }

  let itemCount = null;
  if (eagle.item && typeof eagle.item.count === 'function') {
    try {
      itemCount = await eagle.item.count({ folders: [folder.id] });
    } catch (error) {
      itemCount = { error: error.message };
    }
  }

  if (options.open) {
    if (typeof folder.open === 'function') {
      await folder.open();
    } else {
      await eagle.folder.open(folder.id);
    }
  }

  return {
    ok: true,
    mode: options.mode,
    root: toView(root),
    folder: toView(folder),
    created,
    duplicates,
    itemCount,
    opened: Boolean(options.open)
  };
})()
`;
}

function run() {
  const args = parseArgs(process.argv.slice(2));
  const mode = args._[0] || 'ensure';
  if (!['ensure', 'open', 'snapshot', 'clean'].includes(mode)) {
    throw new Error('Unknown mode "' + mode + '". Use ensure, open, snapshot, or clean.');
  }

  const pluginDir = path.resolve(args['plugin-dir'] || findPluginDir(process.cwd()));
  const manifestPath = path.join(pluginDir, 'manifest.json');
  const manifest = readJson(manifestPath);
  const runnerPath = path.join(pluginDir, 'scripts', 'eagle-live-test.js');
  if (!fs.existsSync(runnerPath)) {
    throw new Error('Missing live runner: ' + runnerPath);
  }

  const rootName = String(args.root || DEFAULT_ROOT_FOLDER);
  const pluginName = String(args.plugin || manifest.name || path.basename(pluginDir));
  const folderName = String(args.folder || args.name || pluginName);
  const description = String(args.description || (
    'Automated test folder for ' + pluginName + '. Keep live test downloads and canaries here.'
  ));

  const evalSource = buildEvalSource({
    mode,
    rootName,
    folderName,
    description,
    clean: mode === 'clean',
    allItems: normalizeBool(args['all-items']),
    dryRun: normalizeBool(args['dry-run']),
    flat: normalizeBool(args.flat),
    open: mode === 'open' || (mode === 'clean' && normalizeBool(args.open))
  });

  const runnerArgs = [runnerPath, 'eval', '--js', evalSource, '--plugin', pluginName];
  if (normalizeBool(args.launch)) {
    runnerArgs.push('--launch');
  }
  if (args.wait) {
    runnerArgs.push('--wait', String(args.wait));
  }
  if (args['launch-wait']) {
    runnerArgs.push('--launch-wait', String(args['launch-wait']));
  }

  const result = childProcess.spawnSync(process.execPath, runnerArgs, {
    cwd: pluginDir,
    encoding: 'utf8',
    windowsHide: true
  });

  if (result.stdout) {
    process.stdout.write(result.stdout);
  }
  if (result.stderr) {
    process.stderr.write(result.stderr);
  }
  if (result.error) {
    throw result.error;
  }
  process.exit(result.status == null ? 1 : result.status);
}

try {
  run();
} catch (error) {
  console.error('[eagle-test-folder] ' + error.message);
  process.exit(1);
}
