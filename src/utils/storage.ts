export type ViewMode = "rendered" | "raw";

export interface NoteTab {
  id: string;
  title: string;
  content: string;
  customTitle?: boolean;
  scrollRendered: number;
  scrollRaw: number;
  updatedAt: number;
}

export interface PersistedWorkspace {
  tabs: NoteTab[];
  activeTabId: string;
  viewMode: ViewMode;
}

const STORAGE_KEY = "matn_workspace_v1";

export function createSeedTabs(): NoteTab[] {
  return [];
}

export function loadWorkspace(): PersistedWorkspace {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      return { tabs: [], activeTabId: "", viewMode: "rendered" };
    }
    const parsed = JSON.parse(raw) as Partial<PersistedWorkspace>;
    if (!Array.isArray(parsed.tabs) || parsed.tabs.length === 0) {
      return { tabs: [], activeTabId: "", viewMode: "rendered" };
    }
    const validActive = parsed.tabs.some((t) => t.id === parsed.activeTabId)
      ? (parsed.activeTabId as string)
      : parsed.tabs[0].id;
    const validMode: ViewMode = parsed.viewMode === "raw" ? "raw" : "rendered";
    return {
      tabs: parsed.tabs,
      activeTabId: validActive,
      viewMode: validMode,
    };
  } catch {
    return { tabs: [], activeTabId: "", viewMode: "rendered" };
  }
}

export function saveWorkspace(workspace: PersistedWorkspace): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(workspace));
  } catch {
    // Ignore storage quota errors cleanly.
  }
}

export function createEmptyTab(index = 1): NoteTab {
  return {
    id: `tab-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    title: index > 1 ? `Untitled note ${index}` : "Untitled note",
    customTitle: false,
    content: "",
    scrollRendered: 0,
    scrollRaw: 0,
    updatedAt: Date.now(),
  };
}
