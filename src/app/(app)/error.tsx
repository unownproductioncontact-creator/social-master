"use client";

import { useEffect } from "react";
import { TriangleAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";

/** Erreur imprévue dans une page de l'app : le menu reste utilisable, un clic recharge la page. */
export default function AppError({ error, retry }: { error: unknown; retry: () => void }) {
  useEffect(() => {
    console.error(error);
  }, [error]);

  return (
    <EmptyState
      icon={TriangleAlert}
      title="Cette page n’a pas pu s’afficher"
      description="Vos publications programmées ne sont pas touchées. Réessayez ; si cela continue, revenez dans quelques minutes."
      action={
        <Button size="sm" onClick={() => retry()}>
          Réessayer
        </Button>
      }
    />
  );
}
