import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rosterConfigFromEnv } from '../src/tools/roster-office.js'

test('office roster is opt-in and its executable and profile come only from host configuration', () => {
    assert.equal(rosterConfigFromEnv({}), undefined)
    assert.throws(() => rosterConfigFromEnv({ ZINCAPP_ROSTER_PROFILE: 'office' }))
    assert.throws(() => rosterConfigFromEnv({ ZINCAPP_ROSTER_PROFILE: 'office', ZINCAPP_ROSTER_CLI: 'zincapi' }))
    const config = rosterConfigFromEnv({ ZINCAPP_ROSTER_PROFILE: 'office', ZINCAPP_ROSTER_CLI: '/safe/zincapi' })
    assert.equal(config?.profile, 'office')
})
