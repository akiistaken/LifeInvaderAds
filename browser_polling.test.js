const { test, beforeEach, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const { startBrowserPolling, retainUnchangedRecords } = require('./web/src/lib/browser-polling.ts');

let browserDocument, browserWindow, active, online;
const original = new Map();
const settle = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };

beforeEach(() => {
    mock.timers.enable({ apis: ['setTimeout'] });
    active = true;
    online = true;
    browserDocument = new EventTarget();
    browserWindow = new EventTarget();
    Object.defineProperty(browserDocument, 'visibilityState', { get: () => active ? 'visible' : 'hidden' });
    browserDocument.hasFocus = () => active;
    for (const [name, value] of Object.entries({ document: browserDocument, window: browserWindow, navigator: { get onLine() { return online; } } })) {
        original.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
        Object.defineProperty(globalThis, name, { configurable: true, value });
    }
});

afterEach(() => {
    mock.timers.reset();
    for (const [name, descriptor] of original) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else delete globalThis[name];
    }
});

test('routine polling stops when switching to the game and refreshes on return', async () => {
    let calls = 0;
    const stop = startBrowserPolling(async () => { calls++; }, 5000);
    await settle();
    mock.timers.tick(5000);
    await settle();
    assert.equal(calls, 2);
    active = false;
    browserWindow.dispatchEvent(new Event('blur'));
    mock.timers.tick(600000);
    await settle();
    assert.equal(calls, 2);
    active = true;
    browserWindow.dispatchEvent(new Event('focus'));
    await settle();
    assert.equal(calls, 3);
    stop();
    mock.timers.tick(600000);
    await settle();
    assert.equal(calls, 3);
});

test('a visible tab also suspends polling when Chrome loses focus', async () => {
    let calls = 0;
    const stop = startBrowserPolling(async () => { calls++; }, 5000);
    await settle();
    browserDocument.hasFocus = () => false;
    browserWindow.dispatchEvent(new Event('blur'));
    mock.timers.tick(60000);
    await settle();
    assert.equal(calls, 1);
    stop();
});

test('session keepalive uses a sparse background interval and pauses offline', async () => {
    active = false;
    let calls = 0;
    const stop = startBrowserPolling(async () => { calls++; }, 30000, 300000);
    mock.timers.tick(299999);
    await settle();
    assert.equal(calls, 0);
    mock.timers.tick(1);
    await settle();
    assert.equal(calls, 1);
    online = false;
    browserWindow.dispatchEvent(new Event('offline'));
    mock.timers.tick(900000);
    await settle();
    assert.equal(calls, 1);
    online = true;
    active = true;
    browserWindow.dispatchEvent(new Event('online'));
    await settle();
    assert.equal(calls, 2);
    stop();
});

test('slow requests never overlap and cancellation refreshes with a fresh signal', async () => {
    const signals = [];
    const completions = [];
    const stop = startBrowserPolling(signal => {
        signals.push(signal);
        return new Promise(resolve => completions.push(resolve));
    }, 5000);
    mock.timers.tick(20000);
    await settle();
    assert.equal(signals.length, 1);
    active = false;
    browserWindow.dispatchEvent(new Event('blur'));
    assert.equal(signals[0].aborted, true);
    active = true;
    browserWindow.dispatchEvent(new Event('focus'));
    assert.equal(signals.length, 1);
    completions[0]();
    await settle();
    assert.equal(signals.length, 2);
    assert.equal(signals[1].aborted, false);
    stop();
    assert.equal(signals[1].aborted, true);
    completions[1]();
    await settle();
    mock.timers.tick(60000);
    assert.equal(signals.length, 2);
});

test('unchanged messages preserve state but read receipts and new messages update it', () => {
    const messages = [{ from: 'Admin', text: 'Hello', read: false, ts: 1 }];
    assert.equal(retainUnchangedRecords(messages, [{ ...messages[0] }]), messages);
    const read = [{ ...messages[0], read: true }];
    assert.equal(retainUnchangedRecords(messages, read), read);
    const incoming = [...read, { from: 'Admin', text: 'Update', read: false, ts: 2 }];
    assert.equal(retainUnchangedRecords(read, incoming), incoming);
});

test('service worker bypasses live APIs instead of caching each response', () => {
    const fs = require('node:fs');
    const vm = require('node:vm');
    const handlers = {};
    vm.runInNewContext(fs.readFileSync('./web/public/sw.js', 'utf8'), {
        URL,
        self: { location: { origin: 'http://localhost:3000' }, addEventListener: (name, handler) => { handlers[name] = handler; } },
    });
    for (const url of ['http://localhost:3000/api/auth/validate', 'http://localhost:3000/api/auth/messages', 'http://127.0.0.1:4032/sync/status']) {
        let intercepted = false;
        handlers.fetch({ request: { method: 'GET', url }, respondWith: () => { intercepted = true; } });
        assert.equal(intercepted, false, url);
    }
});
