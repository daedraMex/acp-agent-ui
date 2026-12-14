# iris

La CLI de la oficina (acp-agent-ui): habla con el agente master desde la terminal.
La usas tú, y la usa Claude Code (o Codex, Cursor…) con la skill de `skill/iris`.

Node 22+, sin dependencias.

## Instalar

```bash
cd cli
npm link                       # deja el comando `iris` disponible
iris config set url http://<thinkcentre>:3000   # la URL de Tailscale de la oficina
iris status
```

Necesita los cambios de la oficina que vienen en el mismo parche:
`/api/conversations/:id/open` y `/api/approvals`. Despliega la oficina con ellos
antes de usar iris.

## Skill para Claude Code

```bash
mkdir -p ~/.claude/skills && cp -r skill/iris ~/.claude/skills/
```

Luego, en Claude Code: "mándale al master que cree un ticket para el filtro de tallas".

## Uso

```bash
iris ls                                  # hilos con el master
iris new "idea: filtro por talla en Abrigadita"
iris send 1a2b3c4d "¿cómo va ese ticket?"
iris history 1a2b3c4d
iris chat                                # conversación interactiva
iris --help                              # todo, con los exit codes
```

Autocompletado: `eval "$(iris completion bash)"`, `source <(iris completion zsh)`
o `iris completion fish > ~/.config/fish/completions/iris.fish`.

## Aprobaciones

Cuando el master pide permiso (`session/request_permission` de ACP), la oficina
ya no dice que sí sola: guarda la petición y el turno espera.

```bash
iris approvals              # qué está esperando el master
iris approve 1a2b3c4d       # sí, esta vez
iris approve 1a2b3c4d --always   # sí, y no vuelvas a preguntar eso
iris deny 1a2b3c4d          # no
iris approvals --all        # también los últimos decididos
```

En `iris chat` te pregunta ahí mismo: `[s]í / [n]o / [p]ara siempre`.

Variables de la oficina (en su `.env`):

| Variable | Default | Qué hace |
|---|---|---|
| `ACP_PERMISSIONS` | `ask` | `ask` pregunta; `auto` aprueba todo (lo de antes). |
| `ACP_PERMISSIONS_AUTO_KINDS` | `read,search,think` | Tipos de herramienta que pasan sin preguntar. Vacío = preguntar todo. |
| `ACP_PERMISSIONS_SAFE_SHELL` | `cat,ls,head,tail,grep,wc,pwd,find,stat,du,tree,file,which,git` | Comandos de shell que sólo leen y pasan sin preguntar, si no traen `; & \| > < `` ` `` `$(`. `git` sólo con status/log/diff/show; `find` sin -delete/-exec. Vacío = preguntar todo el shell. |
| `ACP_PERMISSION_TIMEOUT_MS` | `1800000` | Sin respuesta en 30 min, se rechaza. |
| `ACP_PERMISSION_NOTIFY_URL` | — | Opcional: POST con el aviso. Con un tema de [ntfy](https://ntfy.sh) te llega al celular. |
| `ACP_PUBLIC_URL` | — | Opcional: URL de la oficina en tu tailnet. El aviso de ntfy trae botones Aprobar / Rechazar. |

## Configuración

- `~/.config/iris/config.json` (o `$XDG_CONFIG_HOME/iris/`), modo 600.
- Prioridad de la URL: `--url` → `IRIS_URL` → archivo.
- Perfiles: `--profile casa` o `IRIS_PROFILE=casa` → `config.casa.json`.
- `NO_COLOR` desactiva los colores.

## Límites conocidos

- La oficina tiene una sola sesión viva: abrir un hilo desde iris cierra el de la
  web, y al revés.
- La API no tiene autenticación: depende de que la oficina sólo sea accesible por
  Tailscale. Si algún día se expone fuera, hay que agregar un token antes.
- Las aprobaciones pendientes viven en memoria: si reinicias la oficina, el turno
  que esperaba muere con la conexión y hay que volver a pedirlo.
- La web todavía no muestra las aprobaciones (sólo la herramienta como "pending");
  se deciden desde iris.
