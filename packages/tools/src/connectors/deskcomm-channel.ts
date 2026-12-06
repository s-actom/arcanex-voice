// Dependency-free so the panel can import this value in the browser without pulling in networking
// code.

/**
 * Maximum length for the CRM channel name stored with the `deskcomm` connector (`channelLabel`).
 * The CRM supplies the name. The panel truncates it at this limit, and the API rejects longer
 * values.
 */
export const DESKCOMM_CHANNEL_LABEL_MAX = 120;
