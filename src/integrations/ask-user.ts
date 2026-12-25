import { Notice } from 'obsidian';

import type { LiveSession } from '../core/auth/credentials.js';

/** An agent chose the name and the folder, so the line says so, and neither may reorder it. */
export function questionOf({ name, label, limit }: LiveSession): string {
	const folder = limit?.folder?.replace(/\p{C}+/gu, '');
	return `Allow “${name ?? ''}” to change notes${folder === undefined ? '' : ` in “${folder}”`}? It uses the credential “${label}”, and the agent chose that name itself.`;
}

/** Ask in a notice that stays. A dialog would take the keyboard, and Enter while typing would say yes. */
export function askUser(question: string, answer: (allowed: boolean) => void): { hide(): void } {
	const notice = new Notice(question, 0);
	const buttons = notice.messageEl.createDiv({ cls: 'modal-button-container' });
	for (const [text, allowed] of [['Allow', true], ["Don't allow", false]] as const) {
		buttons.createEl('button', { text }).addEventListener('click', () => answer(allowed));
	}
	return notice;
}
