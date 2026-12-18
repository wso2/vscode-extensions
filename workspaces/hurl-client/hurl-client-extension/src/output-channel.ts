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
import { formatExitCode, HurlRunResult } from '@wso2/api-tryit-hurl-runner';

let channel: vscode.LogOutputChannel | undefined;

export function initializeOutputChannel(context: vscode.ExtensionContext): vscode.LogOutputChannel {
	channel = vscode.window.createOutputChannel('Hurl Client', { log: true });
	context.subscriptions.push(channel);
	return channel;
}

export function getOutputChannel(): vscode.LogOutputChannel {
	if (!channel) {
		throw new Error('Hurl Client output channel is not initialized');
	}
	return channel;
}

/** Logs how a hurl run went: the command line, hurl version, exit code, warnings and stderr. */
export function logHurlRun(result: HurlRunResult): void {
	const log = getOutputChannel();
	const { commandLine, hurlVersion, exitCode, warnings } = result.diagnostics;

	const version = hurlVersion ? ` (${hurlVersion})` : '';
	const exit = exitCode !== undefined ? `, ${formatExitCode(exitCode)}` : '';
	log.info(`Ran ${formatCommandLine(commandLine)}${version}: ${result.status}${exit}`);

	for (const warning of warnings) {
		log.warn(warning);
	}
	for (const file of result.files) {
		if (file.errorMessage) {
			log.warn(`${path.basename(file.filePath)}: ${file.errorMessage}`);
		}
		// With --verbose in hurl-client.extraArgs, hurl's stderr echoes
		// request headers, and with --very-verbose request bodies, which can
		// hold credentials. Header values are masked, and the rest stays at
		// debug level, which is neither shown nor written to disk unless the
		// user raises the log level for this channel.
		const stderr = file.stderr?.trim();
		if (stderr) {
			log.debug(`hurl stderr for ${path.basename(file.filePath)}:\n${maskRequestHeaders(stderr)}`);
		}
	}
}

/** Masks the values of request headers (`> Name: value`) in hurl's verbose output. */
function maskRequestHeaders(text: string): string {
	// Header names are RFC 9110 tokens (no spaces), so the request line
	// (`> GET http://...`) is left as is.
	return text.replace(/^(\s*>\s*[!#$%&'*+.^_`|~0-9A-Za-z-]+:)[^\r\n]*/gm, '$1 ***');
}

/**
 * Options whose value can carry credentials or other secrets. The log is
 * also written to disk, so their values are masked.
 */
const SENSITIVE_OPTIONS = new Set(['--variable', '--secret', '--user', '-u', '--header', '-H', '--proxy', '-x']);

function formatCommandLine(args: string[]): string {
	return args
		.map((arg, index) => {
			const option = index > 0 ? args[index - 1] : '';
			const value = SENSITIVE_OPTIONS.has(option) ? maskOptionValue(option, arg) : maskInlineOptionValue(arg);
			return /[\s"]/.test(value) ? JSON.stringify(value) : value;
		})
		.join(' ');
}

/**
 * Masks values attached to the option in the same argument, which
 * clap-based CLIs such as hurl accept: `--user=name:pass`, `-uname:pass`
 * and `-u=name:pass`.
 */
function maskInlineOptionValue(arg: string): string {
	if (arg.startsWith('--')) {
		const separator = arg.indexOf('=');
		const option = separator < 0 ? '' : arg.slice(0, separator);
		return SENSITIVE_OPTIONS.has(option) ? `${option}=${maskOptionValue(option, arg.slice(separator + 1))}` : arg;
	}
	const shortOption = arg.slice(0, 2);
	if (arg.length > 2 && SENSITIVE_OPTIONS.has(shortOption)) {
		const value = arg.slice(2);
		return value.startsWith('=')
			? `${shortOption}=${maskOptionValue(shortOption, value.slice(1))}`
			: `${shortOption}${maskOptionValue(shortOption, value)}`;
	}
	return arg;
}

function maskOptionValue(option: string, value: string): string {
	if (option === '--variable' || option === '--secret') {
		const separator = value.indexOf('=');
		return separator >= 0 ? `${value.slice(0, separator)}=***` : '***';
	}
	if (option === '--header' || option === '-H') {
		const separator = value.indexOf(':');
		return separator >= 0 ? `${value.slice(0, separator)}: ***` : '***';
	}
	return '***';
}
