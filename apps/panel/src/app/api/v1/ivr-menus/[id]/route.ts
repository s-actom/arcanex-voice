import { handle, notFound } from "../../../../../server/context";
import { menuInUse, menuSettings, numbersUsing, readMenu } from "../store";

export const GET = handle({}, ({ q, params }) => readMenu(q, params.id ?? ""));

const body = menuSettings.partial();

// Name, language, wait time, retries, and fallback action. Keys go through `options` and the announcement
// through `audio`.
export const PATCH = handle({ body, configure: true }, async ({ q, params, body, deps }) => {
  const current = await readMenu(q, params.id ?? "");
  await q.exec("update ivr_menus set name = $2, language = $3, timeout_ms = $4, max_attempts = $5, on_no_choice = $6, updated_at = $7 where id = $1", [
    current.id,
    body.name ?? current.name,
    body.language ?? current.language,
    body.timeoutMs ?? current.timeoutMs,
    body.maxAttempts ?? current.maxAttempts,
    body.onNoChoice ?? current.onNoChoice,
    deps.clock.now(),
  ]);
  return readMenu(q, current.id);
});

// A menu answering a number cannot be deleted. The error names the number so its routing can be changed
// first. Lock the menu row before checking so concurrent number assignments wait and the constraint's
// `on delete restrict` never reaches the response.
export const DELETE = handle({ configure: true }, async ({ q, params }) => {
  if (!(await q.one("select id from ivr_menus where id = $1 for update", [params.id]))) throw notFound();
  const numbers = await numbersUsing(q, params.id ?? "");
  if (numbers.length > 0) throw menuInUse(numbers);
  await q.exec("delete from ivr_menus where id = $1", [params.id]);
  return null;
});
