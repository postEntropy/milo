import path from 'node:path'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { afterEach, describe, expect, it } from 'vitest'
import { buildSystemPrompt } from '../src/core/agent/system.js'
import { SqliteMemory } from '../src/core/memory/sqlite.js'
import type { ChatRequest, Provider, StreamEvent, ToolSpec } from '../src/core/providers/types.js'
import { Session } from '../src/core/session.js'
import { MemorySessionStore } from '../src/core/sessions/memory-store.js'
import {
  discoverSkills,
  formatSkillList,
  parseSkill,
  SkillLibrary,
  type Skill,
} from '../src/core/skills/index.js'
import { createReadSkillTool } from '../src/core/tools/read-skill.js'
import { createToolRegistry } from '../src/core/tools/index.js'
import { makeTree, type Tree } from './tree.js'

let tree: Tree

afterEach(() => tree?.cleanup())

/** One `SKILL.md` body, frontmatter included. */
function skillFile(name: string, description: string, body = 'Do the thing.'): string {
  return `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`
}

function nameOf(skill: Skill): string {
  return skill.name
}

describe('parseSkill', () => {
  it('reads the name, the description and the body', () => {
    const skill = parseSkill(skillFile('deploy', 'How to deploy'), {
      fallbackName: 'ignored',
      path: '/skills/deploy/SKILL.md' })

    expect(skill).not.toBeNull()
    expect(skill!.name).toBe('deploy')
    expect(skill!.description).toBe('How to deploy')
    expect(skill!.body).toBe('Do the thing.')
  })

  it('falls back to the directory name when the frontmatter omits one', () => {
    const skill = parseSkill('---\ndescription: no name here\n---\nbody', {
      fallbackName: 'from-dir',
      path: '/x/SKILL.md' })

    expect(skill!.name).toBe('from-dir')
  })

  it('strips quotes around a value', () => {
    const skill = parseSkill('---\nname: "quoted"\ndescription: \'also quoted\'\n---\nbody', {
      fallbackName: 'x',
      path: '/x/SKILL.md' })

    expect(skill!.name).toBe('quoted')
    expect(skill!.description).toBe('also quoted')
  })

  it('drops a skill with no description — it cannot be indexed', () => {
    const skill = parseSkill('---\nname: nameless\n---\nbody', {
      fallbackName: 'x',
      path: '/x/SKILL.md' })

    expect(skill).toBeNull()
  })

  it('treats an unterminated frontmatter as body, not a header', () => {
    const skill = parseSkill('---\nname: x\ndescription: y\nbody with no closing fence', {
      fallbackName: 'x',
      path: '/x/SKILL.md' })

    expect(skill).toBeNull()
  })
})

describe('discoverSkills', () => {
  it('finds one SKILL.md per directory', () => {
    tree = makeTree({
      'global/alpha/SKILL.md': skillFile('alpha', 'the first'),
      'global/beta/SKILL.md': skillFile('beta', 'the second'),
    })

    const skills = discoverSkills(path.join(tree.root, 'global'))

    expect(skills.map(nameOf)).toEqual(['alpha', 'beta'])
  })

  it('skips a directory with no SKILL.md and one with no description', () => {
    tree = makeTree({
      'global/readme-only/notes.md': 'x',
      'global/nameless/SKILL.md': '---\nname: nameless\n---\nbody',
    })

    const skills = discoverSkills(path.join(tree.root, 'global'))

    expect(skills).toEqual([])
  })

  it('is not an error when the directory does not exist', () => {
    expect(discoverSkills('/nope/definitely/missing')).toEqual([])
  })
})

describe('SkillLibrary', () => {
  it('serves a skill installed after it was built, without a restart', () => {
    tree = makeTree({ 'global/deploy/SKILL.md': skillFile('deploy', 'How to deploy') })
    const dir = path.join(tree.root, 'global')
    const library = new SkillLibrary(dir)

    expect(library.list().map(nameOf)).toEqual(['deploy'])

    mkdirSync(path.join(dir, 'review'), { recursive: true })
    writeFileSync(path.join(dir, 'review', 'SKILL.md'), skillFile('review', 'How to review'))

    expect(library.list().map(nameOf)).toEqual(['deploy', 'review'])
    expect(library.find('review')?.description).toBe('How to review')
  })

  it('drops one removed from the directory', () => {
    tree = makeTree({
      'global/deploy/SKILL.md': skillFile('deploy', 'How to deploy'),
      'global/review/SKILL.md': skillFile('review', 'How to review'),
    })
    const dir = path.join(tree.root, 'global')
    const library = new SkillLibrary(dir)

    rmSync(path.join(dir, 'review'), { recursive: true, force: true })

    expect(library.list().map(nameOf)).toEqual(['deploy'])
    expect(library.find('review')).toBeUndefined()
  })
})

