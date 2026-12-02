import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { archiveDay as archiveDayContract } from '../src/tools/presencia-contract.js'
import { OfficePresencia } from '../src/tools/presencia-office.js'
import { registerOfficePresencia } from '../src/tools/presencia.js'

const { ConfigurationChange, AssistedPunch } = JSON.parse(await readFile('test/fixtures/presencia-b0-b2.json', 'utf8'))
const requestId = AssistedPunch.requestId
const identity = { companyId: 42, cif: 'B12345678', userName: 'office-user', apiBaseUrl: 'https://api.example.test' }
const review = {
    requestId, kind: 'ASSISTED_PUNCH', employeeId: 17, workDate: '2026-11-26',
    revision: 'revision-2', digest: 'a'.repeat(64), proof: 'synthetic-opaque-proof',
    expiresAt: '2026-11-26T10:00:00Z', proposal: AssistedPunch,
}
const workDate = '2026-11-26'
const when = '2026-11-26T07:00:00Z'
const solicitudId = '96c9f542-e0dc-4e47-ba79-68df22c87616'
const movementId = '196e77b0-8e64-41a9-a723-23280787bb29'
const exitMovementId = '28f296cc-93ff-4cf4-ac32-fad95218f783'
const schedule = { kind: 'SHIFT', zone: 'Europe/Madrid', start: when, end: '2026-11-26T15:00:00Z' }
const movement = { action: 'ENTRY', at: when, place: { kind: 'CENTER', clientId: 0, centerId: 0 } }
const exitMovement = { action: 'EXIT', at: schedule.end, place: { kind: 'REMOTE' } }
const correction = {
    requestId, expectedRevision: review.revision, reason: 'Entrada omitida', change: { kind: 'ADD', movement },
}
const dayRequest = {
    id: solicitudId, employeeId: 17, workDate, reason: 'Falta la entrada', createdAt: when, status: 'PENDING',
}

