#!/usr/bin/env node
/**
 * iris — la CLI de tu plataforma de agentes.
 *
 * Le habla a la API de acp-agent-ui (la "oficina" en el ThinkCentre) para
 * conversar con el agente master desde la terminal, por ti o por otro agente
 * (Claude Code, Codex…). Sin dependencias: Node 22+ trae fetch, parseArgs y
 * readline.
 */
import { parseArgs } from "node:util";
import { mkdir, readFile, writeFile, chmod } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import readline from "node:readline/promises";

const VERSION = "0.1.0";

// Códigos de salida: la skill le dice al agente qué hacer con cada uno.
const EXIT = {
  OK: 0,
  ERROR: 1, // error inesperado
  USAGE: 2, // comando o argumentos mal escritos
  UNREACHABLE: 3, // sin URL configurada o el server no responde
  NOT_FOUND: 4, // el hilo no existe
  AGENT: 5, // el agente o la caja fallaron
  TIMEOUT: 6, // el turno tardó más que --timeout
  WAITING_APPROVAL: 7, // el master pidió permiso y el turno espera tu decisión
};

class CliError extends Error {
  constructor(message, code = EXIT.ERROR) {
    super(message);
    this.code = code;
  }
}

// ── Opciones ────────────────────────────────────────────────────────────────

const OPTIONS = {
  json: { type: "boolean" },
  url: { type: "string" },
  profile: { type: "string" },
  timeout: { type: "string" },
  limit: { type: "string" },
  "no-wait": { type: "boolean" },
  thoughts: { type: "boolean" },
  all: { type: "boolean" },
  always: { type: "boolean" },
  "wait-approvals": { type: "boolean" },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "v" },
};

const HELP = `iris ${VERSION} — habla con tu agente master desde la terminal.

Uso: iris <comando> [argumentos] [opciones]

Comandos:
  status                      ¿Responde la oficina? Muestra la URL y el hilo activo.
  ls                          Lista los hilos (conversaciones) con el master.
  new "mensaje"               Abre un hilo nuevo, manda el mensaje y espera la respuesta.
  send <id> "mensaje"         Manda un turno a un hilo existente y espera la respuesta.
  history <id>                Muestra los últimos mensajes de un hilo.
  chat [id]                   Conversación interactiva (para personas, no para agentes).
  model <id> <modelo>         Cambia el modelo del hilo.
  approvals                   Lista los permisos que el master está esperando (--all: también los decididos).
  approve <id>                Aprueba un permiso (--always: y que no vuelva a preguntar eso).
  deny <id>                   Rechaza un permiso.
  config                      Muestra la configuración activa.
  config set url <url>        Guarda la URL de acp-agent-ui (p. ej. http://thinkcentre:3000).
  completion <bash|zsh|fish>  Imprime el script de autocompletado para tu shell.

  <id> acepta el id completo o un prefijo único (los primeros 8 caracteres bastan).
  "mensaje" puede ser "-" para leerlo de stdin.

Opciones:
  --json          Salida en JSON (una sola línea, en stdout). Úsala siempre desde agentes.
  --url <url>     URL de acp-agent-ui para esta ejecución (también: IRIS_URL).
  --profile <n>   Perfil de configuración (también: IRIS_PROFILE).
  --timeout <s>   Segundos máximos de espera por turno (default 600).
  --limit <n>     Cuántos elementos traer en ls/history (default 20).
  --no-wait       new/send: encola el mensaje y sale sin esperar la respuesta.
  --thoughts      Muestra el razonamiento del agente (en stderr).
  --wait-approvals  Con --json: si el master pide permiso, sigue esperando en vez de salir con 7.
  -h, --help      Esta ayuda.   -v, --version  La versión.

Códigos de salida:
  0 ok · 1 error · 2 uso incorrecto · 3 sin URL o server caído
  4 no encontrado · 5 error del agente · 6 timeout
  7 el master pidió permiso: el turno espera un approve/deny

Nota: la oficina tiene una sola sesión viva. Abrir un hilo desde iris cierra
el que tuvieras abierto en la web (y al revés).`;

