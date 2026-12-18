/**
 * Copyright (c) 2026, WSO2 LLC. (https://www.wso2.com) All Rights Reserved.
 *
 * WSO2 LLC. licenses this file to you under the Apache License,
 * Version 2.0 (the "License"); you may not use this file except
 * in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing,
 * software distributed under the License is distributed on an
 * "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY
 * KIND, either express or implied. See the License for the
 * specific language governing permissions and limitations
 * under the License.
 */

import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs/promises';
import * as crypto from 'crypto';
import * as https from 'https';
import { spawn } from 'child_process';
import { createHurlRunner } from '@wso2/api-tryit-hurl-runner';
import { getOutputChannel } from '../output-channel';

const DEFAULT_HURL_VERSION = '7.1.0';
const HURL_RELEASE_BASE_URL = 'https://github.com/Orange-OpenSource/hurl/releases/download';
const CONFIG_SECTION = 'hurl-client';
/**
 * Files under resources/<platform>-<arch>/ are copied next to the managed
 * hurl binary on that platform. On win32-x64 this is the Visual C++ runtime
 * (VCRUNTIME140.dll) that Hurl's Windows build and its bundled DLLs link
 * against: Windows does not ship it, and installing the redistributable
 * needs admin rights. Windows looks for DLLs in the executable's own folder
 * first, so a copy there lets hurl run without it (app-local deployment).
 */
const BUNDLED_RUNTIME_ROOT = 'resources';

interface ResolveCommandOptions {
	autoInstall?: boolean;
	promptOnFailure?: boolean;
}

interface InstallOptions {
	version?: string;
	force?: boolean;
	interactive?: boolean;
}

interface HurlAsset {
	archiveName: string;
	downloadUrl: string;
	archiveType: 'tar.gz' | 'zip';
}

interface InstallMetadata {
	version: string;
	installedAt: string;
	sourceUrl: string;
	platform: string;
	arch: string;
}

function getBinaryName(): string {
	return process.platform === 'win32' ? 'hurl.exe' : 'hurl';
}

function getPlatformArchKey(): string {
	return `${process.platform}-${process.arch}`;
}

function resolveManagedAsset(version: string): HurlAsset | undefined {
	const platformKey = getPlatformArchKey();

	let archiveName: string;
	let archiveType: 'tar.gz' | 'zip';

	switch (platformKey) {
		case 'darwin-arm64':  archiveName = `hurl-${version}-aarch64-apple-darwin.tar.gz`;       archiveType = 'tar.gz'; break;
		case 'darwin-x64':   archiveName = `hurl-${version}-x86_64-apple-darwin.tar.gz`;        archiveType = 'tar.gz'; break;
		case 'linux-x64':    archiveName = `hurl-${version}-x86_64-unknown-linux-gnu.tar.gz`;   archiveType = 'tar.gz'; break;
		case 'linux-arm64':  archiveName = `hurl-${version}-aarch64-unknown-linux-gnu.tar.gz`;  archiveType = 'tar.gz'; break;
		case 'win32-x64':    archiveName = `hurl-${version}-x86_64-pc-windows-msvc.zip`;        archiveType = 'zip';    break;
		case 'win32-arm64':  archiveName = `hurl-${version}-aarch64-pc-windows-msvc.zip`;       archiveType = 'zip';    break;
		default: return undefined;
	}

	return {
		archiveName,
		downloadUrl: `${HURL_RELEASE_BASE_URL}/${version}/${archiveName}`,
		archiveType
	};
}

export class HurlBinaryManager {
	private installInFlight: Promise<string> | undefined;
	/** Managed binaries that ran `hurl --version` successfully this session. */
	private readonly verifiedBinaries = new Map<string, Promise<void>>();
	private readonly runner = createHurlRunner();
	private pathFallbackNotified = false;

	constructor(private readonly context: vscode.ExtensionContext) {}

