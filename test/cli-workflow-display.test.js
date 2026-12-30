import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import test from 'node:test'
import {
  renderMultiHostEvent,
  renderMultiHostRun,
  renderPlan,
  renderResults,
  renderTaskRecord,
  reviewMultiHostPlans,
  manageExecution,
  setCodexSettings
} from '../src/cli.js'
import {
  catalogChoiceRows,
  cleanupHostIds,
  failedMultiHostIds,
  multiHostHistoryActions,
  multiHostHistoryRows,
  retryCleanupSucceeded,
  routingSummaryRows,
  taskHistoryActions,
  taskHistoryRows
} from '../src/cli-workflow-display.js'
import { TerminalUi } from '../src/terminal-ui.js'

test('model picker limits reasoning to selected Codex capabilities and preserves settings on discovery failure', async () => {
  const models = [
    { model: 'gpt-6.1-sol', reasoningEfforts: ['low', 'max', 'ultra'] },
    { model: 'mimo-v2.6-pro', reasoningEfforts: ['low', 'medium', 'high'] }
  ]
  for (const selected of models) {
    const choices = []
    const saved = []
    const context = {
      settings: { codex: { model: 'gpt-6.1-sol', reasoningEffort: 'low' } },
      settingsStore: { setCodexSettings: async value => saved.push(value) },
      ui: {
        clear () {},
        banner () {},
        info () {},
        success () {},
        pause: async () => {},
        choose: async (label, options) => {
          choices.push(options.filter(item => item.value).map(item => item.value))
          return label === 'Model' ? selected.model : selected.reasoningEfforts.at(-1)
        }
      }
    }
    await setCodexSettings({ context, planner: { listModels: async () => models } })
    assert.deepEqual(choices, [models.map(item => item.model), selected.reasoningEfforts])
    assert.equal(saved[0].model, selected.model)
    assert.equal(saved[0].reasoningEffort, selected.reasoningEfforts.at(-1))
    let warning
    context.ui.warn = message => { warning = message }
    await setCodexSettings({ context, planner: { listModels: async () => { throw new Error('unavailable') } } })
    assert.match(warning, /unavailable/u)
    assert.equal(saved.length, 1)
    context.ui.choose = async label => label === 'Model' ? selected.model : 'minimal'
    await assert.rejects(setCodexSettings({ context, planner: { listModels: async () => models } }), /unsupported/u)
    assert.equal(saved.length, 1)
  }
})

test('verified application choices search label, description, and catalog id', () => {
  const [row] = catalogChoiceRows([{ id: 'wordpress', label: 'WordPress', description: 'Install a PHP publishing site' }])
  assert.match(row.searchText, /WordPress.*PHP publishing.*wordpress/)
  assert.equal(row.value.id, 'wordpress')
})

test('task history search and actions preserve task semantics without unrelated global metadata', () => {
  const task = {
    id: 44,
    status: 'failed',
    kind: 'ai',
    catalogId: null,
    retryOfTaskId: 41,
    groupRunId: 9,
    request: 'Install WordPress',
    plan: { revertCommands: [{ id: 'revert' }] }
  }
  const [row] = taskHistoryRows([task])
  assert.match(row.searchText, /44.*failed.*ai.*Install WordPress.*41.*9/)
  assert.doesNotMatch(row.searchText, /administrator@example/)
  assert.deepEqual(taskHistoryActions(task).map(action => action.value), ['retry', 'retry-extra', 'reuse', 'revert', 'back'])
  assert.deepEqual(taskHistoryActions({ ...task, kind: 'consultation', plan: null }).map(action => action.value), ['reuse', 'back'])
  assert.deepEqual(taskHistoryActions({ ...task, kind: 'catalog' }, { catalogTask: true }).map(action => action.value), ['reuse', 'revert', 'back'])
  assert.deepEqual(taskHistoryActions({ ...task, status: 'reverted' }).map(action => action.value), ['retry', 'retry-extra', 'reuse', 'back'])
})

