import { api } from "../../../ui/api";

// This URL prefix is the same in all languages.
export const URL_PREFIX = "https://";
export const put = (key: string, value: unknown): Promise<unknown> => api(`/settings/${key}`, { method: "PUT", body: { value } });
