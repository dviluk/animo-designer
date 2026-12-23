import * as v from 'valibot'

export const ticketShareSchema = v.object({
  id: v.pipe(v.string(), v.uuid()),
  /** The hash of the secret the holder had, which a renewed link replaces. */
  secretHash: v.string()
})

/** The link a ticket came by. */
export type TicketShare = v.InferOutput<typeof ticketShareSchema>