async function setup(t: TestContext, response: unknown, envelope?: unknown, cliError?: string, artifact?: Buffer, artifactShape?: 'symlink' | 'public') {
    const directory = await mkdtemp(join(tmpdir(), "zincapp-presencia-'"))
    t.after(() => rm(directory, { recursive: true }))
    const executable = join(directory, 'zincapi')
    const stateDir = join(directory, 'presencia')
    const callsPath = join(directory, 'calls')
    const fakeCLI = `#!${process.execPath}
const { appendFileSync, readFileSync, symlinkSync, writeFileSync } = require('node:fs')
const args = process.argv.slice(2)
const flag = name => args.find(arg => arg.startsWith('--' + name + '='))?.slice(name.length + 3)
const input = flag('input') ? JSON.parse(readFileSync(flag('input'), 'utf8')) : null
appendFileSync(${JSON.stringify(callsPath)}, JSON.stringify({ args, input }) + '\\n')
const error = ${JSON.stringify(cliError ?? null)}
if (error) {
    console.error(error)
    process.exit(1)
}
const envelope = ${JSON.stringify(envelope ?? null)}
const artifact = ${JSON.stringify(artifact?.toString('base64') ?? null)}
if (flag('output') && (envelope || artifact)) {
    const shape = ${JSON.stringify(artifactShape ?? null)}
    const path = flag('output')
    const bytes = artifact ? Buffer.from(artifact, 'base64') : JSON.stringify(envelope)
    if (shape === 'symlink') {
        writeFileSync(path + '.other', bytes, { mode: 0o600, flag: 'wx' })
        symlinkSync(path + '.other', path)
    } else {
        writeFileSync(path, bytes, { mode: shape === 'public' ? 0o644 : 0o600, flag: 'wx' })
    }
}
console.log(JSON.stringify(${JSON.stringify(response)}))
`
    await writeFile(executable, fakeCLI, { mode: 0o700 })
    const server = new McpServer({ name: 'office', version: '1.0.0' })
    const client = new Client({ name: 'test', version: '1.0.0' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    registerOfficePresencia(server, new OfficePresencia({ executable, profile: 'trusted-office', stateDir }))
    await server.connect(serverTransport)
    await client.connect(clientTransport)
    t.after(() => client.close())
    return {
        async call(name: string, args: Record<string, unknown>) {
            const response = await client.callTool({ name: 'attendance_presencia_' + name, arguments: args })
            const components = response.content as { text?: string }[]
            const text = components[0]?.text ?? ''
            return response.isError ? { error: text } : { data: JSON.parse(text) }
        },
        async calls() {
            return await readFile(callsPath, 'utf8').then(raw => raw.trim().split('\n').map(line => JSON.parse(line)))
        },
        stateDir,
    }
}

test('reads configuration for the selected employee using the fixed CLI profile', async t => {
    const configuration = {
        employeeId: 17, revision: 'revision-2',
        periods: [{ effectiveFrom: '2026-11-26', mode: 'VOLUNTARY', allowRemote: true, requireGps: true, centers: [] }],
    }
    const { call, calls } = await setup(t, configuration)
    assert.deepEqual(await call('configuration_get', { employeeId: 17 }), { data: configuration })
    assert.deepEqual(await calls(), [{ args: [
        '--profile=trusted-office', '--json', 'attendance', 'presencia', 'configuration', 'get', '--employee-id=17',
    ], input: null }])
})

test('prepares an exact configuration proposal with a private interactive handoff', async t => {
    const configured = { ...review, kind: 'CONFIGURE', proposal: ConfigurationChange }
    const { call, calls } = await setup(t, configured, { schemaVersion: 1, identity, review: configured })
    const result = await call('configuration_preview', { employeeId: 17, change: ConfigurationChange })
    const { proof, ...visible } = configured
    assert.deepEqual(result.data.review, visible)
    assert.equal(result.data.identity.companyId, 42)
    assert.equal(result.data.identity.userName, 'office-user')
    assert.match(result.data.terminalCommand, /attendance presencia configuration apply --proposal=/)
    assert.ok(result.data.terminalCommand.includes("'\"" + "'\"" + "'"))
    assert.doesNotMatch(JSON.stringify(result.data), /synthetic-opaque-proof|--yes/)
    const { proposalPath } = result.data
    assert.equal((await lstat(proposalPath)).mode & 0o777, 0o600)
    assert.equal((await lstat(dirname(proposalPath))).mode & 0o777, 0o700)
    assert.deepEqual(await readdir(dirname(proposalPath)), ['proposal.json'])
    assert.deepEqual(await calls(), [{ args: [
        '--profile=trusted-office', '--json', 'attendance', 'presencia', 'configuration', 'preview', '--employee-id=17',
        '--input=' + join(dirname(proposalPath), 'input.json'), '--output=' + proposalPath,
    ], input: ConfigurationChange }])
})

test('preserves the exact subject, center, action and reason on assisted preview', async t => {
    const { call, calls } = await setup(t, review, { schemaVersion: 1, identity, review })
    const result = await call('assist_preview', { punch: AssistedPunch })
    assert.deepEqual(result.data.review.proposal, AssistedPunch)
    assert.match(result.data.terminalCommand, /attendance presencia assist apply --proposal=/)
    const [command] = await calls()
    assert.deepEqual(command.args.slice(0, 6), ['--profile=trusted-office', '--json', 'attendance', 'presencia', 'assist', 'preview'])
    assert.deepEqual(command.input, AssistedPunch)
})

test('preserves the default company center when previewing a punch', async t => {
    const punch = { ...AssistedPunch, place: { kind: 'CENTER', clientId: 0, centerId: 0 } }
    const localReview = { ...review, proposal: punch }
    const { call, calls } = await setup(t, localReview, { schemaVersion: 1, identity, review: localReview })
    const result = await call('assist_preview', { punch })
    assert.deepEqual(result.data?.review.proposal.place, { kind: 'CENTER', clientId: 0, centerId: 0 })
    assert.deepEqual((await calls())[0].input.place, { kind: 'CENTER', clientId: 0, centerId: 0 })
})

test('rejects GPS and caller-supplied CLI overrides before any child process', async t => {
    const { call, calls } = await setup(t, review)
    assert.ok((await call('assist_preview', { punch: { ...AssistedPunch, gps: {} } })).error)
    assert.ok((await call('assist_preview', { punch: { ...AssistedPunch, place: { kind: 'REMOTE', latitude: 12 } } })).error)
    assert.ok((await call('assist_preview', { punch: AssistedPunch, executable: '/some/other/zincapi', yes: true })).error)
    assert.ok((await call('configuration_get', { employeeId: 17, profile: 'other' })).error)
    assert.ok((await call('configuration_preview', { employeeId: 17, change: { ...ConfigurationChange, effectiveFrom: '2026-02-30' } })).error)
    await assert.rejects(calls, { code: 'ENOENT' })
})

test('discards a handoff whose saved review differs from the one returned by the CLI', async t => {
    const { call, stateDir } = await setup(t, review, {
        schemaVersion: 1, identity, review: { ...review, digest: 'b'.repeat(64) },
    })
    assert.ok((await call('assist_preview', { punch: AssistedPunch })).error)
    assert.deepEqual(await readdir(stateDir), [])
})

test('rejects an existing proposal root with access for other local users', async t => {
    const { call, calls, stateDir } = await setup(t, review)
    await mkdir(stateDir, { mode: 0o755 })
    assert.ok((await call('assist_preview', { punch: AssistedPunch })).error)
    await assert.rejects(calls, { code: 'ENOENT' })
})

for (const outcome of ['NOT_OBSERVED', 'CONFIRMED', 'REJECTED', 'CANCELLED']) {
    test(`A9 returns ${outcome} in a single result lookup`, async t => {
        const receipt = { requestId, outcome, kind: outcome === 'NOT_OBSERVED' ? null : 'ASSISTED_PUNCH' }
        const { call, calls } = await setup(t, receipt)
        assert.deepEqual(await call('operation', { requestId }), { data: receipt })
        assert.deepEqual(await calls(), [{ args: [
            '--profile=trusted-office', '--json', 'attendance', 'presencia', 'operation', 'get', '--request-id=' + requestId,
        ], input: null }])
    })
}

test('rejects a receipt returned for a different UUID', async t => {
    const { call } = await setup(t, { requestId: '96c9f542-e0dc-4e47-ba79-68df22c87616', outcome: 'CONFIRMED' })
    assert.ok((await call('operation', { requestId })).error)
})

test('authorization and transient CLI errors remain errors without exposing stderr', async t => {
    for (const code of [403, 409, 503]) {
        const { call } = await setup(t, null, `unused`, `HTTP ${code}: sensitive-session-detail`)
        const { error } = await call('operation', { requestId })
        assert.match(error ?? '', new RegExp(String(code)))
        assert.doesNotMatch(error ?? '', /sensitive-session-detail|REJECTED/)
    }
})

test('lists office days with the exact date, filters and opaque cursor', async t => {
    const result = {
        date: workDate, zone: 'Europe/Madrid', asOf: when,
        rows: [{ employeeId: 17, name: 'Empleado de prueba', status: 'MISSING', schedule, pendingRequests: 1 }],
        counts: { total: 4, byStatus: { MISSING: 4 } }, nextCursor: 'page-2',
    }
    const { call, calls } = await setup(t, result)
    assert.deepEqual(await call('days_list', {
        date: workDate, q: 'Empleado', clientId: 0, centerId: 0, view: 'REQUESTS', status: 'MISSING',
        cursor: 'opaque+/=', limit: 25,
    }), { data: result })
    assert.deepEqual(await calls(), [{ args: [
        '--profile=trusted-office', '--json', 'attendance', 'presencia', 'days', 'list',
        '--date=' + workDate, '--q=Empleado', '--client-id=0', '--center-id=0',
        '--view=REQUESTS', '--status=MISSING', '--cursor=opaque+/=', '--limit=25',
    ], input: null }])
})

const mealSchedule = { ...schedule, mealExitAfter: '14:00', unpaidBreakMinutes: 30 }

test('preserves the pending meal and deduction schedule in office days', async t => {
    const result = {
        date: workDate, zone: 'Europe/Madrid', asOf: '2026-11-26T16:00:00Z',
        rows: [{ employeeId: 17, name: 'Empleado de prueba', status: 'CLOSED', schedule: mealSchedule,
            lastPunch: { action: 'EXIT', at: schedule.end }, pendingRequests: 0, mealPending: true }],
        counts: { total: 1, byStatus: { CLOSED: 1 } },
    }
    const { call } = await setup(t, result)
    assert.deepEqual(await call('days_list', { date: workDate, view: 'PENDING' }), { data: result })
})

test('returns the complete office day for the exact person and logical date', async t => {
    const result = {
        employeeId: 17, name: 'Empleado de prueba', workDate, zone: 'Europe/Madrid', revision: review.revision,
        status: 'CLOSED', schedule, totals: { confirmedMs: 28800000, provisionalMs: 0, breakMs: 0 },
        movements: [
            { id: movementId, ...movement, origin: 'CORRECTION', effective: true },
            { id: exitMovementId, ...exitMovement, origin: 'CORRECTION', effective: true },
        ],
        corrections: [{
            id: requestId, kind: 'ADD', reason: 'Jornada omitida', createdAt: when, createdBy: 'office-user',
            active: true, replacementPunchId: movementId, replacementExitPunchId: exitMovementId,
        }],
        requests: [dayRequest], capabilities: { correct: true, resolve: false },
        placeLabels: [{ clientId: 0, centerId: 0, name: 'Centro principal' }],
    }
    const { call, calls } = await setup(t, result)
    assert.deepEqual(await call('days_get', { employeeId: 17, date: workDate }), { data: result })
    assert.deepEqual((await calls())[0].args.slice(4), ['days', 'get', '--employee-id=17', '--date=' + workDate])
    assert.ok((await call('days_get', { employeeId: 18, date: workDate })).error)
    assert.ok((await call('days_get', { employeeId: 17, date: '2026-11-25' })).error)

    const { placeLabels, ...withoutLabels } = result
    const older = await setup(t, withoutLabels)
    assert.deepEqual(await older.call('days_get', { employeeId: 17, date: workDate }), { data: withoutLabels })

    const withExtraData = await setup(t, {
        ...result, placeLabels: [{ ...placeLabels[0], proof: review.proof }],
    })
    const rejected = await withExtraData.call('days_get', { employeeId: 17, date: workDate })
    assert.ok(rejected.error)
    assert.doesNotMatch(JSON.stringify(rejected), /synthetic-opaque-proof/)
})

test('preserves pending and final meal assessments on the exact office day', async t => {
    const observedWorkMs = 28_800_000
    const pending = { state: 'PENDING_MEAL', observedWorkMs }
    const final = { state: 'FINAL', observedWorkMs, deductionMs: 1_800_000, netWorkMs: 27_000_000 }
    const result = {
        employeeId: 17, name: 'Empleado de prueba', workDate, zone: 'Europe/Madrid', revision: review.revision,
        status: 'CLOSED', schedule: mealSchedule, totals: { provisionalMs: 0, breakMs: 0 },
        movements: [
            { id: movementId, ...movement, origin: 'CORRECTION', effective: true },
            { id: exitMovementId, ...exitMovement, origin: 'CORRECTION', effective: true },
        ],
        corrections: [], requests: [], capabilities: { correct: true, resolve: false, confirmMeal: true },
    }
    const subject = { employeeId: 17, date: workDate }
    for (const [meal, confirmedMs] of [[pending, 0], [final, 27_000_000]] as const) {
        const detail = { ...result, meal, totals: { ...result.totals, confirmedMs } }
        const { call } = await setup(t, detail)
        assert.deepEqual(await call('days_get', subject), { data: detail })
    }

    const invalid = await setup(t, {
        ...result, totals: { ...result.totals, confirmedMs: 0 }, meal: { ...pending, proof: review.proof },
    })
    const rejected = await invalid.call('days_get', subject)
    assert.ok(rejected.error)
    assert.doesNotMatch(JSON.stringify(rejected), /synthetic-opaque-proof/)
})

test('lists office requests through the fixed profile', async t => {
    const result = { rows: [dayRequest], nextCursor: null }
    const { call, calls } = await setup(t, result)
    assert.deepEqual(await call('requests_list', {
        date: workDate, employeeId: 17, status: 'PENDING', limit: 1,
    }), { data: result })
    assert.deepEqual(await calls(), [{ args: [
        '--profile=trusted-office', '--json', 'attendance', 'presencia', 'requests', 'list',
        '--date=' + workDate, '--employee-id=17', '--status=PENDING', '--limit=1',
    ], input: null }])
})

test('lists the typed imported proposal and rejects private original fields', async t => {
    const proposedChange = { kind: 'ADD', movement: { ...movement, at: '2026-11-26T07:00:04.123Z' } }
    const result = { rows: [{ ...dayRequest, proposedChange }] }
    const accepted = await setup(t, result)
    assert.deepEqual(await accepted.call('requests_list', {}), { data: result })

    const invalid = await setup(t, { rows: [{ ...dayRequest, proposedChange: { ...proposedChange, proof: review.proof } }] })
    const rejected = await invalid.call('requests_list', {})
    assert.ok(rejected.error)
    assert.doesNotMatch(JSON.stringify(rejected), /synthetic-opaque-proof/)
})

test('reads withdrawn employee requests from the fixed office profile', async t => {
    const result = { rows: [{ ...dayRequest, status: 'WITHDRAWN', resolvedAt: '2026-11-26T09:00:00Z' }] }
    const { call, calls } = await setup(t, result)
    assert.deepEqual(await call('requests_list', { status: 'WITHDRAWN' }), { data: result })
    assert.ok((await calls())[0].args.includes('--status=WITHDRAWN'))
})

test('prepares a correction privately and exposes the normalized review without the proof', async t => {
    const input = { ...correction, reason: ' Entrada omitida ', change: {
        kind: 'ADD', movement: { ...movement, at: '2026-11-26T07:00:00.000000000Z' },
    } }
    const reviewed = { ...review, kind: 'CORRECTION', proposal: correction }
    const { call, calls } = await setup(t, reviewed, { schemaVersion: 1, identity, review: reviewed })
    const result = await call('correction_preview', { employeeId: 17, date: workDate, correction: input })
    const { proof, ...visible } = reviewed
    assert.deepEqual(result.data?.review, visible)
    assert.doesNotMatch(JSON.stringify(result), /synthetic-opaque-proof|--yes/)
    const { proposalPath, terminalCommand } = result.data
    assert.match(terminalCommand, /attendance presencia correction apply --proposal=/)
    assert.equal((await lstat(proposalPath)).mode & 0o777, 0o600)
    assert.equal((await lstat(dirname(proposalPath))).mode & 0o777, 0o700)
    assert.deepEqual(await readdir(dirname(proposalPath)), ['proposal.json'])
    assert.deepEqual(await calls(), [{ args: [
        '--profile=trusted-office', '--json', 'attendance', 'presencia', 'correction', 'preview',
        '--employee-id=17', '--date=' + workDate,
        '--input=' + join(dirname(proposalPath), 'input.json'), '--output=' + proposalPath,
    ], input }])
})

test('prepares request resolution for the exact request, person and date', async t => {
    const resolution = { ...correction, decision: 'APPROVED', change: { ...correction.change, exit: exitMovement } }
    const reviewed = { ...review, kind: 'REQUEST_RESOLVE', proposal: { ...resolution, solicitudId } }
    const { call, calls } = await setup(t, reviewed, { schemaVersion: 1, identity, review: reviewed })
    const result = await call('resolution_preview', { solicitudId, employeeId: 17, date: workDate, resolution })
    const { proof, ...visible } = reviewed
    assert.deepEqual(result.data?.review, visible)
    assert.match(result.data?.terminalCommand, /attendance presencia resolution apply --proposal=/)
    assert.doesNotMatch(JSON.stringify(result), /synthetic-opaque-proof|--yes/)
    assert.deepEqual((await calls())[0].args.slice(4, 9),
        ['resolution', 'preview', '--solicitud-id=' + solicitudId, '--employee-id=17', '--date=' + workDate])
    assert.deepEqual((await calls())[0].input, resolution)
})

test('hands off a single private review for both movements of an omitted day', async t => {
    const change = { ...correction.change, exit: exitMovement }
    const proposal = { ...correction, change }
    const input = { ...proposal, change: { ...change, exit: { ...exitMovement, at: '2026-11-26T15:00:00.000Z' } } }
    const reviewed = { ...review, kind: 'CORRECTION', proposal }
    const { call, calls } = await setup(t, reviewed, { schemaVersion: 1, identity, review: reviewed })
    const result = await call('correction_preview', { employeeId: 17, date: workDate, correction: input })
    assert.deepEqual(result.data?.review.proposal.change, change)
    assert.doesNotMatch(JSON.stringify(result), /synthetic-opaque-proof|--yes/)
    const commandList = await calls()
    assert.equal(commandList.length, 1)
    const [command] = commandList
    assert.equal(command.args[5], 'preview')
    assert.deepEqual(command.input, input)
})

test('rejects unsafe or invalid B3 input before invoking the CLI', async t => {
    const { call, calls } = await setup(t, null)
    assert.ok((await call('days_list', { clientId: 0 })).error)
    assert.ok((await call('days_list', { centerId: 0 })).error)
    assert.ok((await call('days_list', { view: 'WRONG' })).error)
    assert.ok((await call('days_list', { limit: 101 })).error)
    assert.ok((await call('requests_list', { date: '2026-02-30' })).error)
    assert.ok((await call('days_get', { employeeId: 17, date: workDate, profile: 'other' })).error)
    assert.ok((await call('correction_preview', {
        employeeId: 17, date: workDate, correction: {
            ...correction, change: { kind: 'ADD', movement: { ...movement, gps: { latitude: 0, longitude: 0 } } },
        },
    })).error)
    for (const at of ['2026-11-26T07:00Z', '2026-11-26T07:00:00.0001Z']) {
        assert.ok((await call('correction_preview', {
            employeeId: 17, date: workDate, correction: {
                ...correction, change: { kind: 'ADD', movement: { ...movement, at } },
            },
        })).error)
    }
    for (const change of [
        { kind: 'ADD', movement: { ...movement, action: 'START_BREAK' }, exit: exitMovement },
        { kind: 'ADD', movement, exit: { ...exitMovement, action: 'ENTRY' } },
        { kind: 'ADD', movement, exit: { action: 'EXIT', at: exitMovement.at } },
        { kind: 'REPLACE', punchId: movementId, movement, exit: exitMovement },
    ]) {
        assert.ok((await call('correction_preview', {
            employeeId: 17, date: workDate, correction: { ...correction, change },
        })).error)
    }
    const { change, ...withoutChange } = correction
    assert.ok((await call('resolution_preview', {
        solicitudId, employeeId: 17, date: workDate, resolution: { ...withoutChange, decision: 'APPROVED' },
    })).error)
    assert.ok((await call('resolution_preview', {
        solicitudId, employeeId: 17, date: workDate, resolution: { ...correction, decision: 'REJECTED' },
    })).error)
    await assert.rejects(calls, { code: 'ENOENT' })
})

test('discards a correction whose returned preview changes the movement', async t => {
    const reviewed = { ...review, kind: 'CORRECTION', proposal: {
        ...correction, change: { kind: 'ADD', movement: { ...movement, at: '2026-11-26T08:00:00Z' } },
    } }
    const { call, stateDir } = await setup(t, reviewed, { schemaVersion: 1, identity, review: reviewed })
    const result = await call('correction_preview', { employeeId: 17, date: workDate, correction })
    assert.ok(result.error)
    assert.doesNotMatch(JSON.stringify(result), /synthetic-opaque-proof/)
    assert.deepEqual(await readdir(stateDir), [])
})

test('discards an approval whose returned preview changes the exit of an omitted day', async t => {
    const resolution = { ...correction, decision: 'APPROVED', change: { ...correction.change, exit: exitMovement } }
    const reviewed = { ...review, kind: 'REQUEST_RESOLVE', proposal: {
        ...resolution, solicitudId, change: { ...resolution.change, exit: { ...exitMovement, at: '2026-11-26T16:00:00Z' } },
    } }
    const { call, calls, stateDir } = await setup(t, reviewed, { schemaVersion: 1, identity, review: reviewed })
    const result = await call('resolution_preview', { solicitudId, employeeId: 17, date: workDate, resolution })
    assert.ok(result.error)
    assert.equal((await calls()).length, 1)
    assert.doesNotMatch(JSON.stringify(result), /synthetic-opaque-proof/)
    assert.deepEqual(await readdir(stateDir), [])
})

test('prepares a rejection without a correction or another write', async t => {
    const { change, ...withoutChange } = correction
    const resolution = { ...withoutChange, decision: 'REJECTED' }
    const reviewed = { ...review, kind: 'REQUEST_RESOLVE', proposal: { ...resolution, solicitudId } }
    const { call, calls } = await setup(t, reviewed, { schemaVersion: 1, identity, review: reviewed })
    const result = await call('resolution_preview', { solicitudId, employeeId: 17, date: workDate, resolution })
    assert.equal(result.data?.review.proposal.decision, 'REJECTED')
    assert.doesNotMatch(JSON.stringify(result), /"change"|synthetic-opaque-proof|--yes/)
    const commandList = await calls()
    assert.equal(commandList.length, 1)
    assert.equal(commandList[0].args[5], 'preview')
})

test('discards mismatched B3 resolutions without leaking private review data in errors', async t => {
    const { change, ...withoutChange } = correction
    const resolution = { ...withoutChange, decision: 'REJECTED' }
    const reviewed = {
        ...review, kind: 'REQUEST_RESOLVE', proposal: { ...resolution, solicitudId: movementId },
    }
    const { call, stateDir } = await setup(t, reviewed, { schemaVersion: 1, identity, review: reviewed })
    const result = await call('resolution_preview', { solicitudId, employeeId: 17, date: workDate, resolution })
    assert.ok(result.error)
    assert.doesNotMatch(JSON.stringify(result), /synthetic-opaque-proof/)
    assert.deepEqual(await readdir(stateDir), [])
})

test('traps extra fields on B3 CLI results without exposing them', async t => {
    const { call } = await setup(t, { rows: [{ ...dayRequest, proof: review.proof }] })
    const rejected = await call('requests_list', {})
    assert.ok(rejected.error)
    assert.doesNotMatch(JSON.stringify(rejected), /synthetic-opaque-proof/)
})

test('recovers B3 receipts by operation UUID without a write or retry', async t => {
    for (const kind of ['CORRECTION', 'REQUEST_CREATE', 'REQUEST_RESOLVE']) {
        const receipt = { requestId, outcome: 'CONFIRMED', kind, employeeId: 17, workDate }
        const { call, calls } = await setup(t, receipt)
        assert.deepEqual(await call('operation', { requestId }), { data: receipt })
        assert.deepEqual(await calls(), [{ args: [
            '--profile=trusted-office', '--json', 'attendance', 'presencia', 'operation', 'get', '--request-id=' + requestId,
        ], input: null }])
    }
})

test('recovers a meal confirmation receipt by UUID without accepting a punch', async t => {
    const receipt = { requestId, outcome: 'CONFIRMED', kind: 'MEAL_CONFIRMATION', employeeId: 17, workDate }
    const { call, calls } = await setup(t, receipt)
    assert.deepEqual(await call('operation', { requestId }), { data: receipt })
    assert.deepEqual(await calls(), [{ args: [
        '--profile=trusted-office', '--json', 'attendance', 'presencia', 'operation', 'get', '--request-id=' + requestId,
    ], input: null }])

    const invalid = await setup(t, { ...receipt, punch: { action: 'EXIT', at: schedule.end } })
    assert.ok((await invalid.call('operation', { requestId })).error)
})

const reportFilter = { from: '2026-11-01', until: '2026-11-07', employeeIds: [22, 17], center: { clientId: 0, centerId: 0 } }
const exportReview = {
    requestId, filter: { ...reportFilter, employeeIds: [17, 22] }, employeeCount: 2,
    asOf: '2026-11-26T08:00:00Z', digest: 'a'.repeat(64), expiresAt: '2026-11-26T08:02:00Z',
}
const exportEnvelope = {
    schemaVersion: 1, identity, review: { ...exportReview, proof: 'synthetic-private-export-proof' },
}
const reportTotals = { confirmedMs: 3600000, provisionalMs: 0, breakMs: 0 }
const summary = {
    from: reportFilter.from, until: reportFilter.until, zone: 'Europe/Madrid', asOf: exportReview.asOf,
    rows: [{ employeeId: 17, name: 'Persona sintética', dayCount: 1, byStatus: { CLOSED: 1 }, totals: reportTotals }],
    totals: reportTotals, canExport: true,
}

test('reads the report summary with the exact optional people, dates and complete center', async t => {
    const { call, calls } = await setup(t, summary)
    assert.deepEqual(await call('report_summary', reportFilter), { data: summary })
    assert.deepEqual((await calls())[0].args, [
        '--profile=trusted-office', '--json', 'attendance', 'presencia', 'report', 'summary',
        '--from=2026-11-01', '--until=2026-11-07', '--employee-id=22', '--employee-id=17', '--client-id=0', '--center-id=0',
    ])
})

test('preserves pending meal days in report rows and their aggregate', async t => {
    const totals = { confirmedMs: 0, provisionalMs: 0, breakMs: 0 }
    const result = {
        ...summary, totals, pendingMealDays: 1,
        rows: [{ ...summary.rows[0], totals, pendingMealDays: 1 }],
    }
    const { call } = await setup(t, result)
    assert.deepEqual(await call('report_summary', reportFilter), { data: result })
})

test('rejects a report row outside the explicitly selected employees', async t => {
    const { call } = await setup(t, { ...summary, rows: [{ ...summary.rows[0], employeeId: 18 }] })
    assert.match((await call('report_summary', reportFilter)).error ?? '', /ámbito solicitado/)
})

test('retains the exact private export review and asks for confirmation in the CLI terminal', async t => {
    const { call, calls, stateDir } = await setup(t, exportReview, exportEnvelope)
    const result = await call('export_preview', { requestId, filter: reportFilter })
    assert.equal(result.error, undefined)
    assert.deepEqual(result.data.review, exportReview)
    assert.equal(result.data.identity.companyId, 42)
    assert.match(result.data.terminalCommand, /attendance presencia report export --proposal=/)
    assert.doesNotMatch(JSON.stringify(result.data), /synthetic-private-export-proof|--yes|https:\/\/api.example.test/)
    const { proposalPath } = result.data
    assert.ok(proposalPath.startsWith(stateDir))
    assert.deepEqual(await readdir(dirname(proposalPath)), ['proposal.json'])
    assert.equal((await lstat(proposalPath)).mode & 0o777, 0o600)
    assert.deepEqual((await calls())[0].input, { requestId, filter: reportFilter })
    assert.deepEqual((await calls())[0].args.slice(4, 6), ['report', 'preview'])
})

test('rejects an export review that changes a date or a private proposal with a different digest', async t => {
    for (const [response, saved] of [
        [{ ...exportReview, filter: { ...exportReview.filter, until: '2026-11-08' } }, exportEnvelope],
        [exportReview, { ...exportEnvelope, review: { ...exportEnvelope.review, digest: 'b'.repeat(64) } }],
    ]) {
        const { call, stateDir } = await setup(t, response, saved)
        const result = await call('export_preview', { requestId, filter: reportFilter })
        assert.match(result.error ?? '', /revisión/)
        assert.deepEqual(await readdir(stateDir), [])
    }
})

test('accepts a normalized all-employees export with no center', async t => {
    const filter = { from: reportFilter.from, until: reportFilter.until }
    const normalized = { ...exportReview, filter: { ...filter, employeeIds: [], center: null }, employeeCount: 24 }
    const { call } = await setup(t, normalized, {
        ...exportEnvelope, review: { ...normalized, proof: 'synthetic-proof-all' },
    })
    assert.deepEqual((await call('export_preview', { requestId, filter })).data.review, normalized)
})

test('reports XLSX status with one explicit receipt inquiry and no application', async t => {
    for (const status of ['NOT_OBSERVED', 'QUEUED', 'RUNNING', 'READY', 'FAILED', 'EXPIRED']) {
        const receipt = status === 'NOT_OBSERVED' ? { requestId, status } : {
            requestId, status, from: reportFilter.from, until: reportFilter.until, asOf: exportReview.asOf,
            errorCode: status === 'FAILED' ? 'PRESENCIA_EXPORT_GENERATION_FAILED' : null,
        }
        const { call, calls } = await setup(t, receipt)
        assert.deepEqual(await call('export_operation', { requestId }), { data: receipt })
        assert.deepEqual((await calls()).map(call => call.args.slice(4)), [['report', 'operation', `--request-id=${requestId}`]])
    }
})

const xlsx = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('synthetic workbook')])
const xlsxResult = { requestId, filename: 'presencia-2026-11-01_2026-11-07.xlsx', bytes: xlsx.length }