test('multi-host history searches run metadata and host ids but not application defaults or output', () => {
  const [row] = multiHostHistoryRows([{
    id: 18,
    status: 'partial',
    request: 'Update nginx',
    catalogId: null,
    retryOfRunId: 12,
    hosts: [{ serverId: 'production' }, { serverId: 'staging', error: 'administrator@example.test stdout secret' }]
  }])
  assert.match(row.searchText, /18.*partial.*Update nginx.*12.*production.*staging/)
  assert.doesNotMatch(row.searchText, /administrator@example|stdout secret/)
})

test('multi-host history actions and clean-retry selection preserve failure semantics', () => {
  const run = {
    kind: 'ai',
    hosts: [
      { serverId: 'alpha', taskId: 1, status: 'completed' },
      { serverId: 'beta', taskId: 2, status: 'failed' },
      { serverId: 'gamma', taskId: 3, status: 'reverted' },
      { serverId: 'delta', taskId: 4, status: 'revert_failed' }
    ]
  }
  assert.deepEqual(multiHostHistoryActions(run).map(action => action.value), ['retry-failed', 'retry-selected', 'retry-extra', 'revert', 'back'])
  assert.deepEqual(failedMultiHostIds(run), ['beta', 'delta'])
  assert.deepEqual(cleanupHostIds(run, ['alpha', 'beta', 'gamma']), ['alpha', 'beta'])
  assert.equal(retryCleanupSucceeded({ hosts: [{ serverId: 'beta', status: 'reverted' }] }, ['beta']), true)
  assert.equal(retryCleanupSucceeded({ hosts: [{ serverId: 'beta', status: 'revert_failed' }] }, ['beta']), false)
})

test('routing summary preserves verified, informed, and ordinary decisions', () => {
  const rows = routingSummaryRows(['alpha', 'beta', 'gamma'], {
    alpha: { routing: { decision: 'verified_task', catalogId: 'wordpress', relevantCatalogIds: ['wordpress'], rationale: 'Exact match' } },
    beta: { routing: { decision: 'informed_planning', catalogId: null, relevantCatalogIds: ['wordpress', 'nginx-static-site'], rationale: 'Reuse knowledge' } }
  })
  assert.deepEqual(rows.map(row => row.decision), ['verified task', 'informed planning', 'ordinary planning'])
  assert.deepEqual(rows.map(row => row.context), ['wordpress', 'wordpress, nginx-static-site', '-'])
})

test('plan rendering shows every complete apply and revert command without ANSI color', () => {
  const { ui, output } = plainUi()
  renderPlan(ui, plan())
  for (const value of ['apply-one', 'apply-two', 'revert-one', 'printf \'alpha\' | tee /tmp/one', 'VALUE="$HOME" sh -c \'two\'', 'rm -f /tmp/one']) {
    assert.match(output.text, new RegExp(escapeRegex(value)))
  }
  assert.match(output.text, /Saved revert plan \(not executed now\)/)
  assert.match(output.text, /WARNING: Review this warning/)
  assert.equal(hasSgr(output.text), false)
})

test('CLI catalog refresh matches controller eligibility including reviewed Windows Docker continuation', async () => {
  for (const [kind, catalogId, label] of [['catalog', 'ghost-freebsd', 'native FreeBSD'], ['catalog', 'odoo-freebsd', 'native FreeBSD'], ['catalog', 'podman-freebsd', 'native FreeBSD'], ['catalog', 'ghost-linux', 'native Linux'], ['catalog', 'magento-windows', 'Windows'], ['catalog', 'brave-windows', 'Windows'], ['catalog', 'docker-desktop-windows', 'Windows'], ['catalog', 'unknown-fixture', null], ['ordinary', 'ghost-freebsd', null]]) {
    const { ui } = plainUi()
    ui.choose = async (_prompt, options) => {
      const action = options.find(option => option.value === 'refresh-catalog')
      assert.equal(action?.label ?? null, label ? `Refresh remaining ${label} catalog steps` : null)
      return null
    }
    const controller = {
      tasks: { get: () => ({ kind, catalogId }), revisions: () => [] },
      inspect: () => ({ task: { status: 'partial' }, commands: [], revisions: [] })
    }
    await manageExecution({ ui, controller, serverId: 'fixture-host', taskId: 1 })
  }
})

