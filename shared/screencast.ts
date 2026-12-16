import { defineRpc } from '@getpaseo/plugin';
import { z } from 'zod';
import { frameQualitySchema, frameRpc, sessionSchema, workspaceIdSchema } from './browser';

const streamQuality = z.union([frameQualitySchema,z.literal('auto')]);
export type StreamQuality = z.infer<typeof streamQuality>;
const viewer = z.string().min(1).max(100);

// A cumulative acknowledgement refers to one subscription, even across reconnects of the same panel.
export const frameFeedbackRpc = defineRpc({
  name: 'browser.frame_feedback',
  input: z.object({
    workspaceId: workspaceIdSchema, viewerId: viewer, streamId: z.string().uuid(),
    seq: z.number().int().positive(), decodeMs: z.number().finite().nonnegative(), heldMs: z.number().finite().nonnegative(),
  }),
  output: z.object({ok:z.boolean()}),
});
export type FrameFeedback = z.infer<typeof frameFeedbackRpc.input>;

/**
 * Real-time CDP Page.startScreencast push stream from daemon to client.
 * Mirrors Paseo's `defineSubscription` contract shape across Paseo 0.13–0.20+.
 */
export const frameStreamSubscription = {
  name: 'browser.frame_stream',
  input: z.object({
    workspaceId: workspaceIdSchema,
    quality: streamQuality.default('auto'),
    maxWidth: z.number().int().min(64).max(8192).optional(),
    maxHeight: z.number().int().min(64).max(8192).optional(),
    viewerId: viewer.optional(),
  }),
  event: z.object({
    frame: frameRpc.output.shape.frame,
    session: sessionSchema.optional(),
    sessionRevision: z.string().optional(),
  }),
} as const;

export type FrameStreamInput = z.infer<typeof frameStreamSubscription.input>;
export type FrameStreamEvent = z.infer<typeof frameStreamSubscription.event>;
