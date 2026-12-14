/**
 * Cambia el modo de permisos de goose en la caja (no crea una caja nueva).
 *
 *   node --env-file=../.env scripts/set-goose-mode.mjs smart_approve
 *
 * Modos de goose:
 *   auto           aprueba todo sin preguntar (el default de goose)
 *   smart_approve  lo de sólo lectura pasa; lo que escribe o ejecuta cambios pregunta
 *   approve        pregunta TODO
 *   chat           sin herramientas
 *
 * Con smart_approve o approve, goose manda session/request_permission y la
 * oficina lo guarda para `iris approvals`. Necesita EASYBITS_API_KEY y
 * AGENT_BOX_ID (están en el .env de la oficina).
 */
const MODOS = ["auto", "smart_approve", "approve", "chat"];
const MODE = process.argv[2] ?? process.env.GOOSE_MODE ?? "smart_approve";
if (!MODOS.includes(MODE)) throw new Error(`modo inválido: ${MODE}. Usa uno de: ${MODOS.join(", ")}`);
const API = "https://www.easybits.cloud/api/v2";
const KEY = process.env.EASYBITS_API_KEY;
if (!KEY) throw new Error("falta EASYBITS_API_KEY");
const ID = process.env.AGENT_BOX_ID;
if (!ID) throw new Error("falta AGENT_BOX_ID");

const rest = async (p, o = {}) => {
  const r = await fetch(API + p, {
    method: o.method ?? "GET",
    headers: { authorization: `Bearer ${KEY}`, ...(o.body ? { "content-type": "application/json" } : {}) },
    body: o.body ? JSON.stringify(o.body) : undefined,
  });
  const t = await r.text();
  if (!r.ok) throw new Error(`${p} → ${r.status}: ${t.slice(0, 200)}`);
  return t ? JSON.parse(t) : {};
};
const t0 = Date.now();
const since = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`;

// 1. Despertar si hace falta.
let s = await rest(`/sandboxes/${ID}`);
console.log(`estado inicial: ${s.status} (${since()})`);
if (s.status === "suspended") {
  await rest(`/sandboxes/${ID}/resume`, { method: "POST" });
  for (let i = 0; i < 60; i++) {
    s = await rest(`/sandboxes/${ID}`);
    if (s.status === "running") break;
    if (["error", "stopped", "lost"].includes(s.status)) throw new Error(`caja en ${s.status}`);
    await new Promise((r) => setTimeout(r, 1500));
  }
}
console.log(`running (${since()})`);

const exec = async (command, timeoutSeconds = 60) => {
  const r = await rest(`/sandboxes/${ID}/exec`, { method: "POST", body: { command, timeoutSeconds } });
  if (r.exitCode !== 0) throw new Error(`exec falló (${r.exitCode}): ${(r.stderr || r.stdout).slice(-300)}`);
  return r.stdout.trim();
};

// 2. GOOSE_MODE en el .env de goose (sin tocar lo demás) y en su config.yaml.
await exec(`
set -e
F=/root/.config/goose/.env
touch "$F"
sed -i '/^GOOSE_MODE=/d' "$F"
echo 'GOOSE_MODE=${MODE}' >> "$F"
chmod 600 "$F"
Y=/root/.config/goose/config.yaml
if [ -f "$Y" ]; then
  sed -i '/^GOOSE_MODE:/d' "$Y"
  echo 'GOOSE_MODE: ${MODE}' >> "$Y"
fi
`);
console.log(`GOOSE_MODE=${MODE} escrito (${since()})`);

// 3. Reiniciar: systemd sólo lee el .env al arrancar.
console.log(
  "restart:",
  await exec(`
set -e
systemctl restart goose-acp.service
sleep 2
systemctl is-active goose-acp.service
`)
);
console.log(`listo (${since()}). Reinicia también la oficina para que abra una conexión nueva:`);
console.log(`  sudo docker restart oficina`);
