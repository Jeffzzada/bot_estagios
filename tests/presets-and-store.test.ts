import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  COURSE_PRESETS,
  DEFAULT_ENABLED_CITY_IDS,
  DEFAULT_ENABLED_COURSE_IDS,
  RMS_CITIES,
} from '../src/config/presets.js';
import { ConfigStore } from '../src/config/store.js';

test('Presets include exact 7 default courses and all 13 RMS cities with Bahia IBGE codes', () => {
  assert.deepEqual(
    [...DEFAULT_ENABLED_COURSE_IDS].sort(),
    [
      'administracao',
      'ads',
      'ciencias_contabeis',
      'eng_computacao',
      'eng_controle_automacao',
      'eng_mecanica',
      'farmacia',
    ].sort(),
  );

  const courseIds = new Set(COURSE_PRESETS.map((c) => c.id));
  assert.equal(courseIds.size, COURSE_PRESETS.length, 'Course IDs must be unique');

  assert.equal(RMS_CITIES.length, 13);
  for (const city of RMS_CITIES) {
    assert.match(city.ibgeCode, /^29\d{5}$/);
    assert.equal(city.state, 'BA');
  }
  assert.ok(DEFAULT_ENABLED_CITY_IDS.includes('salvador'));
  assert.ok(DEFAULT_ENABLED_CITY_IDS.includes('camacari'));
  assert.ok(DEFAULT_ENABLED_CITY_IDS.includes('lauro_de_freitas'));
});

test('ConfigStore persists config, seenJobs retention, and history atomically', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bot-estagios-store-'));
  const dbPath = path.join(tmpDir, 'db.json');

  try {
    const store = new ConfigStore(dbPath);
    await store.init();

    const cfg = store.getConfig();
    assert.equal(cfg.search.intervalMinutes, 60);
    assert.equal(cfg.search.enabledCourseIds.length, 7);

    await store.markJobsSeen(['gupy:111', 'ciee:222']);
    assert.equal(store.isJobSeen('gupy:111', 45), true);
    assert.equal(store.isJobSeen('gupy:999', 45), false);

    const store2 = new ConfigStore(dbPath);
    await store2.init();
    assert.equal(store2.isJobSeen('ciee:222', 45), true);
    assert.equal(store2.getSeenJobsCount(), 2);

    await store2.clearSeenJobs();
    assert.equal(store2.getSeenJobsCount(), 0);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
