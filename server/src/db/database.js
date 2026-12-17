'use strict';

const Database = require('better-sqlite3');
const fs = require('fs');
const path = require('path');
const bcrypt = require('bcryptjs');
const config = require('../config');
const logger = require('../utils/logger');

// ── Ensure data directory exists ────────────────────────────────────────
const dataDir = config.paths.data;
if (!fs.existsSync(dataDir)) {
  fs.mkdirSync(dataDir, { recursive: true });
  logger.info(`Created data directory: ${dataDir}`);
}

const dbPath = path.join(dataDir, 'callblast.db');
const db = new Database(dbPath);

// Enable WAL mode for better concurrent-read performance
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

/**
 * Run the schema SQL to create tables if they don't already exist.
 */
function initSchema() {
  const schemaPath = path.join(__dirname, 'schema.sql');
  const schema = fs.readFileSync(schemaPath, 'utf8');
  db.exec(schema);
  try {
    db.prepare('ALTER TABLE triggers ADD COLUMN prompt_audio_id INTEGER').run();
  } catch (_) {}
  try {
    db.prepare('ALTER TABLE triggers ADD COLUMN show_caller_id_name INTEGER DEFAULT 1').run();
  } catch (_) {}
  try {
    db.prepare('ALTER TABLE triggers ADD COLUMN caller_id_name TEXT').run();
  } catch (_) {}
  try {
    db.prepare(
      `INSERT OR IGNORE INTO number_groups (number_id, group_name)
       SELECT id, COALESCE(NULLIF(TRIM(group_name), ''), 'Genel')
         FROM numbers
        WHERE NOT EXISTS (SELECT 1 FROM number_groups ng WHERE ng.number_id = numbers.id)`
    ).run();
  } catch (_) {}
  logger.info('Database schema initialised');
}

/**
 * Seed the admin user from environment / config if it doesn't exist yet.
 * Admin credentials are stored in the settings table as hashed passwords.
 */
function seedAdminUser() {
  const existing = db.prepare("SELECT value FROM settings WHERE key = 'admin_password_hash'").get();
  if (!existing) {
    const hash = bcrypt.hashSync(config.admin.password, 10);
    const upsert = db.prepare(
      "INSERT OR REPLACE INTO settings (key, value) VALUES (@key, @value)"
    );
    const insertMany = db.transaction(() => {
      upsert.run({ key: 'admin_username', value: config.admin.username });
      upsert.run({ key: 'admin_password_hash', value: hash });
    });
    insertMany();
    logger.info(`Default admin user "${config.admin.username}" created`);
  }
}

/**
 * Insert default application settings when they are missing.
 */
function seedDefaultSettings() {
  const defaults = {
    trigger_number: config.cucm.triggerNumber || '9999',
    max_concurrent_calls: '50',
    ring_timeout: '30',
    caller_id: config.cucm.triggerNumber || '9999',
    cucm_ip: config.cucm.ip || '10.0.0.1',
    cucm_port: String(config.cucm.port || '5060'),
  };

  const upsert = db.prepare(
    "INSERT OR IGNORE INTO settings (key, value) VALUES (@key, @value)"
  );

  const insertMany = db.transaction(() => {
    for (const [key, value] of Object.entries(defaults)) {
      upsert.run({ key, value });
    }
  });

  insertMany();
  logger.info('Default settings verified');
}

/**
 * Seed default contact groups if none exist.
 */
function seedDefaultGroups() {
  const count = db.prepare('SELECT COUNT(*) AS count FROM contact_groups').get().count;
  if (count === 0) {
    const defaultGroups = [
      { name: 'Genel', description: 'Tüm genel personel ve dahili numaralar' },
      { name: 'Yönetim', description: 'Şirket yöneticileri ve kriz masası' },
      { name: 'Güvenlik', description: 'Güvenlik ve bina sorumluları' },
      { name: 'Teknik Ekip', description: 'IT ve teknik servis çalışanları' },
    ];
    const insert = db.prepare('INSERT OR IGNORE INTO contact_groups (name, description) VALUES (?, ?)');
    for (const g of defaultGroups) {
      insert.run(g.name, g.description);
    }
    logger.info('Default contact groups seeded');
  }
}

/**
 * Seed a default trigger if none exists.
 */
function seedDefaultTriggers() {
  const count = db.prepare('SELECT COUNT(*) AS count FROM triggers').get().count;
  if (count === 0) {
    const defaultNumber = getSetting('trigger_number') || config.cucm.triggerNumber || '5555';
    const defaultAudio = db.prepare('SELECT id FROM audio_files LIMIT 1').get();
    db.prepare(
      `INSERT INTO triggers (name, number, audio_file_id, group_name, description, active)
       VALUES (?, ?, ?, 'all', 'Genel Acil Durum Alarmı (Tüm Rehber)', 1)`
    ).run('Genel Alarm', defaultNumber, defaultAudio ? defaultAudio.id : null);
    logger.info(`Default trigger "${defaultNumber}" created`);
  }
}

/**
 * Seed default numbers if none exist.
 */
