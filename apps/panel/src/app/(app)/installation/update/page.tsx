import { UpdatePanel } from "../../settings/update-panel";

/** The update page (settings hub, part 8). The area layout already returns 404 to users without installation admin access. */
export default function InstallationUpdate() {
  return <UpdatePanel />;
}
