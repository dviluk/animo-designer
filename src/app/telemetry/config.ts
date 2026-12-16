/**
 * Whether this build may send anything: never, in this fork, whatever the build sets. Upstream's
 * official release builds set `VITE_OPENPENCIL_FEEDBACK=on` to send pings, usage stats and problem
 * reports to its feedback service, and take campaigns from the ping's answer.
 */
export const FEEDBACK_ENABLED: boolean = false
