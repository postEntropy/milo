import { isExternalTool } from '../../../src/gateways/tool-line.ts'
import type { IconName } from './Icons.js'

/**
 * The line icon a tool wears in the browser. The text surfaces — Telegram,
 * Discord, the terminal — draw the emoji from `tool-line.ts`, because a chat
 * client only has characters; a browser has a pen, and an emoji beside a drawn
 * interface reads as a different hand. This is the browser's own answer to the
 * same question, and it is deliberately a table of its own rather than a field in
 * the shared one: the shared table must keep the emoji for the surfaces that
 * cannot draw.
 */
const TOOL_ICONS: Record<string, IconName> = {
  read_file: 'file',
  list_dir: 'folder',
  // Which files match a pattern, against which lines inside them carry a term:
  // different questions, so different marks.
  glob: 'files',
  grep: 'search',
  fetch_url: 'link',
  read_x_post: 'link',
  read_attachment: 'file',
  write_file: 'file-plus',
  edit_file: 'edit',
  // One change across several files, and the project's own formatter: a stack of
  // pages for the first, a code mark for the second.
  apply_patch: 'files',
  format: 'code',
  remember: 'database',
  recall: 'history',
  search_history: 'history',
  // The saved sessions: a box of them, the mark the emoji table wears for the same tool.
  sessions: 'archive',
  web_search: 'globe',
  read_skill: 'note',
  view_image: 'eye',
  instructions: 'note',
  memories: 'database',
  routine: 'repeat',
  providers: 'cpu',
  settings: 'settings',
  task_lists: 'list-check',
  job_status: 'clock',
  job_wait: 'clock',
  job_input: 'terminal',
  job_kill: 'stop',
  git: 'branch',
  git_commit: 'branch',
  drive_search: 'drive',
  drive_read: 'drive',
  task: 'spark',
  crew: 'crew',
  bot_trigger: 'repeat',
  shell_command: 'terminal',
  browser_open: 'compass',
  browser_snapshot: 'eye',
  browser_screenshot: 'camera',
  browser_act: 'cursor',
  computer_list: 'monitor',
  computer_open: 'panel-left',
  computer_snapshot: 'eye',
  computer_act: 'cursor',
  // Every email tool wears the one mail mark, so a call reads the same whichever
  // of them ran — the page of the mailbox, not the verb.
  gmail_search: 'mail-shield',
  gmail_read: 'mail-shield',
  gmail_modify: 'mail-shield',
  gmail_draft: 'mail-shield',
  gmail_send: 'mail-shield',
  mail_labels: 'mail-shield',
}

/** A tool's mark, and a plain one for a tool this table has never heard of. */
export function toolIconName(name: string): IconName {
  // A tool that runs on someone else's server wears the MCP mark on every surface
  // that can draw one — the text surfaces wear the plug, per `tool-line.ts`.
  if (isExternalTool(name)) return 'mcp'
  return TOOL_ICONS[name] ?? 'settings'
}