test('downloads an exact XLSX to a private file without a receipt refresh', async t => {
    const { call, calls, stateDir } = await setup(t, xlsxResult, undefined, undefined, xlsx)
    const { xlsxPath, ...metadata } = (await call('export_xlsx', { requestId })).data
    assert.deepEqual(metadata, xlsxResult)
    assert.ok(xlsxPath.startsWith(stateDir))
    assert.ok(xlsxPath.endsWith(xlsxResult.filename))
    assert.equal((await lstat(xlsxPath)).mode & 0o777, 0o600)
    assert.equal((await lstat(dirname(xlsxPath))).mode & 0o777, 0o700)
    assert.deepEqual(await readFile(xlsxPath), xlsx)
    const [download] = await calls()
    assert.equal((await calls()).length, 1)
    assert.deepEqual(download.args.slice(4, 7), ['report', 'xlsx', `--request-id=${requestId}`])
})

test('does not retain XLSX files with invalid metadata or contents', async t => {
    for (const [metadata, bytes] of [
        [{ ...xlsxResult, filename: '../outside.xlsx' }, xlsx],
        [xlsxResult, Buffer.alloc(xlsx.length)],
    ] as const) {
        const { call, stateDir } = await setup(t, metadata, undefined, undefined, bytes)
        assert.ok((await call('export_xlsx', { requestId })).error)
        assert.deepEqual(await readdir(stateDir), [])
    }
})

