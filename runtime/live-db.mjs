// ============================================================================
// TRS OPERATING SYSTEM — LIVE DATABASE DRIVER
// ============================================================================
// The runtime expects a `db` with query(sql, params) -> {rows}. In tests that
// is PGlite. Against the live project it is the Supabase Management API over
// HTTPS, because this sandbox cannot open a raw Postgres connection.
//
// IMPORTANT — what this driver is NOT:
//   The Management API runs as an owner-level role, so row-level security is
//   bypassed. That is correct for a server-side runtime that binds the tenant
//   explicitly (ctx.businessId), but it means tenant isolation is NOT being
//   enforced by the database on this path. Isolation was proven separately by
//   the 70-case suite. This driver is for running the system, not for proving
//   that isolation works.
//
// Parameter binding: the API accepts a query string only, so $1..$n are
// replaced with escaped literals. Escaping is done in one place, below, and
// model-supplied values pass through it like any other string.
// ============================================================================

const esc = (v) => {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new Error('BAD_PARAM: non-finite number');
    return String(v);
  }
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  if (typeof v === 'object') {
    // jsonb payloads
    return quote(JSON.stringify(v)) + '::jsonb';
  }
  return quote(String(v));
};

const quote = (s) => "'" + s.replace(/'/g, "''") + "'";

export function bindParams(sql, params = []) {
  if (!params.length) return sql;
  return sql.replace(/\$(\d+)/g, (m, d) => {
    const i = parseInt(d, 10) - 1;
    if (i < 0 || i >= params.length) {
      throw new Error(`BAD_PARAM: $${d} has no value (${params.length} supplied)`);
    }
    return esc(params[i]);
  });
}

export class LiveDb {
  constructor({ token, projectRef, onQuery } = {}) {
    if (!token) throw new Error('DB_NOT_CONFIGURED: no access token');
    this.token = token;
    this.ref = projectRef;
    this.url = `https://api.supabase.com/v1/projects/${projectRef}/database/query`;
    this.calls = 0;
    this.onQuery = onQuery;
  }

  /** The runtime calls db.q(sql, params) and expects a bare array of rows. */
  async q(sql, params = []) {
    const { rows } = await this.query(sql, params);
    return rows;
  }

  async query(sql, params = []) {
    const q = bindParams(sql, params);
    this.calls += 1;
    const res = await fetch(this.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ query: q }),
    });
    const txt = await res.text();
    let body;
    try { body = JSON.parse(txt); } catch { body = txt; }
    if (!res.ok) {
      const detail = body?.message || body || txt.slice(0, 300);
      const err = new Error(`DB_ERROR: ${String(detail).slice(0, 400)}`);
      err.sql = q.slice(0, 500);
      throw err;
    }
    const rows = Array.isArray(body) ? body : [];
    if (this.onQuery) this.onQuery({ sql: q, rows });
    return { rows };
  }
}