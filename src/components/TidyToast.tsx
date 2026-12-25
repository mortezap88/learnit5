import { useState } from "react";
import { ChevronDown, ChevronUp, Undo2, X } from "lucide-react";

export interface DiagnosticEntry {
  attempt: number;
  mode: "stream" | "sync";
  phase: "start" | "chunk" | "stall" | "error" | "backoff" | "complete";
  elapsedMs: number;
  chars: number;
  message: string;
  timestamp: string;
}

export interface TidyToastState {
  id: number;
  kind: "success" | "error";
  message: string;
  fallbackUsed?: boolean;
  canUndo?: boolean;
  diagnostics?: DiagnosticEntry[];
}

interface TidyToastProps {
  toast: TidyToastState | null;
  onUndo: () => void;
  onDismiss: () => void;
}

export function TidyToast({ toast, onUndo, onDismiss }: TidyToastProps) {
  const [showLog, setShowLog] = useState(false);

  if (!toast) return null;

  const hasDiagnostics = Boolean(toast.diagnostics && toast.diagnostics.length > 0);

  return (
    <div
      role={toast.kind === "error" ? "alert" : "status"}
      className="absolute bottom-5 left-1/2 z-40 w-[min(92%,440px)] -translate-x-1/2 rounded-xl border border-neutral-200 bg-white px-3.5 py-2.5 text-[12.5px] text-neutral-900 shadow-[0_14px_38px_rgba(0,0,0,0.16)] dark:border-[#323232] dark:bg-[#1f1f1f] dark:text-[#e8e8e8] dark:shadow-[0_14px_38px_rgba(0,0,0,0.55)]"
    >
      <div className="flex items-center justify-between gap-3">
        <span className="text-neutral-900 dark:text-[#e8e8e8]">
          {toast.message}
        </span>

        <div className="flex shrink-0 items-center gap-1.5">
          {hasDiagnostics && (
            <button
              type="button"
              onClick={() => setShowLog((prev) => !prev)}
              className="flex cursor-pointer items-center gap-0.5 rounded px-1.5 py-1 text-[11.5px] text-neutral-600 hover:bg-neutral-100 hover:text-neutral-950 dark:text-[#9a9a9a] dark:hover:bg-[#2b2b2b] dark:hover:text-[#e8e8e8]"
            >
              <span>Log</span>
              {showLog ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
            </button>
          )}

          {toast.canUndo && (
            <button
              type="button"
              onClick={() => {
                onUndo();
                onDismiss();
              }}
              className="flex cursor-pointer items-center gap-1 rounded-md bg-neutral-900 px-2.5 py-1 text-[11.5px] font-medium text-white transition-colors hover:bg-neutral-800 dark:bg-[#f2f2f2] dark:text-[#141414] dark:hover:bg-white"
            >
              <Undo2 className="h-3 w-3" strokeWidth={2} />
              <span>Undo</span>
            </button>
          )}

          <button
            type="button"
            onClick={onDismiss}
            aria-label="Dismiss notification"
            className="flex h-6 w-6 cursor-pointer items-center justify-center rounded text-neutral-500 hover:bg-neutral-100 hover:text-neutral-950 dark:text-[#7f7f7f] dark:hover:bg-[#2b2b2b] dark:hover:text-[#e8e8e8]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {showLog && hasDiagnostics && (
        <div className="matn-mono mt-2.5 max-h-36 overflow-y-auto rounded-lg border border-neutral-200 bg-neutral-50 p-2 text-[10.5px] leading-relaxed text-neutral-700 dark:border-[#2c2c2c] dark:bg-[#161616] dark:text-[#a8a8a8]">
          {toast.diagnostics?.map((entry, idx) => (
            <div key={`${entry.timestamp}-${idx}`} className="tabular-nums">
              <span className="text-neutral-500 dark:text-[#6e6e6e]">+{entry.elapsedMs}ms</span>{" "}
              <span className="text-neutral-900 dark:text-[#cfcfcf]">
                #{entry.attempt} {entry.mode}/{entry.phase}
              </span>{" "}
              — {entry.message}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
