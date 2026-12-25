import React from 'react';

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

export class ErrorBoundary extends React.Component<
  { children: React.ReactNode },
  ErrorBoundaryState
> {
  state: ErrorBoundaryState = { hasError: false, message: '' };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    let message = error.message || 'An unexpected error occurred.';
    try {
      const parsed = JSON.parse(message) as { error?: string; operationType?: string; path?: string };
      if (parsed && typeof parsed.error === 'string') {
        message = parsed.path
          ? `${parsed.error} (${parsed.operationType ?? 'op'} on ${parsed.path})`
          : parsed.error;
      }
    } catch {
      // Keep original message when not structured Firestore JSON.
    }
    return { hasError: true, message };
  }

  componentDidCatch(error: Error): void {
    console.error('Application ErrorBoundary caught:', error);
  }

  render() {
    if (!this.state.hasError) {
      return this.props.children;
    }

    return (
      <div className="flex h-full w-full flex-col items-center justify-center gap-4 bg-white dark:bg-[#141414] p-6 text-center text-neutral-900 dark:text-[#ededed]">
        <h1 className="text-base font-semibold">Something went wrong</h1>
        <p className="max-w-md text-xs text-neutral-600 dark:text-neutral-400 break-words">{this.state.message}</p>
        <button
          type="button"
          onClick={() => window.location.reload()}
          className="cursor-pointer rounded-lg bg-neutral-900 dark:bg-white px-4 py-2 text-xs font-medium text-white dark:text-black hover:bg-neutral-800 dark:hover:bg-neutral-200"
        >
          Reload workspace
        </button>
      </div>
    );
  }
}
