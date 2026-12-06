"use client";

import { useState } from "react";
import en from "../i18n/en/common";
import es from "../i18n/es/common";
import ptBR from "../i18n/pt-BR/common";
import { useDict } from "../i18n/provider";
import { ApiFailure } from "./api";
import { limitReachedText } from "./limit-reached";
import { Notice } from "./kit";
import { useCanConfigure } from "./me";

// Codes whose API messages carry details the operator needs, such as field names or counts.
const WITH_DETAIL = new Set(["validation_error", "invalid_numbers", "ivr_menu_in_use", "agent_in_ivr_menu"]);

/**
 * Pipeline refusals when saving an agent (`requirePipeline`, slice 6b) identify the component through
 * `detail.piece`. Replace `{piece}` with its localized display name. For an unknown component, use "a peça".
 */
export const withPiece = (text: string, error: ApiFailure, pieces: Record<string, string>): string =>
  text.replace("{piece}", (typeof error.detail?.piece === "string" ? pieces[error.detail.piece] : undefined) ?? pieces.piece ?? "");

/** Translate a API failure into a panel message describing what happened and what to do. */
export function useErrorText(): (error: unknown) => string {
  const common = useDict(ptBR, en, es);
  const t = common.errors;
  return (error) => {
    if (!(error instanceof ApiFailure)) return t.fallback;
    const limit = limitReachedText(error.code, error.detail, common.limitReached);
    if (limit) return limit;
    const own = Object.hasOwn(t, error.code) ? t[error.code as keyof typeof t] : t.fallback;
    const text = error.code.startsWith("pipeline_") ? withPiece(own, error, common.pipelinePieces) : own;
    return WITH_DETAIL.has(error.code) ? `${text} ${error.message}` : text;
  };
}

export interface Action {
  busy: boolean;
  error: string;
  done: boolean;
  /** Run the action. Return `true` on success. Store any error in `error` as localized panel text. */
  run(task: () => Promise<unknown>): Promise<boolean>;
}

/** Save-button state: busy, error, and "salvo". */
export function useAction(): Action {
  const errorText = useErrorText();
  const [state, setState] = useState({ busy: false, error: "", done: false });
  const run = async (task: () => Promise<unknown>): Promise<boolean> => {
    setState({ busy: true, error: "", done: false });
    try {
      await task();
      setState({ busy: false, error: "", done: true });
      return true;
    } catch (failure) {
      setState({ busy: false, error: errorText(failure), done: false });
      return false;
    }
  };
  return { ...state, run };
}

/** Outcome of the latest action: its error or a restrained "Salvo.". */
export function ActionStatus({ action }: { action: Action }) {
  const t = useDict(ptBR, en, es);
  if (action.error) return <Notice tone="fail">{action.error}</Notice>;
  return action.done ? (
    <span role="status" className="text-ok">
      {t.actions.saved}
    </span>
  ) : null;
}

/** Operator notice for settings pages. */
export function ReadOnlyNotice() {
  const t = useDict(ptBR, en, es);
  return useCanConfigure() ? null : <Notice>{t.readOnly}</Notice>;
}
