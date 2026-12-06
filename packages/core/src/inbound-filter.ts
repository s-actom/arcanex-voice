// The panel imports this file too (`@deskvoice/core/inbound-filter`), so it has no database
// dependency.

/**
 * Whether the PBX's inbound filter applies to this line (R14, contract 11). IP-based lines always
 * filter. `trunks.inbound_filter` controls only registration-based lines. Rendering, planning, and
 * the panel read this effective value. Switching mode does not write the column. Switching a
 * registration-based line with filtering disabled to IP-based applies filtering immediately.
 * Switching back restores the setting in the column. A missing column value counts as enabled, the
 * default.
 */
export function inboundFilterOn(trunk: { authMode: "register" | "ip"; inboundFilter?: boolean | null }): boolean {
  return trunk.authMode === "ip" || trunk.inboundFilter !== false;
}