test('makes unfinished or denied XLSX download a single explicit failure without leaking stderr', async t => {
    const { call, calls, stateDir } = await setup(t, undefined, undefined, 'HTTP 409 (PRESENCIA_EXPORT_NOT_READY) sensitive detail')
    const { error } = await call('export_xlsx', { requestId })
    assert.match(error ?? '', /HTTP 409/)
    assert.doesNotMatch(error ?? '', /sensitive/)
    assert.equal((await calls()).length, 1)
    assert.deepEqual(await readdir(stateDir), [])
})

const archiveDate = '2026-10-27'
const archiveSubject = { employeeId: 17, date: archiveDate }
const classicArchiveDay = {
    employeeId: 17, day: { workDate: archiveDate, originalCount: 0 }, originals: [],
    classic: { movements: [], summary: {
        firstClockIn: null, lastClockOut: null, totalWorkMins: 0, totalBreakMins: 0,
        effectiveMins: 0, expectedMins: 0, deviationMins: 0, status: 'MISSING', punches: 0,
    } },
}
const recordedAbsenceDay = {
    ...classicArchiveDay,
    classic: {
        ...classicArchiveDay.classic, recordedAbsence: true,
        summary: {
            ...classicArchiveDay.classic.summary, status: 'ABSENT',
            audit: {
                createdBy: '_scheduler', createdAt: '2026-10-28 00:01:00',
                updatedBy: '_scheduler', updatedAt: '2026-10-28 00:01:00.000123',
            },
        },
    },
}
const originalBytes = Buffer.from('{"receipt":"synthetic signed original"}')
const originalMetadata = {
    ...archiveSubject, kind: 'RECEIPT', id: requestId, filename: 'receipt-' + requestId + '.json',
    bytes: originalBytes.length, sha256: createHash('sha256').update(originalBytes).digest('hex'),
}
const originalInput = { ...archiveSubject, kind: 'RECEIPT', originalId: requestId }

