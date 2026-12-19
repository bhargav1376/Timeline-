const { Pool } = require('pg');

class PgTimelineAdapter {
  constructor(connectionString) {
    this.connectionString = connectionString;
    this.pool = new Pool({
      connectionString,
      ssl: { rejectUnauthorized: false },
      max: Number(process.env.PG_POOL_MAX || 4),
      idleTimeoutMillis: 15000,
      connectionTimeoutMillis: 10000,
    });
    this.pool.on('error', () => {
      // Pool errors are handled per-query cleanly
    });
    this.schemaReadyPromise = null;
  }

  async ensureSchema() {
    if (this.schemaReadyPromise) return this.schemaReadyPromise;
    this.schemaReadyPromise = (async () => {
      await this.pool.query(`
        CREATE TABLE IF NOT EXISTS gt_users (
          id TEXT PRIMARY KEY,
          user_code TEXT NOT NULL,
          name TEXT NOT NULL,
          contact TEXT NOT NULL DEFAULT '',
          avatar_color TEXT NOT NULL DEFAULT '#2563eb',
          tracking_active BOOLEAN NOT NULL DEFAULT TRUE,
          track_interval_sec INTEGER NOT NULL DEFAULT 5,
          user_settings JSONB NOT NULL DEFAULT '{}'::jsonb,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );

        ALTER TABLE gt_users
          ADD COLUMN IF NOT EXISTS track_interval_sec INTEGER NOT NULL DEFAULT 5;

        ALTER TABLE gt_users
          ADD COLUMN IF NOT EXISTS user_settings JSONB NOT NULL DEFAULT '{}'::jsonb;

        CREATE TABLE IF NOT EXISTS gt_points (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL DEFAULT '',
          user_name TEXT NOT NULL DEFAULT '',
          lat DOUBLE PRECISION NOT NULL,
          lng DOUBLE PRECISION NOT NULL,
          accuracy DOUBLE PRECISION,
          altitude DOUBLE PRECISION,
          speed DOUBLE PRECISION,
          heading DOUBLE PRECISION,
          address TEXT NOT NULL DEFAULT '',
          source TEXT NOT NULL DEFAULT 'gps',
          label TEXT NOT NULL DEFAULT '',
          category TEXT NOT NULL DEFAULT '',
          timestamp TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );

        CREATE INDEX IF NOT EXISTS idx_gt_points_user_ts
          ON gt_points (user_id, timestamp DESC);

        CREATE TABLE IF NOT EXISTS gt_pins (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL DEFAULT '',
          user_name TEXT NOT NULL DEFAULT '',
          name TEXT NOT NULL,
          lat DOUBLE PRECISION NOT NULL,
          lng DOUBLE PRECISION NOT NULL,
          accuracy DOUBLE PRECISION,
          altitude DOUBLE PRECISION,
          address TEXT NOT NULL DEFAULT '',
          category TEXT NOT NULL DEFAULT 'pin',
          timestamp TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );

        CREATE INDEX IF NOT EXISTS idx_gt_pins_user_ts
          ON gt_pins (user_id, timestamp DESC);

        CREATE TABLE IF NOT EXISTS gt_places (
          place_key TEXT PRIMARY KEY,
          label TEXT NOT NULL DEFAULT '',
          category TEXT NOT NULL DEFAULT '',
          address TEXT NOT NULL DEFAULT '',
          notes TEXT NOT NULL DEFAULT '',
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );

        CREATE TABLE IF NOT EXISTS gt_meta (
          key TEXT PRIMARY KEY,
          value JSONB NOT NULL DEFAULT '{}'::jsonb
        );
      `);
    })().catch((err) => {
      this.schemaReadyPromise = null;
      throw err;
    });
    return this.schemaReadyPromise;
  }

  async getStoreRev() {
    await this.ensureSchema();
    const res = await this.pool.query(
      "SELECT (value->>'rev') AS rev FROM gt_meta WHERE key = 'store_rev' LIMIT 1"
    );
    return res.rows[0]?.rev ? String(res.rows[0].rev) : '';
  }

