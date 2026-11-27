// Collection lists that also work for a login without the listCollections privilege.
// The full list (with type and options) needs that privilege; without it MongoDB still allows
// { nameOnly: true, authorizedCollections: true }, which returns the collections the login can use.

const isUnauthorized = (err) => err?.code === 13 || err?.codeName === 'Unauthorized' || /not authorized|unauthorized/i.test(err?.message || '');

const listCollections = async (db) => {
  try {
    return await db.listCollections({}, { nameOnly: false, authorizedCollections: true }).toArray();
  } catch (err) {
    if (!isUnauthorized(err)) throw err;
    return db.listCollections({}, { nameOnly: true, authorizedCollections: true }).toArray();
  }
};

/** db.stats(), or a count of the collections the login can see when dbStats is not allowed. */
const databaseStats = async (db) => {
  try {
    return await db.stats();
  } catch (err) {
    if (!isUnauthorized(err)) throw err;
    const collections = await listCollections(db);
    return { collections: collections.filter((c) => c.type !== 'view').length, objects: undefined, dataSize: undefined, limited: true };
  }
};

module.exports = { listCollections, databaseStats, isUnauthorized };
