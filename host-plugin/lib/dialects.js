/**
 * Model-facing terminal dialect guidance.
 *
 * The core contract is a short, static system-prompt section: the tool result's
 * `shell_kind` is authoritative, and both dialects the Host can guide are
 * summarized. Longer examples live in the package skill and load only when the
 * model asks for it.
 *
 * @module host-plugin/lib/dialects
 */

import { readFileSync } from 'node:fs'

/** Skill name registered with `ctx.skills`. */
export const DIALECT_SKILL_NAME = 'remote-terminal-dialects'

/** Skill routing description. */
export const DIALECT_SKILL_DESCRIPTION =
  'Deep reference for composing commands on a remote Windows node with cmd.exe or Windows PowerShell 5.1.'

const SECTION_INTRO = [
  'Remote nodes run a persistent shell with a fixed dialect. Read the node\'s `terminal.type` from `remote_node_list` or `remote_node_status`, and the shell\'s `shell_kind` from `remote_shell` (`open`, `list`, or `exec`). The shell\'s `shell_kind` is authoritative; write the command in that dialect, never mix cmd and PowerShell syntax, and never assume the local bash or pwsh dialect applies.',
].join('\n')

const SECTION_FOOTER = 'If the skill catalog lists `remote-terminal-dialects`, load it for longer examples and failure analysis.'

/** Read one UTF-8 Markdown file next to this module. */
function readDialect(name) {
  const text = readFileSync(new URL(`./dialects/${name}.md`, import.meta.url), 'utf8').trim()
  if (text.length === 0) throw new Error(`remote-nodes: dialect guide dialects/${name}.md is empty`)
  return text
}

/** Read the long-form skill body shipped with the plugin. */
export function loadDialectSkillContent() {
  const text = readFileSync(
    new URL('../skills/remote-terminal-dialects/SKILL.md', import.meta.url),
    'utf8',
  ).trim()
  if (text.length === 0) throw new Error('remote-nodes: dialect skill content is empty')
  return text
}

/** Load both dialect cards. A missing file fails activation instead of silently degrading. */
export function loadDialectCards() {
  return {
    cmd: readDialect('cmd'),
    powershell: readDialect('powershell'),
  }
}

/**
 * Build the static system-prompt section text.
 * @param {{cmd: string, powershell: string}} [cards]
 * @returns {string}
 */
export function terminalGuidanceText(cards = loadDialectCards()) {
  return [
    SECTION_INTRO,
    cards.cmd,
    cards.powershell,
    SECTION_FOOTER,
  ].join('\n\n')
}
