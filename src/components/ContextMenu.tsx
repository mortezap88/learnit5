import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { BlockType } from "../utils/markdown";
import type { TextDirection } from "../utils/direction";

export type ContextMenuTarget =
  | {
      kind: "block";
      blockIndex: number;
      currentType: BlockType;
      hasCustomSize: boolean;
      hasIndent: boolean;
      selectedText?: string;
      charOffset?: number;
      markerLabel?: string;
    }
  | {
      kind: "table";
      blockIndex: number;
      section: "head" | "body";
      rowIndex: number;
      colIndex: number;
      rowCount: number;
      colCount: number;
    }
  | {
      kind: "insert";
      insertAtIndex: number;
    };

export type ContextMenuAction =
  | { type: "edit-with-ai" }
  | { type: "set-type"; blockType: Exclude<BlockType, "table"> }
  | { type: "reset-size" }
  | { type: "reset-indent" }
  | { type: "delete-block" }
  | { type: "clear-note" }
  | { type: "table-add-row-above" }
  | { type: "table-add-row-below" }
  | { type: "table-delete-row" }
  | { type: "table-add-col-before" }
  | { type: "table-add-col-after" }
  | { type: "table-delete-col" }
  | { type: "delete-table" };

interface ContextMenuProps {
  x: number;
  y: number;
  dir: TextDirection;
  target: ContextMenuTarget;
  onAction: (action: ContextMenuAction) => void;
  onClose: () => void;
}

