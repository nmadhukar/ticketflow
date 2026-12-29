/**
 * The Incident War Room's shapes: input, agent outputs, the suspended payload, the approval and
 * the stored incident brief.
 *
 * Every model output is a Zod object with explicit fields. The workflow then runs the grounding
 * gate (rules.ts buildIncidentBrief) which drops any line whose citation is not a real id of a
 * member ticket, and any ticket number that is not a cluster member. So a model can only reword
 * the facts the run's user was allowed to read.
 */
import { z } from 'zod';

const citation = z
  .object({
    kind: z.enum(['comment', 'history']),
    id: z.number().int().positive(),
  })
  .strict();

export const incidentInput = z
  .object({
    /** Optional explicit cluster, so Studio (or a CLI) can run the war room over a known group. */
    tracker: z.string().trim().min(1).max(40).optional().describe('Tracker ticket number of an explicit cluster'),
    similarity: z.number().min(0).max(1).optional().describe('Cluster confidence, when tickets are given'),
    minClusterSize: z.number().int().min(2).max(20).optional().describe('Smallest cluster treated as an incident (default 2)'),
    tickets: z
      .array(
        z.object({
          ticketNumber: z.string(),
          title: z.string(),
          description: z.string().default(''),
          category: z.string().default(''),
          status: z.string().default('open'),
          priority: z.string().default('medium'),
          createdAt: z.string().default(''),
        }),
      )
      .optional()
      .describe('An explicit cluster. Omit to find the incident in the live queue'),
  })
  .strict();

export type IncidentInput = z.infer<typeof incidentInput>;

export const incidentImpact = z
  .object({
    summary: z.string().trim().min(3).max(280),
    affectedCount: z.number().int().nonnegative(),
    firstSeen: z.string().trim().max(40).optional().nullable(),
    timeline: z
      .array(z.object({ ticketNumber: z.string(), text: z.string().trim().min(3).max(200), citation }))
      .max(20),
    risks: z.array(z.string().trim().min(3).max(200)).max(8),
  })
  .strict();

export const incidentRootCause = z
  .object({
    summary: z.string().trim().min(3).max(280),
    probableCauses: z.array(z.object({ text: z.string().trim().min(3).max(200), citation })).max(5),
    tried: z.array(z.object({ text: z.string().trim().min(3).max(200), citation })).max(10),
    nextSteps: z.array(z.string().trim().min(3).max(200)).max(8),
  })
  .strict();

export const incidentComms = z
  .object({
    statusUpdate: z.string().trim().min(3).max(1200),
    customerReplies: z
      .array(
        z.object({
          ticketNumber: z.string(),
          text: z.string().trim().min(3).max(600),
          citation: citation.nullable().optional(),
        }),
      )
      .max(20),
  })
  .strict();

export const incidentNetworkSchema = z.object({
  impact: incidentImpact.nullable(),
  rootCause: incidentRootCause.nullable(),
  comms: incidentComms.nullable(),
  degraded: z.array(z.string()),
  summary: z.string(),
});

/** The grounded, stored brief: what a manager approves. */
export const incidentBriefSchema = z.object({
  tracker: z.string(),
  members: z.array(z.string()),
  similarity: z.number(),
  summary: z.string(),
  impact: incidentImpact.nullable(),
  rootCause: incidentRootCause.nullable(),
  comms: incidentComms,
  degraded: z.array(z.string()),
  generatedAt: z.string(),
});

export const incidentSuspendedSchema = z.object({
  tracker: z.string(),
  members: z.array(z.string()),
  incident: z.boolean(),
  summary: z.string(),
  brief: incidentBriefSchema,
  question: z.string(),
});

export const incidentApprovalSchema = z.object({
  approved: z.boolean(),
  approvedBy: z.string().trim().min(1).max(120),
  note: z.string().trim().max(500).optional(),
  editedBrief: incidentBriefSchema.optional(),
  editedStatusUpdate: z.string().trim().min(3).max(1200).optional(),
  editedCustomerReplies: z.array(z.object({ ticketNumber: z.string(), text: z.string() })).optional(),
});

export const incidentWorkflowOutput = z.object({
  tracker: z.string(),
  members: z.array(z.string()),
  approved: z.boolean(),
  approvedBy: z.string(),
  note: z.string(),
  stored: z.boolean(),
  statusUpdate: z.string(),
  customerReplies: z.array(z.object({ ticketNumber: z.string(), text: z.string() })),
  brief: incidentBriefSchema,
  dropped: z.number().int(),
});

export type IncidentBrief = z.infer<typeof incidentBriefSchema>;
export type IncidentSuspended = z.infer<typeof incidentSuspendedSchema>;
export type IncidentApproval = z.infer<typeof incidentApprovalSchema>;
export type IncidentWorkflowOutput = z.infer<typeof incidentWorkflowOutput>;