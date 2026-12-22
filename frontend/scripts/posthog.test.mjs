import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import { randomUUID } from 'node:crypto';
import ts from '@typescript/typescript6';

async function harness({ consent, host = 'app.example.test', enabled = true, e2e = false } = {}) {
    const captured = [];
    const storage = new Map();
    if (consent) storage.set('whodb.analytics.consent', consent);
    const listeners = {};
    const browserStorage = {
        getItem: key => storage.get(key) ?? null,
        setItem: (key, value) => storage.set(key, value),
        removeItem: key => storage.delete(key),
    };
    const context = vm.createContext({
        AbortController, crypto: { randomUUID },
        fetch: async (...args) => { captured.push(args); },
        window: {
            location: { hostname: host }, localStorage: browserStorage, sessionStorage: browserStorage,
            addEventListener: (name, listener) => { listeners[name] = listener; },
        },
        __APP_VERSION__: '1.2.3',
    });
    const modules = new Map();
    async function synthetic(id, exports) {
        if (!modules.has(id)) {
            const module = new vm.SyntheticModule(Object.keys(exports), function () {
                for (const [key, value] of Object.entries(exports)) this.setExport(key, value);
            }, { context, identifier: id });
            modules.set(id, module);
            await module.link(() => {});
            await module.evaluate();
        }
        return modules.get(id);
    }
    async function load(name) {
        if (modules.has(name)) return modules.get(name);
        const extension = name === 'posthog' ? 'tsx' : 'ts';
        const source = readFileSync(new URL(`../src/config/${name}.${extension}`, import.meta.url), 'utf8');
        const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } });
        const module = new vm.SourceTextModule(outputText, {
            context,
            identifier: name,
            initializeImportMeta(meta) { meta.env = { MODE: 'production', VITE_POSTHOG_ENABLED: String(enabled), VITE_E2E_TEST: String(e2e), VITE_POSTHOG_DEPLOYMENT: 'test-deployment' }; },
        });
        modules.set(name, module);
        await module.link(specifier => {
            if (specifier === './features') return synthetic(specifier, { featureFlags: { sampleDatabaseTour: false } });
            if (specifier === './edition') return synthetic(specifier, { getEdition: () => 'ce' });
            return load(specifier.replace('./', ''));
        });
        return module;
    }
    const module = await load('posthog');
    await module.evaluate();
    return { api: module.namespace, captured, storage, context, listeners };
}

const product = 'whodb.analytics.consent';
const diagnostics = 'whodb.analytics.diagnostics';

async function emitBoth(h) {
    await h.api.trackFrontendEvent('ui.screen_viewed', {
        section: 'sources', sql: 'SELECT private', email: 'private@example.com', route: '/private/project',
        source: 'cli', build_edition: 'ce', client_type: 'sdk', action: { private: 1 },
    });
    await h.api.captureException(vm.runInContext('new TypeError("private info")', h.context), {page: '/private'});
}

test('no implicit grant or identifier on upgrade, even on the production host', async () => {
    for (const consent of [undefined, 'granted', 'denied', '{', '{"version":2}', '{"version":1}']) {
        const h = await harness({consent});
        const oldKey = readFileSync(new URL('../src/config/posthog.tsx', import.meta.url), 'utf8')
            .match(/const legacyStorageKey = '(ph_phc_\w+_posthog)'/)[1];
        h.storage.set(oldKey, 'legacy');
        h.storage.set('whodb.analytics.distinct_id', 'legacy');
        h.api.initializeAnalytics();
        await emitBoth(h);
        assert.equal(h.api.getStoredConsentState(), consent === 'denied' ? 'denied' : 'unknown');
        assert.equal(h.captured.length, 0);
        assert.equal(h.storage.has('whodb.analytics.distinct_id'), false);
        assert.equal(h.storage.has(oldKey), false);
        assert.equal(h.storage.has(diagnostics), false);
        if (consent === 'granted') assert.equal(h.storage.has(product), false);
    }
});

test('Nimi refuses new grants and never contacts a relay, even with the upstream flag enabled', async () => {
    const h = await harness({enabled: true});
    assert.equal(h.api.remoteAnalyticsAllowed(), false);
    assert.equal(h.api.analyticsChoiceAvailable(), false);
    h.api.setAnalyticsChoice('product', true);
    h.api.setAnalyticsChoice('diagnostics', true);
    await emitBoth(h);
    assert.equal(h.storage.has(product), false);
    assert.equal(h.storage.has(diagnostics), false);
    assert.equal(h.captured.length, 0);
    assert.equal(h.context.window.__WHODB_ANALYTICS_DEBUG__, undefined);
});

