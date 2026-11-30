import assert from "node:assert/strict";

/** An ObjectId, as text. */
export const id = (number) => number.toString(16).padStart(24, "0");

const same = (a, b) => (a instanceof Date && b instanceof Date ? a.getTime() === b.getTime() : String(a ?? null) === String(b ?? null));

/** Applies every condition, and fails on one it doesn't know. */
function matches(record, filter) {
  return Object.entries(filter).every(([field, expected]) => {
    if (field === "$or") return expected.some((part) => matches(record, part));
    assert.ok(!field.startsWith("$"), `unknown operator ${field}`);
    const actual = record[field] ?? null;
    if (expected === null || typeof expected !== "object" || expected instanceof Date) return same(actual, expected);
    return Object.entries(expected).every(([operator, value]) => {
      // As in MongoDB, comparing with null never matches.
      if (operator === "$lte") return actual !== null && actual <= value;
      if (operator === "$gt") return actual !== null && actual > value;
      if (operator === "$in") return value.some((item) => same(actual, item));
      assert.fail(`unknown operator ${operator}`);
    });
  });
}

function update(record, changes) {
  for (const operator of Object.keys(changes)) assert.ok(["$set", "$inc"].includes(operator), operator);
  Object.assign(record, structuredClone(changes.$set ?? {}));
  for (const [field, by] of Object.entries(changes.$inc ?? {})) record[field] += by;
}

/**
 * A collection whose operations each happen in one step, as in MongoDB, with
 * other work free to run in between. `hooks.before` and `hooks.after` run
 * around each operation and can throw, as if the server had stopped there.
 */
export function collection(name, { unique, defaults = {}, hooks, log }) {
  const rows = [];
  let nextId = name.charCodeAt(0) * 1000;

  const run = async (operation, filter, work) => {
    await null;
    log.push({ name, operation, filter });
    await hooks.before?.(name, operation, filter);
    const result = work();
    await hooks.after?.(name, operation, filter);
    return structuredClone(result);
  };
  /** A query that can be awaited, with or without `lean()`. */
  const query = (operation, filter, work) => {
    const state = { sort: {}, limit: Infinity };
    const go = () => run(operation, filter, () => work(state));
    const chain = {
      select: () => chain,
      sort: (order) => ((state.sort = order), chain),
      limit: (count) => ((state.limit = count), chain),
      lean: go,
      then: (resolve, reject) => go().then(resolve, reject),
    };
    return chain;
  };
  const insert = (document) => {
    const duplicate = unique && rows.some((row) => unique.every((field) => same(row[field], document[field])));
    if (duplicate) throw Object.assign(new Error("duplicate"), { code: 11000 });
    const row = { _id: id((nextId += 1)), ...structuredClone(defaults), ...structuredClone(document) };
    rows.push(row);
    return row;
  };
  const one = (filter) => rows.find((row) => matches(row, filter)) ?? null;
  const remove = (found) => {
    for (const row of found) rows.splice(rows.indexOf(row), 1);
    return { deletedCount: found.length };
  };

  return {
    rows,
    init: async () => {},
    create: (document) => run("create", document, () => insert(document)),
    find: (filter) =>
      query("find", filter, ({ sort, limit }) =>
        rows
          .filter((row) => matches(row, filter))
          .sort((a, b) => {
            for (const [field, direction] of Object.entries(sort)) {
              const difference = (a[field] ? +new Date(a[field]) : 0) - (b[field] ? +new Date(b[field]) : 0);
              if (difference) return difference * direction;
            }
            return 0;
          })
          .slice(0, limit)),
    findOne: (filter) => query("findOne", filter, () => one(filter)),
    exists: (filter) => run("exists", filter, () => (one(filter) ? { _id: one(filter)._id } : null)),
    countDocuments: (filter) => run("countDocuments", filter, () => rows.filter((row) => matches(row, filter)).length),
    findOneAndUpdate: (filter, changes, options = {}) =>
      query("findOneAndUpdate", filter, () => {
        const found = one(filter);
        if (options.upsert) {
          assert.deepEqual(Object.keys(changes), ["$setOnInsert"]);
          return found
            ? { lastErrorObject: { updatedExisting: true }, value: found }
            : { lastErrorObject: { updatedExisting: false }, value: insert({ ...filter, ...changes.$setOnInsert }) };
        }
        assert.equal(options.returnDocument, "after");
        if (found) update(found, changes);
        return found;
      }),
    updateOne: (filter, changes) =>
      run("updateOne", filter, () => {
        const found = one(filter);
        if (found) update(found, changes);
        return { matchedCount: found ? 1 : 0 };
      }),
    updateMany: (filter, changes) =>
      run("updateMany", filter, () => {
        const found = rows.filter((row) => matches(row, filter));
        for (const row of found) update(row, changes);
        return { matchedCount: found.length };
      }),
    deleteOne: (filter) => run("deleteOne", filter, () => remove(rows.filter((row) => matches(row, filter)).slice(0, 1))),
    deleteMany: (filter) => run("deleteMany", filter, () => remove(rows.filter((row) => matches(row, filter)))),
  };
}

/** Runs `work` once, just before or after the given operation. */
export function once(hooks, when, name, operation, work) {
  let done = false;
  hooks[when] = async (onName, onOperation) => {
    if (done || onName !== name || onOperation !== operation) return;
    done = true;
    await work();
  };
}