function seedDefaultNumbers() {
  const count = db.prepare('SELECT COUNT(*) AS count FROM numbers').get().count;
  if (count === 0) {
    const insert = db.prepare('INSERT INTO numbers (name, number, group_name, active) VALUES (?, ?, ?, 1)');
    const r1 = insert.run('Dahili 1000', '1000', 'Genel');
    const r2 = insert.run('Dahili 1010', '1010', 'Genel');
    setNumberGroups(r1.lastInsertRowid, ['Genel']);
    setNumberGroups(r2.lastInsertRowid, ['Genel']);
    logger.info('Default numbers seeded (1000, 1010)');
  }
}

/**
 * Initialise the database: schema → admin user → default settings.
 */
function initDatabase() {
  initSchema();
  seedAdminUser();
  seedDefaultSettings();
  seedDefaultGroups();
  seedDefaultNumbers();
  seedDefaultTriggers();
}

// ── Helper functions ────────────────────────────────────────────────────

/**
 * Get a single setting value by key.
 * @param {string} key
 * @returns {string|null}
 */
function getSetting(key) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : null;
}

/**
 * Get all settings as a key→value object.
 * @returns {Object}
 */
function getAllSettings() {
  const rows = db.prepare('SELECT key, value FROM settings').all();
  const settings = {};
  for (const row of rows) {
    settings[row.key] = row.value;
  }
  return settings;
}

/**
 * Update one or more settings.
 * @param {Object} settingsObj  key→value pairs to upsert
 */
function updateSettings(settingsObj) {
  const upsert = db.prepare(
    'INSERT OR REPLACE INTO settings (key, value) VALUES (@key, @value)'
  );
  const updateMany = db.transaction(() => {
    for (const [key, value] of Object.entries(settingsObj)) {
      upsert.run({ key, value: String(value) });
    }
  });
  updateMany();
}

/**
 * Normalize a group or list of groups (array or delimiter-separated string) into
 * a deduplicated, ordered string array with at least one fallback group.
 * @param {string|string[]|null|undefined} groupsInput
 * @param {string} [fallback='Genel']
 * @returns {string[]}
 */
function normalizeGroupsInput(groupsInput, fallback = 'Genel') {
  const rawList = Array.isArray(groupsInput)
    ? groupsInput
    : typeof groupsInput === 'string'
      ? groupsInput.split(/[|,]/g)
      : [];

  const seen = new Set();
  const normalized = [];
  for (const item of rawList) {
    const trimmed = String(item || '').trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    normalized.push(trimmed);
  }

  if (normalized.length === 0) {
    normalized.push(fallback || 'Genel');
  }
  return normalized;
}

/**
 * Replace all group memberships for a contact in `number_groups`, sync primary
 * `numbers.group_name`, and ensure every group exists in `contact_groups`.
 * @param {number}          numberId
 * @param {string|string[]} groupsInput
 * @returns {string[]}
 */
function setNumberGroups(numberId, groupsInput) {
  const groups = normalizeGroupsInput(groupsInput, 'Genel');
  db.prepare('UPDATE numbers SET group_name = ? WHERE id = ?').run(groups[0], numberId);
  db.prepare('DELETE FROM number_groups WHERE number_id = ?').run(numberId);

  const insertLink = db.prepare(
    'INSERT OR IGNORE INTO number_groups (number_id, group_name) VALUES (?, ?)'
  );
  const ensureGroup = db.prepare(
    'INSERT OR IGNORE INTO contact_groups (name) VALUES (?)'
  );

  for (const groupName of groups) {
    insertLink.run(numberId, groupName);
    ensureGroup.run(groupName);
  }

  return groups;
}

/**
 * Attach `groups: string[]` to each number row in a single batched query.
 * @param {object[]} rows
 * @returns {object[]}
 */
function attachGroupsToNumbers(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return [];

  const ids = rows.map((r) => r.id).filter((id) => id !== undefined && id !== null);
  const groupsById = new Map();

  if (ids.length > 0) {
    const placeholders = ids.map(() => '?').join(',');
    const linkRows = db
      .prepare(
        `SELECT number_id, group_name
           FROM number_groups
          WHERE number_id IN (${placeholders})
          ORDER BY rowid ASC`
      )
      .all(...ids);

    for (const lr of linkRows) {
      if (!groupsById.has(lr.number_id)) {
        groupsById.set(lr.number_id, []);
      }
      groupsById.get(lr.number_id).push(lr.group_name);
    }
  }

  return rows.map((row) => {
    const assigned = groupsById.get(row.id);
    const groups =
      assigned && assigned.length > 0
        ? assigned
        : [row.group_name && String(row.group_name).trim() ? row.group_name.trim() : 'Genel'];
    return {
      ...row,
      group_name: groups[0],
      groups,
    };
  });
}

/**
 * Return distinct active contact rows belonging to a given group.
 * @param {string} groupName
 * @returns {object[]}
 */
function getActiveNumbersByGroup(groupName) {
  return db
    .prepare(
      `SELECT DISTINCT n.*
         FROM numbers n
         LEFT JOIN number_groups ng ON ng.number_id = n.id
        WHERE (n.active = 1 OR n.active IS NULL)
          AND (ng.group_name = ? OR n.group_name = ?)
        ORDER BY n.name`
    )
    .all(groupName, groupName);
}

module.exports = {
  db,
  initDatabase,
  getSetting,
  getAllSettings,
  updateSettings,
  normalizeGroupsInput,
  setNumberGroups,
  attachGroupsToNumbers,
  getActiveNumbersByGroup,
};
