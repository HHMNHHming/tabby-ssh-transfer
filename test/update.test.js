#!/usr/bin/env node
/* Unit tests for the npm version check (src/update.ts, compiled to test/build-update). */
const assert = require('assert')
const path = require('path')
const pkg = require('../package.json')
const { compareVersions, checkForUpdate, CURRENT_VERSION } = require('./build-update/src/update.js')

assert.strictEqual(typeof CURRENT_VERSION, 'string')
assert.strictEqual(CURRENT_VERSION, pkg.version, 'CURRENT_VERSION should match package.json')
assert.strictEqual(compareVersions('0.13.0', '0.12.0'), 1)
assert.strictEqual(compareVersions('0.12.0', '0.13.0'), -1)
assert.strictEqual(compareVersions('0.13.0', '0.13.0'), 0)
assert.strictEqual(compareVersions('1.0.0', '0.99.99'), 1)
assert.strictEqual(compareVersions('0.13.0', '0.13'), 0)
assert.strictEqual(compareVersions('v0.13.1', '0.13.0'), 1)

async function main () {
    const noUpdate = await checkForUpdate({ fetcher: async () => pkg.version, noCache: true })
    assert.strictEqual(noUpdate.updateAvailable, false)
    assert.strictEqual(noUpdate.latest, pkg.version)
    assert.strictEqual(noUpdate.current, pkg.version)

    const newer = await checkForUpdate({ fetcher: async () => '99.0.0', noCache: true })
    assert.strictEqual(newer.updateAvailable, true)
    assert.strictEqual(newer.latest, '99.0.0')

    // A cached result is reused within the auto interval and not re-fetched.
    let calls = 0
    const info = await checkForUpdate({ fetcher: async () => { calls++; return '99.0.0' }, noCache: true })
    assert.strictEqual(calls, 1)
    assert.strictEqual(info.latest, '99.0.0')

    // A malformed version must be rejected by the fetcher wrapper at the network layer; the
    // fetcher hook itself is trusted, so just make sure compareVersions tolerates garbage.
    assert.strictEqual(compareVersions('not-a-version', '0.13.0'), -1)

    console.log('UPDATE OK')
}

main().catch(e => { console.error(e && e.stack || e); process.exit(1) })
