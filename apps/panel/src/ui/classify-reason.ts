/**
 * Message key for reasons `outcome_not_classified` and `analysis_not_done`. If an endpoint is configured
 * (`endpoint: true` in the payload), say the endpoint key was rejected. If a brain was selected for analysis
 * (`brain` in the payload), say the brain key was rejected.
 */
export const classifyReasonCode = (payload: Record<string, unknown>): string => {
  const reason = typeof payload.reason === "string" ? payload.reason : "";
  if (reason !== "rejected") return reason;
  if (typeof payload.brain === "string") return "rejected_brain";
  return payload.endpoint === true ? "rejected_endpoint" : reason;
};
