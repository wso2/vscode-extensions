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

import { ProcessExecResult } from './process-adapter';

/**
 * Windows reports a process that the loader could not start with an NTSTATUS
 * exit code and no output at all, so without decoding the code the failure
 * is indistinguishable from "hurl printed nothing".
 */
const WINDOWS_LOADER_FAILURES: Record<number, string> = {
	0xC0000135: 'a DLL it needs was not found (STATUS_DLL_NOT_FOUND). Hurl for Windows needs the Microsoft Visual C++ runtime (VCRUNTIME140.dll)',
	0xC0000139: 'a DLL it loaded is missing a function it needs (STATUS_ENTRYPOINT_NOT_FOUND), usually because that DLL is too old',
	0xC0000142: 'a DLL it needs failed to initialize (STATUS_DLL_INIT_FAILED)',
	0xC000007B: 'it or one of its DLLs was built for a different CPU architecture (STATUS_INVALID_IMAGE_FORMAT)'
};

/**
 * Formats an exit code, adding the hex form for Windows NTSTATUS codes.
 * Node reports these as unsigned (3221225781) while shells such as
 * PowerShell print them signed (-1073741515); both map to the same hex.
 */
export function formatExitCode(exitCode: number | null): string {
	if (exitCode === null) {
		return 'no exit code';
	}
	const unsigned = exitCode >>> 0;
	if (unsigned >= 0xC0000000) {
		return `exit code ${exitCode} (0x${unsigned.toString(16).toUpperCase()})`;
	}
	return `exit code ${exitCode}`;
}

/**
 * Explains why `command` did not run successfully, for a process that either
 * could not be spawned or exited non-zero.
 */
export function describeProcessFailure(command: string, result: ProcessExecResult): string {
	if (result.error) {
		return `Failed to start ${command}: ${result.error}`;
	}

	if (result.timedOut) {
		const stderr = result.stderr.trim();
		const summary = `${command} did not finish in time and was stopped.`;
		return stderr ? `${summary}\n${stderr}` : summary;
	}

	const exitCode = formatExitCode(result.exitCode);
	const loaderFailure = result.exitCode === null ? undefined : WINDOWS_LOADER_FAILURES[result.exitCode >>> 0];
	const summary = loaderFailure
		? `${command} could not start: ${loaderFailure} (${exitCode}).`
		: `${command} exited with ${exitCode}.`;

	const stderr = result.stderr.trim();
	return stderr ? `${summary}\n${stderr}` : summary;
}
