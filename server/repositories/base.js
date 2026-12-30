const { supabase, isConfigured } = require('../config/supabase');
const { store } = require('../data/store');

class BaseRepository {
  /**
   * @param {string} tableName - PostgreSQL table name in Supabase
   * @param {string} collectionName - Local fallback store collection name
   * @param {Object} [mapper] - Optional { toDomain, toDatabase } conversion functions
   */
  constructor(tableName, collectionName, mapper = null) {
    this.tableName = tableName;
    this.collectionName = collectionName || tableName;
    this.mapper = mapper;
    this.hasWarned = false;
  }

  get client() {
    if (this.remoteDisabled) return null;
    if (process.env.CANOPY_ISOLATE_STORE === 'true' || process.env.NODE_ENV === 'test') return null;
    if (!this.isStrictProduction() && global.__canopySupabaseCircuitUntil && Date.now() < global.__canopySupabaseCircuitUntil) {
      return null;
    }
    return isConfigured() ? supabase : null;
  }

  withTimeout(promise, ms = 2500) {
    return Promise.race([
      promise,
      new Promise((_, reject) => setTimeout(() => reject(new Error(`Supabase ${this.tableName} query timed out after ${ms}ms`)), ms))
    ]);
  }

  isStrictProduction() {
    return process.env.NODE_ENV === 'production' && process.env.SUPABASE_STRICT_PROD === 'true';
  }

  mapToDomain(item) {
    if (!item) return null;
    return this.mapper && typeof this.mapper.toDomain === 'function'
      ? this.mapper.toDomain(item)
      : item;
  }

  mapToDatabase(item) {
    if (!item) return null;
    return this.mapper && typeof this.mapper.toDatabase === 'function'
      ? this.mapper.toDatabase(item)
      : item;
  }

  handleFailure(operation, err) {
    if (this.isStrictProduction()) {
      const error = new Error(`[Database Error] Supabase is required in strict production. Operation failed: ${err.message}`);
      error.statusCode = 503;
      error.operational = true;
      throw error;
    }
    if (err.message && (err.message.includes('schema cache') || err.message.includes('relation') || err.message.includes('does not exist'))) {
      this.remoteDisabled = true;
    }
    if (err.message && (err.message.includes('timed out') || err.message.includes('fetch failed') || err.message.includes('ECONNREFUSED'))) {
      global.__canopySupabaseCircuitUntil = Date.now() + 60000;
    }
    if (!this.hasWarned) {
      console.warn(`[Repository:${this.tableName}] Remote ${operation} deferred to resilient store:`, err.message);
      this.hasWarned = true;
    }
  }

  async find(filterFn = null, options = {}) {
    if (this.client) {
      try {
        let query = this.client.from(this.tableName).select(options.select || '*');
        if (options.eq) {
          for (const [col, val] of Object.entries(options.eq)) {
            query = query.eq(col, val);
          }
        }
        if (options.order) {
          query = query.order(options.order.column, { ascending: options.order.ascending ?? true });
        }
        if (options.limit) query = query.limit(options.limit);
        const { data, error } = await this.withTimeout(query);
        if (error) {
          this.handleFailure('find', error);
        } else if (Array.isArray(data)) {
          const domainItems = data.map(d => this.mapToDomain(d));
          return filterFn ? domainItems.filter(filterFn) : domainItems;
        }
      } catch (err) {
        this.handleFailure('find', err);
      }
    } else if (this.isStrictProduction()) {
      const error = new Error(`[Database Error] Supabase database client is not configured in strict production.`);
      error.statusCode = 503;
      throw error;
    }

    // Resilient local store fallback
    const rawItems = store.getCollection(this.collectionName);
    const domainItems = rawItems.map(item => this.mapToDomain(item));
    return filterFn ? domainItems.filter(filterFn) : domainItems;
  }

  async findOne(predicate, options = {}) {
    const queryEq = options.eq || (options.id ? { id: options.id } : null);
    if (this.client && queryEq) {
      try {
        let query = this.client.from(this.tableName).select(options.select || '*');
        for (const [col, val] of Object.entries(queryEq)) {
          query = query.eq(col, val);
        }
        const { data, error } = await this.withTimeout(query.maybeSingle());
        if (error) {
          this.handleFailure('findOne', error);
        } else if (data) {
          return this.mapToDomain(data);
        }
      } catch (err) {
        this.handleFailure('findOne', err);
      }
    } else if (this.client && typeof predicate === 'function') {
      try {
        const allItems = await this.find();
        const found = allItems.find(predicate);
        if (found) return found;
      } catch (err) {
        this.handleFailure('findOne', err);
      }
    } else if (this.isStrictProduction()) {
      const error = new Error(`[Database Error] Supabase database is required for findOne in strict production.`);
      error.statusCode = 503;
      throw error;
    }

    const raw = store.getItem(this.collectionName, predicate);
    return raw ? this.mapToDomain(raw) : null;
  }

  async findById(id) {
    if (!id) return null;
    return this.findOne(item => item.id === id, { eq: { id } });
  }

  async create(item) {
    const dbPayload = this.mapToDatabase(item) || item;

    if (this.client) {
      try {
        const { data, error } = await this.client.from(this.tableName).insert(dbPayload).select().single();
        if (error) {
          this.handleFailure('create', error);
        } else if (data) {
          const domain = this.mapToDomain(data);
          store.addItem(this.collectionName, domain);
          return domain;
        }
      } catch (err) {
        this.handleFailure('create', err);
      }
    } else if (this.isStrictProduction()) {
      const error = new Error(`[Database Error] Supabase database is required for create in strict production.`);
      error.statusCode = 503;
      throw error;
    }

    const domainItem = this.mapToDomain(item) || item;
    store.addItem(this.collectionName, domainItem);
    return domainItem;
  }

  async update(predicate, updates, options = {}) {
    const dbUpdates = this.mapToDatabase(updates) || updates;

    if (this.client && options.eq) {
      try {
        let query = this.client.from(this.tableName).update(dbUpdates);
        for (const [col, val] of Object.entries(options.eq)) {
          query = query.eq(col, val);
        }
        const { data, error } = await query.select().maybeSingle();
        if (error) {
          this.handleFailure('update', error);
        } else if (data) {
          const domain = this.mapToDomain(data);
          store.updateItem(this.collectionName, predicate, domain);
          return domain;
        }
      } catch (err) {
        this.handleFailure('update', err);
      }
    } else if (this.isStrictProduction()) {
      const error = new Error(`[Database Error] Supabase database is required for update in strict production.`);
      error.statusCode = 503;
      throw error;
    }

    const updated = store.updateItem(this.collectionName, predicate, updates);
    return updated ? this.mapToDomain(updated) : null;
  }

  async delete(predicate, options = {}) {
    if (this.client && options.eq) {
      try {
        let query = this.client.from(this.tableName).delete();
        for (const [col, val] of Object.entries(options.eq)) {
          query = query.eq(col, val);
        }
        const { error } = await query;
        if (error) {
          this.handleFailure('delete', error);
        } else {
          store.deleteItem && store.deleteItem(this.collectionName, predicate);
          return true;
        }
      } catch (err) {
        this.handleFailure('delete', err);
      }
    } else if (this.isStrictProduction()) {
      const error = new Error(`[Database Error] Supabase database is required for delete in strict production.`);
      error.statusCode = 503;
      throw error;
    }

    return store.deleteItem ? store.deleteItem(this.collectionName, predicate) : true;
  }
}

module.exports = { BaseRepository };
