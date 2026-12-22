import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { NoteSummary } from '../api';

interface SidebarProps {
  notes: NoteSummary[];
  activeId: string | null;
  onOpen: (id: string) => void;
  onNewNote: (parentPath: string) => void;
  onNewFolder: (parentPath: string) => void;
  onRename: (note: NoteSummary) => void;
  onMove: (note: NoteSummary) => void;
  onDelete: (note: NoteSummary) => void;
  onNewDailyNote: () => void;
  onSearch: (query: string) => void;
  onReturn: () => void;
}

interface TreeNode {
  name: string;
  path: string;
  note?: NoteSummary;
  children: TreeNode[];
}

function buildTree(notes: NoteSummary[]): TreeNode[] {
  const root: TreeNode = { name: '', path: '', children: [] };
  const byPath = new Map<string, TreeNode>();
  byPath.set('', root);

  const ensureFolder = (folderPath: string): TreeNode => {
    const existing = byPath.get(folderPath);
    if (existing) return existing;
    const idx = folderPath.lastIndexOf('/');
    const parent = ensureFolder(idx < 0 ? '' : folderPath.slice(0, idx));
    const node: TreeNode = { name: folderPath.slice(idx + 1), path: folderPath, children: [] };
    parent.children.push(node);
    byPath.set(folderPath, node);
    return node;
  };

  for (const note of notes) {
    const cleanPath = note.is_folder ? note.path : note.path.replace(/\.md$/i, '');
    const idx = cleanPath.lastIndexOf('/');
    const parent = ensureFolder(idx < 0 ? '' : cleanPath.slice(0, idx));
    if (note.is_folder) {
      const folder = ensureFolder(note.path);
      folder.note = note;
    } else {
      parent.children.push({ name: cleanPath.slice(idx + 1), path: note.path, note, children: [] });
    }
  }

  const sort = (node: TreeNode): void => {
    node.children.sort((a, b) => {
      const af = a.children.length > 0 || a.note?.is_folder ? 1 : 0;
      const bf = b.children.length > 0 || b.note?.is_folder ? 1 : 0;
      if (af !== bf) return bf - af;
      return a.name.localeCompare(b.name);
    });
    node.children.forEach(sort);
  };
  sort(root);
  return root.children;
}

interface ContextMenuState {
  x: number;
  y: number;
  node: TreeNode;
  isFolder: boolean;
}

function TreeItem(props: {
  node: TreeNode;
  depth: number;
  activeId: string | null;
  collapsed: Set<string>;
  onToggle: (path: string) => void;
  onOpen: (id: string) => void;
  onContextMenu: (e: MouseEvent, node: TreeNode) => void;
}) {
  const { node, depth, activeId } = props;
  const isFolder = node.children.length > 0 || node.note?.is_folder;
  const isCollapsed = props.collapsed.has(node.path);

  return (
    <li>
      <div
        class={`tree-row ${node.note?.id === activeId ? 'active' : ''}`}
        style={{ paddingLeft: `${8 + depth * 14}px` }}
        onContextMenu={(e) => props.onContextMenu(e, node)}
      >
        {isFolder ? (
          <button
            class="tree-caret"
            aria-label={isCollapsed ? 'Expand folder' : 'Collapse folder'}
            onClick={() => props.onToggle(node.path)}
          >
            {isCollapsed ? '▸' : '▾'}
          </button>
        ) : (
          <span class="tree-caret placeholder" />
        )}
        {node.note ? (
          <button
            class="tree-label"
            onClick={() => (node.note!.is_folder ? props.onToggle(node.path) : props.onOpen(node.note!.id))}
            title={node.note.path}
          >
            <span class="tree-icon">{isFolder ? '📁' : '📄'}</span>
            <span class="tree-name">{node.name}</span>
          </button>
        ) : (
          <button class="tree-label" onClick={() => props.onToggle(node.path)} title={node.path}>
            <span class="tree-icon">📁</span>
            <span class="tree-name">{node.name}</span>
          </button>
        )}
      </div>
      {isFolder && !isCollapsed && (
        <ul class="tree-list">
          {node.children.map((child) => (
            <TreeItem key={child.path} {...props} node={child} depth={depth + 1} />
          ))}
        </ul>
      )}
    </li>
  );
}

