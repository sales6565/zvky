/* DEPARTMENTS (Prompt 91 Part C).
 *
 * Who somebody belongs to, as a studio names it. Informational: a department
 * never changes what anybody can see or do — permissions stay role-based —
 * and it exists so reports can group people the way the studio thinks of them.
 *
 * DELIBERATELY NOT THE SAME THING AS A DISCIPLINE. The timesheet export's
 * Department column has always carried the ASSET's discipline (Art or
 * Animation), and its own note says users carry no discipline in this schema.
 * This is the other half: the person's department wins where one is set, and
 * the asset's discipline is the fallback, so no row loses the value it had.
 *
 * NOR THE SAME AS A ROLE, A DESIGNATION OR A ROLE GROUP. Those decide what
 * somebody may do. This decides nothing, which is why it needs no scoping
 * rules and why assigning one is a lighter permission than managing the list.
 */
const crypto = require('crypto');

const NAME_MAX = 60;

function unavailable(err) {
  const code = err && (err.code || err.errno);
  return code === 'ER_NO_SUCH_TABLE' || code === 1146;
}

/* ONE CLEANER, so the route, the bulk action and the importer all agree about
   what "the same name" means. Trimmed, inner runs of whitespace collapsed —
   "Game  Art" and "Game Art" are one department to every reader, and letting
   both exist is a list nobody can use. */
function cleanName(raw) {
  return String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim();
}

function validateName(raw) {
  const name = cleanName(raw);
  if (!name) return { ok: false, status: 400, errors: [{ field: 'name', message: 'Give the department a name.' }] };
  if (name.length > NAME_MAX) {
    return { ok: false, status: 400, errors: [{ field: 'name',
      message: `A department name is at most ${NAME_MAX} characters.` }] };
  }
  return { ok: true, name };
}

async function all(db, { includeInactive = true } = {}) {
  try {
    const { rows } = await db.query(
      `SELECT d.id, d.\`name\`, d.active, d.sort_order AS sortOrder,
              d.created_at AS createdAt,
              (SELECT COUNT(*) FROM users u WHERE u.department_id = d.id) AS people
         FROM departments d
        ${includeInactive ? '' : 'WHERE d.active = 1'}
        ORDER BY d.sort_order ASC, d.\`name\` ASC`
    );
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      active: Boolean(Number(r.active)),
      sortOrder: Number(r.sortOrder),
      people: Number(r.people) || 0,
      createdAt: r.createdAt,
    }));
  } catch (err) {
    if (unavailable(err)) return [];
    throw err;
  }
}

async function byId(db, id) {
  if (!id) return null;
  try {
    const { rows } = await db.query(
      'SELECT id, `name`, active FROM departments WHERE id = $1', [id]
    );
    const r = rows[0];
    return r ? { id: r.id, name: r.name, active: Boolean(Number(r.active)) } : null;
  } catch (err) {
    if (unavailable(err)) return null;
    throw err;
  }
}

/* A name already taken, ignoring case and spacing. Asked before the insert so
   the answer is a sentence rather than a duplicate-key error — the index is
   still there, and still the guarantee. */
async function nameTaken(db, name, exceptId = null) {
  const { rows } = await db.query(
    `SELECT id FROM departments WHERE \`name\` = $1 ${exceptId ? 'AND id <> $2' : ''} LIMIT 1`,
    exceptId ? [name, exceptId] : [name]
  );
  return rows.length > 0;
}

async function create(db, { name, actorId = null }) {
  const verdict = validateName(name);
  if (!verdict.ok) return verdict;
  if (await nameTaken(db, verdict.name)) {
    return { ok: false, status: 409, errors: [{ field: 'name',
      message: `There is already a department called "${verdict.name}".` }] };
  }
  const { rows } = await db.query('SELECT COALESCE(MAX(sort_order), 0) AS top FROM departments');
  const id = crypto.randomUUID();
  await db.query(
    'INSERT INTO departments (id, `name`, sort_order, created_by) VALUES ($1, $2, $3, $4)',
    [id, verdict.name, Number(rows[0].top || 0) + 10, actorId]
  );
  return { ok: true, department: await byId(db, id) };
}

async function rename(db, id, { name }) {
  const was = await byId(db, id);
  if (!was) return { ok: false, status: 404, errors: [{ message: 'That department does not exist.' }] };
  const verdict = validateName(name);
  if (!verdict.ok) return verdict;
  if (await nameTaken(db, verdict.name, id)) {
    return { ok: false, status: 409, errors: [{ field: 'name',
      message: `There is already a department called "${verdict.name}".` }] };
  }
  /* THE PEOPLE ARE NOT TOUCHED, which is the whole reason users store the id
     and not the name: a rename reaches every user and every future export at
     once, and no row has to be rewritten. */
  await db.query('UPDATE departments SET `name` = $1 WHERE id = $2', [verdict.name, id]);
  return { ok: true, before: was, department: await byId(db, id) };
}

async function setActive(db, id, active) {
  const was = await byId(db, id);
  if (!was) return { ok: false, status: 404, errors: [{ message: 'That department does not exist.' }] };
  await db.query('UPDATE departments SET active = $1 WHERE id = $2', [active ? 1 : 0, id]);
  return { ok: true, before: was, department: await byId(db, id) };
}

async function reorder(db, ids) {
  if (!Array.isArray(ids) || !ids.length) {
    return { ok: false, status: 400, errors: [{ message: 'Send the departments in the order you want them.' }] };
  }
  let n = 10;
  for (const id of ids) {
    await db.query('UPDATE departments SET sort_order = $1 WHERE id = $2', [n, id]);
    n += 10;
  }
  return { ok: true };
}

async function peopleIn(db, id) {
  const { rows } = await db.query('SELECT COUNT(*) AS n FROM users WHERE department_id = $1', [id]);
  return Number(rows[0].n) || 0;
}

async function remove(db, id) {
  const was = await byId(db, id);
  if (!was) return { ok: false, status: 404, errors: [{ message: 'That department does not exist.' }] };
  const people = await peopleIn(db, id);
  if (people) {
    /* REFUSED WITH THE COUNT AND A WAY FORWARD. Deleting it would either empty
       those people's records or be refused by the database with a message
       nobody can act on; deactivating keeps the history and stops new
       assignments, which is almost always what was meant. */
    return { ok: false, status: 409, people, errors: [{ message:
      `${people} ${people === 1 ? 'person belongs' : 'people belong'} to "${was.name}". `
      + 'Deactivate it instead, or move them first.' }] };
  }
  await db.query('DELETE FROM departments WHERE id = $1', [id]);
  return { ok: true, before: was };
}

/* THE VALUES ALREADY IN USE, offered as suggestions in Settings rather than
   created silently. The export's Department column has always been the asset's
   discipline, so these are the words a studio is already reading in its own
   reports — a good first guess at its department names, and a terrible thing
   to invent on its behalf. */
async function suggestions(db) {
  try {
    const { rows } = await db.query(
      `SELECT DISTINCT discipline AS \`name\` FROM asset_categories
        WHERE discipline IS NOT NULL AND discipline <> ''
        ORDER BY discipline`
    );
    const taken = new Set((await all(db)).map((d) => d.name.toLowerCase()));
    return rows.map((r) => cleanName(r.name)).filter((n) => n && !taken.has(n.toLowerCase()));
  } catch { return []; }
}

module.exports = {
  NAME_MAX, cleanName, validateName,
  all, byId, nameTaken, create, rename, setActive, reorder, peopleIn, remove, suggestions,
};