describe('read_skill tool', () => {
  function oneSkill(): { skill: Skill; library: SkillLibrary } {
    tree = makeTree({ 'global/deploy/SKILL.md': skillFile('deploy', 'How to deploy', 'Run the pipeline.') })
    const dir = path.join(tree.root, 'global')
    return { skill: discoverSkills(dir)[0]!, library: new SkillLibrary(dir) }
  }

  it('returns the instructions by name', async () => {
    const tool = createReadSkillTool(oneSkill().library)

    const result = await tool.execute({ name: 'deploy' }, { cwd: '.', signal: new AbortController().signal })

    expect(result.isError).toBeFalsy()
    expect(result.content).toContain('Run the pipeline.')
  })

  it('lists what is available when the name is unknown', async () => {
    const tool = createReadSkillTool(oneSkill().library)

    const result = await tool.execute({ name: 'nope' }, { cwd: '.', signal: new AbortController().signal })

    expect(result.isError).toBe(true)
    expect(result.content).toContain('deploy')
  })

  it('re-reads the body from disk, so an edit lands without a restart', async () => {
    const { skill, library } = oneSkill()
    const tool = createReadSkillTool(library)
    writeFileSync(skill.path, skillFile('deploy', 'How to deploy', 'A brand new body.'))

    const result = await tool.execute({ name: 'deploy' }, { cwd: '.', signal: new AbortController().signal })

    expect(result.content).toContain('A brand new body.')
  })

  it('reads a skill installed after the tool was built', async () => {
    const { library } = oneSkill()
    const tool = createReadSkillTool(library)
    const dir = path.dirname(path.dirname(library.find('deploy')!.path))
    mkdirSync(path.join(dir, 'review'), { recursive: true })
    writeFileSync(path.join(dir, 'review', 'SKILL.md'), skillFile('review', 'How to review', 'Read the diff.'))

    const result = await tool.execute({ name: 'review' }, { cwd: '.', signal: new AbortController().signal })

    expect(result.isError).toBeFalsy()
    expect(result.content).toContain('Read the diff.')
  })

  it('is read-only, so it never asks for confirmation', () => {
    expect(createReadSkillTool(oneSkill().library).readOnly).toBe(true)
  })
})

describe('system prompt', () => {
  const base = {
    base: 'You are Milo.',
    cwd: '/tmp',
    provider: 'openai',
    model: 'gpt',
    tools: [],
    memories: [],
  }

  it('indexes the skills when there are any', () => {
    const prompt = buildSystemPrompt({
      ...base,
      skills: [{ name: 'deploy', description: 'How to deploy' }],
    })

    expect(prompt).toContain('## Skills')
    expect(prompt).toContain('- deploy: How to deploy')
    // The index says it is the whole set, without exposing machine paths, so
    // the model answers "what do you have?" from context instead of going to look.
    expect(prompt).toContain('the whole inventory')
    expect(prompt).not.toContain(path.join('/tmp', '.milo', 'skills'))
    expect(prompt).toContain('other agents do not count')
  })

  it('omits the section when there are none', () => {
    expect(buildSystemPrompt(base)).not.toContain('## Skills')
    expect(buildSystemPrompt({ ...base, skills: [] })).not.toContain('## Skills')
  })
})

describe('createToolRegistry', () => {
  it('registers `read_skill` whenever a skill library is wired in', () => {
    tree = makeTree({ 'global/.keep': '' })
    const dir = path.join(tree.root, 'global')

    expect(createToolRegistry().has('read_skill')).toBe(false)
    expect(createToolRegistry({ skills: new SkillLibrary(dir) }).has('read_skill')).toBe(true)
  })
})

describe('Session skills lifecycle', () => {
  it('offers `read_skill` on the next turn after the first skill is installed without restarting', async () => {
    tree = makeTree({ 'skills/.keep': '', 'mem/.keep': '' })
    const skillsDir = path.join(tree.root, 'skills')
    const skills = new SkillLibrary(skillsDir)
    const registry = createToolRegistry({ skills })
    const memory = new SqliteMemory({ dir: path.join(tree.root, 'mem') })
    const store = new MemorySessionStore()
    const record = await store.create()

    const seenTools: string[][] = []
    const seenSystems: string[] = []
    const provider: Provider = {
      id: 'capturing',
      async *stream(req: ChatRequest): AsyncGenerator<StreamEvent> {
        seenTools.push((req.tools ?? []).map((t: ToolSpec) => t.name))
        seenSystems.push([req.system, req.systemDynamic].filter(Boolean).join('\n\n'))
        yield { type: 'text', delta: 'ok' }
        yield { type: 'done', finishReason: 'stop' }
      },
    }

    const session = new Session({
      provider,
      model: 'test-model',
      system: 'BASE',
      registry,
      memory,
      store,
      scope: { gateway: 'cli', chatId: 't' },
      record,
      cwd: tree.root,
      skills: () => skills.list(),
    })

    for await (const _ of session.send('hello')) { /* drain */ }
    expect(seenTools[0]).not.toContain('read_skill')
    expect(seenSystems[0]).not.toContain('## Skills')

    mkdirSync(path.join(skillsDir, 'arkivo'), { recursive: true })
    writeFileSync(path.join(skillsDir, 'arkivo', 'SKILL.md'), skillFile('arkivo', 'Backup tool'))

    for await (const _ of session.send('use arkivo')) { /* drain */ }
    expect(seenTools[1]).toContain('read_skill')
    expect(seenSystems[1]).toContain('## Skills')
    expect(seenSystems[1]).toContain('- arkivo: Backup tool')
  })
})

describe('formatSkillList', () => {
  it('names each skill and says how to add one when there are none', () => {
    expect(formatSkillList([])).toContain('No skills found')
    expect(formatSkillList([{ name: 'deploy', description: 'How to deploy' }])).toContain(
      '- deploy — How to deploy',
    )
  })
})
