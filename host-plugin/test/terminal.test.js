import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  describeTerminal,
  isSupportedTerminalType,
  legacyTerminal,
  normalizeFeatures,
  normalizeTerminal,
  normalizeTerminalList,
} from '../lib/terminal.js'

test('terminal: normalizes the active descriptor', () => {
  const terminal = normalizeTerminal({
    profile_id: 'powershell-5.1',
    type: 'PowerShell',
    variant: 'Windows-PowerShell',
    label: ' Windows PowerShell 5.1 ',
    version: '5.1.19041.7802',
    degraded: '',
    assumed: false,
  })
  assert.deepEqual(terminal, {
    profile_id: 'powershell-5.1',
    type: 'powershell',
    variant: 'windows-powershell',
    label: 'Windows PowerShell 5.1',
    version: '5.1.19041.7802',
    degraded: null,
    assumed: false,
  })
  assert.equal(isSupportedTerminalType(terminal.type), true)
  assert.equal(describeTerminal(terminal), 'powershell 5.1.19041.7802')
})

test('terminal: preserves unknown types so the Host can refuse them', () => {
  const terminal = normalizeTerminal({ type: 'bash', label: 'Git Bash' })
  assert.equal(terminal.type, 'bash')
  assert.equal(isSupportedTerminalType(terminal.type), false)
  assert.equal(describeTerminal(terminal), 'bash (unsupported)')
})

test('terminal: legacy nodes fall back to an assumed cmd dialect', () => {
  const terminal = legacyTerminal()
  assert.equal(terminal.type, 'cmd')
  assert.equal(terminal.assumed, true)
  assert.equal(terminal.degraded, 'legacy_node')
  assert.equal(describeTerminal(terminal), 'cmd (legacy node, assumed)')
})

test('terminal: lists are bounded and drop invalid entries', () => {
  const list = normalizeTerminalList([
    { type: 'cmd' },
    { type: 'powershell', version: '5.1.0' },
    null,
    { type: '' },
  ])
  assert.equal(list.length, 2)
  assert.deepEqual(list.map(entry => entry.type), ['cmd', 'powershell'])
})

test('terminal: feature lists are bounded, deduplicated and lowercased', () => {
  const features = normalizeFeatures(['Terminal.Profiles.V1', 'terminal.profiles.v1', '', 42, 'x'.repeat(80)])
  assert.deepEqual(features, ['terminal.profiles.v1'])
})
