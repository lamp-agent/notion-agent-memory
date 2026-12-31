/** A project selection narrows retrieval. It never grants source access. */
export interface ProjectPolicy {
  mode: 'legacy' | 'explicit';
  binding?: string;
}

export const defaultProjectPolicy: ProjectPolicy['mode'] = 'explicit';
export const legacyProjects: ProjectPolicy = { mode: 'legacy' };
export type ProjectRequest = { scope?: string; all_scopes?: boolean };
type Reason =
  'missing_scope' | 'binding_conflict' | 'ambiguous_scope' | 'invalid_scope' | 'mixed_scopes';

function validBinding(scope: string) {
  return scope === '' || (!/\p{Cs}/u.test(scope) && !!scope.trim() && !/\p{Cc}/u.test(scope));
}

export function readProjectPolicy(env: NodeJS.ProcessEnv): ProjectPolicy {
  const binding = env.KB_PROJECT_SCOPE;
  const mode =
    env.KB_PROJECT_POLICY?.trim() ?? (binding === undefined ? defaultProjectPolicy : 'explicit');
  if (mode !== 'legacy' && mode !== 'explicit')
    throw new Error('KB_PROJECT_POLICY must be legacy or explicit.');
  if (binding !== undefined && !validBinding(binding))
    throw new Error('KB_PROJECT_SCOPE must be an exact project name or empty for personal memory.');
  if (mode === 'legacy' && binding !== undefined)
    throw new Error('Clear KB_PROJECT_SCOPE before enabling legacy project selection.');
  return { mode, ...(binding === undefined ? {} : { binding }) };
}

export function selectionRequired(reason: Reason) {
  const message = {
    missing_scope:
      'Ask which project to use. Pass its exact scope or the empty string for personal memory. Do not infer a project or switch to all projects.',
    binding_conflict:
      'The selection conflicts with this client’s project binding. Confirm the intended project. Use the bound project or change KB_PROJECT_SCOPE and restart the client.',
    ambiguous_scope: 'Choose either one project or an explicit all-project comparison.',
    invalid_scope:
      'Supply an exact Unicode project name without NUL or the empty string for personal memory.',
    mixed_scopes:
      'Read one project at a time. Use separate requests for citations from different projects.',
  }[reason];
  return { scope_required: { reason, message, action: 'select_scope' as const } };
}
export type SelectionRequired = ReturnType<typeof selectionRequired>;

type Choice =
  { kind: 'one'; scope: string } | { kind: 'all' } | { kind: 'legacy' } | SelectionRequired;

export function selectProject(policy: ProjectPolicy, input: ProjectRequest): Choice {
  const { scope, all_scopes } = input;
  if (all_scopes && scope !== undefined) return selectionRequired('ambiguous_scope');
  if (policy.mode === 'explicit') {
    // Existing Notion names may contain line breaks or exceed the size of
    // a prompt field. A typed tool selector must round-trip those exact names.
    if (scope !== undefined && (/\p{Cs}/u.test(scope) || scope.includes('\0')))
      return selectionRequired('invalid_scope');
    if (
      policy.binding !== undefined &&
      (all_scopes || (scope !== undefined && scope !== policy.binding))
    )
      return selectionRequired('binding_conflict');
  }
  if (all_scopes) return { kind: 'all' };
  const selected = scope ?? policy.binding;
  if (selected !== undefined) return { kind: 'one', scope: selected };
  return policy.mode === 'legacy' ? { kind: 'legacy' } : selectionRequired('missing_scope');
}

// The same check runs before sync, embedding, reminder preparation or ranking.
// A comparison is passive. Its selectors always return to one exact scope.
export function projectRead<T extends ProjectRequest>(policy: ProjectPolicy, input: T) {
  const choice = selectProject(policy, input);
  if ('scope_required' in choice) return choice;
  const options =
    choice.kind === 'all'
      ? { ...input, decision_context: true, all_scopes: true, reinforce: false }
      : policy.mode === 'explicit' && choice.kind === 'one'
        ? { ...input, scope: choice.scope, decision_context: true }
        : input;
  if (choice.kind === 'all') Reflect.deleteProperty(options, 'context_query');
  return { options };
}

export function cliSelection(result: SelectionRequired) {
  return result.scope_required.message + ' Use --scope <name> or --personal.';
}