test('E2E choices keep independent identifiers and sanitized events only in local debug output', async () => {
    const h = await harness({e2e: true});
    assert.equal(h.api.remoteAnalyticsAllowed(), false);
    h.api.setAnalyticsChoice('product', true);
    await emitBoth(h);
    await h.api.trackFrontendEvent('private.custom.event');
    const debug = h.context.window.__WHODB_ANALYTICS_DEBUG__;
    assert.equal(debug.length, 1);
    const first = debug[0];
    assert.equal(first.name, 'ui.screen_viewed');
    assert.equal(first.properties.source, 'web');
    assert.equal(first.properties.build_edition, 'ce');
    assert.equal(first.properties.client_type, 'browser');
    assert.equal(first.properties.section, 'sources');
    const firstId = JSON.parse(h.storage.get(product)).id;
    h.storage.set(diagnostics, h.storage.get(product));
    assert.equal(h.api.getStoredConsentState('diagnostics'), 'unknown');
    h.api.setAnalyticsChoice('diagnostics', true);
    assert.notEqual(JSON.parse(h.storage.get(diagnostics)).id, firstId);
    h.api.setAnalyticsChoice('product', false);
    await emitBoth(h);
    assert.equal(debug.length, 2);
    assert.equal(debug[1].name, 'ui.client_failed');
    assert.equal(debug[1].properties.error_type, 'TypeError');
    assert.doesNotMatch(JSON.stringify(debug), /private|app\.whodb\.com|distinct_id/);
    h.api.clearAnalyticsGrants();
    assert.equal(h.storage.get(product), 'denied');
    assert.equal(h.storage.has(diagnostics), false);
    await emitBoth(h);
    assert.equal(debug.length, 2);
    assert.equal(h.captured.length, 0);
});

test('cross-tab withdrawal and blocked storage stop even local E2E events', async () => {
    const h = await harness({e2e: true});
    h.api.setAnalyticsChoice('product', true);
    await emitBoth(h);
    h.storage.delete(product);
    h.listeners.storage({key: null});
    assert.equal(h.api.getStoredConsentState(), 'unknown');
    await emitBoth(h);
    h.api.setAnalyticsChoice('product', true);
    h.context.window.localStorage.setItem = () => { throw Error('blocked'); };
    h.api.setAnalyticsChoice('product', false);
    h.api.setAnalyticsChoice('diagnostics', true);
    await emitBoth(h);
    assert.equal(h.context.window.__WHODB_ANALYTICS_DEBUG__.length, 1);
    assert.equal(h.captured.length, 0);
});

test('production, local, UAT and privacy signals cannot revive stored receipts', async () => {
    const seed = await harness({e2e: true});
    seed.api.setAnalyticsChoice('product', true);
    seed.api.setAnalyticsChoice('diagnostics', true);
    assert.equal(seed.storage.size, 2);
    for (const options of [{}, {enabled: false}, {host: 'uat.example.test'}, {host: 'localhost'},
        {navigator: {doNotTrack: '1'}}, {navigator: {globalPrivacyControl: true}}, {e2e: true}]) {
        const h = await harness(options);
        h.context.navigator = options.navigator;
        for (const [key, value] of seed.storage) h.storage.set(key, value);
        h.api.initializeAnalytics();
        await emitBoth(h);
        assert.equal(h.captured.length, 0);
        assert.equal(h.api.getStoredConsentState(), options.e2e ? 'granted' : 'unknown');
        assert.equal(h.context.window.__WHODB_ANALYTICS_DEBUG__?.length ?? 0, options.e2e ? 2 : 0);
    }
});

test('crash sources receive only withdrawal requests, even after explicit opt-in', async () => {
    for (const platform of ['ios', 'android']) {
        for (const options of [{enabled: false}, {host: 'localhost'}, {e2e: true}, {}]) {
            const h = await harness(options);
            const grants = [];
            const reports = {take: async since => {
                grants.push(since);
                return {kind: 'crash', message: 'sensitive', frames: ['WhoDB+123', '/private/path']};
            }};
            h.api.setMobileAppPlatform(platform);
            h.api.installCrashReporting(reports, '1.2.3');
            h.api.setAnalyticsChoice('product', true);
            h.api.setAnalyticsChoice('diagnostics', true);
            h.api.setAnalyticsChoice('crashes', true);
            await new Promise(resolve => setImmediate(resolve));
            h.api.setAnalyticsChoice('crashes', false);
            h.api.clearAnalyticsGrants();
            assert.deepEqual(grants, [0]);
            assert.equal(h.captured.length, 0);
        }
    }
});

test('paused builds, privacy signals and old receipts cannot restore a native grant', async () => {
    for (const reason of ['paused', 'privacy', 'old', 'wrong-purpose']) {
        const h = await harness({enabled: reason !== 'paused'});
        if (reason === 'privacy') h.context.navigator = {globalPrivacyControl: true};
        const key = 'whodb.analytics.crashes';
        const prior = {version: 2, purpose: reason === 'wrong-purpose' ? 'product' : 'crashes', grantedAt: Date.now()};
        h.storage.set(key, reason === 'old' ? 'granted' : JSON.stringify(prior));
        const calls = [];
        h.api.setMobileAppPlatform('android');
        h.api.installCrashReporting({take: async since => { calls.push(since); return {kind: 'crash'}; }}, '1.2.3');
        h.context.navigator = {};
        h.listeners.online();
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(calls, [0]);
        assert.equal(h.captured.length, 0);
    }
});
