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
import { LoginError } from "../../src";
import { DevantLogin } from "../../src/devant";
import type { DevantClient } from "../../src/devant/vscode";
import { DEVANT_PLATFORM, DEVANT_REGION_STATE_KEY, DEVANT_SESSION_NAMESPACE, DevantUriReceiver, devantBackend } from "../../src/devant/vscode";
import { SecretStorageSessionStore, createPlatformClients, scopeForPlatform, scopeForSignInToOrg } from "../../src/vscode";
import { FakeSecretStorage, Uri, resetVscode, state } from "../doubles/vscode";
import { rejection } from "../support";
import { EU, ManualCallback, US, fakeDevant } from "./fake-devant";

class FakeMemento {
	readonly values = new Map<string, unknown>();
	get<T>(key: string): T | undefined {
		return this.values.get(key) as T | undefined;
	}
	async update(key: string, value: unknown): Promise<void> {
		this.values.set(key, value);
	}
}

/** Waits until the sign-in page was opened, and answers the callback address the console was told. */
async function openedCallback(): Promise<string> {
	for (let i = 0; i < 200 && state.opened.length === 0; i++) {
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	const opened = new URL(state.opened[0]);
	return JSON.parse(Buffer.from(opened.searchParams.get("state") ?? "", "base64").toString()).callbackUri;
}

/** A callback as VS Code hands it to the extension. */
function vscodeUri(value: string): never {
	return Uri.parse(value) as never;
}

/** The console's editor page: the code appended encoded, by a URL that encodes it again. */
function consoleRedirect(callbackUri: string, code: string, region: string): string {
	const url = new URL(callbackUri);
	url.searchParams.append("code", encodeURIComponent(code));
	url.searchParams.append("region", region);
	return url.toString();
}

describe("Devant callback receiver", () => {
	beforeEach(() => resetVscode());

	it("takes only Devant's callbacks, and reads the code the console encoded twice", async () => {
		const receiver = new DevantUriReceiver("wso2.wso2-integrator");
		const callbackUri = await receiver.callbackUri("n1");
		assert.equal(callbackUri, "vscode://wso2.wso2-integrator/signin?platform=devant&nonce=n1");
		assert.ok(!receiver.accepts(vscodeUri("vscode://wso2.wso2-integrator/signin?code=x")), "Choreo Cloud's callback is not Devant's");
		const waiting = receiver.waitForCallback("n1");
		const other = vscodeUri(consoleRedirect(callbackUri.replace("n1", "n2"), "c", "US"));
		assert.ok(receiver.accepts(other));
		assert.equal(receiver.pushUri(other), false, "a callback of another sign-in is left alone");
		const uri = vscodeUri(consoleRedirect(callbackUri, "a+b/c=d", "EU"));
		assert.equal(receiver.pushUri(uri), true);
		assert.deepEqual(await waiting, { code: "a+b/c=d", region: "EU" });
	});

	it("ends a sign-in waiting when it is disposed", async () => {
		const receiver = new DevantUriReceiver("wso2.wso2-integrator");
		const waiting = receiver.waitForCallback("n1");
		receiver.dispose();
		assert.ok((await rejection(waiting)) instanceof LoginError);
	});
});

describe("Devant as a platform", () => {
	beforeEach(() => resetVscode());

	it("is offered only where its deployment is described", () => {
		assert.ok(devantBackend());
		assert.equal(devantBackend({ deployment: "dev", env: {} }), undefined);
	});

	it("stops its local proxies when it is left", () => {
		const backend = devantBackend({ env: {} });
		assert.ok(backend);
		const platform = createPlatformClients({
			extensionId: "wso2.wso2-integrator",
			context: { secrets: new FakeSecretStorage(), globalState: new FakeMemento(), subscriptions: [] } as never,
			fetch: fakeDevant().fetch,
			backends: [backend],
			initialPlatform: DEVANT_PLATFORM,
		});
		const api = platform.backendClient<DevantClient>(DEVANT_PLATFORM)?.api;
		assert.ok(api);
		let stopped = 0;
		api.dispose = async () => {
			stopped++;
		};
		platform.dispose();
		assert.equal(stopped, 1);
	});

	it("stops its local proxies when the session becomes another person's, the organization unchanged", async () => {
		const fake = fakeDevant();
		const callback = new ManualCallback();
		const signingIn = new DevantLogin({ deployments: { US, EU }, fetch: fake.fetch, callback, openBrowser: async () => undefined }).run();
		await callback.send({ code: "code-1", region: "US" });
		const session = await signingIn;
		const secrets = new FakeSecretStorage();
		await new SecretStorageSessionStore(secrets as never, DEVANT_SESSION_NAMESPACE).save(session);
		const backend = devantBackend({ env: {} });
		assert.ok(backend);
		const platform = createPlatformClients({
			extensionId: "wso2.wso2-integrator",
			context: { secrets, globalState: new FakeMemento(), subscriptions: [] } as never,
			fetch: fake.fetch,
			backends: [backend],
			initialPlatform: DEVANT_PLATFORM,
		});
		try {
			const api = platform.backendClient<DevantClient>(DEVANT_PLATFORM)?.api;
			assert.ok(api);
			let stops = 0;
			api.stopProxies = async () => {
				stops++;
			};
			const settle = () => new Promise((resolve) => setTimeout(resolve, 10));
			await settle();
			const before = stops;

			await platform.sessions.setSession({ ...session, tokens: { ...session.tokens, accessToken: "refreshed" } });
			await settle();
			assert.equal(stops, before, "the same person's session, refreshed, keeps them");

			await platform.sessions.setSession({ ...session, account: { ...session.account, id: "someone-else" } });
			await settle();
			assert.equal(stops, before + 1);
		} finally {
			platform.dispose();
		}
	});

	it("does not initialize an organization the session has left before its pipelines were read", async () => {
		const fake = fakeDevant();
		const callback = new ManualCallback();
		const signingIn = new DevantLogin({ deployments: { US, EU }, fetch: fake.fetch, callback, openBrowser: async () => undefined }).run();
		await callback.send({ code: "code-1", region: "US" });
		const session = await signingIn;
		const secrets = new FakeSecretStorage();
		await new SecretStorageSessionStore(secrets as never, DEVANT_SESSION_NAMESPACE).save(session);

		const initialized: string[] = [];
		let release: () => void = () => undefined;
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
			const { pathname } = new URL(input);
			if (pathname.endsWith("/deployment-pipelines")) {
				if (pathname.includes("uuid-acme")) {
					await held;
				}
				return Response.json({ data: [] });
			}
			if (pathname.endsWith("/projects/init")) {
				initialized.push(pathname.split("/").at(-3) ?? "");
				return new Response("{}");
			}
			return fake.fetch(input, init);
		};
		const backend = devantBackend({ env: {} });
		assert.ok(backend);
		const platform = createPlatformClients({
			extensionId: "wso2.wso2-integrator",
			context: { secrets, globalState: new FakeMemento(), subscriptions: [] } as never,
			fetch,
			backends: [backend],
			initialPlatform: DEVANT_PLATFORM,
		});
		try {
			const settle = () => new Promise((resolve) => setTimeout(resolve, 15));
			await settle();
			await platform.sessions.setSession({ ...session, org: { ...session.org, id: "102", handle: "beta", name: "Beta", uuid: "uuid-beta" } });
			await settle();
			release();
			await settle();
			assert.deepEqual(initialized, ["uuid-beta"]);
		} finally {
			platform.dispose();
		}
	});

	it("signs in through the console, follows the region signed in to, and switches organization", async () => {
		const fake = fakeDevant();
		// An organization that never deployed: no pipeline until its region is initialized.
		fake.route({ match: /^GET \/devops\/1\.0\.0\/api\/v1\/organizations\/[^/]+\/deployment-pipelines/, body: { data: [] } });
		fake.route({ match: /^POST \/devops\/1\.0\.0\/api\/v1\/organizations\/[^/]+\/projects\/init/, body: "" });
		const secrets = new FakeSecretStorage();
		const globalState = new FakeMemento();
		const backend = devantBackend({ env: {} });
		assert.ok(backend);
		// Holds the exchange for an organization open once set, so a test can act while it is under way.
		let held: { handle: string; reached: () => void; release: Promise<void> } | undefined;
		const fetch: typeof fake.fetch = async (input, init) => {
			if (held && String(init?.body ?? "").includes(`orgHandle=${held.handle}`)) {
				held.reached();
				await held.release;
			}
			return fake.fetch(input, init);
		};
		const platform = createPlatformClients({
			extensionId: "wso2.wso2-integrator",
			context: { secrets, globalState, subscriptions: [] } as never,
			fetch,
			backends: [backend],
			initialPlatform: DEVANT_PLATFORM,
		});
		try {
			assert.equal(platform.platform, DEVANT_PLATFORM);
			assert.equal(platform.environment.apiBaseUrl, US.apiHost);
			const environments: string[] = [];
			platform.onDidChangeEnvironment((environment) => environments.push(environment.apiBaseUrl));

			const signingIn = platform.auth.createSession(["env:prod", scopeForPlatform(DEVANT_PLATFORM)]);
			const callbackUri = await openedCallback();
			assert.ok(new URL(state.opened[0]).href.startsWith(`${US.consoleUrl}/login?`));
			const uri = vscodeUri(consoleRedirect(callbackUri, "code-1", "EU"));
			assert.ok(platform.uriReceiver?.accepts(uri));
			assert.equal(platform.uriReceiver?.pushUri(uri), true);
			const session = await signingIn;
			assert.equal(session.account.label, "dev@example.com (Acme)");

			const client = platform.backendClient<DevantClient>(DEVANT_PLATFORM);
			assert.ok(client);
			assert.equal(client.region, "EU", "the region signed in to is known as soon as the sign-in answers");
			assert.equal(platform.environment.apiBaseUrl, EU.apiHost);
			assert.deepEqual(environments, [EU.apiHost]);
			assert.equal(globalState.get(DEVANT_REGION_STATE_KEY), "EU");
			fake.route({ match: "POST /projects/1.0.0/graphql", body: { data: { projects: [{ id: "p1" }] } } });
			assert.deepEqual(await client.api.getProjects("101"), [{ id: "p1" }]);
			const call = fake.last("POST /projects/1.0.0/graphql");
			assert.equal(call?.url.host, "apis.eu.choreo.dev", "the API follows the region signed in to");
			assert.equal(call?.headers.authorization, `Bearer ${(await platform.sessions.current())?.tokens.accessToken}`);
			// Runs beside the first calls, not before them.
			const initCall = /^POST \/devops\/1\.0\.0\/api\/v1\/organizations\/uuid-acme\/projects\/init/;
			for (let i = 0; i < 100 && !fake.last(initCall); i++) {
				await new Promise((resolve) => setTimeout(resolve, 2));
			}
			assert.deepEqual(fake.last(initCall)?.body, { region: "EU" }, "the organization's region is initialized on its first use");
			assert.ok(await secrets.get("wso2-cloud.devant.session.prod"), "Devant's session is kept apart from Choreo Cloud's");
			assert.equal(await secrets.get("wso2-cloud.session.prod"), undefined);

			const moved = await client.selectOrganization("beta");
			assert.equal(moved.org.handle, "beta");
			assert.equal((await platform.sessions.current())?.org.handle, "beta");
			assert.equal(fake.stsForms().at(-1)?.get("orgHandle"), "beta");
			await rejection(client.selectOrganization("gamma"));

			// A sign-out while the exchange is under way wins: the switch does not sign the person back in.
			let release: () => void = () => undefined;
			const reached = new Promise<void>((resolve) => {
				const freed = new Promise<void>((free) => {
					release = free;
				});
				held = { handle: "acme", reached: resolve, release: freed };
			});
			const switching = client.selectOrganization("acme");
			await reached;
			await platform.sessions.signOut({ revoke: false });
			release();
			assert.equal(((await rejection(switching)) as LoginError).details.reason, "cancelled");
			assert.equal(await platform.sessions.current(), undefined);
		} finally {
			platform.dispose();
		}
	});

	it("refuses a sign-in to one organization, which it cannot make", async () => {
		const backend = devantBackend({ env: {} });
		assert.ok(backend);
		const platform = createPlatformClients({
			extensionId: "wso2.wso2-integrator",
			context: { secrets: new FakeSecretStorage(), globalState: new FakeMemento(), subscriptions: [] } as never,
			fetch: fakeDevant().fetch,
			backends: [backend],
			initialPlatform: DEVANT_PLATFORM,
		});
		try {
			const error = await rejection(platform.auth.createSession(["env:prod", scopeForPlatform(DEVANT_PLATFORM), scopeForSignInToOrg("org-2")]));
			assert.ok(error instanceof LoginError);
			assert.deepEqual(state.opened, [], "no sign-in page is opened");
		} finally {
			platform.dispose();
		}
	});
});