	/**
	 * Returns the hurl binary to run: hurl-client.hurl.path if set, else the
	 * managed binary (installed on demand), else `hurl` on PATH. The managed
	 * binary is only returned once it has been checked to start; if it
	 * cannot, the reason is thrown instead of being lost, unless a working
	 * `hurl` on PATH can be used in its place.
	 */
	async resolveCommandPath(options: ResolveCommandOptions = {}): Promise<string> {
		const log = getOutputChannel();
		const configuredPath = vscode.workspace.getConfiguration(CONFIG_SECTION).get<string>('hurl.path', '').trim();
		if (configuredPath.length > 0) {
			if (await this.pathExists(configuredPath)) {
				return configuredPath;
			}
			throw new Error(`Configured hurl binary path does not exist: ${configuredPath}`);
		}

		const version = this.getManagedVersion();
		const managedBinaryPath = this.getManagedBinaryPath(version);
		try {
			if (!await this.pathExists(managedBinaryPath)) {
				const autoInstall = options.autoInstall
					?? vscode.workspace.getConfiguration(CONFIG_SECTION).get<boolean>('hurl.autoInstall', true);
				if (!autoInstall) {
					log.info('Managed hurl is not installed and hurl-client.hurl.autoInstall is off; using hurl from PATH.');
					return 'hurl';
				}
				if (!this.installInFlight) {
					this.installInFlight = this.installManagedHurl({ version, interactive: false })
						.finally(() => { this.installInFlight = undefined; });
				}
				await this.installInFlight;
			}
			await this.ensureRunnable(managedBinaryPath);
			return managedBinaryPath;
		} catch (error) {
			const message = error instanceof Error ? error.message : 'Failed to install managed hurl binary';
			log.error(message);

			const pathHurl = await this.runner.verifyEnvironment('hurl');
			if (pathHurl.available) {
				// The first line of `hurl --version` also lists libcurl and its
				// libraries; "hurl 7.1.0" is enough here.
				const pathVersion = pathHurl.version?.match(/^hurl\s+\S+/)?.[0] ?? 'hurl';
				const fallback = `Using ${pathVersion} from PATH instead of the managed hurl ${version}.`;
				log.warn(fallback);
				this.notifyPathFallback(fallback);
				return 'hurl';
			}

			if (options.promptOnFailure) {
				const repaired = await this.promptForRepair(message, version);
				if (repaired) {
					return repaired;
				}
			}
			throw error instanceof Error ? error : new Error(message);
		}
	}

	/**
	 * Tells the user, once a session, that a hurl from PATH runs in place of
	 * the managed one. It may be an older version whose output the report
	 * parser reads differently, so it should not be swapped in silently.
	 */
	private notifyPathFallback(message: string): void {
		if (this.pathFallbackNotified) {
			return;
		}
		this.pathFallbackNotified = true;
		void vscode.window
			.showWarningMessage(`Hurl Client: the managed hurl could not start. ${message}`, 'Show Output')
			.then(action => {
				if (action === 'Show Output') {
					getOutputChannel().show();
				}
			});
	}

	private async promptForRepair(message: string, version: string): Promise<string | undefined> {
		const action = await vscode.window.showErrorMessage(
			`Hurl Client: ${asSentence(message)} Set hurl-client.hurl.path, or run "Hurl Client: Install Hurl".`,
			'Install Hurl',
			'Open Settings',
			'Show Output'
		);
		if (action === 'Install Hurl') {
			try {
				return await this.installManagedHurl({ version, interactive: true, force: true });
			} catch (error) {
				getOutputChannel().error(error instanceof Error ? error.message : String(error));
			}
		} else if (action === 'Open Settings') {
			await vscode.commands.executeCommand('workbench.action.openSettings', `${CONFIG_SECTION}.hurl.path`);
		} else if (action === 'Show Output') {
			getOutputChannel().show();
		}
		return undefined;
	}

	async installManagedHurl(options: InstallOptions = {}): Promise<string> {
		const version = options.version || this.getManagedVersion();
		const asset = resolveManagedAsset(version);
		if (!asset) {
			throw new Error(
				`Managed Hurl install is not supported on ${getPlatformArchKey()}. Set hurl-client.hurl.path manually.`
			);
		}

		const install = async (progress?: vscode.Progress<{ message?: string; increment?: number }>): Promise<string> => {
			const binaryPath = this.getManagedBinaryPath(version);
			if (!options.force && await this.pathExists(binaryPath)) {
				// Already installed: still check that it runs, which also puts
				// any bundled runtime files missing from an older install in place.
				progress?.report({ message: 'Checking the installed hurl' });
				await this.ensureRunnable(binaryPath);
				return binaryPath;
			}
			getOutputChannel().info(`Installing hurl ${version} from ${asset.downloadUrl}`);

			const versionRoot = this.getVersionRoot(version);
			const workRoot = path.join(versionRoot, '_download');
			const extractRoot = path.join(workRoot, 'extract');
			const archivePath = path.join(workRoot, asset.archiveName);

			await fs.mkdir(workRoot, { recursive: true });
			await fs.mkdir(extractRoot, { recursive: true });

			progress?.report({ message: `Downloading ${asset.archiveName}` });
			const archiveBuffer = await this.downloadFile(asset.downloadUrl);
			await fs.writeFile(archivePath, new Uint8Array(archiveBuffer));

			progress?.report({ message: 'Extracting archive' });
			if (asset.archiveType === 'zip') {
				await this.extractZip(archivePath, extractRoot);
			} else {
				await this.extractTarGz(archivePath, extractRoot);
			}

			progress?.report({ message: 'Finalizing installation' });
			const locatedBinary = await this.findBinary(extractRoot, getBinaryName());
			if (!locatedBinary) {
				throw new Error('Downloaded archive does not contain a hurl executable');
			}

			await fs.mkdir(path.dirname(binaryPath), { recursive: true });
			await this.copyBinaryCompanionFiles(locatedBinary, path.dirname(binaryPath));
			await fs.copyFile(locatedBinary, binaryPath);
			if (process.platform !== 'win32') {
				await fs.chmod(binaryPath, 0o755);
			}

			const metadata: InstallMetadata = {
				version,
				installedAt: new Date().toISOString(),
				sourceUrl: asset.downloadUrl,
				platform: process.platform,
				arch: process.arch
			};
			await fs.writeFile(path.join(versionRoot, 'metadata.json'), JSON.stringify(metadata, null, 2), 'utf8');
			await fs.rm(workRoot, { recursive: true, force: true });

			progress?.report({ message: 'Checking that hurl runs' });
			// Dropped only now that the new binary is in place: a check that a
			// concurrent run started during the download ran against the old
			// binary, and must not stand in for checking this one.
			this.verifiedBinaries.delete(binaryPath);
			await this.ensureRunnable(binaryPath);
			return binaryPath;
		};

		if (options.interactive) {
			return vscode.window.withProgress(
				{
					location: vscode.ProgressLocation.Notification,
					title: 'Hurl Client: Installing Hurl',
					cancellable: false
				},
				progress => install(progress)
			);
		}

		return install();
	}

