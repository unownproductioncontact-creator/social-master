import { redirect } from "next/navigation";
import { getOptionalSession } from "@/lib/dal";
import { deleteSession } from "@/lib/session";

/** Fin d'une session coupée ailleurs (voir verifySession). Une session encore valable n'est pas touchée :
 *  ce lien ne doit pas permettre de déconnecter quelqu'un. */
export async function GET() {
  if (!(await getOptionalSession())) await deleteSession();
  redirect("/login");
}