test('lists archived days under the fixed office profile and bounds a cursor to the selected period', async t => {
    const page = { employeeId: 17, days: [{ workDate: archiveDate, originalCount: 0 }], nextCursor: 'next.cursor' }
    const { call, calls } = await setup(t, page)
    const scope = { employeeId: 17, from: archiveDate, until: archiveDate, cursor: 'first.cursor', limit: 1 }
    assert.deepEqual(await call('archive_list', scope), { data: page })
    assert.ok((await call('archive_list', { ...scope, until: '2028-11-01' })).error)
    assert.ok((await call('archive_list', { ...scope, profile: 'other' })).error)
    assert.deepEqual(await calls(), [{ args: [
        '--profile=trusted-office', '--json', 'attendance', 'presencia', 'archive', 'list',
        '--employee-id=17', '--from=' + archiveDate, '--until=' + archiveDate, '--cursor=first.cursor', '--limit=1',
    ], input: null }])
    assert.ok((await call('archive_list', { ...scope, employeeId: 18 })).error)
})

test('reads exactly one classic day and rejects unclassified detail', async t => {
    const { call, calls } = await setup(t, classicArchiveDay)
    assert.deepEqual(await call('archive_day', archiveSubject), { data: classicArchiveDay })
    assert.ok((await call('archive_day', { ...archiveSubject, date: '2026-10-28' })).error)
    assert.deepEqual((await calls()).map(call => call.args.slice(4, 6)), [['archive', 'day'], ['archive', 'day']])
    const unexpected = await setup(t, {
        ...classicArchiveDay, classic: { ...classicArchiveDay.classic, gps: { latitude: 12 } },
    })
    assert.ok((await unexpected.call('archive_day', archiveSubject)).error)
})