  async loadAllData() {
    await this.ensureSchema();
    const [usersRes, pointsRes, pinsRes, placesRes, metaRes] = await Promise.all([
      this.pool.query(
        'SELECT id, user_code, name, contact, avatar_color, tracking_active, track_interval_sec, user_settings, created_at, updated_at FROM gt_users'
      ),
      this.pool.query(
        'SELECT id, user_id, user_name, lat, lng, accuracy, altitude, speed, heading, address, source, label, category, timestamp FROM gt_points ORDER BY timestamp ASC'
      ),
      this.pool.query(
        'SELECT id, user_id, user_name, name, lat, lng, accuracy, altitude, address, category, timestamp FROM gt_pins ORDER BY timestamp ASC'
      ),
      this.pool.query('SELECT place_key, label, category, address, notes, updated_at FROM gt_places'),
      this.pool.query('SELECT key, value FROM gt_meta'),
    ]);

    const users = {};
    for (const r of usersRes.rows) {
      const intervalNum = Number(r.track_interval_sec);
      users[r.id] = {
        id: r.id,
        userCode: r.user_code,
        name: r.name,
        contact: r.contact || '',
        avatarColor: r.avatar_color || '#2563eb',
        trackingActive: r.tracking_active !== false,
        trackIntervalSec: Number.isFinite(intervalNum) && intervalNum >= 1 ? Math.min(3600, Math.round(intervalNum)) : 5,
        settings: r.user_settings && typeof r.user_settings === 'object' ? r.user_settings : {},
        createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
        updatedAt: r.updated_at instanceof Date ? r.updated_at.toISOString() : String(r.updated_at),
      };
    }

    const points = pointsRes.rows.map((r) => ({
      id: r.id,
      userId: r.user_id || '',
      userName: r.user_name || '',
      lat: Number(r.lat),
      lng: Number(r.lng),
      accuracy: r.accuracy === null ? null : Number(r.accuracy),
      altitude: r.altitude === null ? null : Number(r.altitude),
      speed: r.speed === null ? null : Number(r.speed),
      heading: r.heading === null ? null : Number(r.heading),
      address: r.address || '',
      source: r.source || 'gps',
      label: r.label || '',
      category: r.category || '',
      timestamp: r.timestamp instanceof Date ? r.timestamp.toISOString() : String(r.timestamp),
    }));

    const pins = pinsRes.rows.map((r) => ({
      id: r.id,
      userId: r.user_id || '',
      userName: r.user_name || '',
      name: r.name,
      lat: Number(r.lat),
      lng: Number(r.lng),
      accuracy: r.accuracy === null ? null : Number(r.accuracy),
      altitude: r.altitude === null ? null : Number(r.altitude),
      address: r.address || '',
      category: r.category || 'pin',
      timestamp: r.timestamp instanceof Date ? r.timestamp.toISOString() : String(r.timestamp),
    }));

    const places = {};
    for (const r of placesRes.rows) {
      places[r.place_key] = {
        ...(r.label ? { label: r.label } : {}),
        ...(r.category ? { category: r.category } : {}),
        ...(r.address ? { address: r.address } : {}),
        ...(r.notes ? { notes: r.notes } : {}),
        updatedAt: r.updated_at instanceof Date ? r.updated_at.toISOString() : String(r.updated_at),
      };
    }

    let hostUserId = '';
    let deletedUserIds = [];
    let trackingByUser = {};
    let storeRev = '';
    const layouts = {};
    for (const r of metaRes.rows) {
      if (r.key === 'host_user_id' && typeof r.value?.id === 'string') {
        hostUserId = r.value.id;
      } else if (r.key === 'deleted_user_ids' && Array.isArray(r.value?.ids)) {
        deletedUserIds = r.value.ids;
      } else if (r.key === 'tracking_by_user' && r.value && typeof r.value === 'object') {
        trackingByUser = r.value;
      } else if (r.key === 'store_rev' && r.value?.rev != null) {
        storeRev = String(r.value.rev);
      } else if (r.key && r.key.startsWith('layout_') && r.value && typeof r.value === 'object') {
        layouts[r.key.slice('layout_'.length)] = r.value;
      }
    }

    return {
      points,
      places,
      pins,
      users,
      hostUserId,
      trackingByUser,
      deletedUserIds,
      layouts,
      storeRev,
    };
  }