// ── Configuración ───────────────────────────────────────────────────────────

function configPath(profile) {
  const base = process.env.XDG_CONFIG_HOME
    ? join(process.env.XDG_CONFIG_HOME, "iris")
    : join(homedir(), ".config", "iris");
  return join(base, profile ? `config.${profile}.json` : "config.json");
}

async function loadConfig(profile) {
  try {
    return JSON.parse(await readFile(configPath(profile), "utf8"));
  } catch {
    return {};
  }
}

async function saveConfig(profile, cfg) {
  const p = configPath(profile);
  await mkdir(dirname(p), { recursive: true });
  await writeFile(p, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
  await chmod(p, 0o600).catch(() => {});
  return p;
}

function normalizeUrl(u) {
  let url;
  try {
    url = new URL(/^https?:\/\//.test(u) ? u : `http://${u}`);
  } catch {
    throw new CliError(`URL inválida: ${u}`, EXIT.USAGE);
  }
  return url.origin;
}

// ── Salida ──────────────────────────────────────────────────────────────────

const useColor = (json) =>
  !json && process.stdout.isTTY && !("NO_COLOR" in process.env);
let C = { dim: (s) => s, bold: (s) => s, red: (s) => s, green: (s) => s, cyan: (s) => s };
function setupColors(enabled) {
  if (!enabled) return;
  const w = (a, b) => (s) => `\x1b[${a}m${s}\x1b[${b}m`;
  C = { dim: w(2, 22), bold: w(1, 22), red: w(31, 39), green: w(32, 39), cyan: w(36, 39) };
}

const out = (s = "") => process.stdout.write(s + "\n");
const err = (s = "") => process.stderr.write(s + "\n");
const printJson = (v) => out(JSON.stringify(v));

function ago(ms) {
  if (!ms || Number.isNaN(ms)) return "—";
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 60) return "ahora";
  if (s < 3600) return `hace ${Math.floor(s / 60)} min`;
  if (s < 86400) return `hace ${Math.floor(s / 3600)} h`;
  return `hace ${Math.floor(s / 86400)} d`;
}

// ── HTTP ────────────────────────────────────────────────────────────────────

const enc = encodeURIComponent;

/** Id corto para mostrar: los UUID se recortan; los de goose (20261214_3) van completos. */
const shortId = (id = "") => (/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(id) ? id.slice(0, 8) : id);

async function api(base, method, path, body, timeoutMs = 120_000) {
  let res;
  try {
    res = await fetch(new URL(path, base), {
      method,
      headers: body ? { "content-type": "application/json" } : {},
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    if (e.name === "TimeoutError") {
      throw new CliError(`${base} no respondió en ${timeoutMs / 1000}s`, EXIT.TIMEOUT);
    }
    throw new CliError(
      `no pude conectar con ${base} (${e.cause?.code ?? e.message}). ¿Está prendido el ThinkCentre y conectado Tailscale?`,
      EXIT.UNREACHABLE
    );
  }
  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }
  if (!res.ok) {
    const code =
      res.status === 404 ? EXIT.NOT_FOUND : res.status >= 500 ? EXIT.AGENT : EXIT.ERROR;
    const e = new CliError(data.error ?? `HTTP ${res.status} en ${method} ${path}`, code);
    e.status = res.status;
    e.isHtml = data.raw !== undefined;
    throw e;
  }
  return data;
}

/** Lee un stream SSE y produce eventos {type, ...datos}. */
async function* sse(url, signal) {
  let res;
  try {
    res = await fetch(url, { headers: { accept: "text/event-stream" }, signal });
  } catch (e) {
    if (signal.aborted) throw signal.reason ?? e;
    throw new CliError(`no pude abrir el stream de eventos: ${e.message}`, EXIT.UNREACHABLE);
  }
  if (res.status === 404) throw new CliError("el hilo no está abierto en la oficina", EXIT.NOT_FOUND);
  if (!res.ok) throw new CliError(`el stream respondió HTTP ${res.status}`, EXIT.AGENT);

  const decoder = new TextDecoder();
  let buf = "";
  try {
    for await (const chunk of res.body) {
      buf += decoder.decode(chunk, { stream: true }).replace(/\r\n/g, "\n");
      let i;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const raw = buf.slice(0, i);
        buf = buf.slice(i + 2);
        let type = "message";
        let data = "";
        for (const line of raw.split("\n")) {
          if (line === ": connected") yield { type: "_connected" };
          if (line.startsWith(":")) continue;
          if (line.startsWith("event:")) type = line.slice(6).trim();
          else if (line.startsWith("data:")) data += (data ? "\n" : "") + line.slice(5).replace(/^ /, "");
        }
        if (!data) continue;
        let payload;
        try {
          payload = JSON.parse(data);
        } catch {
          payload = { raw: data };
        }
        yield { type, ...payload };
      }
    }
  } catch (e) {
    if (signal.aborted) throw signal.reason ?? e;
    throw new CliError(`se cortó el stream: ${e.message}`, EXIT.AGENT);
  }
  throw new CliError("el server cerró el stream antes de terminar el turno", EXIT.AGENT);
}

// ── Hilos ───────────────────────────────────────────────────────────────────

async function listConversations(base) {
  const r = await api(base, "GET", "/api/conversations");
  return r.conversations ?? [];
}

/** Acepta id completo o prefijo único. */
async function resolveId(base, id) {
  if (!id) throw new CliError("falta el <id> del hilo (búscalo con `iris ls`)", EXIT.USAGE);
  if (id === "nuevo" || /^[0-9a-f-]{36}$/i.test(id)) return id;
  const all = await listConversations(base);
  if (all.some((c) => c.id === id)) return id;
  const hits = all.filter((c) => c.id.startsWith(id));
  if (hits.length === 1) return hits[0].id;
  if (hits.length === 0) throw new CliError(`no hay ningún hilo que empiece con "${id}"`, EXIT.NOT_FOUND);
  throw new CliError(
    `"${id}" es ambiguo: ${hits.map((h) => h.id).join(", ")}`,
    EXIT.USAGE
  );
}

async function openConversation(base, id) {
  try {
    return await api(base, "POST", `/api/conversations/${enc(id)}/open`, {});
  } catch (e) {
    if (e.status === 404 && e.isHtml) {
      throw new CliError(
        "tu acp-agent-ui no tiene POST /api/conversations/:id/open. Aplica el parche que viene con iris y reinicia la oficina.",
        EXIT.ERROR
      );
    }
    throw e;
  }
}

async function createConversation(base) {
  const r = await api(base, "POST", "/api/conversations", {});
  if (!r.conversationId) throw new CliError("la oficina no devolvió el id del hilo nuevo", EXIT.AGENT);
  return r.conversationId;
}

/**
 * Un turno completo: se suscribe al SSE, manda el mensaje cuando ya está
 * escuchando (así no se pierde ningún pedazo) y junta todo hasta `done`.
 */
async function runTurn(base, id, text, { timeoutMs, onEvent, stopOnApproval = false } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(
    () => ctrl.abort(new CliError(`el turno tardó más de ${timeoutMs / 1000}s (sigue corriendo en la oficina)`, EXIT.TIMEOUT)),
    timeoutMs
  );
  const result = { conversationId: id, reply: "", stopReason: null, usage: null, tools: [] };
  const tools = new Map();
  let posted = false;
  try {
    for await (const e of sse(new URL(`/api/conversations/${enc(id)}/events`, base), ctrl.signal)) {
      if (e.type === "_connected") {
        if (!posted) {
          posted = true;
          await api(base, "POST", `/api/conversations/${enc(id)}/messages`, { text });
        }
        continue;
      }
      // Lo que el server repite al suscribirse (history, started, models…) no es de este turno.
      if (!posted || ["history", "started", "models", "config", "status"].includes(e.type)) continue;
      onEvent?.(e);
      if (e.type === "chunk") result.reply += e.text ?? "";
      else if (e.type === "tool") {
        const { type, input, output, ...t } = e;
        tools.set(e.id, { ...tools.get(e.id), ...t });
      } else if (e.type === "usage") result.usage = { used: e.used, size: e.size, cost: e.cost };
      else if (e.type === "title") result.title = e.title;
      else if (e.type === "permission" && e.status === "pending" && stopOnApproval) {
        result.status = "waiting_approval";
        result.approval = { id: e.id, title: e.title, kind: e.kind, expiresAt: e.expiresAt };
        break;
      }
      else if (e.type === "done") {
        result.stopReason = e.stopReason;
        break;
      } else if (e.type === "error") throw new CliError(e.message ?? "el agente reportó un error", EXIT.AGENT);
      else if (e.type === "closed") {
        throw new CliError("el hilo se cerró a media respuesta (¿lo abrieron desde la web?)", EXIT.AGENT);
      }
    }
  } finally {
    clearTimeout(timer);
    if (!ctrl.signal.aborted) ctrl.abort();
  }
  result.tools = [...tools.values()];
  result.status ??= "done";
  return result;
}

// ── Utilidades de comandos ──────────────────────────────────────────────────

async function readMessage(arg) {
  if (arg === "-" || (arg === undefined && !process.stdin.isTTY)) {
    const chunks = [];
    for await (const c of process.stdin) chunks.push(c);
    return Buffer.concat(chunks).toString("utf8").trim();
  }
  return (arg ?? "").trim();
}

function streamPrinter(opts) {
  const seen = new Map();
  let started = false;
  return (e) => {
    if (opts.json) return;
    if (e.type === "chunk") {
      started = true;
      process.stdout.write(e.text ?? "");
    } else if (e.type === "thought" && opts.thoughts) {
      process.stderr.write(C.dim(e.text ?? ""));
    } else if (e.type === "tool") {
      const prev = seen.get(e.id) ?? {};
      const t = { ...prev, ...e };
      seen.set(e.id, t);
      if (t.status && t.status !== prev.status && t.status !== "pending") {
        const mark = t.status === "completed" ? C.green("✓") : t.status === "failed" ? C.red("✗") : C.cyan("⚙");
        err(`${started ? "\n" : ""}${mark} ${C.dim(t.title ?? t.kind ?? "herramienta")} ${C.dim(`[${t.status}]`)}`);
      }
    } else if (e.type === "permission") {
      const id8 = (e.id ?? "").slice(0, 8);
      if (e.status === "pending") {
        err(`${started ? "\n" : ""}${C.bold("⏸ el master pide permiso:")} ${e.title}`);
        if (!opts.interactive) err(C.dim(`  contesta en otra terminal: iris approve ${id8}  ·  iris deny ${id8}`));
      } else {
        const label = { approved: C.green("✓ aprobado"), denied: C.red("✗ rechazado"), expired: C.red("✗ venció sin respuesta"), cancelled: C.dim("cancelado") }[e.status] ?? e.status;
        err(`${label} ${C.dim(e.title ?? "")}`);
      }
    } else if (e.type === "warning") {
      err(C.dim(`aviso: ${e.message}`));
    }
  };
}

function footer(r) {
  const parts = [`hilo ${shortId(r.conversationId)}`];
  if (r.usage?.used) parts.push(`${r.usage.used.toLocaleString("es-MX")} tokens de contexto`);
  if (r.usage?.cost) parts.push(`$${r.usage.cost.toFixed(4)}`);
  return C.dim(`— ${parts.join(" · ")}`);
}

const timeoutOf = (v) => {
  const n = v === undefined ? 600 : Number(v);
  if (!Number.isFinite(n) || n <= 0) throw new CliError("--timeout debe ser un número de segundos > 0", EXIT.USAGE);
  return n * 1000;
};
const limitOf = (v, max = 200) => {
  const n = v === undefined ? 20 : Number(v);
  if (!Number.isInteger(n) || n < 1 || n > max) throw new CliError(`--limit debe ser un entero entre 1 y ${max}`, EXIT.USAGE);
  return n;
};

// ── Comandos ────────────────────────────────────────────────────────────────

const commands = {
  async status(ctx) {
    const list = await listConversations(ctx.base);
    const activo = list.find((c) => c.activo) ?? null;
    const pend = await fetchApprovals(ctx.base, false).catch(() => null);
    const r = { ok: true, url: ctx.base, conversations: list.length, active: activo?.id ?? null, busy: !!activo?.busy, pendingApprovals: pend ? pend.approvals.length : null };
    if (ctx.json) return printJson(r);
    out(`${C.green("●")} oficina en ${C.bold(ctx.base)}`);
    out(`  ${list.length} hilos · ${activo ? `abierto: ${shortId(activo.id)} "${activo.title}"${activo.busy ? " (respondiendo)" : ""}` : "ninguno abierto"}`);
    if (pend?.approvals.length) out(`  ${C.bold(`${pend.approvals.length} permiso(s) esperando tu decisión`)} → iris approvals`);
  },

  async ls(ctx) {
    const list = (await listConversations(ctx.base)).slice(0, limitOf(ctx.opts.limit));
    if (ctx.json) {
      return printJson(
        list.map((c) => ({ id: c.id, title: c.title, messages: c.messageCount, updatedAt: c.updatedAt, active: !!c.activo, busy: !!c.busy }))
      );
    }
    if (!list.length) return out(C.dim("no hay hilos todavía. Empieza uno con: iris new \"hola\""));
    for (const c of list) {
      const mark = c.activo ? C.green("●") : " ";
      out(`${mark} ${C.cyan(shortId(c.id).padEnd(12))}  ${(c.title || "Sin título").slice(0, 50).padEnd(50)}  ${String(c.messageCount ?? 0).padStart(4)} msj  ${C.dim(ago(c.updatedAt))}`);
    }
  },

  async new(ctx) {
    const text = await readMessage(ctx.args[0]);
    if (!text) throw new CliError('falta el mensaje: iris new "…"', EXIT.USAGE);
    const id = await createConversation(ctx.base);
    return sendTo(ctx, id, text);
  },

  async send(ctx) {
    const id = await resolveId(ctx.base, ctx.args[0]);
    const text = await readMessage(ctx.args[1]);
    if (!text) throw new CliError('falta el mensaje: iris send <id> "…"', EXIT.USAGE);
    const opened = await openConversation(ctx.base, id);
    return sendTo(ctx, opened.conversationId ?? id, text);
  },

  async history(ctx) {
    const id = await resolveId(ctx.base, ctx.args[0]);
    const w = await api(ctx.base, "GET", `/api/conversations/${enc(id)}/messages?limit=${limitOf(ctx.opts.limit)}`);
    const msgs = (w.messages ?? []).map(({ images, ...m }) => ({ ...m, images: images?.length ?? 0 }));
    if (ctx.json) return printJson({ conversationId: id, messages: msgs, hasMore: !!w.hasMore });
    if (w.hasMore) out(C.dim("… hay mensajes anteriores (usa --limit para ver más)\n"));
    for (const m of msgs) {
      out(m.role === "user" ? C.bold("tú:") : C.cyan("master:"));
      out(m.text + (m.images ? C.dim(` [${m.images} imagen(es)]`) : ""));
      out();
    }
  },

  async model(ctx) {
    const id = await resolveId(ctx.base, ctx.args[0]);
    const value = ctx.args[1];
    if (!value) throw new CliError("falta el modelo: iris model <id> <modelo>", EXIT.USAGE);
    await openConversation(ctx.base, id);
    await api(ctx.base, "POST", `/api/conversations/${enc(id)}/model`, { value });
    if (ctx.json) return printJson({ ok: true, conversationId: id, model: value });
    out(`${C.green("✓")} hilo ${shortId(id)} ahora usa ${C.bold(value)}`);
  },

  async chat(ctx) {
    if (ctx.json) throw new CliError("chat es interactivo y no admite --json; usa send", EXIT.USAGE);
    if (!process.stdin.isTTY) throw new CliError("chat necesita una terminal interactiva; desde scripts usa send", EXIT.USAGE);
    let id = ctx.args[0] ? await resolveId(ctx.base, ctx.args[0]) : null;
    if (id) id = (await openConversation(ctx.base, id)).conversationId ?? id;
    err(C.dim(`conectado a ${ctx.base}${id ? ` · hilo ${shortId(id)}` : " · hilo nuevo"} · /salir para terminar`));
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.on("SIGINT", () => {
      rl.close();
      process.exit(0);
    });
    while (true) {
      const line = (await rl.question(C.bold("\ntú › "))).trim();
      if (!line) continue;
      if (line === "/salir" || line === "/exit") break;
      if (!id) id = await createConversation(ctx.base);
      out(C.cyan("master › "));
      const print = streamPrinter({ ...ctx.opts, interactive: true });
      const preguntas = new Map();
      const onEvent = (e) => {
        print(e);
        if (e.type !== "permission") return;
        if (e.status !== "pending") return preguntas.get(e.id)?.abort();
        const ac = new AbortController();
        preguntas.set(e.id, ac);
        rl.question(C.bold("  ¿Aprobar? [s]í / [n]o / [p]ara siempre › "), { signal: ac.signal })
          .then(async (ans) => {
            const a = ans.trim().toLowerCase();
            const decision = a.startsWith("p") ? "always" : a.startsWith("s") || a === "y" ? "approve" : "deny";
            await api(ctx.base, "POST", `/api/approvals/${enc(e.id)}`, { decision });
          })
          .catch((x) => {
            if (x?.name !== "AbortError") err(C.red(`  ✗ ${x.message}`));
          });
      };
      try {
        const r = await runTurn(ctx.base, id, line, { timeoutMs: timeoutOf(ctx.opts.timeout), onEvent });
        out();
        err(footer(r));
      } catch (e) {
        err(C.red(`\n✗ ${e.message}`));
      }
    }
    rl.close();
  },

  async approvals(ctx) {
    const r = await fetchApprovals(ctx.base, !!ctx.opts.all);
    const list = r.approvals.map((a) => ({
      id: a.id, status: a.status, title: a.tool?.title, kind: a.tool?.kind, conversationId: a.sessionId,
      conversationTitle: a.conversationTitle, createdAt: a.createdAt, expiresAt: a.expiresAt, decision: a.decision ?? null, auto: !!a.auto,
    }));
    if (ctx.json) return printJson(list);
    if (!list.length) return out(C.dim(ctx.opts.all ? "no hay aprobaciones registradas." : "nada pendiente. El master no está esperando nada de ti."));
    for (const a of list) {
      const label = a.status === "approved" && a.auto ? "auto" : { pending: "pendiente", approved: "aprobado", denied: "rechazado", expired: "venció", cancelled: "cancelado" }[a.status] ?? a.status;
      const color = a.status === "pending" ? C.bold : a.status === "approved" ? C.green : a.status === "cancelled" ? C.dim : C.red;
      out(`${C.cyan(a.id.slice(0, 8))}  ${color(label.padEnd(9))}  ${a.title}`);
      const extra = [a.kind && `tipo ${a.kind}`, a.conversationTitle && `hilo "${a.conversationTitle}"`, a.status === "pending" ? `vence ${ago(2 * Date.now() - a.expiresAt).replace("hace", "en")}` : ago(a.createdAt)].filter(Boolean);
      out(C.dim(`          ${extra.join(" · ")}`));
    }
    if (list.some((a) => a.status === "pending")) out(C.dim("\niris approve <id>  ·  iris approve <id> --always  ·  iris deny <id>"));
  },

  async approve(ctx) {
    return decide(ctx, ctx.opts.always ? "always" : "approve");
  },

  async deny(ctx) {
    return decide(ctx, "deny");
  },

  async config(ctx) {
    const [sub, key, value] = ctx.args;
    if (sub === "set") {
      if (key !== "url" || !value) throw new CliError("uso: iris config set url <url>", EXIT.USAGE);
      const cfg = { ...(await loadConfig(ctx.profile)), url: normalizeUrl(value) };
      const p = await saveConfig(ctx.profile, cfg);
      if (ctx.json) return printJson({ ok: true, path: p, ...cfg });
      return out(`${C.green("✓")} guardado en ${p}: url = ${cfg.url}`);
    }
    if (sub && sub !== "get") throw new CliError(`subcomando desconocido: config ${sub}`, EXIT.USAGE);
    const r = { profile: ctx.profile ?? "default", path: configPath(ctx.profile), url: ctx.base ?? null, source: ctx.urlSource };
    if (ctx.json) return printJson(r);
    out(`perfil: ${r.profile}\narchivo: ${r.path}\nurl: ${r.url ?? C.red("(sin configurar)")}${r.url ? C.dim(` (de ${r.source})`) : ""}`);
  },

  async completion(ctx) {
    const shell = ctx.args[0];
    const script = COMPLETIONS[shell];
    if (!script) throw new CliError("uso: iris completion <bash|zsh|fish>", EXIT.USAGE);
    process.stdout.write(script);
  },
};

async function fetchApprovals(base, all) {
  try {
    return await api(base, "GET", `/api/approvals${all ? "?all=1" : ""}`);
  } catch (e) {
    if (e.status === 404 && e.isHtml) {
      throw new CliError("tu oficina todavía no tiene aprobaciones (/api/approvals). Aplica el parche y reinicia.", EXIT.ERROR);
    }
    throw e;
  }
}

async function decide(ctx, decision) {
  const id = ctx.args[0];
  if (!id) throw new CliError(`falta el id: iris ${decision === "deny" ? "deny" : "approve"} <id>  (búscalo con iris approvals)`, EXIT.USAGE);
  let r;
  try {
    r = await api(ctx.base, "POST", `/api/approvals/${enc(id)}`, { decision });
  } catch (e) {
    if (e.status === 404 && e.isHtml) await fetchApprovals(ctx.base, false); // lanza el error del parche
    if (e.status === 409) e.code = EXIT.USAGE;
    throw e;
  }
  const a = r.approval;
  if (ctx.json) return printJson({ ok: true, id: a.id, status: a.status, decision: a.decision, title: a.tool?.title });
  const msg = decision === "deny" ? C.red("✗ rechazado") : C.green(decision === "always" ? "✓ aprobado (y no volverá a preguntar eso)" : "✓ aprobado");
  out(`${msg}: ${a.tool?.title}. El master sigue con su turno.`);
}

async function sendTo(ctx, id, text) {
  if (ctx.opts["no-wait"]) {
    // Sin esperar: hay que mandar el mensaje sin SSE.
    await api(ctx.base, "POST", `/api/conversations/${enc(id)}/messages`, { text });
    if (ctx.json) return printJson({ conversationId: id, queued: true });
    return out(`${C.green("✓")} encolado en el hilo ${shortId(id)}`);
  }
  const r = await runTurn(ctx.base, id, text, {
    timeoutMs: timeoutOf(ctx.opts.timeout),
    onEvent: streamPrinter(ctx.opts),
    stopOnApproval: ctx.json && !ctx.opts["wait-approvals"],
  });
  if (ctx.json) {
    printJson(r);
    return r.status === "waiting_approval" ? EXIT.WAITING_APPROVAL : EXIT.OK;
  }
  if (!r.reply.endsWith("\n")) out();
  err(footer(r));
}

// ── Autocompletado ──────────────────────────────────────────────────────────

const CMDS = "status ls new send history chat model approvals approve deny config completion";
const FLAGS = "--json --url --profile --timeout --limit --no-wait --thoughts --all --always --wait-approvals --help --version";
const COMPLETIONS = {
  bash: `# iris: agrega a ~/.bashrc →  eval "$(iris completion bash)"
_iris() {
  local cur="\${COMP_WORDS[COMP_CWORD]}"
  if [[ $COMP_CWORD -eq 1 ]]; then COMPREPLY=($(compgen -W "${CMDS}" -- "$cur")); return; fi
  case "\${COMP_WORDS[1]}" in
    send|history|chat|model)
      if [[ $COMP_CWORD -eq 2 && "$cur" != -* ]]; then
        COMPREPLY=($(compgen -W "$(iris ls --json --limit 50 2>/dev/null | grep -o '"id":"[^"]*"' | cut -c7-14)" -- "$cur")); return
      fi ;;
    completion) COMPREPLY=($(compgen -W "bash zsh fish" -- "$cur")); return ;;
  esac
  COMPREPLY=($(compgen -W "${FLAGS}" -- "$cur"))
}
complete -F _iris iris
`,
  zsh: `# iris: agrega a ~/.zshrc (después de compinit) →  source <(iris completion zsh)
_iris() {
  if (( CURRENT == 2 )); then compadd ${CMDS}; return; fi
  case $words[2] in
    send|history|chat|model)
      if (( CURRENT == 3 )); then compadd $(iris ls --json --limit 50 2>/dev/null | grep -o '"id":"[^"]*"' | cut -c7-14); return; fi ;;
    completion) compadd bash zsh fish; return ;;
  esac
  compadd -- ${FLAGS}
}
compdef _iris iris
`,
  fish: `# iris: iris completion fish > ~/.config/fish/completions/iris.fish
complete -c iris -f
${CMDS.split(" ").map((c) => `complete -c iris -n __fish_use_subcommand -a ${c}`).join("\n")}
complete -c iris -n "__fish_seen_subcommand_from send history chat model" -a "(iris ls --json --limit 50 2>/dev/null | string match -r -a '\\"id\\":\\"[^\\"]{8}' | string sub -s 7)"
complete -c iris -n "__fish_seen_subcommand_from completion" -a "bash zsh fish"
${FLAGS.split(" ").map((f) => `complete -c iris -l ${f.slice(2)}`).join("\n")}
`,
};

// ── Main ────────────────────────────────────────────────────────────────────

async function main(argv) {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true });
  } catch (e) {
    throw new CliError(`${e.message}\nCorre \`iris --help\` para ver las opciones.`, EXIT.USAGE);
  }
  const { values: opts, positionals } = parsed;
  setupColors(useColor(opts.json));

  if (opts.version) return out(VERSION);
  const [cmd, ...args] = positionals;
  if (opts.help || !cmd || cmd === "help") return out(HELP);

  const run = commands[cmd];
  if (!run) throw new CliError(`comando desconocido: ${cmd}\nCorre \`iris --help\` para ver los comandos.`, EXIT.USAGE);

  const profile = opts.profile ?? process.env.IRIS_PROFILE;
  const cfg = await loadConfig(profile);
  let base = null;
  let urlSource = null;
  if (opts.url) [base, urlSource] = [normalizeUrl(opts.url), "--url"];
  else if (process.env.IRIS_URL) [base, urlSource] = [normalizeUrl(process.env.IRIS_URL), "IRIS_URL"];
  else if (cfg.url) [base, urlSource] = [cfg.url, "archivo de config"];

  const ctx = { opts, args, json: !!opts.json, profile, base, urlSource };
  if (!base && cmd !== "config" && cmd !== "completion") {
    throw new CliError("no sé dónde está tu oficina. Configúrala con: iris config set url http://<thinkcentre>:3000", EXIT.UNREACHABLE);
  }
  return run(ctx);
}

main(process.argv.slice(2)).then(
  (code) => process.exit(typeof code === "number" ? code : EXIT.OK),
  (e) => {
    const code = e instanceof CliError ? e.code : EXIT.ERROR;
    const json = process.argv.includes("--json");
    if (json) printJson({ error: e.message, code });
    else err(`${C.red("✗")} ${e.message}`);
    process.exit(code);
  }
);
