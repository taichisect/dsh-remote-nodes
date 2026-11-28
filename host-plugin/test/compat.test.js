import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  HOST_FEATURES,
  MIN_NODE_APP,
  nodeCompatibility,
  parseAppVersion,
  versionAtLeast,
} from '../lib/compat.js'

test('compat: parses the node app string', () => {
  assert.deepEqual(parseAppVersion('DshRemoteNode/1.2.3'), {
    major: 1, minor: 2, patch: 3, version: '1.2.3',
  })
  assert.equal(parseAppVersion('DshRemoteNode/1.2.3-beta.1').version, '1.2.3')
  assert.equal(parseAppVersion('1.2.3').version, '1.2.3')
  assert.equal(parseAppVersion('not-a-version'), null)
  assert.equal(parseAppVersion(undefined), null)
})

test('compat: compares versions and minimums', () => {
  assert.equal(versionAtLeast('1.2.0', '1.2.0'), true)
  assert.equal(versionAtLeast('1.1.9', '1.2.0'), false)
  assert.equal(versionAtLeast('1.10.0', '1.2.0'), true)
  assert.equal(MIN_NODE_APP, '1.0.0')
})

test('compat: an old node keeps the base shell but lacks terminal profiles', () => {
  const compat = nodeCompatibility({ app_version: 'DshRemoteNode/1.1.0', features: [] })
  assert.equal(compat.supported, true)
  assert.deepEqual(compat.supported_features, [])
  assert.equal(compat.unsupported_features.find(entry => entry.feature === 'terminal.profiles.v1').reason, 'node_too_old')
  assert.equal(compat.unsupported_features.find(entry => entry.feature === 'terminal.sidebar.v1').reason, 'node_too_old')
})

test('compat: a node at the minimum plus the feature reports the capability', () => {
  const compat = nodeCompatibility({
    app_version: 'DshRemoteNode/1.2.0',
    features: ['terminal.profiles.v1'],
  })
  assert.equal(compat.supported, true)
  assert.deepEqual(compat.supported_features, ['terminal.profiles.v1'])
  assert.equal(compat.unsupported_features.some(entry => entry.feature === 'terminal.profiles.v1'), false)
})

test('compat: a newer node that does not report the feature is still gated', () => {
  const compat = nodeCompatibility({ app_version: 'DshRemoteNode/1.2.0', features: [] })
  assert.equal(compat.unsupported_features.find(entry => entry.feature === 'terminal.profiles.v1').reason, 'feature_not_reported')
})

test('compat: unparseable versions mark the node unsupported', () => {
  const compat = nodeCompatibility({ app_version: 'DshRemoteNode/unknown', features: [] })
  assert.equal(compat.supported, false)
  assert.equal(compat.unsupported_features.find(entry => entry.feature === 'terminal.profiles.v1').reason, 'node_version_unknown_or_too_old')
})

test('compat: host advertises both terminal features', () => {
  assert.equal(HOST_FEATURES.includes('terminal.profiles.v1'), true)
  assert.equal(HOST_FEATURES.includes('terminal.sidebar.v1'), true)
})