test('preserves the explicit recorded classic absence over MCP', async t => {
    const { call } = await setup(t, recordedAbsenceDay)
    assert.deepEqual(await call('archive_day', archiveSubject), { data: recordedAbsenceDay })
})

test('keeps legacy ABSENT summaries without inferring a recorded absence', () => {
    const classic = classicArchiveDay.classic
    const legacy = { ...classicArchiveDay, classic: { ...classic, summary: { ...classic.summary, status: 'ABSENT' } } }
    assert.deepEqual(archiveDayContract.parse(legacy), legacy)
})

test('preserves the civil audit time at both supported year boundaries', () => {
    const { classic } = recordedAbsenceDay
    const { summary } = classic
    const audit = { ...summary.audit, createdAt: '1000-01-01 00:00:00', updatedAt: '9999-12-31 23:59:59' }
    const response = { ...recordedAbsenceDay, classic: { ...classic, summary: { ...summary, audit } } }
    assert.deepEqual(archiveDayContract.parse(response), response)
})

test('rejects inconsistent or private fields in a recorded classic absence', () => {
    const { classic } = recordedAbsenceDay
    const { summary } = classic
    const withClassic = (changes: Record<string, unknown>) => ({
        ...recordedAbsenceDay, classic: { ...classic, ...changes },
    })
    const withSummary = (changes: Record<string, unknown>) => withClassic({ summary: { ...summary, ...changes } })
    const withAudit = (changes: Record<string, unknown>) => withSummary({ audit: { ...summary.audit, ...changes } })
    const archivedOriginal = {
        kind: 'RECEIPT', id: requestId, eventId: movementId, keyId: exitMovementId,
        sha256: 'a'.repeat(64), revision: '1', origin: 'MANUAL',
    }
    const archivedMovement = {
        punchId: 1, civilTime: null, occurredAtUtc: null, action: null, method: null,
        effective: true, originalPunchId: null, correctedBy: null,
        ruleCenter: { clientId: 0, centerId: 0 }, observedCenter: { clientId: 0, centerId: 0 },
        audit: summary.audit,
    }
    const invalid = {
        'nonempty originals': { ...recordedAbsenceDay, originals: [archivedOriginal] },
        'nonzero original count': { ...recordedAbsenceDay, day: { workDate: archiveDate, originalCount: 2 } },
        'nonempty movements': withClassic({ movements: [archivedMovement] }),
        'non-ABSENT summary': withSummary({ status: 'MISSING' }),
        'first clock-in': withSummary({ firstClockIn: '2026-10-27 09:00:00' }),
        'last clock-out': withSummary({ lastClockOut: '2026-10-27 17:00:00' }),
        'false marker': withClassic({ recordedAbsence: false }),
        'null marker': withClassic({ recordedAbsence: null }),
        'audit without marker': { ...recordedAbsenceDay, classic: { movements: [], summary } },
        'no audit': withSummary({ audit: undefined }),
        'null audit': withSummary({ audit: null }),
        'non-scheduler creator': withAudit({ createdBy: 'employee' }),
        'non-scheduler updater': withAudit({ updatedBy: 'employee' }),
        'null creation time': withAudit({ createdAt: null }),
        'missing update time': withAudit({ updatedAt: undefined }),
        'ISO timestamp with offset': withAudit({ createdAt: '2026-10-28T00:01:00Z' }),
        'year 0999': withAudit({ createdAt: '0999-12-31 23:59:59' }),
        'impossible day': withAudit({ updatedAt: '2026-02-30 00:01:00' }),
        'hour 24': withAudit({ createdAt: '2026-10-28 24:00:00' }),
        'minute 61': withAudit({ updatedAt: '2026-10-28 00:61:00' }),
        'excess precision': withAudit({ updatedAt: '2026-10-28 00:01:00.0000123' }),
        'private audit field': withAudit({ location: 'private' }),
        'private summary field': withSummary({ gps: { latitude: 12 } }),
        'private classic field': withClassic({ raw: 'private' }),
    }
    for (const [reason, response] of Object.entries(invalid)) {
        assert.equal(archiveDayContract.safeParse(response).success, false, reason)
    }
    for (const field of ['totalWorkMins', 'totalBreakMins', 'effectiveMins', 'expectedMins', 'deviationMins', 'punches']) {
        assert.equal(archiveDayContract.safeParse(withSummary({ [field]: 1 })).success, false, field)
    }
})