export function Sidebar(props: SidebarProps) {
  const [query, setQuery] = useState('');
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [menu, setMenu] = useState<ContextMenuState | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const tree = useMemo(() => buildTree(props.notes), [props.notes]);

  const toggle = (path: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  const handleSearch = (value: string) => {
    setQuery(value);
    if (value.trim()) props.onSearch(value.trim());
    else props.onReturn();
  };

  const openContextMenu = (e: MouseEvent, node: TreeNode) => {
    e.preventDefault();
    e.stopPropagation();
    const isFolder = node.children.length > 0 || !!node.note?.is_folder;
    // Keep the menu inside the viewport.
    const menuWidth = 190;
    const menuHeight = isFolder ? 130 : 140;
    const x = Math.min(e.clientX, window.innerWidth - menuWidth - 8);
    const y = Math.min(e.clientY, window.innerHeight - menuHeight - 8);
    setMenu({ x: Math.max(4, x), y: Math.max(4, y), node, isFolder });
  };

  useEffect(() => {
    if (!menu) return;
    const onDocClick = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenu(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenu(null);
    };
    const onBlur = () => setMenu(null);
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('keydown', onKey);
    window.addEventListener('blur', onBlur);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('blur', onBlur);
    };
  }, [menu]);

  // A stale menu must not survive a re-render with different notes (e.g. after the target was deleted).
  useEffect(() => {
    if (!menu) return;
    const targetPath = menu.isFolder ? menu.node.path : menu.node.note?.path ?? menu.node.path;
    if (!props.notes.some((n) => n.path === targetPath)) setMenu(null);
  }, [props.notes, menu]);

  const noteCount = props.notes.filter((n) => !n.is_folder).length;

  const runMenuAction = (action: () => void) => {
    setMenu(null);
    action();
  };

  const targetNote = menu
    ? menu.node.note ?? {
        id: menu.node.path,
        path: menu.node.path,
        title: menu.node.name,
        is_folder: menu.isFolder,
        tags: [],
        created_at: 0,
        updated_at: 0
      }
    : null;

  return (
    <aside class="sidebar left">
      <div class="sidebar-header">
        <div class="brand">🗂 Vault</div>
        <div class="brand-count">{noteCount} notes</div>
      </div>
      <div class="search-box">
        <input
          type="search"
          placeholder="Search notes…"
          value={query}
          onInput={(e) => handleSearch((e.target as HTMLInputElement).value)}
        />
      </div>
      <div class="sidebar-actions">
        <button class="btn primary" onClick={() => props.onNewNote('')}>＋ New note</button>
        <button class="btn" onClick={() => props.onNewFolder('')} title="Create folder">📁</button>
        <button class="btn icon-btn" onClick={() => props.onNewDailyNote()} title="New daily note (today, in Daily notes/)">
          📅
        </button>
      </div>
      <ul class="tree-list root">
        {props.notes.length === 0 ? (
          <li class="empty-hint">No notes yet. Create your first note.</li>
        ) : (
          tree.map((node) => (
            <TreeItem
              key={node.path}
              node={node}
              depth={0}
              activeId={props.activeId}
              collapsed={collapsed}
              onToggle={toggle}
              onOpen={props.onOpen}
              onContextMenu={openContextMenu}
            />
          ))
        )}
      </ul>
      {menu && targetNote && (
        <div
          ref={menuRef}
          class="menu-pop context-menu"
          role="menu"
          style={{ left: `${menu.x}px`, top: `${menu.y}px` }}
        >
          {menu.isFolder ? (
            <>
              <button
                class="menu-item"
                role="menuitem"
                onClick={() => runMenuAction(() => props.onNewNote(menu.node.path))}
              >
                ＋ New note here
              </button>
              <button
                class="menu-item"
                role="menuitem"
                onClick={() => runMenuAction(() => props.onMove(targetNote))}
              >
                ↪ Move…
              </button>
              <button
                class="menu-item danger"
                role="menuitem"
                onClick={() => runMenuAction(() => props.onDelete(targetNote))}
              >
                🗑 Delete folder…
              </button>
            </>
          ) : (
            <>
              <button
                class="menu-item"
                role="menuitem"
                onClick={() => runMenuAction(() => props.onRename(targetNote))}
              >
                ✎ Rename…
              </button>
              <button
                class="menu-item"
                role="menuitem"
                onClick={() => runMenuAction(() => props.onMove(targetNote))}
              >
                ↪ Move…
              </button>
              <button
                class="menu-item danger"
                role="menuitem"
                onClick={() => runMenuAction(() => props.onDelete(targetNote))}
              >
                🗑 Move to trash…
              </button>
            </>
          )}
        </div>
      )}
    </aside>
  );
}
