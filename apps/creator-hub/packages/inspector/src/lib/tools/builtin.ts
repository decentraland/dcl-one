import { blocksTool } from './blocks';
import { registerEditorTool } from './registry';
import { terrainTool } from './terrain';

/** The editor's own tools, registered once when this module loads. */
registerEditorTool(terrainTool);
registerEditorTool(blocksTool);
