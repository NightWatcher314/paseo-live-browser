import { defineRpc } from '@getpaseo/plugin';
import { z } from 'zod';
import { workspaceIdSchema } from './browser';

/** Archive checks need only the current daemon's active workspace IDs. */
export const activeWorkspacesRpc = defineRpc({
  name: 'browser.active_workspaces',
  input: z.object({ verify: z.array(workspaceIdSchema).max(10000).optional() }),
  output: z.object({ workspaceIds: z.array(workspaceIdSchema) }),
});
