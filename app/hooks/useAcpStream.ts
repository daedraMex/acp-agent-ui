/**
 * Consume el SSE de una conversación y arma el hilo de mensajes. Todo el ACP
 * ocurre del lado del servidor; aquí sólo llegan eventos ya traducidos.
 */
import { useCallback, useEffect, useRef, useState } from "react";

/** Por dónde va la conexión con el agente antes del primer `started`. */
export type ConnectPhase = "waking" | "connecting" | "session";

/** Opción de configuración de sesión que el agente anuncia en session/new. */
export interface ConfigOption {
  id: string;
  name: string;
  category?: string | null;
  description?: string | null;
  currentValue?: string | null;
  values: { value: string; title?: string }[];
}

/** Un modelo que el agente ofrece para la sesión (selector ACP). */
export interface ModelOption {
  value: string;
  name: string;
}

/** Imagen adjunta a un mensaje, tal como la espera el ACP (base64 + mime). */
export interface ImagePayload {
  data: string;
  mimeType: string;
}

export interface ToolEntry {
  id: string;
  title?: string;
  kind?: string;
  status?: string;
  path?: string;
  input?: unknown;
  output?: string;
}

export interface Turn {
  role: "user" | "assistant";
  text: string;
  images?: ImagePayload[];
  at?: number;
  thought?: string;
  tools?: ToolEntry[];
  usage?: { used: number; size: number; cost: number };
}

export interface Usage {
  used: number;
  size: number;
  cost: number;
}

export interface AcpStreamOpts {
  /** La conexión murió: el hilo sigue en la caja y se puede reabrir. */
  onDisconnected?: () => void;
  /** La cola real del hilo llegó: la base pintada desde disco se reconcilia
   *  con la memoria de la sesión. */
  onHistory?: (w: { hasMore: boolean; nextBefore: number | null }) => void;
}

