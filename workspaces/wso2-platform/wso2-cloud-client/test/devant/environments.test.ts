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

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEVANT_CONFIG_VAR, DEVANT_PRODUCTION, devantDeployment } from "../../src/devant";

const region = (host: string) => ({
	consoleUrl: `https://console.${host}`,
	asgardeoTokenUrl: `https://idp.${host}/oauth2/token`,
	asgardeoClientId: "console-client",
	apiHost: `https://apis.${host}`,
	stsTokenUrl: `https://sts.${host}/oauth2/token`,
	stsClientId: "sts-client",
	scopePrefix: "urn:example",
});

describe("a Devant deployment's description", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "devant-config-"));
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	const fileWith = (content: unknown): NodeJS.ProcessEnv => {
		const file = join(dir, "devant.json");
		writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
		return { [DEVANT_CONFIG_VAR]: file };
	};

	it("is read from the file for a deployment other than production", () => {
		const env = fileWith({ US: region("us.example.invalid"), EU: region("eu.example.invalid") });
		const stage = devantDeployment("stage", env);
		assert.equal(stage?.US.deployment, "stage");
		assert.equal(stage?.EU.region, "EU");
		assert.equal(stage?.EU.apiHost, "https://apis.eu.example.invalid");
		assert.ok(stage?.US.stsScopes.some((scope) => scope.startsWith("urn:example:")));
		assert.equal(stage?.US.copilotUrl, "", "what the file leaves out is empty");
	});

	it("is built in for production, whatever the file says", () => {
		const env = fileWith({ US: region("us.example.invalid"), EU: region("eu.example.invalid") });
		assert.equal(devantDeployment("prod", env), DEVANT_PRODUCTION);
		assert.equal(devantDeployment("prod-eu", env), DEVANT_PRODUCTION);
		assert.equal(devantDeployment("prod", {}), DEVANT_PRODUCTION);
	});

	it("keeps Devant's own Copilot backends in production, apart from Choreo Cloud's", () => {
		assert.equal(DEVANT_PRODUCTION.US.copilotUrl, "https://apis.devant.dev/copilot");
		assert.equal(DEVANT_PRODUCTION.EU.copilotUrl, "https://366b8031-ab7f-4a98-a1bd-3369fbd00eee-prod.e1-eu-west-cdp.choreoapis.dev/copilot");
	});

	it("is absent for another deployment when no file is named", () => {
		assert.equal(devantDeployment("dev", {}), undefined);
	});

	const refused: Record<string, [unknown, RegExp]> = {
		"a file that is not JSON": ["{ US:", /cannot be read as JSON/],
		"a missing region": [{ US: region("us.example.invalid") }, /describes no EU region/],
		"a missing key": [
			{ US: region("us.example.invalid"), EU: { ...region("eu.example.invalid"), stsClientId: "" } },
			/gives the EU region no stsClientId/,
		],
		"an address without TLS": [
			{ US: { ...region("us.example.invalid"), stsTokenUrl: "http://sts.us.example.invalid/oauth2/token" }, EU: region("eu.example.invalid") },
			/US stsTokenUrl.*must use https/,
		],
		"an optional address without TLS": [
			{ US: region("us.example.invalid"), EU: { ...region("eu.example.invalid"), copilotUrl: "http://copilot.example.invalid" } },
			/EU copilotUrl.*must use https/,
		],
	};
	for (const [what, [content, message]] of Object.entries(refused)) {
		it(`refuses ${what}`, () => {
			assert.throws(() => devantDeployment("dev", fileWith(content)), message);
		});
	}

	it("takes plain http for the local machine only", () => {
		const local = { ...region("us.example.invalid"), apiHost: "http://localhost:8080" };
		assert.equal(devantDeployment("dev", fileWith({ US: local, EU: region("eu.example.invalid") }))?.US.apiHost, "http://localhost:8080");
	});
});
