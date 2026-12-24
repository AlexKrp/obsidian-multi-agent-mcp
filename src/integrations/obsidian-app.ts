/** The running app behind `AppPort`: folders, the core Daily notes plugin, and open tabs. */

import type { App, TAbstractFile, TFile, WorkspaceLeaf } from 'obsidian';

import type { AppPort, FolderEntry } from '../core/vault/ports.js';

/** Formats a day with a Moment pattern, today for null. Null when there is no such day. */
export type FormatDay = (date: string | null, pattern: string) => string | null;

const DAY = 'YYYY-MM-DD';

/** Not in Obsidian's public API, so nothing here is trusted to be there. */
interface InternalPlugins {
	readonly plugins?: Readonly<Record<string, { readonly enabled?: unknown; readonly instance?: { readonly options?: unknown } }>>;
}

function isFile(file: TAbstractFile): file is TFile {
	return 'stat' in file;
}

function textOf(options: unknown, key: string): string {
	const value = (options as Record<string, unknown> | null | undefined)?.[key];
	return typeof value === 'string' ? value.trim() : '';
}

function asNote(path: string): string {
	const plain = path.replace(/^\/+|\/+$/g, '');
	return plain.endsWith('.md') ? plain : `${plain}.md`;
}

export function createObsidianAppPort(app: App, formatDay: FormatDay): AppPort {
	const { vault, workspace } = app;

	/** The tabs that show a file. Read from the saved state, because a tab in the background may not be loaded yet. */
	function tabs(): { readonly leaf: WorkspaceLeaf; readonly path: string }[] {
		const found: { leaf: WorkspaceLeaf; path: string }[] = [];
		workspace.iterateRootLeaves((leaf) => {
			const path = leaf.getViewState().state?.['file'];
			if (typeof path === 'string') {
				found.push({ leaf, path });
			}
		});
		return found;
	}

	return {
		listFolder(path) {
			const folder = path === '' ? vault.getRoot() : vault.getFolderByPath(path);
			if (folder === null) {
				return null;
			}
			const start = path === '' ? 0 : path.length + 1;
			const notes = new Map<string, number>();
			for (const file of vault.getMarkdownFiles()) {
				const end = file.path.indexOf('/', start);
				if (end > 0 && (path === '' || file.path.startsWith(`${path}/`))) {
					const child = file.path.slice(0, end);
					notes.set(child, (notes.get(child) ?? 0) + 1);
				}
			}
			return folder.children.map((child): FolderEntry => {
				const { path: at, name } = child;
				return isFile(child)
					? { kind: 'file', path: at, name, size: child.stat.size, mtime: child.stat.mtime }
					: { kind: 'folder', path: at, name, notes: notes.get(at) ?? 0 };
			});
		},

		dailyNote(date) {
			const daily = (app as unknown as { readonly internalPlugins?: InternalPlugins }).internalPlugins?.plugins?.['daily-notes'];
			if (daily?.enabled !== true) {
				return null;
			}
			const options = daily.instance?.options;
			const day = formatDay(date, DAY);
			const name = formatDay(date, textOf(options, 'format') || DAY);
			if (day === null || name === null) {
				return undefined;
			}
			const template = textOf(options, 'template');
			return {
				date: day,
				path: asNote(`${textOf(options, 'folder')}/${name}`),
				template: template === '' ? null : asNote(template),
			};
		},

		openNotes() {
			return { active: workspace.getActiveFile()?.path ?? null, open: [...new Set(tabs().map(({ path }) => path))] };
		},

		async show(path) {
			const file = vault.getFileByPath(path);
			if (file === null) {
				return false;
			}
			const leaf = tabs().find((tab) => tab.path === path)?.leaf;
			if (leaf === undefined) {
				await workspace.getLeaf('tab').openFile(file);
			} else {
				workspace.setActiveLeaf(leaf, { focus: true });
				await workspace.revealLeaf(leaf);
			}
			return true;
		},
	};
}
