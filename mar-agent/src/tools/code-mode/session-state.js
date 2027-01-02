// Evaluated once in a private QuickJS realm. It owns LRU, byte accounting and
// the checkpoint journal. No model object, callback or tool binding lives here.
export function createSessionState(initial, order, limits) {
  'use strict';
  const entries = new Map();
  const recency = new Set(order ?? initial.map((e) => e.key));
  const touches = new Set();
  let bytes = 2,
    serial = 0,
    journal = [],
    epoch = 0;
  const invalid = (message) => {
    throw Object.assign(new TypeError(message), { code: 'MAR_AGENT_TOOL_INPUT_INVALID' });
  };
  function size(text) {
    let n = 0;
    for (let i = 0; i < text.length; i++) {
      const c = text.codePointAt(i);
      n += c < 128 ? 1 : c < 2048 ? 2 : c <= 65535 ? 3 : 4;
      if (c > 65535) i++;
    }
    return n;
  }
  const check = (key) => {
    if (typeof key !== 'string' || !key || size(key) > limits.stateKeyBytes)
      invalid('State key is invalid or too large.');
  };
  const slot = (entry, id) => ({
    entry,
    id,
    raw: JSON.stringify(entry.value),
    size: size(JSON.stringify(entry))
  });
  for (const e of initial) {
    const item = slot(e, ++serial);
    bytes += item.size + (entries.size ? 1 : 0);
    entries.set(e.key, item);
  }
  let base = new Map(entries);
  const record = (op) => {
    if (journal?.length === limits.stateMutations) journal = null;
    journal?.push(op);
  };
  const touch = (key) => {
    for (const set of [recency, touches]) {
      set.delete(key);
      set.add(key);
    }
  };
  function remove(key) {
    const old = entries.get(key);
    if (!old) return false;
    epoch++;
    entries.delete(key);
    recency.delete(key);
    touches.delete(key);
    bytes -= old.size + (entries.size ? 1 : 0);
    return true;
  }
  function put(key, kind, raw, id) {
    check(key);
    if (size(raw) > limits.stateValueBytes) invalid('State value is too large.');
    const entry = { key, value: JSON.parse(raw), ...(kind ? { kind } : {}) };
    const old = entries.get(key);
    const item = slot(entry, id ?? ++serial);
    if (item.size + 2 > limits.stateTotalBytes)
      invalid('State entry exceeds the total byte limit.');
    const victim =
      !old && entries.size === limits.stateEntries ? recency.values().next().value : undefined;
    if (victim !== undefined) remove(victim);
    if (old) bytes -= old.size;
    bytes += item.size + (!old && entries.size ? 1 : 0);
    entries.set(key, item);
    touch(key);
    while (bytes > limits.stateTotalBytes) {
      journal = null;
      remove(recency.values().next().value);
    }
    record({ operation: 'set', ...entry, ...(victim !== undefined ? { evictedKey: victim } : {}) });
    return item;
  }
  // Walk descriptors rather than invoking toJSON or accessors. Paths are a
  // side table: even data shaped like a function marker stays inert.
  function encode(value, restored, plain, isProxy) {
    const slots = [],
      paths = [],
      seen = new Set();
    let nodes = 0;
    function visit(v, path, parent) {
      if (++nodes > limits.stateValueBytes) invalid('State value is too large.');
      if (typeof v === 'function') {
        if (plain) invalid('Automatic data bindings cannot contain functions.');
        const source = Function.prototype.toString.call(v);
        if (restored)
          slots.push({
            parent,
            key: path[path.length - 1],
            source,
            known: WeakSet.prototype.has.call(restored, v)
          });
        paths.push(path);
        return source;
      }
      if (plain && typeof v === 'number' && !Number.isFinite(v))
        invalid('Expected a finite number.');
      if (v === null || typeof v === 'string' || typeof v === 'boolean' || typeof v === 'number')
        return v;
      if (typeof v !== 'object') invalid('State cannot store ' + typeof v + '.');
      if (plain && isProxy(v)) invalid('Automatic data bindings cannot contain proxies.');
      if (seen.has(v)) invalid('State cannot store circular references.');
      seen.add(v);
      const array = Array.isArray(v);
      const copy = array ? [] : Object.create(null);
      if (
        plain &&
        !array &&
        Object.getPrototypeOf(v) !== plain &&
        Object.getPrototypeOf(v) !== null
      )
        invalid('Only plain data objects can be retained.');
      if (array && v.length > limits.stateValueBytes) invalid('State value is too large.');
      if (array) copy.length = v.length;
      for (const name of Object.keys(v)) {
        const d = Object.getOwnPropertyDescriptor(v, name);
        if (!d || !('value' in d)) invalid('State cannot contain accessors.');
        if (array && (String(name >>> 0) !== name || +name >= v.length))
          invalid('State arrays require indexed properties.');
        copy[name] = visit(d.value, [...path, name], v);
      }
      seen.delete(v);
      return copy;
    }
    const data = visit(value, []);
    return {
      slots,
      kind: paths.length ? 'tree' : undefined,
      raw: JSON.stringify(paths.length ? [data, paths] : data)
    };
  }
  return {
    encode,
    put,
    peek: (key) => entries.get(key),
    epoch: () => epoch,
    read(key) {
      check(key);
      if (entries.has(key)) touch(key);
      return entries.get(key);
    },
    keys: () => JSON.stringify([...recency]),
    has(key) {
      check(key);
      return entries.has(key);
    },
    del(key) {
      check(key);
      if (!remove(key)) return false;
      record({ operation: 'delete', key });
      return true;
    },
    take() {
      if (!journal) {
        journal = [];
        for (const [key, v] of base)
          if (entries.get(key) !== v) journal.push({ operation: 'delete', key });
        for (const [key, v] of entries)
          if (base.get(key) !== v) journal.push({ operation: 'set', ...v.entry });
      }
      const result = JSON.stringify({ stateMutations: journal, stateTouches: [...touches] });
      base = new Map(entries);
      journal = [];
      touches.clear();
      return result;
    }
  };
}

