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
		// hurl's errors and warnings stay at debug level, which is neither
		// shown nor written to disk unless the user raises the log level
		// for this channel.
		const stderr = file.stderr ? withoutVerboseOutput(file.stderr) : '';
		if (stderr) {
			log.debug(`hurl stderr for ${path.basename(file.filePath)}:\n${stderr}`);
		}
	}
}

// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE = /\x1b\[[0-9;]*m/g;

/**
 * Drops the output that --verbose and --very-verbose (from
 * hurl-client.extraArgs) add to hurl's stderr, keeping its errors and
 * warnings. That output echoes request headers (as `* Name: value` and
 * `> Name: value`), the equivalent curl command with its --header, --user
 * and --cookie values, variables, the cookie store and request bodies, any
 * of which can hold credentials. hurl starts every such line with `*`, `>`
 * or `<`; masking each form instead would miss new ones.
 */
export function withoutVerboseOutput(stderr: string): string {
	const lines = stderr.replace(ANSI_ESCAPE, '').split(/\r?\n/);
	const kept = lines.filter(line => !/^[*<>]/.test(line));
	const omitted = lines.length - kept.length;
	const text = kept.join('\n').trim();
	if (omitted === 0) {
		return text;
	}
	const note = `(${omitted} lines of hurl's verbose output are not logged, as they can contain credentials.)`;
	return text ? `${text}\n${note}` : note;
}

/**
 * Options whose value can carry credentials or other secrets. The log is
 * also written to disk, so their values are masked.
 */
const SENSITIVE_LONG_OPTIONS = new Set(['--variable', '--secret', '--user', '--header', '--proxy', '--cert']);
/** Short forms: -u (--user), -H (--header), -x (--proxy), -E (--cert, which takes CERTIFICATE[:PASSWORD]). */
const SENSITIVE_SHORT_OPTIONS = new Set(['u', 'H', 'x', 'E']);

function formatCommandLine(args: string[]): string {
	return args
		.map((arg, index) => {
			const option = index > 0 ? optionTakingNextArg(args[index - 1]) : undefined;
			const value = option ? maskOptionValue(option, arg) : maskInlineOptionValue(arg);
			return /[\s"]/.test(value) ? JSON.stringify(value) : value;
		})
		.join(' ');
}

/**
 * Returns the sensitive option in a short-option argument, which clap-based
 * CLIs such as hurl let users cluster (`-ku` is `-k -u`), with its index.
 * Everything after it in the argument is its value. An option letter that
 * is really part of an earlier option's value (`o` in `-oout.json`) makes
 * this mask more than it needs to, never less.
 */
function findSensitiveShortOption(arg: string): { option: string; index: number } | undefined {
	if (!/^-[^-]/.test(arg)) {
		return undefined;
	}
	for (let index = 1; index < arg.length; index++) {
		if (SENSITIVE_SHORT_OPTIONS.has(arg[index])) {
			return { option: `-${arg[index]}`, index };
		}
	}
	return undefined;
}

/** The sensitive option whose value is the next argument (`-u value`, `-ku value`), if any. */
function optionTakingNextArg(arg: string): string | undefined {
	if (SENSITIVE_LONG_OPTIONS.has(arg)) {
		return arg;
	}
	const short = findSensitiveShortOption(arg);
	return short && short.index === arg.length - 1 ? short.option : undefined;
}

/**
 * Masks values attached to the option in the same argument, which hurl
 * accepts: `--user=name:pass`, `-uname:pass`, `-u=name:pass` and the same
 * after other short options (`-kuname:pass`).
 */
function maskInlineOptionValue(arg: string): string {
	if (arg.startsWith('--')) {
		const separator = arg.indexOf('=');
		const option = separator < 0 ? '' : arg.slice(0, separator);
		return SENSITIVE_LONG_OPTIONS.has(option) ? `${option}=${maskOptionValue(option, arg.slice(separator + 1))}` : arg;
	}
	const short = findSensitiveShortOption(arg);
	if (!short || short.index === arg.length - 1) {
		return arg;
	}
	const prefix = arg.slice(0, short.index + 1);
	const value = arg.slice(short.index + 1);
	return value.startsWith('=')
		? `${prefix}=${maskOptionValue(short.option, value.slice(1))}`
		: `${prefix}${maskOptionValue(short.option, value)}`;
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
