import { Loader2, Mic, Square } from 'lucide-react';
import type { LiveSttStatus } from '../hooks/useLiveTranscription';

interface SttMicButtonProps {
  status: LiveSttStatus;
  onClick: () => void;
  disabled?: boolean;
  label?: string;
  size?: 'sm' | 'md';
  variant?: 'ghost' | 'pill';
  className?: string;
}

/**
 * Monochrome speech-to-text toggle button for Gemini Transcribe Live 1.
 * Uses only black, white, and neutral gray states (no colored recording dots).
 */
export function SttMicButton({
  status,
  onClick,
  disabled = false,
  label = 'voice dictation',
  size = 'sm',
  variant = 'ghost',
  className = '',
}: SttMicButtonProps) {
  const isConnecting = status === 'connecting';
  const isListening = status === 'listening';
  const isActive = isConnecting || isListening;

  const ariaLabel = isListening
    ? `Stop ${label}`
    : isConnecting
      ? `Connecting ${label}`
      : `Start ${label}`;

  const iconSize = size === 'sm' ? 'h-3.5 w-3.5' : 'h-4 w-4';
  const stopSize = size === 'sm' ? 'h-2.5 w-2.5' : 'h-3 w-3';

  if (variant === 'pill') {
    return (
      <button
        type="button"
        onClick={onClick}
        disabled={disabled && !isActive}
        aria-label={ariaLabel}
        aria-pressed={isActive}
        title={isListening ? 'Stop dictation (Transcribe Live 1)' : 'Dictate (Transcribe Live 1)'}
        className={`flex cursor-pointer items-center justify-center rounded-full border transition-all duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neutral-400/60 dark:focus-visible:ring-white/50 disabled:cursor-default disabled:opacity-40 ${
          isActive
            ? 'border-neutral-900 bg-neutral-900 text-white shadow-[0_6px_22px_rgba(0,0,0,0.2)] dark:border-white dark:bg-white dark:text-[#141414] dark:shadow-[0_6px_22px_rgba(0,0,0,0.45)]'
            : 'border-neutral-300 bg-white text-neutral-700 shadow-[0_6px_22px_rgba(0,0,0,0.12)] hover:border-neutral-400 hover:bg-neutral-100 hover:text-neutral-950 dark:border-[#3a3a3a] dark:bg-[#222222] dark:text-[#e5e5e5] dark:shadow-[0_6px_22px_rgba(0,0,0,0.35)] dark:hover:border-[#555555] dark:hover:bg-[#2d2d2d] dark:hover:text-white'
        } ${size === 'sm' ? 'h-8 w-8' : 'h-9 w-9'} ${className}`}
      >
        {isConnecting ? (
          <Loader2 className={`${iconSize} animate-spin`} strokeWidth={2} />
        ) : isListening ? (
          <Square className={`${stopSize} fill-current animate-pulse`} />
        ) : (
          <Mic className={iconSize} strokeWidth={1.9} />
        )}
      </button>
    );
  }

  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled && !isActive}
      aria-label={ariaLabel}
      aria-pressed={isActive}
      title={isListening ? 'Stop dictation (Transcribe Live 1)' : 'Dictate (Transcribe Live 1)'}
      className={`inline-flex shrink-0 cursor-pointer items-center justify-center rounded-lg border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neutral-400/50 disabled:cursor-default disabled:opacity-40 ${
        isActive
          ? 'border-neutral-900 bg-neutral-900 text-white dark:border-white dark:bg-white dark:text-[#141414]'
          : 'border-transparent bg-transparent text-neutral-500 hover:bg-neutral-200/70 hover:text-neutral-900 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-white'
      } ${size === 'sm' ? 'h-7 w-7' : 'h-8 w-8'} ${className}`}
    >
      {isConnecting ? (
        <Loader2 className={`${iconSize} animate-spin`} strokeWidth={2} />
      ) : isListening ? (
        <Square className={`${stopSize} fill-current animate-pulse`} />
      ) : (
        <Mic className={iconSize} strokeWidth={1.9} />
      )}
    </button>
  );
}