	/**
	 * Checks once per session that a managed binary starts (`hurl --version`),
	 * after putting the bundled runtime files next to it. A failure is not
	 * cached, so the next run checks again.
	 */
	private ensureRunnable(binaryPath: string): Promise<void> {
		let pending = this.verifiedBinaries.get(binaryPath);
		if (!pending) {
			const check = this.verifyManagedBinary(binaryPath);
			pending = check;
			this.verifiedBinaries.set(binaryPath, check);
			check.catch(() => {
				if (this.verifiedBinaries.get(binaryPath) === check) {
					this.verifiedBinaries.delete(binaryPath);
				}
			});
		}
		return pending;
	}

	private async verifyManagedBinary(binaryPath: string): Promise<void> {
		await this.deployBundledRuntime(path.dirname(binaryPath));
		const environment = await this.runner.verifyEnvironment(binaryPath);
		if (!environment.available) {
			throw new Error(environment.errorMessage || `${binaryPath} cannot run`);
		}
		getOutputChannel().info(`Using ${environment.version ?? 'hurl'} at ${binaryPath}`);
	}

	private async deployBundledRuntime(binaryDir: string): Promise<void> {
		const sourceDir = this.context.asAbsolutePath(path.join(BUNDLED_RUNTIME_ROOT, getPlatformArchKey()));
		let fileNames: string[];
		try {
			fileNames = await fs.readdir(sourceDir);
		} catch {
			return; // Nothing is bundled for this platform.
		}

		for (const fileName of fileNames) {
			const sourcePath = path.join(sourceDir, fileName);
			const targetPath = path.join(binaryDir, fileName);
			const bundled = await fs.readFile(sourcePath);
			const installed = await fs.readFile(targetPath).catch(() => undefined);
			// Leave an identical copy alone: overwriting a DLL that a running
			// hurl.exe has loaded fails on Windows.
			if (installed && bundled.equals(installed)) {
				continue;
			}
			try {
				await fs.copyFile(sourcePath, targetPath);
				getOutputChannel().info(`Copied the bundled ${fileName} next to ${binaryDir}`);
			} catch (error) {
				// A differing copy can still be locked by a running hurl.exe.
				// Carry on: the `hurl --version` check decides whether the
				// binary runs with what is already there.
				const reason = error instanceof Error ? error.message : String(error);
				getOutputChannel().warn(`Could not copy the bundled ${fileName} to ${binaryDir}: ${reason}`);
			}
		}
	}

	private getManagedVersion(): string {
		const configured = vscode.workspace.getConfiguration(CONFIG_SECTION)
			.get<string>('hurl.version', DEFAULT_HURL_VERSION)
			.trim();
		const version = configured || DEFAULT_HURL_VERSION;
		// Validate to prevent path traversal via a malicious version string (e.g. "../../foo").
		if (!/^[A-Za-z0-9._-]+$/.test(version)) {
			throw new Error(`Invalid managed hurl version: ${version}`);
		}
		return version;
	}

	private getVersionRoot(version: string): string {
		return path.join(this.context.globalStorageUri.fsPath, 'hurl-managed', version, getPlatformArchKey());
	}

	private getManagedBinaryPath(version: string): string {
		return path.join(this.getVersionRoot(version), getBinaryName());
	}

	private async pathExists(targetPath: string): Promise<boolean> {
		try {
			await fs.stat(targetPath);
			return true;
		} catch {
			return false;
		}
	}

