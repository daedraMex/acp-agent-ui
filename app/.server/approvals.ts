/**
 * Aprobaciones: cuando el agente pide permiso (`session/request_permission`)
 * la petición se guarda aquí y el turno ESPERA hasta que alguien decida, con
 * `POST /api/approvals/:id` (lo usa `iris approve` / `iris deny`).
 *
 * Variables de entorno:
 *   ACP_PERMISSIONS=ask|auto              ask (default): preguntar. auto: lo de antes, aprobar todo.
 *   ACP_PERMISSIONS_AUTO_KINDS=read,search,think
 *                                         tipos de herramienta que se aprueban solos aun en "ask".
 *                                         Vacío = preguntar todo.
 *   ACP_PERMISSIONS_SAFE_SHELL=cat,ls,…   comandos de shell de SÓLO LECTURA que pasan sin
 *                                         preguntar, si no traen nada que encadene o escriba
 *                                         (; & | > < ` $( ni saltos de línea). Vacío = preguntar
 *                                         todo el shell. Ver esLecturaSegura().
 *   ACP_PERMISSION_TIMEOUT_MS=1800000     sin respuesta en ese tiempo, se RECHAZA (30 min).
 *   ACP_PERMISSION_NOTIFY_URL=            opcional: URL a la que se hace POST con el aviso
 *                                         (p. ej. un tema de ntfy.sh para que llegue al celular).
 *   ACP_PUBLIC_URL=                       opcional: la URL de la oficina en tu tailnet
 *                                         (https://pop-os.xxx.ts.net). Con ella, el aviso de
 *                                         ntfy trae botones de Aprobar / Rechazar.
 *
 * Lo pendiente vive en memoria: si el server se reinicia, la petición del agente
 * muere con la conexión, así que no hay nada que rescatar.
 */
import { randomUUID } from "node:crypto";

export type ApprovalStatus = "pending" | "approved" | "denied" | "expired" | "cancelled";
export type Decision = "approve" | "always" | "deny";

export interface PermissionOption {
  optionId: string;
  name?: string;
  kind?: string; // allow_once | allow_always | reject_once | reject_always
}

export interface Approval {
  id: string;
  sessionId: string | null;
  conversationTitle: string | null;
  tool: { id: string; title: string; kind: string | null; input?: unknown };
  options: PermissionOption[];
  createdAt: number;
  expiresAt: number;
  status: ApprovalStatus;
  decidedAt?: number;
  decision?: Decision;
  auto?: boolean;
}

type Outcome = { outcome: { outcome: "selected"; optionId: string } | { outcome: "cancelled" } };

const MODE = (process.env.ACP_PERMISSIONS ?? "ask").toLowerCase() === "auto" ? "auto" : "ask";
const AUTO_KINDS = new Set(
  (process.env.ACP_PERMISSIONS_AUTO_KINDS ?? "read,search,think")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
);
const TIMEOUT_MS = Math.max(10_000, Number(process.env.ACP_PERMISSION_TIMEOUT_MS ?? 30 * 60_000) || 30 * 60_000);
const NOTIFY_URL = process.env.ACP_PERMISSION_NOTIFY_URL || "";
const PUBLIC_URL = (process.env.ACP_PUBLIC_URL || "").replace(/\/+$/, "");
const MAX_HISTORY = 50;
const SAFE_SHELL = new Set(
  (process.env.ACP_PERMISSIONS_SAFE_SHELL ?? "cat,ls,head,tail,grep,wc,pwd,find,stat,du,tree,file,which,git")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
);
// git sólo con subcomandos que leen. (branch no: `branch -D` borra.)
const GIT_LECTURA = new Set(["status", "log", "diff", "show"]);
// find: lo que borra, ejecuta o escribe archivos.
const FIND_PELIGROSO = new Set(["-delete", "-exec", "-execdir", "-ok", "-okdir", "-fprint", "-fprint0", "-fprintf", "-fls"]);

/** El comando completo de una petición de shell, o null si no se puede saber con certeza. */
export function comandoDeShell(tc: any): string | null {
  const titulo = String(tc?.title ?? "");
  const raw = tc?.rawInput;
  const esShell = /^shell\b/i.test(titulo) || tc?.kind === "execute" || (raw && typeof raw === "object" && "command" in raw);
  if (!esShell) return null;
  if (raw && typeof raw === "object" && typeof raw.command === "string") return raw.command;
  if (typeof raw === "string") return raw;
  // Último recurso: el título "shell · <comando>", pero sólo si no viene recortado.
  const m = titulo.match(/^shell\s*·\s*(.+)$/i);
  if (m && !/(…|\.\.\.)\s*$/.test(m[1])) return m[1];
  return null;
}

