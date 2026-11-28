import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { apply } from '../index.js'

/** Minimal Cordis context with the optional prompt/skill services. */
function createGuidanceContext({ visible = true } = {}) {
  const sections = []
  const skills = []
  const tools = new Map()
  const context = {
    logger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
    effect(fn) {
      const result = fn()
      return typeof result === 'function' ? result : () => {}
    },
    on() {
      return () => {}
    },
    async emit() {},
    tools: {
      register(definition) {
        tools.set(definition.name, definition)
        return () => tools.delete(definition.name)
      },
      get(name) {
        return visible ? { name } : undefined
      },
    },
    webServer: {
      registerUpgrade() {
        return () => {}
      },
      register() {
        return () => {}
      },
    },
    get() {
      return undefined
    },
    inject(services, callback) {
      const child = {
        ...context,
        systemPrompt: {
          section(definition) {
            sections.push(definition)
            return () => {}
          },
        },
        skills: {
          register(definition) {
            skills.push(definition)
            return () => {}
          },
        },
        tools: context.tools,
      }
      callback(child)
      return { dispose() {} }
    },
  }
  return { context, sections, skills, tools }
}

test('guidance: apply registers the terminal section and package skill', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'dsh-remote-nodes-guidance-'))
  try {
    const { context, sections, skills, tools } = createGuidanceContext()
    apply(context, { stateFile: path.join(dir, 'state.json') })

    assert.equal(tools.has('remote_shell'), true)
    assert.equal(sections.length, 1)
    assert.equal(sections[0].name, 'remote-nodes:terminal-dialects')
    assert.equal(sections[0].order, 1050)
    assert.equal(sections[0].interpolate, false)
    const text = sections[0].text({ scope: undefined, toolSet: undefined })
    assert.match(text, /cmd\.exe/)
    assert.match(text, /Windows PowerShell/)

    assert.equal(skills.length, 1)
    assert.equal(skills[0].name, 'remote-terminal-dialects')
    assert.equal(skills[0].source, 'bundled')
    assert.match(skills[0].description, /remote Windows node/i)
    assert.match(skills[0].content, /shell_kind/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('guidance: the section is empty when remote_shell is not visible', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'dsh-remote-nodes-guidance-'))
  try {
    const { context, sections } = createGuidanceContext({ visible: false })
    apply(context, { stateFile: path.join(dir, 'state.json') })
    assert.equal(sections[0].text({ scope: undefined, toolSet: {} }), '')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
