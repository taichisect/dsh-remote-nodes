import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  DIALECT_SKILL_DESCRIPTION,
  DIALECT_SKILL_NAME,
  loadDialectCards,
  loadDialectSkillContent,
  terminalGuidanceText,
} from '../lib/dialects.js'

test('dialects: both shipped guides load', () => {
  const cards = loadDialectCards()
  assert.equal(typeof cards.cmd, 'string')
  assert.equal(typeof cards.powershell, 'string')
  assert.match(cards.cmd, /%VAR%/)
  assert.match(cards.powershell, /\$env:VAR/)
})

test('dialects: the static section names both dialects and the authoritative field', () => {
  const text = terminalGuidanceText()
  assert.match(text, /terminal\.type/)
  assert.match(text, /shell_kind/)
  assert.match(text, /cmd\.exe/)
  assert.match(text, /Windows PowerShell/)
  assert.match(text, /remote-terminal-dialects/)
})

test('dialects: the package skill is readable and named', () => {
  assert.equal(DIALECT_SKILL_NAME, 'remote-terminal-dialects')
  assert.match(DIALECT_SKILL_DESCRIPTION, /remote Windows node/i)
  const content = loadDialectSkillContent()
  assert.match(content, /cmd\.exe/)
  assert.match(content, /Windows PowerShell 5\.1/)
  assert.match(content, /shell_kind/)
})
