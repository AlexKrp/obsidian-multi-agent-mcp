/**
 * Full speed while nobody can see the window.
 *
 * Chromium gives the process of a covered, hidden, or minimized window the lowest priority, and the server runs in that
 * process. Measured in docs/internal/research/2027-01-01-2011-obsidian-in-the-background.md.
 *
 * Not `webContents.setBackgroundThrottling(false)`: it is as fast, but a hidden window then goes on drawing.
 */

const OPTION = 'disable-renderer-backgrounding';
/** Chromium ignores the value. It tells our option from one the user started Obsidian with, which must stay. */
const OURS = 'multi-agent-mcp';

/** The part of Electron used here. Obsidian reaches it in the same way, but does not promise it to plugins. */
interface ElectronWindow {
	readonly electron?: {
		readonly remote?: {
			readonly app?: {
				readonly commandLine?: {
					appendSwitch(name: string, value: string): void;
					removeSwitch(name: string): void;
					hasSwitch(name: string): boolean;
					getSwitchValue(name: string): string;
				};
			};
		};
	};
}

/**
 * Counts from the next time the window goes out of sight. False when this Obsidian offers no way to do it.
 *
 * shortcut: one option for all open vaults, so switching it off in one takes it from the others until their server
 * restarts. Count the vaults if people run this plugin in several at once.
 */
export function setBackgroundSpeed(full: boolean): boolean {
	try {
		const options = (window as unknown as ElectronWindow).electron?.remote?.app?.commandLine;
		if (options === undefined) {
			return false;
		}
		if (full && !options.hasSwitch(OPTION)) {
			options.appendSwitch(OPTION, OURS);
		} else if (!full && options.getSwitchValue(OPTION) === OURS) {
			options.removeSwitch(OPTION);
		}
		return true;
	} catch {
		return false;
	}
}
