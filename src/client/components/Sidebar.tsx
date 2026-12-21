import { useMemo, useState } from 'preact/hooks';
import type { NoteSummary } from '../api';

interface SidebarProps {
  notes: NoteSummary[];
  activeId: string | null;
  onOpen: (id: string) => void;
  onNewNote: (parentPath: string) => void;
  onNewFolder: (parentPath: string) => void;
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

function TreeItem(props: {
  node: TreeNode;
  depth: number;
  activeId: string | null;
  collapsed: Set<string>;
  onToggle: (path: string) => void;
  onOpen: (id: string) => void;
}) {
  const { node, depth, activeId } = props;
  const isFolder = node.children.length > 0 || node.note?.is_folder;
  const isCollapsed = props.collapsed.has(node.path);

  return (
    <li>
      <div
        class={`tree-row ${node.note?.id === activeId ? 'active' : ''}`}
        style={{ paddingLeft: `${8 + depth * 14}px` }}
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

  const noteCount = props.notes.filter((n) => !n.is_folder).length;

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
            />
          ))
        )}
      </ul>
    </aside>
  );
}