test('local operator reviews show stored commands rather than sanitized browser projections', async () => {
  for (const action of ['inspect', 'propose', 'refresh-catalog', 'review-revision', 'resume']) {
    const { ui, output } = plainUi()
    const original = plan()
    const checksum = 'a'.repeat(64)
    original.commands[0].command = `printf '%s' '${checksum}'`
    const publicPlan = { ...original, commands: original.commands.map(command => ({ ...command, command: '[redacted-64-hex]' })) }
    const revision = { id: 7, parentId: 1, approved: 0, plan: publicPlan, fingerprint: 'decision', differences: {} }
    const selections = [action, ...(action === 'review-revision' ? [revision] : []), null]
    ui.choose = async () => selections.shift()
    ui.editor = async () => 'Reviewed changes'
    ui.pause = async () => {}
    ui.confirm = async () => {
      assert.ok(output.text.includes(checksum))
      assert.ok(!output.text.includes('[redacted-64-hex]'))
      return false
    }
    const proposal = { revisionId: 7, expectedVersion: 'state', fingerprint: 'decision', proposed: publicPlan, differences: {} }
    const controller = {
      tasks: { get: () => ({ kind: 'catalog', catalogId: 'ghost-linux', plan: original, results: [] }), revisions: () => [{ ...revision, plan: original }] },
      inspect: () => ({ task: { status: 'partial', plan: publicPlan }, commands: [], revisions: [revision], stateVersion: 'state', fingerprint: 'decision' }),
      propose: async () => proposal,
      proposeCatalogRefresh: async () => proposal,
      approve: () => { throw new Error('No implicit approval') },
      resume: () => { throw new Error('No implicit execution') }
    }
    await manageExecution({ ui, controller, serverId: 'host', taskId: 1 })
    assert.ok(output.text.includes(checksum), action)
    assert.ok(!output.text.includes('[redacted-64-hex]'), action)
  }
})

test('CLI presents follow-up work immediately and requires its own confirmation', async () => {
  for (const approved of [false, true]) {
    const { ui, output } = plainUi()
    const remaining = plan()
    let executed = 0; let decisions = 0
    ui.confirm = async question => { assert.match(question, /follow-up plan/u); assert.ok(output.text.includes(remaining.summary)); return approved }
    ui.choose = async () => null
    ui.pause = async () => {}
    const controller = {
      tasks: { get: () => ({ kind: 'ai', plan: { ...remaining, discoveryOnly: true }, status: 'completed', results: executed ? [{ id: 'guard', status: 'failed', result: { stderr: 'Fixture target mismatch' } }] : [] }), revisions: () => [{ id: 7, stateVersion: 'state', plan: remaining }] },
      inspect: () => ({ task: { status: 'completed' }, commands: [], revisions: [], stateVersion: 'state', fingerprint: 'decision' }),
      proposeDiscovery: async () => ({ revisionId: 7 }),
      approve: () => { decisions++ },
      resume: async () => { executed++; return { task: { status: 'completed', plan: remaining } } }
    }
    await manageExecution({ ui, controller, serverId: 'host', taskId: 1, initialAction: 'continue-discovery' })
    assert.equal(decisions, approved ? 1 : 0)
    assert.equal(executed, approved ? 1 : 0)
    assert.equal(output.text.includes('Fixture target mismatch'), approved)
  }
})