test('returns only metadata and a path for a private exact archive original', async t => {
    const { call, calls, stateDir } = await setup(t, originalMetadata, undefined, undefined, originalBytes)
    const { originalPath, ...metadata } = (await call('archive_original', originalInput)).data
    assert.deepEqual(metadata, originalMetadata)
    assert.ok(originalPath.startsWith(stateDir))
    assert.equal((await lstat(originalPath)).mode & 0o777, 0o600)
    assert.equal((await lstat(dirname(originalPath))).mode & 0o777, 0o700)
    assert.deepEqual(await readFile(originalPath), originalBytes)
    assert.doesNotMatch(JSON.stringify(metadata), /synthetic signed original/)
    assert.deepEqual((await calls()).map(call => call.args.slice(4, 10)), [[
        'archive', 'original', '--employee-id=17', '--date=' + archiveDate, '--kind=RECEIPT', '--original-id=' + requestId,
    ]])
})

test('removes failed attempts after a wrong subject, digest, symlink, file mode or denied download', async t => {
    for (const [result, bytes, error, shape] of [
        [{ ...originalMetadata, employeeId: 18 }, originalBytes, undefined, undefined],
        [{ ...originalMetadata, filename: '../outside.json' }, originalBytes, undefined, undefined],
        [originalMetadata, Buffer.alloc(originalBytes.length), undefined, undefined],
        [originalMetadata, originalBytes, undefined, 'symlink'],
        [originalMetadata, originalBytes, undefined, 'public'],
        [undefined, undefined, 'HTTP 404 raw attendance data', undefined],
    ] as const) {
        const { call, stateDir } = await setup(t, result, undefined, error, bytes, shape)
        const response = await call('archive_original', originalInput)
        assert.ok(response.error)
        assert.doesNotMatch(response.error, /raw attendance data/)
        assert.deepEqual(await readdir(stateDir), [])
    }
})

