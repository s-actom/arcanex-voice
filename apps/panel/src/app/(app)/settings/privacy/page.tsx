import { PrivacyPanel } from "../privacy-panel";
import { RecordingNoticePanel } from "../recording-notice-panel";

export default function PrivacySettings() {
  // Keep the notice outside `PrivacyPanel` so operators can still read it when that section is hidden from
  // them.
  return (
    <>
      <RecordingNoticePanel />
      <PrivacyPanel />
    </>
  );
}