export function ContextMenu({ x, y, dir, target, onAction, onClose }: ContextMenuProps) {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState({ left: x, top: y });

  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const pad = 8;
    const nextLeft = Math.min(Math.max(pad, x), window.innerWidth - rect.width - pad);
    const nextTop = Math.min(Math.max(pad, y), window.innerHeight - rect.height - pad);
    setPos({ left: nextLeft, top: nextTop });
  }, [x, y]);

  useEffect(() => {
    const handlePointerDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("mousedown", handlePointerDown);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("mousedown", handlePointerDown);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [onClose]);

  const blockOptions: { label: string; value: Exclude<BlockType, "table" | "hr"> }[] = [
    { label: "Title", value: "h1" },
    { label: "Section", value: "h2" },
    { label: dir === "rtl" ? "Subsection (الف)" : "Subsection (a)", value: "h3" },
    { label: "Subheading", value: "h4" },
    { label: "Numbered item", value: "ol" },
    { label: "Bullet item", value: "ul" },
    { label: "Sub-bullet", value: "subul" },
    { label: "Paragraph", value: "p" },
    { label: "Callout", value: "callout" },
  ];

  const trigger = (action: ContextMenuAction) => {
    onAction(action);
    onClose();
  };

  return (
    <div
      ref={menuRef}
      role="menu"
      style={{ left: pos.left, top: pos.top }}
      onContextMenu={(e) => e.preventDefault()}
      className="fixed z-50 min-w-[196px] rounded-lg border border-neutral-200 bg-white p-1.5 text-[12.5px] text-neutral-800 shadow-[0_14px_38px_rgba(0,0,0,0.16)] dark:border-[#343434] dark:bg-[#202020] dark:text-[#dedede] dark:shadow-[0_14px_38px_rgba(0,0,0,0.55)]"
    >
      {target.kind === "block" ? (
        <>
          <button
            type="button"
            role="menuitem"
            onClick={() => trigger({ type: "edit-with-ai" })}
            className="mb-1 flex w-full cursor-pointer items-center justify-between rounded-md bg-neutral-100 px-2.5 py-1.5 text-left font-medium text-neutral-950 transition-colors hover:bg-neutral-200 dark:bg-[#2b2b2b] dark:text-[#f2f2f2] dark:hover:bg-[#363636]"
          >
            <span>{target.selectedText ? "Edit selection…" : "Add / edit here…"}</span>
          </button>
          <div className="my-1 h-px bg-neutral-200 dark:bg-[#2e2e2e]" />
          <div className="px-2.5 pt-1 pb-1.5 text-[11px] font-medium text-neutral-500 dark:text-[#7c7c7c]">
            Block type
          </div>
          {blockOptions.map((opt) => {
            const active = target.currentType === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                role="menuitem"
                onClick={() => trigger({ type: "set-type", blockType: opt.value })}
                className={`flex w-full cursor-pointer items-center justify-between rounded-md px-2.5 py-1.5 text-left transition-colors ${
                  active
                    ? "bg-neutral-200/80 text-neutral-950 dark:bg-[#313131] dark:text-[#ffffff]"
                    : "text-neutral-700 hover:bg-neutral-100 hover:text-neutral-950 dark:text-[#d4d4d4] dark:hover:bg-[#2a2a2a] dark:hover:text-[#ffffff]"
                }`}
              >
                <span>{opt.label}</span>
                {active && <span className="text-[11px] text-neutral-500 dark:text-[#9e9e9e]">Current</span>}
              </button>
            );
          })}

          {(target.hasCustomSize || target.hasIndent) && (
            <>
              <div className="my-1 h-px bg-neutral-200 dark:bg-[#2e2e2e]" />
              {target.hasIndent && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => trigger({ type: "reset-indent" })}
                  className="flex w-full cursor-pointer items-center rounded-md px-2.5 py-1.5 text-left text-neutral-700 transition-colors hover:bg-neutral-100 hover:text-neutral-950 dark:text-[#c8c8c8] dark:hover:bg-[#2a2a2a] dark:hover:text-white"
                >
                  Reset indent
                </button>
              )}
              {target.hasCustomSize && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => trigger({ type: "reset-size" })}
                  className="flex w-full cursor-pointer items-center rounded-md px-2.5 py-1.5 text-left text-neutral-700 transition-colors hover:bg-neutral-100 hover:text-neutral-950 dark:text-[#c8c8c8] dark:hover:bg-[#2a2a2a] dark:hover:text-white"
                >
                  Reset font size
                </button>
              )}
            </>
          )}

          <div className="my-1 h-px bg-neutral-200 dark:bg-[#2e2e2e]" />
          <button
            type="button"
            role="menuitem"
            onClick={() => trigger({ type: "delete-block" })}
            className="flex w-full cursor-pointer items-center rounded-md px-2.5 py-1.5 text-left text-neutral-800 transition-colors hover:bg-neutral-100 dark:text-[#e5e5e5] dark:hover:bg-[#2b2b2b]"
          >
            Delete block
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => trigger({ type: "clear-note" })}
            className="flex w-full cursor-pointer items-center rounded-md px-2.5 py-1.5 text-left text-neutral-800 transition-colors hover:bg-neutral-100 dark:text-[#e5e5e5] dark:hover:bg-[#2b2b2b]"
          >
            Clear note
          </button>
        </>
      ) : target.kind === "table" ? (
        <>
          <div className="px-2.5 pt-1 pb-1.5 text-[11px] font-medium text-neutral-500 dark:text-[#7c7c7c]">
            Table
          </div>
          {target.section === "body" && (
            <button
              type="button"
              role="menuitem"
              onClick={() => trigger({ type: "table-add-row-above" })}
              className="flex w-full cursor-pointer items-center rounded-md px-2.5 py-1.5 text-left hover:bg-neutral-100 hover:text-neutral-950 dark:hover:bg-[#2a2a2a] dark:hover:text-white"
            >
              Insert row above
            </button>
          )}
          <button
            type="button"
            role="menuitem"
            onClick={() => trigger({ type: "table-add-row-below" })}
            className="flex w-full cursor-pointer items-center rounded-md px-2.5 py-1.5 text-left hover:bg-neutral-100 hover:text-neutral-950 dark:hover:bg-[#2a2a2a] dark:hover:text-white"
          >
            Insert row below
          </button>
          {target.section === "body" && (
            <button
              type="button"
              role="menuitem"
              onClick={() => trigger({ type: "table-delete-row" })}
              disabled={target.rowCount <= 1}
              className="flex w-full cursor-pointer items-center rounded-md px-2.5 py-1.5 text-left text-neutral-700 hover:bg-neutral-100 hover:text-neutral-950 disabled:cursor-default disabled:opacity-35 dark:text-[#d4d4d4] dark:hover:bg-[#2a2a2a] dark:hover:text-white"
            >
              Delete row
            </button>
          )}

          <div className="my-1 h-px bg-neutral-200 dark:bg-[#2e2e2e]" />
          <button
            type="button"
            role="menuitem"
            onClick={() => trigger({ type: "table-add-col-before" })}
            className="flex w-full cursor-pointer items-center rounded-md px-2.5 py-1.5 text-left hover:bg-neutral-100 hover:text-neutral-950 dark:hover:bg-[#2a2a2a] dark:hover:text-white"
          >
            Insert column before
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => trigger({ type: "table-add-col-after" })}
            className="flex w-full cursor-pointer items-center rounded-md px-2.5 py-1.5 text-left hover:bg-neutral-100 hover:text-neutral-950 dark:hover:bg-[#2a2a2a] dark:hover:text-white"
          >
            Insert column after
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => trigger({ type: "table-delete-col" })}
            disabled={target.colCount <= 1}
            className="flex w-full cursor-pointer items-center rounded-md px-2.5 py-1.5 text-left text-neutral-700 hover:bg-neutral-100 hover:text-neutral-950 disabled:cursor-default disabled:opacity-35 dark:text-[#d4d4d4] dark:hover:bg-[#2a2a2a] dark:hover:text-white"
          >
            Delete column
          </button>

          <div className="my-1 h-px bg-neutral-200 dark:bg-[#2e2e2e]" />
          <button
            type="button"
            role="menuitem"
            onClick={() => trigger({ type: "delete-table" })}
            className="flex w-full cursor-pointer items-center rounded-md px-2.5 py-1.5 text-left text-neutral-800 hover:bg-neutral-100 dark:text-[#e5e5e5] dark:hover:bg-[#2b2b2b]"
          >
            Delete table
          </button>
        </>
      ) : null}
    </div>
  );
}
