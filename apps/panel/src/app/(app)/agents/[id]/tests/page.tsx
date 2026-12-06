"use client";

// Legacy address for agent tests (slice 7c). Since tab slice 1 (design 2026-11-26, section 4.4), existing
// bookmarks open the Tests tab on the agent page.
import { useRouter } from "next/navigation";
import { use, useEffect } from "react";
import { Skeleton } from "../../../../../ui/kit";

export default function AgentTestsRedirect({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const router = useRouter();
  useEffect(() => {
    router.replace(`/agents/${id}?aba=testes`);
  }, [id, router]);
  return <Skeleton lines={6} />;
}
