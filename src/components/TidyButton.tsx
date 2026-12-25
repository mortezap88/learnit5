import { Loader2, Sparkles, Square } from "lucide-react";

interface TidyButtonProps {
  isTidying: boolean;
  disabled: boolean;
  onTidy: () => void;
  onStop: () => void;
  inline?: boolean;
}

export function TidyButton({ isTidying, disabled, onTidy, onStop, inline = false }: TidyButtonProps) {
  return (
    <button
      type="button"
      onClick={isTidying ? onStop : onTidy}
      disabled={!isTidying && disabled}
      aria-label={isTidying ? "Stop tidying" : "Tidy note"}
      title={isTidying ? "Stop tidying" : "Rewrite and organize this note"}
      className={`${inline ? "relative" : "absolute top-[50px] right-4 z-30 sm:right-5"} flex cursor-pointer items-center gap-1.5 rounded-full px-3.5 py-1.5 text-[12.5px] font-medium whitespace-nowrap shadow-[0_6px_22px_rgba(0,0,0,0.16)] dark:shadow-[0_6px_22px_rgba(0,0,0,0.4)] transition-all duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neutral-400/60 dark:focus-visible:ring-white/50 ${
        isTidying
          ? "bg-neutral-100 text-neutral-900 ring-1 ring-neutral-300 hover:bg-neutral-200 dark:bg-[#2b2b2b] dark:text-[#f0f0f0] dark:ring-[#444444] dark:hover:bg-[#353535]"
          : "bg-neutral-900 text-white hover:bg-neutral-800 dark:bg-[#f5f5f5] dark:text-[#141414] dark:hover:bg-white active:scale-[0.98] disabled:cursor-default disabled:opacity-40"
      }`}
    >
      {isTidying ? (
        <>
          <Loader2 className="h-3.5 w-3.5 animate-spin text-neutral-600 dark:text-[#c8c8c8]" strokeWidth={2} />
          <span>Stop</span>
          <Square className="ml-0.5 h-2.5 w-2.5 fill-current text-neutral-500 dark:text-[#a0a0a0]" />
        </>
      ) : (
        <>
          <Sparkles className="h-3.5 w-3.5 text-neutral-200 dark:text-[#333333]" strokeWidth={1.9} />
          <span>Tidy</span>
        </>
      )}
    </button>
  );
}