export function useAcpStream(
  conversationId: string,
  initial: Turn[] = [],
  opts: AcpStreamOpts = {}
) {
  const [turns, setTurns] = useState<Turn[]>(initial);
  const [busy, setBusy] = useState(false);
  const [connected, setConnected] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [phase, setPhase] = useState<ConnectPhase>("waking");
  const [usage, setUsage] = useState<Usage | null>(null);
  const [config, setConfig] = useState<ConfigOption[]>([]);
  const [models, setModels] = useState<ModelOption[]>([]);
  const [currentModel, setCurrentModel] = useState<string | null>(null);
  const streaming = useRef(false);
  // Cuántos mensajes viejos se antepusieron: la reconciliación de `history`
  // los conserva y reemplaza sólo la base.
  const antepuestos = useRef(0);
  // `history` reconcilia una sola vez por conexión.
  const reconciliado = useRef(false);
  const conectado = useRef(false);
  const cerrado = useRef(false);

  useEffect(() => {
    const es = new EventSource(`/api/conversations/${encodeURIComponent(conversationId)}/events`);
    antepuestos.current = 0;
    reconciliado.current = false;
    conectado.current = false;
    cerrado.current = false;

    // Todo lo que llega durante un turno (texto, pensamiento, herramientas)
    // cae en el mismo mensaje del asistente; si aún no existe, se crea.
    const patchCurrent = (patch: (turn: Turn) => Turn) => {
      setTurns((prev) => {
        const next = [...prev];
        const last = next[next.length - 1];
        if (streaming.current && last?.role === "assistant") {
          next[next.length - 1] = patch(last);
          return next;
        }
        streaming.current = true;
        return [...next, patch({ role: "assistant", text: "" })];
      });
    };
    const appendChunk = (text: string) =>
      patchCurrent((t) => ({ ...t, text: t.text + text }));
    const appendThought = (text: string) =>
      patchCurrent((t) => ({ ...t, thought: (t.thought ?? "") + text }));
    // Upsert por id: tool_call crea la fila, tool_call_update la completa.
    const upsertTool = (entry: ToolEntry) =>
      patchCurrent((t) => {
        const tools = [...(t.tools ?? [])];
        const i = tools.findIndex((x) => x.id === entry.id);
        if (i === -1) tools.push(entry);
        else tools[i] = { ...tools[i], ...entry };
        return { ...t, tools };
      });

    es.addEventListener("started", () => {
      setConnected(true);
      conectado.current = true;
    });
    es.addEventListener("history", (e) => {
      const d = JSON.parse((e as MessageEvent).data) as {
        messages: Turn[];
        hasMore: boolean;
        nextBefore: number | null;
      };
      if (reconciliado.current) return;
      reconciliado.current = true;
      // La base pintada desde disco se reemplaza por la cola real; lo que el
      // lector ya paginó hacia arriba se conserva.
      setTurns((prev) => [...prev.slice(0, antepuestos.current), ...d.messages]);
      opts.onHistory?.({ hasMore: d.hasMore, nextBefore: d.nextBefore });
    });
    es.addEventListener("models", (e) => {
      const m = JSON.parse((e as MessageEvent).data) as {
        options: ModelOption[];
        current: string | null;
      };
      setModels(m.options ?? []);
      setCurrentModel(m.current ?? null);
    });
    es.addEventListener("status", (e) => setPhase(JSON.parse((e as MessageEvent).data).phase));
    es.addEventListener("config", (e) => setConfig(JSON.parse((e as MessageEvent).data).options));
    es.addEventListener("chunk", (e) => appendChunk(JSON.parse((e as MessageEvent).data).text));
    es.addEventListener("thought", (e) => appendThought(JSON.parse((e as MessageEvent).data).text));
    es.addEventListener("tool", (e) => upsertTool(JSON.parse((e as MessageEvent).data)));
    es.addEventListener("usage", (e) => {
      const u = JSON.parse((e as MessageEvent).data) as Usage;
      setUsage(u);
      setTurns((prev) => {
        const next = [...prev];
        const last = next[next.length - 1];
        if (last?.role === "assistant") next[next.length - 1] = { ...last, usage: u };
        return next;
      });
    });
    es.addEventListener("done", () => {
      streaming.current = false;
      setBusy(false);
    });
    es.addEventListener("warning", (e) => {
      const data = (e as MessageEvent).data;
      if (data) setNotice(JSON.parse(data).message);
    });
    es.addEventListener("error", (e) => {
      const data = (e as MessageEvent).data;
      if (data) setError(JSON.parse(data).message);
    });
    es.addEventListener("closed", () => {
      setConnected(false);
      cerrado.current = true;
      es.close();
      // El socket murió, no el hilo: quien mira esta página tiene que poder
      // seguir leyéndolo y reabrirlo, no quedarse con un error rojo.
      opts.onDisconnected?.();
    });

    // Un 404 (el hilo nunca se abrió) o un corte sin haberse conectado no
    // llega como evento con nombre: sin esto la pantalla se queda en
    // "Conectando…" para siempre.
    es.onerror = () => {
      if (!conectado.current && !cerrado.current) {
        setError("El agente no abrió este hilo. ¿Está despierta la caja? Prueba recargar.");
      }
    };

    return () => es.close();
  }, [conversationId, opts.onDisconnected]);

  const send = useCallback(
    async (text: string, images?: ImagePayload[]) => {
      // Sin sesión abierta el agente no puede recibir el turno: se avisa en vez
      // de pintarlo y perderlo (la cola real lo pisaría al reconciliar).
      if (!conectado.current) {
        setNotice("Todavía estoy conectando con el agente; inténtalo en un momento.");
        return;
      }
      setTurns((prev) => [...prev, { role: "user", text, images, at: Date.now() }]);
      setBusy(true);
      streaming.current = false;
      try {
        const r = await fetch(`/api/conversations/${encodeURIComponent(conversationId)}/messages`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text, images }),
        });
        if (!r.ok) {
          const d = (await r.json().catch(() => null)) as { error?: string } | null;
          setError(d?.error ?? "No se pudo enviar el mensaje");
          setBusy(false);
        }
      } catch {
        setError("Sin conexión con el servidor");
        setBusy(false);
      }
    },
    [conversationId]
  );

  // Cambia una opción (modelo, modo, esfuerzo…) en la sesión del agente.
  // La respuesta trae todas las opciones ya actualizadas; el SSE además emite
  // un evento `config` que mantiene sincronizadas otras pestañas.
  const setConfigOption = useCallback(
    async (optionId: string, value: string) => {
      const r = await fetch(`/api/conversations/${conversationId}/config`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ optionId, value }),
      });
      if (r.ok) {
        const d = (await r.json()) as { options?: ConfigOption[] };
        if (Array.isArray(d.options)) setConfig(d.options);
      }
    },
    [conversationId]
  );

  const setModel = useCallback(
    async (value: string) => {
      // Optimista: el SSE confirma el valor real cuando el agente responde.
      setCurrentModel(value);
      await fetch(`/api/conversations/${conversationId}/model`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ value }),
      });
    },
    [conversationId]
  );

  // Historia más vieja, pegada delante: la carga por cola pide páginas hacia
  // atrás y aquí se anteponen sin tocar el turno en curso.
  const prepend = useCallback((older: Turn[]) => {
    antepuestos.current += older.length;
    setTurns((prev) => [...older, ...prev]);
  }, []);

  return {
    turns,
    busy,
    connected,
    phase,
    error,
    notice,
    usage,
    config,
    setConfigOption,
    models,
    currentModel,
    setModel,
    send,
    prepend,
  };
}
