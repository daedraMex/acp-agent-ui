import { Markdown } from "~/components/Markdown";
import { MessageUsageStats } from "~/components/MessageUsageStats";
import { ToolCalls } from "~/components/ToolCalls";
import type { Turn } from "~/hooks/useAcpStream";
import { Avatar } from "../atoms/Avatar";
import { MessageActions } from "./MessageActions";
import { ThinkingAccordion } from "./ThinkingAccordion";

/**
 * Molécula · AssistantMessageItem
 * Avatar del agente + cuerpo (razonamiento, herramientas, markdown y uso)
 * + barra de acciones. `onRegenerate` se pasa sólo en el último turno.
 */
export function AssistantMessageItem({
  turn,
  busy = false,
  showActions = false,
  onRegenerate,
}: {
  turn: Turn;
  busy?: boolean;
  showActions?: boolean;
  onRegenerate?: () => void;
}) {
  return (
    <div className="flex items-start gap-4">
      <Avatar variant="assistant" />
      <div className="agent-message agent-message-bubble min-w-0 max-w-[90%] flex-1">
        {turn.thought && <ThinkingAccordion thought={turn.thought} busy={busy} />}
        {turn.tools && turn.tools.length > 0 && <ToolCalls tools={turn.tools} />}
        {turn.text && <Markdown>{turn.text}</Markdown>}
        {turn.usage && <MessageUsageStats {...turn.usage} />}
        {showActions && turn.text && onRegenerate && (
          <MessageActions text={turn.text} onRegenerate={onRegenerate} busy={busy} />
        )}
      </div>
    </div>
  );
}