test('CLI pause refreshes live progress without weakening abort or execution decisions', async () => {
  for (const action of ['pause', 'abort']) {
    const { ui } = plainUi()
    let version = 'shown'
    const choices = [action, null]
    ui.choose = async () => { version = 'advanced'; return choices.shift() }
    ui.pause = async () => {}
    let controlled = false
    const controller = {
      tasks: { get: () => ({ kind: 'ordinary' }), revisions: () => [] },
      inspect: () => ({ task: { status: 'running' }, commands: [], revisions: [], stateVersion: version }),
      control: (host, task, selected, expectedVersion) => {
        assert.equal(host, 'host')
        assert.equal(task, 1)
        assert.equal(selected, action)
        assert.equal(expectedVersion, action === 'pause' ? 'advanced' : 'shown')
        controlled = true
      }
    }
    await manageExecution({ ui, controller, serverId: 'host', taskId: 1 })
    assert.ok(controlled)
  }
})

test('result rendering keeps complete stdout and stderr in separate labelled sections', () => {
  const { ui, output } = plainUi()
  const stdout = `first line\n${'x'.repeat(5000)}\nlast line\n`
  const stderr = 'warning stream\n'
  renderResults(ui, [{ id: 'apply-one', status: 'completed', result: { stdout, stderr } }])
  assert.match(output.text, /stdout\n------\nfirst line/)
  assert.match(output.text, /last line/)
  assert.match(output.text, /stderr\n------\nwarning stream/)
  assert.equal(output.text.includes('x'.repeat(5000)), true)
})

test('task record rendering retains consultation, retry, progress, result, and revert fields', () => {
  const { ui, output } = plainUi()
  renderTaskRecord(ui, {
    id: 23,
    status: 'partial',
    kind: 'ai',
    catalogId: 'wordpress',
    groupRunId: 8,
    retryOfTaskId: 20,
    retryInstructions: 'Use the corrected package name',
    consultationIds: [19],
    request: 'Install WordPress',
    consultationAnswer: 'Use nginx.',
    consultationSummary: 'Prefer nginx.',
    consumedByTaskId: 24,
    changeOverview: 'Install the application',
    modifiedFiles: ['/srv/wordpress/compose.yaml'],
    progress: [{ type: 'reasoning', message: 'Inspecting inventory' }, { phase: 'execution-diagnostics', message: 'Connection failure evidence' }],
    results: [{ id: 'apply', status: 'completed', result: { stdout: 'applied', stderr: '' } }],
    revertResults: [{ id: 'revert', status: 'failed', result: { stdout: '', stderr: 'revert failed' } }],
    error: 'apply warning',
    revertError: 'rollback warning'
  })
  for (const value of [
    'Status', 'Kind', 'Common task', 'Multi-host run', 'Retry of task', 'Retry correction',
    'Consultation context', 'Request', 'Consultation answer', 'Saved compact context',
    'Used by task', 'Overview', 'Modified files and paths', 'Task progress',
    'Execution results', 'Revert results', 'apply warning', 'rollback warning'
  ]) assert.match(output.text, new RegExp(escapeRegex(value)))
  assert.match(output.text, /\[execution-diagnostics\] Connection failure evidence/u)
  assert.doesNotMatch(output.text, /\[undefined\]/u)
})

test('task record renders a saved host health report and reusable diagnostic context', () => {
  const { ui, output } = plainUi()
  renderTaskRecord(ui, {
    id: 88,
    status: 'completed',
    kind: 'catalog',
    catalogId: 'host-health-linux',
    groupRunId: null,
    retryOfTaskId: null,
    retryInstructions: null,
    consultationIds: [],
    request: 'Collect a concise host health report',
    consultationAnswer: null,
    consultationSummary: null,
    consumedByTaskId: null,
    changeOverview: 'Collected read-only evidence.',
    modifiedFiles: [],
    progress: [{ type: 'health_report', message: 'Overall health is good.', contextSummary: 'Use journald and apt on this host.' }],
    results: null,
    revertResults: null,
    error: null,
    revertError: null
  })
  assert.match(output.text, /Host health report/u)
  assert.match(output.text, /Overall health is good/u)
  assert.match(output.text, /Reusable diagnostic context/u)
})