const typedBreak = {
    typeId: 'a6a62113-be57-4b4f-bd18-6727a03c89dd',
    versionId: '91332f5b-d29e-4e84-b03c-4118a81943dc',
    label: 'Comida', paid: false, mealTreatment: 'UNRELATED', minimumDurationMs: 0, enabled: true,
}

test('reads the enabled break types and capture mode for the exact employee', async t => {
    const configuration = {
        employeeId: 17, revision: review.revision, periods: [{
            effectiveFrom: workDate, mode: 'SCHEDULED', allowRemote: true, requireGps: false, centers: [], defaultCaptureMode: 'ENTRY_EXIT',
        }], breakTypes: [typedBreak],
    }
    const { call } = await setup(t, configuration)
    assert.deepEqual(await call('configuration_get', { employeeId: 17 }), { data: configuration })
})

test('keeps the break version on the returned day without exposing extra fields', async t => {
    const detail = {
        employeeId: 17, name: 'Empleado de prueba', workDate, zone: 'Europe/Madrid', revision: review.revision,
        status: 'ON_BREAK', totals: { confirmedMs: 3600000, provisionalMs: 0, breakMs: 0 },
        movements: [{ id: movementId, action: 'START_BREAK', at: when, place: { kind: 'REMOTE' }, origin: 'OWN_PUNCH',
            effective: true, breakType: typedBreak }],
        corrections: [], requests: [], capabilities: { correct: true, resolve: false }, breakTypes: [typedBreak],
    }
    const accepted = await setup(t, detail)
    assert.deepEqual(await accepted.call('days_get', { employeeId: 17, date: workDate }), { data: detail })
    const archive = { ...detail, status: 'CLOSED', archived: true, capabilities: { correct: false, resolve: false } }
    const archived = await setup(t, archive)
    assert.deepEqual(await archived.call('days_get', { employeeId: 17, date: workDate }), { data: archive })
    const invalid = await setup(t, { ...detail, breakTypes: [{ ...typedBreak, proof: review.proof }] })
    assert.ok((await invalid.call('days_get', { employeeId: 17, date: workDate })).error)
})

test('binds assisted break review to the exact selected version', async t => {
    const punch = { ...AssistedPunch, action: 'START_BREAK', breakTypeVersionId: typedBreak.versionId }
    const reviewed = { ...review, proposal: punch }
    const accepted = await setup(t, reviewed, { schemaVersion: 1, identity, review: reviewed })
    assert.deepEqual((await accepted.call('assist_preview', { punch })).data?.review.proposal, punch)
    assert.deepEqual((await accepted.calls())[0].input, punch)

    const wrong = { ...reviewed, proposal: { ...punch, breakTypeVersionId: movementId } }
    const invalid = await setup(t, wrong, { schemaVersion: 1, identity, review: wrong })
    assert.ok((await invalid.call('assist_preview', { punch })).error)
    const reject = await setup(t, null)
    assert.ok((await reject.call('assist_preview', { punch: { ...punch, action: 'EXIT' } })).error)
    await assert.rejects(reject.calls, { code: 'ENOENT' })
})

test('passes the break type version through the correction and resolution drafts', async t => {
    const typed = { ...correction, change: { kind: 'REPLACE', punchId: movementId, movement: {
        ...movement, action: 'START_BREAK', breakTypeVersionId: typedBreak.versionId,
    } } }
    const correctionReview = { ...review, kind: 'CORRECTION', proposal: typed }
    const correctionFixture = await setup(t, correctionReview, { schemaVersion: 1, identity, review: correctionReview })
    assert.deepEqual((await correctionFixture.call('correction_preview', {
        employeeId: 17, date: workDate, correction: typed,
    })).data?.review.proposal, typed)
    assert.deepEqual((await correctionFixture.calls())[0].input, typed)

    const resolution = { ...typed, decision: 'APPROVED' }
    const resolutionReview = { ...review, kind: 'REQUEST_RESOLVE', proposal: { ...resolution, solicitudId } }
    const resolutionFixture = await setup(t, resolutionReview, { schemaVersion: 1, identity, review: resolutionReview })
    assert.deepEqual((await resolutionFixture.call('resolution_preview', {
        solicitudId, employeeId: 17, date: workDate, resolution,
    })).data?.review.proposal, resolutionReview.proposal)
    assert.deepEqual((await resolutionFixture.calls())[0].input, resolution)
})
