import { expect, it } from "vitest";
import { parseNotes } from "./releases";

it.each(["Action required", "Requer atenção"])("highlights operator instructions under %s", (heading) => {
  expect(parseNotes(`### ${heading}\n\n- **Back up** Save a backup before updating.\n\n### Fixed\n\n- Repaired call transfers.`)).toEqual({
    attention: [{ title: "Back up", text: "Save a backup before updating." }],
    sections: [{ heading: "Fixed", items: [{ title: "", text: "Repaired call transfers." }] }],
  });
});
