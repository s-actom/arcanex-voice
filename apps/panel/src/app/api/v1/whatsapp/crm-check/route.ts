import { handle } from "../../../../../server/context";
import { checkCrm } from "../../../../../server/whatsapp";

// `owner` and `admin` only. The check uses the saved connector token to read the two CRM endpoints.
export const POST = handle({ configure: true, after: (_, { deps, session }) => checkCrm(deps, session) }, async () => null);