  async _flushPointBatch(client, batch) {
    if (!batch || batch.length === 0) return;
    const rowsJson = JSON.stringify(
      batch.map((p) => ({
        id: p.id,
        user_id: p.userId || '',
        user_name: p.userName || '',
        lat: Number(p.lat),
        lng: Number(p.lng),
        accuracy: p.accuracy ?? null,
        altitude: p.altitude ?? null,
        speed: p.speed ?? null,
        heading: p.heading ?? null,
        address: p.address || '',
        source: p.source || 'gps',
        label: p.label || '',
        category: p.category || '',
        timestamp: p.timestamp,
      }))
    );
    await client.query(
      `INSERT INTO gt_points (id, user_id, user_name, lat, lng, accuracy, altitude, speed, heading, address, source, label, category, timestamp)
       SELECT id, user_id, user_name, lat, lng, accuracy, altitude, speed, heading, address, source, label, category, timestamp
       FROM jsonb_to_recordset($1::jsonb) AS x(
         id TEXT,
         user_id TEXT,
         user_name TEXT,
         lat DOUBLE PRECISION,
         lng DOUBLE PRECISION,
         accuracy DOUBLE PRECISION,
         altitude DOUBLE PRECISION,
         speed DOUBLE PRECISION,
         heading DOUBLE PRECISION,
         address TEXT,
         source TEXT,
         label TEXT,
         category TEXT,
         timestamp TIMESTAMPTZ
       )
       ON CONFLICT (id) DO UPDATE SET
         address = COALESCE(NULLIF(EXCLUDED.address, ''), gt_points.address),
         altitude = COALESCE(EXCLUDED.altitude, gt_points.altitude),
         accuracy = COALESCE(EXCLUDED.accuracy, gt_points.accuracy)`,
      [rowsJson]
    );
  }

