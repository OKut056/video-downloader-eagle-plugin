#!/usr/bin/env node
const fs = require('fs');
const path = require('path');

const { assert, createRunner, writeJson, ensureDir } = require('./helpers/test-runner');

const ROOT = path.resolve(__dirname, '..');
const sortPlanner = require(path.join(ROOT, 'modules', 'sort-planner'));

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith('--')) {
      out[key] = true;
    } else {
      out[key] = next;
      i++;
    }
  }
  return out;
}

function createRandom(seed) {
  let value = Number(seed) >>> 0;
  return function random() {
    value += 0x6D2B79F5;
    let t = value;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick(list, random) {
  return list[Math.floor(random() * list.length) % list.length];
}

function makeFolders() {
  return [
    { id: 'root-media', name: 'Media', children: [
      { id: 'music', name: 'Music', children: [
        { id: 'music-artists', name: 'Artists', children: [
          { id: 'artist-midnight', name: 'The Midnight', children: [] },
          { id: 'artist-nujabes', name: 'Nujabes', children: [] },
          { id: 'artist-synth', name: 'Synth Archive', children: [] }
        ] },
        { id: 'music-soundtracks', name: 'Soundtracks', children: [] },
        { id: 'music-live', name: 'Live', children: [] }
      ] },
      { id: 'videos', name: 'Videos', children: [
        { id: 'video-creators', name: 'Creators', children: [
          { id: 'creator-build', name: 'Build Crew', children: [] },
          { id: 'creator-design', name: 'Design Lab', children: [] }
        ] },
        { id: 'video-live', name: 'Live', children: [] }
      ] },
      { id: 'images', name: 'Images', children: [
        { id: 'image-artists', name: 'Artists', children: [
          { id: 'image-anna', name: 'AnnaAnon', children: [] }
        ] },
        { id: 'image-characters', name: 'Characters', children: [] }
      ] }
    ] },
    { id: 'unsorted', name: 'Unsorted', children: [] },
    { id: 'review', name: 'Needs Review', children: [] }
  ];
}

function mediaItem(id, folderId, name, ext, meta, expectedFolderId) {
  return {
    id: id,
    folders: folderId ? [folderId] : [],
    name: name,
    ext: ext,
    meta: meta || {},
    expectedFolderId: expectedFolderId === undefined ? (folderId || null) : expectedFolderId
  };
}

function makeCleanLibrary(random, count) {
  const items = [];
  const artists = [
    { folder: 'artist-midnight', artist: 'The Midnight', tags: ['music', 'synthwave'], titles: ['Sunset', 'Lost Boy', 'Days of Thunder'] },
    { folder: 'artist-nujabes', artist: 'Nujabes', tags: ['music', 'jazz hip hop'], titles: ['Feather', 'Aruarian Dance', 'Luv Sic'] },
    { folder: 'artist-synth', artist: 'Synth Archive', tags: ['music', 'synth'], titles: ['Analog Dreams', 'Patch Notes', 'Late Session'] }
  ];
  const videos = [
    { folder: 'creator-build', channel: 'Build Crew', tags: ['construction', 'jobsite'], titles: ['Concrete Slab Prep', 'Roof Inspection Notes'] },
    { folder: 'creator-design', channel: 'Design Lab', tags: ['tutorial', 'design'], titles: ['Photoshop Masking Workflow', 'Thumbnail Design Lesson'] }
  ];
  const images = [
    { folder: 'image-anna', artist: 'AnnaAnon', tags: ['artist', 'illustration'], titles: ['AnnaAnon portrait study', 'AnnaAnon color sketch'] },
    { folder: 'image-characters', artist: '', tags: ['character', 'reference'], titles: ['Character pose sheet', 'Blue armor reference'] }
  ];

  for (let i = 0; i < count; i++) {
    const bucket = i % 10;
    if (bucket < 4) {
      const a = pick(artists, random);
      items.push(mediaItem('clean-a-' + i, a.folder, a.artist + ' - ' + pick(a.titles, random) + '.mp3', 'mp3', {
        artist: a.artist, album: 'Library Sample', tags: a.tags, duration: 180 + (i % 180)
      }));
    } else if (bucket < 7) {
      items.push(mediaItem('clean-st-' + i, 'music-soundtracks', pick(['Disasterpeace', 'Austin Wintory'], random) + ' - Game Theme ' + i + '.mp3', 'mp3', {
        artist: pick(['Disasterpeace', 'Austin Wintory'], random), tags: ['music', 'soundtrack', 'game'], duration: 150 + (i % 120)
      }));
    } else if (bucket < 9) {
      const v = pick(videos, random);
      items.push(mediaItem('clean-v-' + i, v.folder, pick(v.titles, random) + '.mp4', 'mp4', {
        channel: v.channel, tags: v.tags, duration: 400 + (i % 600), domain: 'youtube.com'
      }));
    } else {
      const im = pick(images, random);
      items.push(mediaItem('clean-i-' + i, pick(im.titles, random) + '.jpg', 'jpg', {
        artist: im.artist, tags: im.tags
      }, im.folder));
      items[items.length - 1].folders = [im.folder];
    }
  }
  return items;
}

function cloneItem(item, id, folderId, expectedFolderId) {
  const copy = JSON.parse(JSON.stringify(item));
  copy.id = id;
  copy.folders = folderId ? [folderId] : [];
  copy.expectedFolderId = expectedFolderId || item.expectedFolderId || (item.folders && item.folders[0]) || null;
  return copy;
}

function makeWrongFolderLibrary(random, count) {
  const clean = makeCleanLibrary(random, count);
  const wrong = clean.map(function(item, index) {
    if (index % 10 !== 0) return item;
    const wrongFolder = item.ext === 'mp3' ? 'video-creators' : item.ext === 'mp4' ? 'music-artists' : 'music-soundtracks';
    return cloneItem(item, item.id + '-wrong', wrongFolder, item.expectedFolderId);
  });
  return wrong;
}

function makeOneFolderDump(random, count) {
  return makeCleanLibrary(random, count).map(function(item, index) {
    return cloneItem(item, 'dump-' + index, 'unsorted', item.expectedFolderId);
  });
}

function makeRandomNoMetadata(random, count) {
  const exts = ['jpg', 'mp4', 'mp3', 'png', 'webm'];
  const items = [];
  for (let i = 0; i < count; i++) {
    const ext = pick(exts, random);
    const hash = Math.floor(random() * 0xFFFFFFFF).toString(16) + Math.floor(random() * 0xFFFFFFFF).toString(16);
    items.push(mediaItem('random-' + i, 'unsorted', hash + '.' + ext, ext, {}, null));
  }
  return items;
}

function makeStashLikeLibrary(random, count) {
  const folders = [
    { id: 'stash-root', name: 'Archive', children: [
      { id: 'stash-creators', name: 'Creators', children: [
        { id: 'stash-creator-a', name: 'Studio A', children: [] },
        { id: 'stash-creator-b', name: 'Studio B', children: [] }
      ] },
      { id: 'stash-sites', name: 'Sites', children: [
        { id: 'stash-site-video', name: 'Video Site', children: [] }
      ] }
    ] },
    { id: 'stash-unsorted', name: 'Unsorted', children: [] }
  ];
  const creators = [
    { folder: 'stash-creator-a', channel: 'Studio A', tags: ['creator', 'clip'], domain: 'videos.example.test' },
    { folder: 'stash-creator-b', channel: 'Studio B', tags: ['creator', 'scene'], domain: 'media.example.test' }
  ];
  const items = [];
  for (let i = 0; i < count; i++) {
    const c = pick(creators, random);
    const folder = i % 8 === 0 ? 'stash-unsorted' : c.folder;
    items.push(mediaItem('stash-' + i, folder, c.channel + ' scene ' + i + '.mp4', 'mp4', {
      channel: c.channel, domain: c.domain, tags: c.tags, duration: 300 + (i % 500)
    }, c.folder));
  }
  return { folders: folders, items: items };
}

function evaluateDecisions(items, folders, options) {
  const model = sortPlanner.buildProfileModel(items, folders, options);
  const stats = {
    total: 0,
    keep: 0,
    correctMove: 0,
    incorrectMove: 0,
    createFolder: 0,
    review: 0,
    expectedReview: 0,
    badAutoActions: 0,
    examples: []
  };

  items.forEach(function(item) {
    const decision = sortPlanner.planItem(item, model, options);
    const currentFolder = item.folders && item.folders[0] || item.folderId || null;
    const expected = item.expectedFolderId || null;
    stats.total++;

    if (!expected) {
      if (decision.action === 'review') {
        stats.expectedReview++;
      } else {
        stats.badAutoActions++;
        if (stats.examples.length < 10) stats.examples.push({ item: item.name, expected: 'review', decision });
      }
      return;
    }

    if (decision.action === 'keep') {
      if (currentFolder === expected) stats.keep++;
      else {
        stats.badAutoActions++;
        if (stats.examples.length < 10) stats.examples.push({ item: item.name, expected, decision });
      }
      return;
    }

    if (decision.action === 'move') {
      if (decision.targetFolderId === expected) stats.correctMove++;
      else {
        stats.incorrectMove++;
        stats.badAutoActions++;
        if (stats.examples.length < 10) stats.examples.push({ item: item.name, expected, decision });
      }
      return;
    }

    if (decision.action === 'create-folder') {
      stats.createFolder++;
      if (!decision.targetFolderName || decision.confidence < 60) {
        stats.badAutoActions++;
        if (stats.examples.length < 10) stats.examples.push({ item: item.name, expected, decision });
      }
      return;
    }

    stats.review++;
  });

  return { model: model, stats: stats };
}

function loadLiveLibrarySample(libraryPath, maxItems) {
  const metadataPath = path.join(libraryPath, 'metadata.json');
  const imagesPath = path.join(libraryPath, 'images');
  const metadata = JSON.parse(fs.readFileSync(metadataPath, 'utf8'));
  const folders = metadata.folders || [];
  const items = [];
  const dirs = fs.existsSync(imagesPath) ? fs.readdirSync(imagesPath, { withFileTypes: true }) : [];

  for (const dir of dirs) {
    if (!dir.isDirectory() || !dir.name.endsWith('.info')) continue;
    const file = path.join(imagesPath, dir.name, 'metadata.json');
    try {
      const item = JSON.parse(fs.readFileSync(file, 'utf8'));
      items.push(item);
      if (items.length >= maxItems) break;
    } catch (e) {}
  }
  return { folders: folders, items: items, libraryPath: libraryPath };
}

function writeEvidence(report, reportPath) {
  const lines = [];
  lines.push('# AI Sort Prompt-Lab Evidence');
  lines.push('');
  lines.push('Generated: ' + new Date().toISOString());
  lines.push('Seed: ' + report.seed);
  lines.push('');
  report.scenarios.forEach(function(scenario) {
    lines.push('## ' + scenario.name);
    lines.push('- Items: ' + scenario.stats.total);
    lines.push('- Keep: ' + scenario.stats.keep);
    lines.push('- Correct moves: ' + scenario.stats.correctMove);
    lines.push('- Incorrect moves: ' + scenario.stats.incorrectMove);
    lines.push('- Create folder: ' + scenario.stats.createFolder);
    lines.push('- Review with known destination: ' + scenario.stats.review);
    lines.push('- Expected review/no safe destination: ' + scenario.stats.expectedReview);
    lines.push('- Bad automatic actions: ' + scenario.stats.badAutoActions);
    if (scenario.stats.examples.length) {
      lines.push('- Examples:');
      scenario.stats.examples.forEach(function(example) {
        lines.push('  - ' + example.item + ' -> ' + JSON.stringify(example.decision));
      });
    }
    lines.push('');
  });
  if (report.liveLibrary) {
    lines.push('## Live Library Read-Only Sample');
    lines.push('- Path: ' + report.liveLibrary.libraryPath);
    lines.push('- Items sampled: ' + report.liveLibrary.items);
    lines.push('- Profiled folders: ' + report.liveLibrary.profiledFolders);
    lines.push('- Decisions are not applied; this is read-only.');
    lines.push('');
  }
  fs.writeFileSync(reportPath, lines.join('\n'));
}

const cli = parseArgs(process.argv.slice(2));
const seed = Number(cli.seed || 20260519);
const itemCount = Math.max(10, Number(cli.items || 5000));
const liveSample = Math.max(1, Number(cli['live-sample'] || 500));
const libraryPath = cli.library || 'C:\\Users\\popco\\Documents\\Eagle Libraries\\Main.library';
const random = createRandom(seed);
const runner = createRunner();
const report = {
  seed: seed,
  itemCount: itemCount,
  startedAt: new Date().toISOString(),
  scenarios: []
};

function addScenario(name, items, folders, assertions) {
  runner.test(name, function() {
    const started = Date.now();
    const before = process.memoryUsage().heapUsed;
    const result = evaluateDecisions(items, folders, { moveConfidence: 72, createConfidence: 68, minMargin: 14 });
    const after = process.memoryUsage().heapUsed;
    const entry = {
      name: name,
      ms: Date.now() - started,
      heapDeltaMb: Math.round((after - before) / 1024 / 1024 * 10) / 10,
      modelStats: result.model.stats,
      stats: result.stats
    };
    report.scenarios.push(entry);
    assertions(result.stats, entry);
  });
}

const folders = makeFolders();
addScenario('clean nested library keeps correctly sorted items', makeCleanLibrary(random, itemCount), folders, function(stats) {
  assert(stats.badAutoActions === 0, 'clean library had bad automatic actions: ' + JSON.stringify(stats.examples));
  assert(stats.keep >= Math.floor(stats.total * 0.9), 'expected most clean items to keep, got ' + stats.keep + '/' + stats.total);
});

addScenario('wrong-folder library suggests safe moves back to learned folders', makeWrongFolderLibrary(random, itemCount), folders, function(stats) {
  assert(stats.badAutoActions === 0, 'wrong-folder library had bad automatic actions: ' + JSON.stringify(stats.examples));
  assert(stats.correctMove > 0, 'expected at least one correct move suggestion');
});

addScenario('one-folder dump creates folders or reviews instead of root-level guessing', makeOneFolderDump(random, Math.max(250, Math.floor(itemCount / 4))), folders, function(stats) {
  assert(stats.badAutoActions === 0, 'one-folder dump had bad automatic actions: ' + JSON.stringify(stats.examples));
  assert(stats.createFolder + stats.correctMove + stats.review > 0, 'expected actionable or review decisions');
});

addScenario('random filenames with no metadata go to review', makeRandomNoMetadata(random, Math.max(250, Math.floor(itemCount / 4))), folders, function(stats) {
  assert(stats.badAutoActions === 0, 'random no-metadata items got unsafe actions: ' + JSON.stringify(stats.examples));
  assert(stats.expectedReview >= Math.floor(stats.total * 0.95), 'expected >=95% review, got ' + stats.expectedReview + '/' + stats.total);
});

const stashLike = makeStashLikeLibrary(random, Math.max(500, Math.floor(itemCount / 3)));
addScenario('stash-like creator library stays creator-pattern based without hardcoded user folders', stashLike.items, stashLike.folders, function(stats) {
  assert(stats.badAutoActions === 0, 'stash-like library had bad automatic actions: ' + JSON.stringify(stats.examples));
  assert(stats.correctMove > 0, 'expected unsorted creator items to get move suggestions');
});

runner.test('new creator folders prefer media parents over work/test video folders', function() {
  const mixedFolders = [
    { id: 'work', name: 'Work & Development', children: [
      { id: 'video-tests', name: 'Video Tests', children: [] }
    ] },
    { id: 'media', name: 'Media Library', children: [
      { id: 'audio', name: 'Audio', children: [
        { id: 'music', name: 'Music', children: [] }
      ] },
      { id: 'videos', name: 'Videos', children: [] }
    ] }
  ];
  const model = sortPlanner.buildProfileModel([], mixedFolders, {});
  const audio = sortPlanner.planItem({
    id: 'new-music',
    name: 'Headache Acoustic.mp4',
    ext: 'mp4',
    meta: { channel: 'Eli On Venus - Topic', categories: ['Music'], tags: ['music'], domain: 'youtube.com' }
  }, model, {});
  assert(audio.action === 'create-folder', 'expected new creator folder suggestion');
  assert(audio.parentFolderPath === 'Media Library / Videos', 'expected media video parent, got ' + audio.parentFolderPath);

  const mp3 = sortPlanner.planItem({
    id: 'new-audio',
    name: 'Headache Acoustic.mp3',
    ext: 'mp3',
    meta: { artist: 'Eli On Venus', tags: ['music'], domain: 'youtube.com' }
  }, model, {});
  assert(mp3.parentFolderPath === 'Media Library / Audio / Music', 'expected media music parent, got ' + mp3.parentFolderPath);
});

if (cli['use-live-library']) {
  runner.test('live Eagle library sample is read-only analyzable', function() {
    const live = loadLiveLibrarySample(libraryPath, liveSample);
    const result = sortPlanner.analyzeLibrary(live.items, live.folders, { moveConfidence: 80, createConfidence: 75, minMargin: 18 });
    report.liveLibrary = {
      libraryPath: libraryPath,
      items: live.items.length,
      folders: result.model.stats.folders,
      profiledFolders: Object.keys(result.model.profiles).length,
      summary: result.summary
    };
    assert(live.items.length > 0, 'expected live library sample to read at least one item');
  });
}

(async function main() {
  const summary = await runner.run();
  report.finishedAt = new Date().toISOString();
  report.summary = summary;
  const outputDir = path.join(ROOT, '.test-output');
  ensureDir(outputDir);
  const suffix = cli['use-live-library'] ? 'live' : itemCount >= 200000 ? 'scale' : 'report';
  const jsonPath = path.join(outputDir, 'ai-library-sort-' + suffix + '.json');
  const mdPath = path.join(outputDir, 'ai-library-sort-' + suffix + '.md');
  writeJson(jsonPath, report);
  writeEvidence(report, mdPath);
  console.log('report ' + path.relative(ROOT, jsonPath).replace(/\\/g, '/'));
  console.log('evidence ' + path.relative(ROOT, mdPath).replace(/\\/g, '/'));
})();
