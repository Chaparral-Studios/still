// @ts-check
// Settings sync between profiles. Each "profile" is a real background.js
// running in its own VM context with its own storage.local; the profiles
// share one storage.sync, as Chrome profiles on the same account do.
const { test, expect } = require('@playwright/test');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SOURCE = fs.readFileSync(
  path.join(__dirname, '..', 'web-extension', 'background.js'), 'utf8');

const settle = () => new Promise((r) => setTimeout(r, 20));
const event = () => {
  const fns = [];
  return { addListener: (fn) => fns.push(fn), fire: (...a) => fns.forEach((fn) => fn(...a)) };
};

function pick(data, keys) {
  if (keys === null) return { ...data };
  return Object.fromEntries([].concat(keys).filter((k) => k in data).map((k) => [k, data[k]]));
}

function createAccount() {
  return { data: {}, profiles: [] };
}

function createProfile(account, local = {}) {
  const profile = { local: { ...local }, syncFails: false, online: true, tabMessages: [] };
  const onChanged = event(), onInstalled = event(), onStartup = event(), onMessage = event();
  const runtime = { onInstalled, onStartup, onMessage, lastError: undefined };

  const syncOp = (op) => (arg, cb) => setTimeout(() => {
    if (profile.syncFails) {
      runtime.lastError = { message: 'quota' };
      cb();
      runtime.lastError = undefined;
      return;
    }
    const result = op(arg);
    cb(result);
    if (result === undefined) {
      account.profiles.filter((p) => p.online).forEach((p) => p.fireSync());
    }
  }, 0);

  const chrome = {
    runtime,
    storage: {
      onChanged,
      local: {
        get: (keys, cb) => { setTimeout(() => cb(structuredClone(pick(profile.local, keys))), 0); },
        set: (data, cb) => {
          setTimeout(() => { Object.assign(profile.local, structuredClone(data)); cb(); }, 0);
        },
      },
      sync: {
        get: syncOp((keys) => pick(account.data, keys)),
        set: syncOp((data) => { Object.assign(account.data, data); }),
        remove: syncOp((keys) => { [].concat(keys).forEach((k) => delete account.data[k]); }),
      },
    },
    tabs: {
      onUpdated: event(), onRemoved: event(),
      sendMessage: (tabId, msg) => { profile.tabMessages.push(msg.type); },
    },
  };
  vm.runInNewContext(SOURCE, { chrome, setTimeout, fetch: () => Promise.reject(new Error('no network')) });

  profile.fireSync = () => onChanged.fire({}, 'sync');
  profile.install = () => onInstalled.fire({ reason: 'update' });
  profile.start = () => onStartup.fire();
  profile.send = (msg) => new Promise((resolve) => onMessage.fire(msg, {}, resolve));
  profile.toggleSite = (host) => profile.send({ type: 'toggleSite', host, tabId: 1 });
  profile.toggleEnabled = () => profile.send({ type: 'toggleEnabled', tabId: 1 });
  account.profiles.push(profile);
  return profile;
}

test.describe('settings sync', () => {
  test('allowing and un-allowing a site reaches the other profile', async () => {
    const account = createAccount();
    const a = createProfile(account), b = createProfile(account);
    a.install(); b.install(); await settle();

    await a.toggleSite('a.com'); await settle();
    expect(b.local.allowlist).toEqual(['a.com']);

    await b.toggleSite('a.com'); await settle();
    expect(a.local.allowlist).toEqual([]);
    expect(account.data).toEqual({});
  });

  test('the on/off toggle reaches the other profile, both ways', async () => {
    const account = createAccount();
    const a = createProfile(account), b = createProfile(account);
    a.install(); b.install(); await settle();

    await a.toggleEnabled(); await settle();
    expect(b.local.enabled).toBe(false);
    await b.toggleEnabled(); await settle();
    expect(a.local.enabled).toBe(true);
  });

  test('existing allowlists are combined on first sync', async () => {
    const account = createAccount();
    const a = createProfile(account, { enabled: true, allowlist: ['a.com', 'both.com'] });
    const b = createProfile(account, { enabled: true, allowlist: ['b.com', 'both.com'] });
    a.install(); await settle();
    b.install(); await settle();

    for (const p of [a, b]) {
      expect([...p.local.allowlist].sort()).toEqual(['a.com', 'b.com', 'both.com']);
    }
  });

  test('updating a switched-off profile does not switch the others off', async () => {
    const account = createAccount();
    const off = createProfile(account, { enabled: false, allowlist: [] });
    const on = createProfile(account, { enabled: true, allowlist: [] });
    off.install(); on.install(); await settle();
    expect(on.local.enabled).toBe(true);
    expect(off.local.enabled).toBe(false);
  });

  test('changes made while a profile is closed merge when it starts', async () => {
    const account = createAccount();
    const a = createProfile(account), b = createProfile(account);
    a.install(); b.install(); await settle();
    await a.toggleSite('old.com'); await settle();

    b.online = false;
    await a.toggleSite('old.com');
    await a.toggleSite('new.com'); await settle();
    expect(b.local.allowlist).toEqual(['old.com']);

    b.online = true;
    b.start(); await settle();
    expect(b.local.allowlist).toEqual(['new.com']);
  });

  test('when sync fails, local settings survive and are pushed later', async () => {
    const account = createAccount();
    const a = createProfile(account), b = createProfile(account);
    a.install(); b.install(); await settle();
    await a.toggleSite('kept.com'); await settle();

    a.syncFails = true;
    await a.toggleSite('later.com');
    await a.toggleEnabled(); await settle();
    expect(a.local.allowlist).toEqual(['kept.com', 'later.com']);
    expect(a.local.enabled).toBe(false);
    expect(b.local.enabled).toBe(true);

    a.syncFails = false;
    a.start(); await settle();
    expect(b.local.allowlist).toEqual(['kept.com', 'later.com']);
    expect(b.local.enabled).toBe(false);
  });

  test('quick successive toggles are all kept', async () => {
    const account = createAccount();
    const a = createProfile(account), b = createProfile(account);
    a.install(); b.install(); await settle();
    await Promise.all(['1.com', '2.com', '3.com'].map(a.toggleSite)); await settle();
    expect(a.local.allowlist).toEqual(['1.com', '2.com', '3.com']);
    expect([...b.local.allowlist].sort()).toEqual(['1.com', '2.com', '3.com']);
  });

  test('a change from another profile leaves open tabs alone until reload', async () => {
    const account = createAccount();
    const a = createProfile(account), b = createProfile(account);
    a.install(); b.install(); await settle();
    await a.toggleEnabled(); await settle();
    expect(a.tabMessages).toEqual(['stateChanged']);
    expect(b.tabMessages).toEqual([]);
  });
});
