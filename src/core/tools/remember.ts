import { categories } from '../memory/types.js'
import { z } from 'zod'
import type { Tool } from './types.js'

const schema = z.object({
  facts: z
    .array(z.string().min(1))
    .min(1)
    .max(20)
    .describe('One or more standalone facts to keep.'),
  category: z.enum(categories).optional()
    .describe('Use procedural for conventions tied to the current project, preference for personal choices, episodic for past events and semantic for other facts.'),
  tags: z
    .array(z.string())
    .optional()
    .describe('Optional labels, e.g. ["preference"] or ["project", "conventions"].'),
})

export type RememberArgs = z.infer<typeof schema>

export const rememberTool: Tool<RememberArgs> = {
  name: 'remember',
  description:
    'Use only when the person explicitly asks to remember a specific fact. Automatic extraction handles other durable facts after the turn; do not call this tool just because a task detail seems useful. Save a durable fact that should outlive this session — a convention, a decision, or something about the user or their setup. An instruction about how Milo itself should work — how it speaks, what it may do — is not a fact: that goes to `instructions`, which the prompt carries every turn instead of recalling it. Save only what will still matter in a later session: a greeting, an acknowledgement, small talk, a one-off request, or anything that is true only of the task at hand is not a fact and must not be saved. Facts are later recalled by keyword match against what the user says, so write each as one short standalone sentence in the user\'s own terms. Do not save what is already in the code, in the repository, or in this transcript: recall is keyword-based, and trivia crowds out the facts that matter. A measurement or a version read off this run — a speed, a size, a number — changes and will mislead later; save the durable thing it was about, not the number.',
  schema,
  internal: true,
  async execute(args, ctx) {
    if (!ctx.remember) {
      return { content: 'Memory is not available in this session.', isError: true }
    }

    const facts = args.facts
      .map((text) => text.trim())
      .filter((text) => text.length > 0)
      .map((text) => ({
        text,
        ...(args.category && { category: args.category }),
        tags: args.tags?.length ? args.tags : ['assistant'],
        kind: 'fact' as const,
      }))

    if (facts.length === 0) return { content: 'Nothing to remember.', isError: true }

    const result = await ctx.remember(facts)
    if (!result.ok) return { content: result.error, isError: true }
    if (result.processed === 0) return { content: 'Those facts are already covered by existing notes.' }
    const skipped = result.duplicates ? ` ${result.duplicates} already covered.` : ''
    return { content: `Saved or updated ${result.processed} fact(s).${skipped}` }
  },
}