test('multi-host review displays all plans before conservative confirmation', async () => {
  const { ui, output } = plainUi()
  const confirmations = []
  ui.confirm = async (prompt, defaultValue) => {
    confirmations.push({ prompt, defaultValue })
    return false
  }
  const accepted = await reviewMultiHostPlans(ui, { id: 7 }, [
    { serverId: 'alpha', taskId: 1, plan: plan() },
    { serverId: 'beta', taskId: 2, plan: plan() }
  ], 'Execute')
  assert.equal(accepted, false)
  assert.equal((output.text.match(/printf 'alpha' \| tee \/tmp\/one/gu) ?? []).length, 2)
  assert.match(output.text, /alpha \/ task #1/)
  assert.match(output.text, /beta \/ task #2/)
  assert.deepEqual(confirmations, [{ prompt: 'Execute all 4 displayed commands across 2 hosts?', defaultValue: false }])
})

test('multi-host events label stdout and stderr and run summaries retain host errors', () => {
  const { ui, output } = plainUi()
  renderMultiHostEvent(ui, {
    serverId: 'production',
    message: 'apply-one: failed',
    result: { result: { stdout: 'normal output', stderr: 'failure output' } }
  })
  renderMultiHostRun(ui, {
    id: 18,
    status: 'partial',
    request: 'Update nginx',
    kind: 'ai',
    catalogId: null,
    retryOfRunId: null,
    hosts: [{ serverId: 'production', status: 'failed', taskId: 44, verification: null, error: 'HTTP validation failed' }]
  })
  assert.match(output.text, /\[production\]\[stdout\] normal output/)
  assert.match(output.text, /\[production\]\[stderr\] failure output/)
  assert.match(output.text, /ERROR: \[production\] HTTP validation failed/)
})

test('rollout events show their run and stage without an undefined host or message', () => {
  const { ui, output } = plainUi()
  renderMultiHostEvent(ui, { type: 'rollout-stage', runId: 2, stage: 'canary', pendingHosts: 7 })
  renderMultiHostEvent(ui, { type: 'rollout-halted', runId: 2, stage: 'canary', message: 'Remaining hosts await operator review' })
  assert.match(output.text, /\[run #2\] Starting rollout stage canary; 7 hosts pending\./)
  assert.match(output.text, /\[run #2\] Remaining hosts await operator review/)
  assert.doesNotMatch(output.text, /undefined/)
})

test('Phase 2 remains a plain TerminalUi ESM interface without palette or alternate screen', async () => {
  const packageJson = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  const dependencies = { ...packageJson.dependencies, ...packageJson.devDependencies }
  assert.equal(dependencies.react, undefined)
  assert.equal(dependencies.ink, undefined)
  const source = await readFile(new URL('../src/terminal-ui.js', import.meta.url), 'utf8')
  assert.doesNotMatch(source, /command palette|ctrl\+k|\?1049[hl]/i)
  const sourceFiles = await readdir(new URL('../src/', import.meta.url))
  assert.equal(sourceFiles.some(file => /\.jsx$/iu.test(file)), false)
})

function plan () {
  return {
    summary: 'Install service',
    changeOverview: 'Create a reviewed service installation',
    requiresConfirmation: true,
    modifiedFiles: ['/tmp/one'],
    warnings: ['Review this warning'],
    commands: [
      { id: 'apply-one', purpose: 'Apply first phase', risk: 'change', timeoutMs: 30000, requiresSudo: true, command: "printf 'alpha' | tee /tmp/one" },
      { id: 'apply-two', purpose: 'Apply second phase', risk: 'read', timeoutMs: 30000, requiresSudo: false, command: 'VALUE="$HOME" sh -c \'two\'' }
    ],
    revertCommands: [
      { id: 'revert-one', purpose: 'Remove first phase', risk: 'change', timeoutMs: 30000, requiresSudo: true, command: 'rm -f /tmp/one' }
    ]
  }
}

function plainUi () {
  const output = {
    isTTY: false,
    columns: 120,
    rows: 30,
    text: '',
    write (value) { this.text += value }
  }
  const input = { isTTY: false, isPaused: () => true, pause () {} }
  return { ui: new TerminalUi({ input, output }), output }
}

function escapeRegex (value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

function hasSgr (value) {
  return new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'u').test(value)
}