	private readonly MAX_REDIRECTS = 10;
	private readonly DOWNLOAD_TIMEOUT_MS = 60000;

	private async downloadFile(url: string, redirectCount = 0): Promise<Buffer> {
		if (redirectCount > this.MAX_REDIRECTS) {
			throw new Error(`Failed to download ${url}: too many redirects`);
		}
		return new Promise((resolve, reject) => {
			const request = https.get(url, response => {
				if (!response.statusCode) {
					response.resume();
					reject(new Error(`Failed to download ${url}: missing status code`));
					return;
				}

				const redirectStatuses = new Set([301, 302, 303, 307, 308]);
				if (redirectStatuses.has(response.statusCode) && response.headers.location) {
					const redirectedUrl = new URL(response.headers.location, url).toString();
					response.resume();
					this.downloadFile(redirectedUrl, redirectCount + 1).then(resolve).catch(reject);
					return;
				}

				if (response.statusCode < 200 || response.statusCode > 299) {
					const statusLine = `${response.statusCode} ${response.statusMessage || ''}`.trim();
					response.resume();
					reject(new Error(`Failed to download ${url}: ${statusLine}`));
					return;
				}

				const chunks: Array<Buffer | Uint8Array> = [];
				response.on('data', chunk => {
					chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
				});
				response.on('end', () => resolve(Buffer.concat(chunks as any) as unknown as Buffer));
				response.on('error', reject);
			});

			request.on('error', reject);
			request.setTimeout(this.DOWNLOAD_TIMEOUT_MS, () => {
				request.destroy(new Error(`Download timed out after ${this.DOWNLOAD_TIMEOUT_MS / 1000}s: ${url}`));
			});
		});
	}

	private async extractTarGz(archivePath: string, destinationPath: string): Promise<void> {
		await this.execProcess('tar', ['-xzf', archivePath, '-C', destinationPath]);
	}

	private async extractZip(archivePath: string, destinationPath: string): Promise<void> {
		const escapePsPath = (p: string) => p.replace(/'/g, "''");
		await this.execProcess('powershell.exe', [
			'-NoProfile', '-NonInteractive', '-Command',
			`Expand-Archive -LiteralPath '${escapePsPath(archivePath)}' -DestinationPath '${escapePsPath(destinationPath)}' -Force`
		]);
	}

	private async execProcess(command: string, args: string[]): Promise<void> {
		await new Promise<void>((resolve, reject) => {
			let stderr = '';
			const child = spawn(command, args, { shell: false });

			child.stderr.on('data', data => {
				stderr += data.toString();
			});

			child.on('error', error => {
				reject(new Error(`Failed to execute ${command}: ${error.message}`));
			});

			child.on('close', code => {
				if (code === 0) {
					resolve();
					return;
				}
				const detail = stderr.trim();
				reject(new Error(detail.length > 0 ? detail : `${command} exited with code ${code ?? 'unknown'}`));
			});
		});
	}

	private async findBinary(rootPath: string, binaryName: string): Promise<string | undefined> {
		const stack = [rootPath];
		while (stack.length > 0) {
			const current = stack.pop();
			if (!current) {
				continue;
			}

			const entries = await fs.readdir(current, { withFileTypes: true });
			for (const entry of entries) {
				const entryPath = path.join(current, entry.name);
				if (entry.isDirectory()) {
					stack.push(entryPath);
					continue;
				}
				if (entry.isFile() && entry.name === binaryName) {
					return entryPath;
				}
			}
		}

		return undefined;
	}

	private async copyBinaryCompanionFiles(sourceBinaryPath: string, destinationDir: string): Promise<void> {
		const sourceDir = path.dirname(sourceBinaryPath);
		const binaryFileName = path.basename(sourceBinaryPath);
		const entries = await fs.readdir(sourceDir, { withFileTypes: true });

		for (const entry of entries) {
			const sourcePath = path.join(sourceDir, entry.name);
			const destinationPath = path.join(destinationDir, entry.name);

			if (entry.name === binaryFileName) {
				continue;
			}

			if (entry.isDirectory()) {
				await fs.cp(sourcePath, destinationPath, { recursive: true, force: true });
				continue;
			}

			if (entry.isFile()) {
				await fs.copyFile(sourcePath, destinationPath);
			}
		}
	}
}

function asSentence(message: string): string {
	const trimmed = message.trim();
	return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

let manager: HurlBinaryManager | undefined;

export function initializeHurlBinaryManager(context: vscode.ExtensionContext): HurlBinaryManager {
	manager = new HurlBinaryManager(context);
	return manager;
}

export function getHurlBinaryManager(): HurlBinaryManager {
	if (!manager) {
		throw new Error('HurlBinaryManager is not initialized');
	}
	return manager;
}
