/**
 * GET /api/approvals          — los permisos que esperan respuesta.
 * GET /api/approvals?all=1    — más los últimos decididos.
 */
import { data } from "react-router";
import type { Route } from "./+types/api.approvals";
import { listarAprobaciones, modoPermisos } from "~/.server/approvals";

export async function loader({ request }: Route.LoaderArgs) {
  const all = new URL(request.url).searchParams.get("all") === "1";
  return data({ approvals: listarAprobaciones(all), config: modoPermisos() });
}