  async flushOps(ops, snapshotMeta) {
    if (!Array.isArray(ops) || ops.length === 0) return;
    await this.ensureSchema();
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      let pendingPoints = [];
      for (const op of ops) {
        if (op.type === 'upsertPoint') {
          pendingPoints.push(op.point);
          continue;
        }
        if (pendingPoints.length > 0) {
          await this._flushPointBatch(client, pendingPoints);
          pendingPoints = [];
        }
        if (op.type === 'upsertUser') {
          const u = op.user;
          const intervalSec = Number.isFinite(Number(u.trackIntervalSec)) && Number(u.trackIntervalSec) >= 1
            ? Math.min(3600, Math.round(Number(u.trackIntervalSec)))
            : 5;
          await client.query(
            `INSERT INTO gt_users (id, user_code, name, contact, avatar_color, tracking_active, track_interval_sec, user_settings, created_at, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::timestamptz, $10::timestamptz)
             ON CONFLICT (id) DO UPDATE SET
               user_code = EXCLUDED.user_code,
               name = EXCLUDED.name,
               contact = EXCLUDED.contact,
               avatar_color = EXCLUDED.avatar_color,
               tracking_active = EXCLUDED.tracking_active,
               track_interval_sec = EXCLUDED.track_interval_sec,
               user_settings = EXCLUDED.user_settings,
               updated_at = EXCLUDED.updated_at`,
            [
              u.id,
              u.userCode,
              u.name,
              u.contact || '',
              u.avatarColor || '#2563eb',
              u.trackingActive !== false,
              intervalSec,
              JSON.stringify(u.settings && typeof u.settings === 'object' ? u.settings : {}),
              u.createdAt,
              u.updatedAt,
            ]
          );
        } else if (op.type === 'setTracking') {
          await client.query(
            `UPDATE gt_users SET tracking_active = $2, updated_at = NOW() WHERE id = $1`,
            [op.userId, Boolean(op.active)]
          );
          await client.query(
            `INSERT INTO gt_meta (key, value) VALUES ('tracking_by_user', $1::jsonb)
             ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
            [JSON.stringify(snapshotMeta.trackingByUser || {})]
          );
        } else if (op.type === 'deleteUser') {
          await client.query(`DELETE FROM gt_users WHERE id = $1`, [op.userId]);
          await client.query(`DELETE FROM gt_points WHERE COALESCE(NULLIF(user_id, ''), 'local_host') = $1`, [
            op.userId,
          ]);
          await client.query(`DELETE FROM gt_pins WHERE COALESCE(NULLIF(user_id, ''), 'local_host') = $1`, [
            op.userId,
          ]);
          await client.query(
            `INSERT INTO gt_meta (key, value) VALUES ('deleted_user_ids', $1::jsonb)
             ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
            [JSON.stringify({ ids: snapshotMeta.deletedUserIds || [] })]
          );
        } else if (op.type === 'setDeletedUsers') {
          await client.query(
            `INSERT INTO gt_meta (key, value) VALUES ('deleted_user_ids', $1::jsonb)
             ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
            [JSON.stringify({ ids: snapshotMeta.deletedUserIds || [] })]
          );
        } else if (op.type === 'setHostUser') {
          await client.query(
            `INSERT INTO gt_meta (key, value) VALUES ('host_user_id', $1::jsonb)
             ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
            [JSON.stringify({ id: snapshotMeta.hostUserId || '' })]
          );
        } else if (op.type === 'setLayout') {
          await client.query(
            `INSERT INTO gt_meta (key, value) VALUES ($1, $2::jsonb)
             ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
            [`layout_${op.scope}`, JSON.stringify(op.layout || {})]
          );
        } else if (op.type === 'addPin') {
          const p = op.pin;
          await client.query(
            `INSERT INTO gt_pins (id, user_id, user_name, name, lat, lng, accuracy, altitude, address, category, timestamp)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::timestamptz)
             ON CONFLICT (id) DO UPDATE SET
               address = COALESCE(NULLIF(EXCLUDED.address, ''), gt_pins.address)`,
            [
              p.id,
              p.userId || '',
              p.userName || '',
              p.name,
              p.lat,
              p.lng,
              p.accuracy ?? null,
              p.altitude ?? null,
              p.address || '',
              p.category || 'pin',
              p.timestamp,
            ]
          );
        } else if (op.type === 'deletePin') {
          await client.query(`DELETE FROM gt_pins WHERE id = $1`, [op.id]);
        } else if (op.type === 'deletePoint') {
          await client.query(`DELETE FROM gt_points WHERE id = $1`, [op.id]);
        } else if (op.type === 'deletePointsMany') {
          if (Array.isArray(op.ids) && op.ids.length > 0) {
            await client.query(`DELETE FROM gt_points WHERE id = ANY($1::text[])`, [op.ids]);
          } else if (op.clearAll) {
            await client.query(`DELETE FROM gt_points`);
            await client.query(`DELETE FROM gt_places`);
          }
        } else if (op.type === 'upsertPlace') {
          const pl = op.place;
          await client.query(
            `INSERT INTO gt_places (place_key, label, category, address, notes, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6::timestamptz)
             ON CONFLICT (place_key) DO UPDATE SET
               label = EXCLUDED.label,
               category = EXCLUDED.category,
               address = EXCLUDED.address,
               notes = EXCLUDED.notes,
               updated_at = EXCLUDED.updated_at`,
            [
              op.placeKey,
              pl.label || '',
              pl.category || '',
              pl.address || '',
              pl.notes || '',
              pl.updatedAt,
            ]
          );
        }
      }
      if (pendingPoints.length > 0) {
        await this._flushPointBatch(client, pendingPoints);
      }
      const nextRev = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      await client.query(
        `INSERT INTO gt_meta (key, value) VALUES ('store_rev', $1::jsonb)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
        [JSON.stringify({ rev: nextRev })]
      );
      await client.query('COMMIT');
      return nextRev;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => { });
      throw err;
    } finally {
      client.release();
    }
  }
}

module.exports = { PgTimelineAdapter };
