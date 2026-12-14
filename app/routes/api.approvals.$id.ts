/**
 * POST /api/approvals/:id  { decision: "approve" | "always" | "deny" }
 * Contesta un permiso pendiente; el turno del agente sigue en cuanto llega.
 * `:id` acepta el id completo o un prefijo único.
 */
import { data } from "react-router";
import type { Route } from "./+types/api.approvals.$id";
import { decidir, type Decision } from "~/.server/approvals";
import { markActivity } from "~/.server/acp";

const DECISIONES: Decision[] = ["approve", "always", "deny"];

export async function action({ params, request }: Route.ActionArgs) {
  if (request.method !== "POST") {
    return data({ error: "method not allowed" }, { status: 405 });
  }
  const body = (await request.json().catch(() => null)) as { decision?: string } | null;
  const decision = body?.decision as Decision;
  if (!DECISIONES.includes(decision)) {
    return data({ error: `decision debe ser una de: ${DECISIONES.join(", ")}` }, { status: 400 });
  }
  const r = decidir(params.id, decision);
  if (!r.ok) return data({ error: r.error }, { status: r.status });
  markActivity();
  return data({ approval: r.approval });
}
