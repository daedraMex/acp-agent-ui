/**
 * POST /api/conversations/:id/open — abre (o reanuda) un hilo y lo deja como
 * el hilo vivo. Es lo que hace el loader de /c/:id, pero sin renderizar nada:
 * lo usa la CLI (`iris`) para mandarle turnos a un hilo que ya existe.
 *
 * Ojo: sólo hay una sesión viva. Abrir un hilo aquí cierra el que tuviera
 * abierto la interfaz web (que recibe el evento `closed`).
 */
import { data } from "react-router";
import type { Route } from "./+types/api.conversations.$id.open";
import { abrirHilo, tituloDe } from "~/.server/acp";

export async function action({ params, request }: Route.ActionArgs) {
  if (request.method !== "POST") {
    return data({ error: "method not allowed" }, { status: 405 });
  }
  try {
    const s = await abrirHilo(params.id);
    const id = s.sessionId ?? params.id;
    return data({ conversationId: id, title: tituloDe(id) || s.title || null });
  } catch (e) {
    const msg = (e as Error).message;
    const status = /not found|no existe|unknown session/i.test(msg) ? 404 : 502;
    return data({ error: msg }, { status });
  }
}
