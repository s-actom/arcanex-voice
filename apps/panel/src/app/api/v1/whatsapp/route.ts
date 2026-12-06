import { handle } from "../../../../server/context";
import { observe } from "../../../../server/whatsapp";

// `owner` and `admin` only because the QR code in the response allows sending from the number.
export const GET = handle({ configure: true, after: (_, { deps, org, session }) => observe(deps, org, session.organizationId, { withQr: !session.support }) }, async () => null);
