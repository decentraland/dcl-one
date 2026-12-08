const TOOL_VERBS: Record<string, string> = {
  Read: 'Read',
  Edit: 'Edited',
  Write: 'Created',
  Bash: 'Ran',
  Run: 'Ran',
  Grep: 'Searched',
  Glob: 'Searched',
  WebSearch: 'Searched',
  WebFetch: 'Fetched',
  Task: 'Task',
};

export function toolChipLabel(tool: string): string {
  const mcp = /^mcp__.+?__(.+)$/.exec(tool);
  if (mcp !== null) return mcp[1].replace(/_/g, ' ');
  return TOOL_VERBS[tool] ?? tool;
}
