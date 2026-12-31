import {
  projectRead,
  selectProject,
  selectionRequired,
  type ProjectPolicy,
  type SelectionRequired,
} from '../project-policy.js';
import type { MemoryTools } from './memory-tools.js';

type Expansion = Parameters<MemoryTools['expand']>[0];
type Selector = { scope?: string; decision_context?: boolean };

export function projectExpansion(policy: ProjectPolicy, input: Expansion) {
  if (policy.mode === 'legacy') return { options: input };
  // This operates on validated selectors, never on arbitrary objects in
  // quote bodies. Check the entire batch before reading any of its pages.
  const options = structuredClone(input);
  let selectors: Selector[];
  if (options.verify_quotes) selectors = options.verify_quotes.map((g) => g.expand);
  else if (options.read_links) selectors = options.read_links.sources;
  else if (options.find_mentions) selectors = [options.find_mentions.expand];
  else if (options.read_around) {
    selectors = [options.read_around.expand];
    if (options.read_around.secondary) selectors.push(options.read_around.secondary);
  } else selectors = [options];
  let selected: string | undefined;
  for (const selector of selectors) {
    const choice = selectProject(policy, selector);
    if ('scope_required' in choice) return choice;
    if (choice.kind !== 'one') return selectionRequired('missing_scope');
    if (selected !== undefined && selected !== choice.scope)
      return selectionRequired('mixed_scopes');
    selector.scope = selected = choice.scope;
    selector.decision_context = true;
  }
  return { options };
}

function selectionContent(result: SelectionRequired) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(result) }] };
}

export function projectMemory(memory: MemoryTools, policy: ProjectPolicy): MemoryTools {
  // Preserve prototype methods and their original receiver on custom adapters.
  return {
    remember: (input) => memory.remember(input),
    armTrigger: (input) => memory.armTrigger(input),
    supersede: (input) => memory.supersede(input),
    consolidateMemories(input) {
      // Previewing may synthesize episodic evidence. Resolve its project
      // before the provider sees any text. Keep write receipt inputs intact.
      if (input.dry_run === false || policy.mode === 'legacy')
        return memory.consolidateMemories(input);
      const choice = selectProject(policy, input);
      if ('scope_required' in choice) return choice;
      if (choice.kind !== 'one') return selectionRequired('missing_scope');
      return memory.consolidateMemories({ ...input, scope: choice.scope });
    },
    recall(input) {
      const request = projectRead(policy, input);
      return 'scope_required' in request ? request : memory.recall(request.options);
    },
    bootstrap(input) {
      const request = projectRead(policy, input);
      return 'scope_required' in request ? request : memory.bootstrap(request.options);
    },
    expand(input) {
      const request = projectExpansion(policy, input);
      return 'scope_required' in request
        ? selectionContent(request)
        : memory.expand(request.options);
    },
  };
}
