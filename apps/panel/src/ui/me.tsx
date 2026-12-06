"use client";

import { createContext, useContext } from "react";
import { useApi } from "./api";
import type { Me } from "./types";

export const MeContext = createContext<Me | null>(null);

/** Whether the user can edit settings. API checks again. This only hides controls that would fail. */
export const useCanConfigure = (): boolean => useContext(MeContext)?.role !== "operator";

/** Current user for role-based rules, such as which actions to show on the Team page. */
export const useMe = (): Me | null => useContext(MeContext);

/**
 * Installation admins can see "Administrar a instalação" and the update button. API verifies access again.
 */
export const useInstallationAdmin = (): boolean => useContext(MeContext)?.installationAdmin === true;

/**
 * The update page is only in the installation area, regardless of whether its admin list is explicit
 * (settings hub, part 8). `null` means the person is not an installation admin, so show the version without
 * a link.
 */
export function updatePath(me: Me | null): string | null {
  return me?.installationAdmin ? "/installation/update" : null;
}

/** An organization where the account has an active membership (`GET /auth/organizations`). */
export interface Membership {
  organizationId: string;
  organizationName: string;
  current: boolean;
}

/**
 * Organizations for the header selector, or `null` when there is only one active membership or the list is
 * loading or failed. A single-customer user sees no new control.
 */
export function useOrganizationChoices(): Membership[] | null {
  const { data } = useApi<Membership[]>("/auth/organizations");
  return data && data.length > 1 ? data : null;
}
