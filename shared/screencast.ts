import { z } from 'zod';
import { frameQualitySchema, frameRpc, sessionSchema, workspaceIdSchema } from './browser';

/**
 * Real-time CDP Page.startScreencast push stream from daemon to client.
 * Mirrors Paseo's `defineSubscription` contract shape across Paseo 0.13–0.20+.
 */
export const frameStreamSubscription = {
  name: 'browser.frame_stream',
  input: z.object({
    workspaceId: workspaceIdSchema,
    quality: frameQualitySchema.default('sharp'),
    maxWidth: z.number().int().min(64).max(8192).optional(),
    maxHeight: z.number().int().min(64).max(8192).optional(),
    viewerId: z.string().min(1).max(100).optional(),
  }),
  event: z.object({
    frame: frameRpc.output.shape.frame,
    session: sessionSchema.optional(),
    sessionRevision: z.string().optional(),
  }),
} as const;

export type FrameStreamInput = z.infer<typeof frameStreamSubscription.input>;
export type FrameStreamEvent = z.infer<typeof frameStreamSubscription.event>;