// Runs inside each cell, not Node. Only JSON and source strings enter this
// realm. Recompile here so functions resolve tools and globals of the caller.
export function bindCellState(owner, compile, assignments, isProxy) {
  'use strict';
  const { parse, stringify } = JSON;
  const { keys, defineProperty, getOwnPropertyDescriptor: descriptor, hasOwn } = Object;
  const isArray = Array.isArray;
  const source = Function.prototype.call.bind(Function.prototype.toString);
  const cache = Object.create(null);
  // Identical source can hide a newly assigned closure. Only reuse functions
  // already restored in this cell, never a function from the shared snapshot.
  const restored = new WeakSet();
  const remember = restored.add.bind(restored);
  let epoch = owner.epoch();
  // Keep local aliases alive only for live slots. An insertion loop can evict
  // many more keys than the configured state limit before its first await.
  function prune() {
    if (epoch === owner.epoch()) return;
    epoch = owner.epoch();
    const names = keys(cache);
    for (let i = 0; i < names.length; i++) {
      const key = names[i];
      if (owner.peek(key)?.id !== cache[key].item.id) delete cache[key];
    }
  }
  const invalid = (message) => {
    throw Object.assign(new TypeError(message), { code: 'MAR_AGENT_TOOL_INPUT_INVALID' });
  };
  function invoke(method, ...args) {
    try {
      return owner[method](...args);
    } catch (error) {
      invalid(error.message);
    }
  }
  function unpack(raw, kind) {
    const data = parse(raw);
    if (kind === 'function') return compile(data);
    if (kind !== 'tree') return data;
    const root = data[0],
      paths = data[1];
    for (let i = 0; i < paths.length; i++) {
      const path = paths[i];
      let parent = root;
      for (let j = 0; j < path.length; j++) {
        const key = path[j];
        if (!parent || typeof parent !== 'object' || !hasOwn(parent, key))
          invalid('Invalid state function path.');
        if (j + 1 === path.length) {
          parent[key] = compile(parent[key]);
          remember(parent[key]);
        } else parent = parent[key];
      }
    }
    return root;
  }
  // Keep aliases to live objects and arrays across waits. Root replacements
  // get a fresh generation so references to a deleted object stay detached.
  function reconcile(prior, next) {
    if (
      !prior ||
      !next ||
      typeof prior !== 'object' ||
      typeof next !== 'object' ||
      isArray(prior) !== isArray(next)
    )
      return next;
    const names = keys(prior);
    for (let i = 0; i < names.length; i++) if (!hasOwn(next, names[i])) delete prior[names[i]];
    if (isArray(next)) prior.length = next.length;
    const incoming = keys(next);
    for (let i = 0; i < incoming.length; i++) {
      const k = incoming[i];
      const value = reconcile(descriptor(prior, k)?.value, next[k]);
      defineProperty(prior, k, {
        __proto__: null,
        value,
        writable: true,
        enumerable: true,
        configurable: true
      });
    }
    return prior;
  }
  function read(key, automatic = false) {
    const item = invoke('read', key);
    if (!item) {
      delete cache[key];
      return undefined;
    }
    if (cache[key]?.item !== item) {
      const value = unpack(item.raw, item.entry.kind);
      cache[key] = { item, value, automatic: automatic && !item.entry.kind };
    }
    return cache[key].value;
  }
  function write(key, value, dataPrototype) {
    let raw, kind;
    if (typeof value === 'function') {
      kind = 'function';
      raw = stringify(source(value));
      value = compile(value);
    } else {
      ({ raw, kind } = invoke('encode', value, undefined, dataPrototype, isProxy));
      if (kind) value = reconcile(value, unpack(raw, kind));
    }
    const item = invoke('put', key, kind, raw);
    prune();
    cache[key] = { item, value };
    return true;
  }
  const legacy = Object.freeze({
    __proto__: null,
    get: read,
    set: (key, value) => {
      write(key, value);
    },
    keys: () => parse(owner.keys()),
    has: (key) => invoke('has', key),
    delete: (key) => {
      const removed = invoke('del', key);
      delete cache[key];
      return removed;
    }
  });
  const has = (key) => typeof key === 'string' && legacy.has(key);
  // Existing stored functions may reference the old explicit API. It is
  // not needed to declare, read, or update ordinary REPL bindings.
  globalThis.state = new Proxy(Object.create(null), {
    __proto__: null,
    get: (_, key) => {
      if (typeof key !== 'string') return undefined;
      const v = read(key);
      return v === undefined ? legacy[key] : v;
    },
    set: (_, key, value) => write(key, value),
    has: (_, key) => has(key),
    deleteProperty: (_, key) => {
      if (typeof key === 'string') legacy.delete(key);
      return true;
    },
    ownKeys: legacy.keys,
    getOwnPropertyDescriptor: (_, key) =>
      has(key)
        ? {
            __proto__: null,
            configurable: true,
            enumerable: true,
            get: () => read(key),
            set: (value) => write(key, value)
          }
        : undefined,
    defineProperty: () => false,
    preventExtensions: () => false,
    setPrototypeOf: () => false
  });
  // Accessors are lazy: enumerating bindings on startup must neither touch
  // the LRU nor compile old functions. Never shadow runtime capabilities.
  const plain = Object.prototype;
  const reserved = new Set([
    ...Object.getOwnPropertyNames(globalThis),
    'tools',
    'observe',
    'cell',
    'state'
  ]);
  const isReserved = reserved.has.bind(reserved);
  const usable = (key) => !isReserved(key) && key[0] !== '<' && key[0] !== '@';
  const retain = (key, value) => {
    try {
      write(key, value, plain);
    } catch (error) {
      // Non-portable or oversize locals remain usable in this cell. A
      // redeclaration must not bring back a previous value on the next cell.
      if (error.code !== 'MAR_AGENT_TOOL_INPUT_INVALID') throw error;
      if (owner.peek(key)) legacy.delete(key);
    }
  };
  for (const key of legacy.keys()) {
    if (!usable(key)) continue;
    defineProperty(globalThis, key, {
      __proto__: null,
      // Keep the actual JS value (including a Promise, closure or original
      // tool result) until the cell ends. Only the checkpoint is portable.
      get: () => (hasOwn(assignments, key) ? assignments[key] : read(key, true)),
      set: (value) => {
        // The old object may still have local aliases. Do not flush their
        // later edits into the shared slot on a subsequent suspension.
        delete cache[key];
        assignments[key] = value;
      }
    });
  }
  return (flush, bindings) => {
    const names = keys(cache);
    let failure;
    for (let i = 0; i < names.length; i++) {
      const key = names[i],
        local = cache[key];
      if (!local) continue;
      const item = owner.peek(key);
      if (!item || item.id !== local.item.id) {
        delete cache[key];
        continue;
      }
      if (!local.value || typeof local.value !== 'object') continue;
      if (!flush) {
        if (local.item !== item) {
          local.value = reconcile(local.value, unpack(item.raw, item.entry.kind));
          local.item = item;
        }
        continue;
      }
      if (local.item !== item) continue;
      try {
        const { raw, kind, slots } = invoke(
          'encode',
          local.value,
          restored,
          local.automatic ? plain : undefined,
          isProxy
        );
        const changed = raw !== item.raw || kind !== item.entry.kind;
        for (let j = 0; j < slots.length; j++) {
          const slot = slots[j];
          if (changed || !slot.known) slot.fn = compile(slot.source);
        }
        // Only patch new functions after the entire tree passed validation. Rewriting
        // sibling data could fill array holes or redefine frozen properties.
        for (let j = 0; j < slots.length; j++) {
          const slot = slots[j];
          if (slot.known) continue;
          remember(slot.fn);
          defineProperty(slot.parent, slot.key, { __proto__: null, value: slot.fn });
        }
        if (!changed) continue;
        if (owner.peek(key) === item) local.item = invoke('put', key, kind, raw, item.id);
      } catch (error) {
        if (local.automatic && error.code === 'MAR_AGENT_TOOL_INPUT_INVALID') {
          // Unsupported edits can still be used or repaired after an await.
          if (bindings && owner.peek(key) === item) legacy.delete(key);
        } else failure ??= error;
      }
    }
    if (failure) throw failure;
    if (bindings) {
      const declared = keys(bindings);
      for (let i = 0; i < declared.length; i++) {
        const name = declared[i];
        if (usable(name)) retain(name, bindings[name]);
      }
    }
  };
}
