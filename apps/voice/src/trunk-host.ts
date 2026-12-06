// The trunk host parser lives in `packages/core` (R8 slice 10). The dashboard uses the same overlap
// comparison to warn before saving a range overlapping another organization.
export { hostsOverlap, isBlockTooWide, parseTrunkHost, type TrunkHost } from "@deskvoice/core";
