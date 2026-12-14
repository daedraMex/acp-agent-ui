import type { ReactNode, Ref, UIEventHandler } from "react";

/**
 * Organismo · ConversationArea
 * Columna scrolleable de la conversación: ancho máximo centrado, espaciado
 * vertical consistente y padding de respiro. Recibe los mensajes ya resueltos
 * (el estado de streaming lo maneja el hook y el route). `ref` y `onScroll`
 * van al contenedor que scrollea: el chat los usa para la carga por páginas.
 */
export function ConversationArea({
  children,
  ref,
  onScroll,
}: {
  children: ReactNode;
  ref?: Ref<HTMLDivElement>;
  onScroll?: UIEventHandler<HTMLDivElement>;
}) {
  return (
    <div ref={ref} onScroll={onScroll} className="relative min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-6 px-4 py-8 sm:px-6">
        {children}
      </div>
    </div>
  );
}
