import Link from "next/link";
import { TriangleAlert } from "lucide-react";
import { cn } from "@/lib/utils";

/** Avertissement « connexion à refaire » d'un compte (accountWarning), jamais bloquant. */
export function AccountWarningNote({ message, className }: { message: string; className?: string }) {
  return (
    <p className={cn("flex items-start gap-1.5 text-[12px] leading-snug text-amber-700 dark:text-amber-400", className)}>
      <TriangleAlert className="mt-px size-3.5 shrink-0" />
      <span>
        {message}{" "}
        <Link href="/connections" className="font-semibold underline underline-offset-2">
          Ouvrir Connexions
        </Link>
      </span>
    </p>
  );
}
