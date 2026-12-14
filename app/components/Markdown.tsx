import { Streamdown } from "streamdown";
import { LinkSafetyModal } from "./LinkSafetyModal";

/**
 * Markdown en streaming — tolera el bloque de código a medio cerrar.
 * La paleta de la prosa sale de los tokens del tema (ver app.css, variables
 * --tw-prose-*). Los bloques de código los pinta Streamdown (resaltado,
 * copiar, descargar) y app.css les pone los colores del tema por
 * [data-streamdown]; no se reemplaza el <pre>, porque entonces Streamdown
 * trata el bloque como código en línea. Los enlaces pasan por LinkSafetyModal.
 */
export function Markdown({ children }: { children: string }) {
  return (
    <div className="prose prose-sm max-w-none text-[var(--color-text-main)] prose-code:before:content-none prose-code:after:content-none">
      <Streamdown linkSafety={{ enabled: true, renderModal: (p) => <LinkSafetyModal {...p} /> }}>
        {children}
      </Streamdown>
    </div>
  );
}