/**
 * ¿Es un comando que sólo lee? Estricto a propósito: ante la duda, no.
 * Nada que encadene, redirija o sustituya; el programa en la lista; y para
 * git y find, sólo sus formas de lectura.
 */
export function esLecturaSegura(cmd: string, permitidos: Set<string> = SAFE_SHELL): boolean {
  if (!cmd || permitidos.size === 0) return false;
  if (/[;&|<>`\n\r]|\$\(/.test(cmd)) return false;
  const tokens = cmd.trim().split(/\s+/);
  const prog = (tokens[0] ?? "").split("/").pop() ?? "";
  if (!permitidos.has(prog)) return false;
  if (tokens.some((t) => /^--output/.test(t))) return false;
  if (prog === "git") {
    // El subcomando es el primer argumento que no es opción (saltando el valor de -C y -c).
    let sub = "";
    for (let i = 1; i < tokens.length; i++) {
      if (tokens[i] === "-C" || tokens[i] === "-c") { i++; continue; }
      if (!tokens[i].startsWith("-")) { sub = tokens[i]; break; }
    }
    return GIT_LECTURA.has(sub);
  }
  if (prog === "find") return !tokens.some((t) => FIND_PELIGROSO.has(t));
  return true;
}

const pendientes = new Map<string, { approval: Approval; resolve: (o: Outcome) => void; timer: NodeJS.Timeout }>();
const historial: Approval[] = [];

/** Elige la opción ACP que corresponde a la decisión. */
function outcomeFor(options: PermissionOption[], decision: Decision): Outcome {
  const by = (...kinds: string[]) => kinds.map((k) => options.find((o) => o.kind === k)).find(Boolean);
  const opt =
    decision === "always"
      ? by("allow_always", "allow_once")
      : decision === "approve"
        ? by("allow_once", "allow_always")
        : by("reject_once", "reject_always");
  if (opt) return { outcome: { outcome: "selected", optionId: opt.optionId } };
  // Sin opción de rechazo, "cancelled" es la forma ACP de decir que no.
  if (decision === "deny") return { outcome: { outcome: "cancelled" } };
  return { outcome: { outcome: "selected", optionId: options[0]?.optionId ?? "allow" } };
}

function archivar(a: Approval) {
  historial.unshift({ ...a });
  if (historial.length > MAX_HISTORY) historial.length = MAX_HISTORY;
}

/** Un header con acentos, en el formato que entiende ntfy (RFC 2047). */
const utf8Header = (s: string) => `=?UTF-8?B?${Buffer.from(s, "utf8").toString("base64")}?=`;

function avisar(a: Approval) {
  if (!NOTIFY_URL) return;
  const id8 = a.id.slice(0, 8);
  const texto =
    `${a.tool.title}` +
    (a.conversationTitle ? `\nHilo: ${a.conversationTitle}` : "") +
    `\n\niris approve ${id8}  ·  iris deny ${id8}`;
  const headers: Record<string, string> = {
    "content-type": "text/plain; charset=utf-8",
    Title: utf8Header("El master pide permiso"),
    Tags: "raised_hand",
    Priority: "high",
  };
  // Con la URL de la oficina en tu tailnet, la notificación trae botones que
  // contestan directo (el teléfono hace el POST, así que debe estar en Tailscale).
  if (PUBLIC_URL) {
    const url = `${PUBLIC_URL}/api/approvals/${a.id}`;
    const accion = (label: string, decision: Decision) =>
      `http, ${label}, ${url}, method=POST, headers.content-type=application/json, body={"decision":"${decision}"}, clear=true`;
    headers.Actions = [accion("Aprobar", "approve"), accion("Rechazar", "deny")].join("; ");
  }
  fetch(NOTIFY_URL, { method: "POST", headers, body: texto, signal: AbortSignal.timeout(5000) })
    .then((r) => {
      if (!r.ok) console.warn(`[approvals] aviso: HTTP ${r.status}`);
    })
    .catch((e) => console.warn("[approvals] aviso:", (e as Error).message));
}

/**
 * Lo llama el handler de `session/request_permission`. Devuelve la respuesta
 * ACP; en modo "ask" no resuelve hasta que alguien decida o venza el plazo.
 */
export function pedirPermiso(
  params: any,
  ctx: { conversationTitle: string | null; onChange: (a: Approval) => void }
): Promise<Outcome> {
  const tc = params?.toolCall ?? {};
  const options: PermissionOption[] = (params?.options ?? []).map((o: any) => ({
    optionId: String(o.optionId),
    name: o.name,
    kind: o.kind,
  }));
  const now = Date.now();
  const approval: Approval = {
    id: randomUUID(),
    sessionId: params?.sessionId ?? null,
    conversationTitle: ctx.conversationTitle,
    tool: {
      id: tc.toolCallId ?? "?",
      title: tc.title ?? "herramienta",
      kind: tc.kind ?? null,
      input: tc.rawInput,
    },
    options,
    createdAt: now,
    expiresAt: now + TIMEOUT_MS,
    status: "pending",
  };

  const kind = (approval.tool.kind ?? "").toLowerCase();
  const cmd = comandoDeShell(tc);
  if (MODE === "auto" || (kind && AUTO_KINDS.has(kind)) || (cmd !== null && esLecturaSegura(cmd))) {
    Object.assign(approval, { status: "approved", decision: "approve", decidedAt: now, auto: true });
    archivar(approval);
    return Promise.resolve(outcomeFor(options, "approve"));
  }

  return new Promise<Outcome>((resolve) => {
    const timer = setTimeout(() => cerrar(approval.id, "expired", "deny"), TIMEOUT_MS);
    pendientes.set(approval.id, {
      approval,
      timer,
      resolve: (o) => {
        ctx.onChange({ ...approval });
        resolve(o);
      },
    });
    ctx.onChange({ ...approval });
    avisar(approval);
    console.log(`[approvals] pendiente ${approval.id.slice(0, 8)}: ${approval.tool.title}`);
  });
}

function cerrar(id: string, status: ApprovalStatus, decision: Decision): Approval | null {
  const p = pendientes.get(id);
  if (!p) return null;
  pendientes.delete(id);
  clearTimeout(p.timer);
  Object.assign(p.approval, { status, decision, decidedAt: Date.now() });
  archivar(p.approval);
  console.log(`[approvals] ${id.slice(0, 8)} → ${status}`);
  p.resolve(status === "cancelled" ? { outcome: { outcome: "cancelled" } } : outcomeFor(p.approval.options, decision));
  return { ...p.approval };
}

/** Decide una aprobación pendiente. Acepta id completo o prefijo único. */
export function decidir(idOPrefijo: string, decision: Decision):
  | { ok: true; approval: Approval }
  | { ok: false; status: 404 | 409; error: string } {
  const ids = [...pendientes.keys()].filter((k) => k === idOPrefijo || k.startsWith(idOPrefijo));
  if (ids.length > 1) return { ok: false, status: 409, error: `"${idOPrefijo}" es ambiguo` };
  if (ids.length === 0) {
    const ya = historial.find((h) => h.id === idOPrefijo || h.id.startsWith(idOPrefijo));
    return ya
      ? { ok: false, status: 409, error: `esa aprobación ya está ${ya.status}` }
      : { ok: false, status: 404, error: "no hay ninguna aprobación pendiente con ese id" };
  }
  const status: ApprovalStatus = decision === "deny" ? "denied" : "approved";
  return { ok: true, approval: cerrar(ids[0], status, decision)! };
}

/** Al cerrar un hilo, lo que quedó pendiente ya no tiene a quién contestarle. */
export function cancelarDeSesion(sessionId: string | null) {
  for (const [id, p] of pendientes) {
    if (!sessionId || p.approval.sessionId === sessionId) cerrar(id, "cancelled", "deny");
  }
}

export function listarAprobaciones(todas = false): Approval[] {
  const vivas = [...pendientes.values()].map((p) => ({ ...p.approval }));
  return todas ? [...vivas, ...historial] : vivas;
}

export const modoPermisos = () => ({
  mode: MODE,
  autoKinds: [...AUTO_KINDS],
  safeShell: [...SAFE_SHELL],
  timeoutMs: TIMEOUT_MS,
  notify: !!NOTIFY_URL,
});
