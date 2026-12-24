/** The write half of the vault port. Every change to a note goes through here, one at a time. */

import type { App, TFile } from 'obsidian';

import { withoutBom } from '../core/changes/operations.js';
import { conflict } from '../core/changes/service.js';
import type { VaultWriter } from '../core/vault/ports.js';
import { revisionOf } from '../core/vault/revision.js';
import { withoutTemplater } from './obsidian-templater.js';

const BOM = '\ufeff';

export function createObsidianVaultWriter(app: App): VaultWriter {
	const { vault, fileManager } = app;

	function fileAt(path: string): TFile {
		const file = vault.getFileByPath(path);
		if (file === null) {
			throw conflict(path, null);
		}
		return file;
	}

	/** Make room for a new note. Ignores letter case where the file system does. */
	async function claim(path: string): Promise<void> {
		if (await vault.adapter.exists(path)) {
			throw conflict(path, null);
		}
		const folder = path.split('/').slice(0, -1).join('/');
		if (folder !== '' && vault.getFolderByPath(folder) === null) {
			await vault.createFolder(folder);
		}
	}

	return {
		async edit(path, change) {
			await vault.process(fileAt(path), (text) => {
				// Obsidian hides a byte order mark from `read` and shows it here, so it is set aside and put back.
				const next = change(withoutBom(text));
				return text.startsWith(BOM) ? BOM + next : next;
			});
		},

		async create(path, text) {
			// Two creates at once both succeed in Obsidian. The service's queue is what keeps ours apart.
			await claim(path);
			await withoutTemplater(app, path, () => vault.create(path, text));
		},

		async move(path, to) {
			const file = fileAt(path);
			// A change of letter case only would find the note itself in the way.
			if (path.toLowerCase() !== to.toLowerCase()) {
				await claim(to);
			}
			// Not `fileManager.renameFile`: that rewrites links in other notes, which undo could not take back.
			await vault.rename(file, to);
		},

		async trash(path) {
			// Typed as void, but it answers false since 1.15.1 when the system trash refuses the file.
			const moved: unknown = await fileManager.trashFile(fileAt(path));
			if (moved === false) {
				throw new Error('the note could not be moved to the trash');
			}
		},

		async revisionAt(path) {
			const { adapter } = vault;
			return (await adapter.exists(path, true)) ? revisionOf(withoutBom(await adapter.read(path))) : null;
		},
	};
}
