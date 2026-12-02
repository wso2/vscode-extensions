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

import { createHash } from "node:crypto";
import * as vscode from "vscode";
import type { SessionManager } from "../auth/session-manager";
import type { OrgInfo, StoredSession, TokenSource } from "../auth/types";
import { accountOf, orgOf } from "../auth/types";
import type { CloudEnvName, CloudEnvironment } from "../config/environments";
import { regionsOf } from "../config/environments";
import { LoginError, errorMessage } from "../errors";
import type { Logger } from "../logger";
import { silentLogger } from "../logger";
import type { ApiKeys } from "./api-key";

/** The id other extensions pass to `vscode.authentication.getSession`. */
export const WSO2_CLOUD_AUTH_PROVIDER_ID = "wso2-cloud";

export const WSO2_CLOUD_AUTH_PROVIDER_LABEL = "Choreo Cloud";

/** The scope that asks for a new sign-in, choosing the organization again, even when a session exists. */
export const PROMPT_LOGIN_SCOPE = "prompt:login";

const SIGN_IN_TO_ORG_SCOPE_PREFIX = "signin-org:";

/** The scope that asks for a new sign-in to the organization of that id, which the browser's session answers where it can. */
export function scopeForSignInToOrg(organizationId: string): string {
	return `${SIGN_IN_TO_ORG_SCOPE_PREFIX}${organizationId}`;
}

/** The scope that names the deployment a session is for. */
export function scopeForEnv(env: CloudEnvName): string {
	return `env:${env}`;
}

/** The scope that names the organization a session is for. */
export function scopeForOrg(handle: string): string {
	return `org:${handle}`;
}

const PLATFORM_SCOPE_PREFIX = "platform:";

/** The scope that names the platform a session is for, when it is not the default one. */
export function scopeForPlatform(platform: string): string {
	return `${PLATFORM_SCOPE_PREFIX}${platform}`;
}

/** What the provider needs of the region it serves; {@link WSO2CloudAuthenticationProvider.useRegion} replaces it. */
export interface AuthProviderRegion {
	env: CloudEnvironment;
	sessions: SessionManager;
	tokenSource: TokenSource;
	/** Runs a browser sign-in and answers the session it produced. Absent where no browser can be used. */
	startLogin?: (options: { extraAuthParams?: Record<string, string>; organizationId?: string }) => Promise<StoredSession>;
	/** Abandons a sign-in waiting for the browser. */
	cancelLogin?: () => void;
	/** Why no browser sign-in can be started in this editor, when that is the case for a reason other than an injected token. */
	loginUnavailable?: string;
	/** Fills in what only the API knows about the organization, once per session. */
	resolveOrg?: (session: StoredSession) => Promise<OrgInfo>;
	/**
	 * The platform the region's sessions are for, when it is not the default one. Its sessions then go only to a
	 * request that names it ({@link scopeForPlatform}), with or without an environment, and a request naming
	 * another platform gets none of the default's: an extension that knows only the default platform never gets a
	 * key to another one.
	 */
	platform?: string;
	/** That platform as messages name it; its name when absent. */
	platformLabel?: string;
}

export interface AuthProviderDeps extends AuthProviderRegion {
	/** The key the sessions carry in place of the WSO2 Cloud token. */
	apiKeys: ApiKeys;
	logger?: Logger;
}

/**
 * The `wso2-cloud` authentication provider. Its sessions carry the key to
 * the host's exported API ({@link ApiKeys}), never the WSO2 Cloud token,
 * which stays in the host. Another extension gets the key with
 * `vscode.authentication.getSession("wso2-cloud", ["env:prod"])`, which is
 * where VS Code checks that extension's access to the account.
 *
 * The provider serves one region at a time: the current region's session,
 * asked for with the scope of any region of the deployment. Another
 * extension knows the deployment from the setting, not the region chosen
 * here, and the key it gets reaches the host, which sends each request to
 * the region in use. A switch to another region of the deployment
 * ({@link useRegion}) reports the session of the region left as removed and
 * the one of the region reached, if any, as added, and replaces the key.
 */
export class WSO2CloudAuthenticationProvider implements vscode.AuthenticationProvider, vscode.Disposable {
	private readonly emitter = new vscode.EventEmitter<vscode.AuthenticationProviderAuthenticationSessionsChangeEvent>();
	readonly onDidChangeSessions = this.emitter.event;
	private readonly refusedEmitter = new vscode.EventEmitter<{ platform: string }>();
	/** Fires when an extension that names no platform asks while another platform's session is in use, and is refused. */
	readonly onDidRefuseUnawareRequest = this.refusedEmitter.event;
	private readonly logger: Logger;
	/** The session last handed out, so its removal can be reported. */
	private last?: vscode.AuthenticationSession;

	/** The region served now. */
	private region: AuthProviderRegion;
	private stopListening: () => void = () => undefined;

	constructor(private readonly deps: AuthProviderDeps) {
		this.logger = deps.logger ?? silentLogger;
		this.region = deps;
		this.listen();
	}

	/** Reports the current region's session changes as changes of this provider's sessions. */
	private listen(): void {
		this.stopListening();
		const region = this.region;
		this.stopListening = region.sessions.onDidChange((event) => {
			if (region.tokenSource.kind === "injected") {
				// The stored session is not this editor's; its changes are not reported.
				return;
			}
			if (event.reason === "refreshed") {
				// A new WSO2 Cloud token is no change to the session handed out: its key stays.
				return;
			}
			// Another person or organization, or none: the key handed out for the session before stops working.
			this.deps.apiKeys.rotate();
			region.sessions.current().then(
				(session) => {
					if (region !== this.region) {
						return; // switched away meanwhile; the switch reported the change
					}
					const converted = session ? [this.toSession(session)] : [];
					const removed = this.last ? [this.last] : [];
					this.last = converted[0];
					this.emitter.fire({ added: event.reason === "signed-in" ? converted : [], removed, changed: [] });
				},
				(error) => this.logger.error("The Choreo Cloud session could not be read after it changed", error),
			);
		});
	}

	/**
	 * Serves another region from now on. Before this returns its promise, the
	 * sign-in still waiting in the region left is given up, the region is
	 * served, and the key is replaced. Once the new region's session is read,
	 * VS Code is told the session there was is gone and the new region's, if
	 * it holds one, is there.
	 */
	async useRegion(region: AuthProviderRegion): Promise<void> {
		this.region.cancelLogin?.();
		this.region = region;
		this.listen();
		this.deps.apiKeys.rotate();
		const removed = this.last ? [this.last] : [];
		this.last = undefined;
		let added: vscode.AuthenticationSession[] = [];
		try {
			const session = await region.sessions.current();
			if (session && region === this.region) {
				this.last = this.toSession(session);
				added = [this.last];
			}
		} catch (error) {
			this.logger.error(`The Choreo Cloud session for ${region.env.name} could not be read`, error);
		}
		if (region === this.region) {
			this.emitter.fire({ added, removed, changed: [] });
		}
	}

	/** Registers the provider with VS Code for the extension's lifetime. */
	register(context: vscode.ExtensionContext): vscode.Disposable {
		const registration = vscode.authentication.registerAuthenticationProvider(WSO2_CLOUD_AUTH_PROVIDER_ID, WSO2_CLOUD_AUTH_PROVIDER_LABEL, this, {
			supportsMultipleAccounts: false,
		});
		context.subscriptions.push(registration, this);
		return registration;
	}

	/** Tells the host of a request that names no platform while another platform's session is in use; answers whether it was one. */
	private reportUnaware(region: AuthProviderRegion, scopes: readonly string[] | undefined): boolean {
		if (!region.platform || !scopes || scopes.some((scope) => scope.startsWith(PLATFORM_SCOPE_PREFIX))) {
			return false;
		}
		this.refusedEmitter.fire({ platform: region.platform });
		return true;
	}

	/**
	 * Whether `scopes` name a region of this provider's deployment, or name none, and name the platform served. A
	 * platform's session is otherwise seen only by VS Code's own account list, which asks with no scopes at all.
	 */
	private serves(scopes: readonly string[] | undefined): boolean {
		const named = (scopes ?? []).filter((s) => s.startsWith("env:"));
		const served = regionsOf(this.region.env.name).map(scopeForEnv);
		if (named.length > 0 && !named.some((s) => served.includes(s))) {
			return false;
		}
		const platforms = (scopes ?? []).filter((s) => s.startsWith(PLATFORM_SCOPE_PREFIX));
		const platform = this.region.platform;
		if (!platform) {
			return platforms.length === 0;
		}
		return platforms.includes(scopeForPlatform(platform)) || scopes === undefined;
	}

	/**
	 * Whether `session` answers `scopes`: an `org:` scope must name its
	 * organization, and `prompt:login` or a sign-in to an organization asks
	 * for a new sign-in, which no existing session answers (VS Code then
	 * calls `createSession`).
	 */
	private answers(session: vscode.AuthenticationSession, scopes: readonly string[] | undefined): boolean {
		const asked = scopes ?? [];
		if (asked.includes(PROMPT_LOGIN_SCOPE) || asked.some((s) => s.startsWith(SIGN_IN_TO_ORG_SCOPE_PREFIX))) {
			return false;
		}
		const orgs = asked.filter((s) => s.startsWith("org:"));
		return orgs.length === 0 || orgs.some((s) => session.scopes.includes(s));
	}

	/**
	 * The session for this environment; none when the scopes name another
	 * environment or no one is signed in. A read that a region switch
	 * overtakes answers nothing: the switch reports the change.
	 */
	async getSessions(scopes?: readonly string[]): Promise<vscode.AuthenticationSession[]> {
		const region = this.region;
		if (!this.serves(scopes)) {
			this.reportUnaware(region, scopes);
			return [];
		}
		if (region.tokenSource.kind === "injected") {
			// The editor's token is what the host uses; a browser session left in storage from before is not handed out.
			const injected = await this.injectedSession();
			if (injected && region === this.region) {
				this.last = injected;
				return this.answers(injected, scopes) ? [injected] : [];
			}
			return [];
		}
		// The WSO2 Cloud token is refreshed where it is used, in the host; the key handed out does not expire with it.
		const current = await region.sessions.current();
		if (!current || region !== this.region) {
			return [];
		}
		this.last = this.toSession(current);
		return this.answers(this.last, scopes) ? [this.last] : [];
	}

	/**
	 * Signs in through the browser and keeps the session; `prompt:login` in
	 * the scopes asks to choose the organization again. The sign-in stays in
	 * the region it started in: a session it produced is kept there, and a
	 * region switch before it finishes ends it as cancelled.
	 */
	async createSession(scopes: readonly string[]): Promise<vscode.AuthenticationSession> {
		const region = this.region;
		if (!this.serves(scopes)) {
			const platform = region.platformLabel ?? region.platform;
			throw new LoginError(
				"provider_error",
				this.reportUnaware(region, scopes)
					? `The session in use is for ${platform}, which the extension asking does not support. Update it, or switch to Choreo Cloud.`
					: `This provider signs in to ${platform ? `${platform} ` : ""}${region.env.name}; ${scopes.join(" ") || "the request"} names another platform or environment.`,
			);
		}
		if (!region.startLogin) {
			if (region.tokenSource.kind === "injected") {
				throw new LoginError(
					"not_available_in_cloud_editor",
					"This editor was started with a Choreo Cloud token and cannot sign in as someone else.",
				);
			}
			throw new LoginError(
				"no_redirect_available",
				`Signing in to Choreo Cloud is not available in this editor: ${region.loginUnavailable ?? "no sign-in was set up"}`,
			);
		}
		const stillCurrent = () => {
			if (region !== this.region) {
				throw new LoginError("cancelled", `The Choreo Cloud region changed while signing in to ${region.env.name}.`);
			}
		};
		const organizationScope = scopes.find((s) => s.startsWith(SIGN_IN_TO_ORG_SCOPE_PREFIX));
		const organizationId = organizationScope?.slice(SIGN_IN_TO_ORG_SCOPE_PREFIX.length).trim() || undefined;
		if (organizationScope !== undefined && !organizationId) {
			// Not an ordinary sign-in in its place: that could replace the session with one for any organization.
			throw new LoginError("provider_error", "The sign-in to an organization names none.");
		}
		const inOrganizationAsked = (signedIn: StoredSession) => {
			if (organizationId && signedIn.org.id !== organizationId) {
				throw new LoginError(
					"provider_error",
					`The sign-in did not reach the organization asked for; it answered ${signedIn.org.name || signedIn.org.handle}.`,
				);
			}
		};
		region.cancelLogin?.();
		const prompt = scopes.includes(PROMPT_LOGIN_SCOPE) ? { prompt: "login" } : undefined;
		const session = await region.startLogin({ extraAuthParams: prompt, organizationId });
		// A sign-in that landed in another organization is not kept: the session there was stays.
		inOrganizationAsked(session);
		// Stored first, so the organization is read with the token just issued, not the one before.
		try {
			await region.sessions.setSession(session);
		} catch (error) {
			// A region left meanwhile retired its session manager, which refuses the write.
			stillCurrent();
			throw error;
		}
		stillCurrent();
		const generation = region.sessions.sessionGeneration;
		if (region.resolveOrg) {
			try {
				const org = await region.resolveOrg(session);
				// Not through a region left meanwhile: coming back builds a new session manager whose
				// sign-ins this one's generation does not count, so its write could replace a newer session.
				stillCurrent();
				// Not onto a session another sign-in put there meanwhile.
				if (generation === region.sessions.sessionGeneration) {
					await region.sessions.update((stored) => ({ ...stored, org: { ...stored.org, ...org } }));
				}
			} catch (error) {
				// A region left meanwhile ends the sign-in as cancelled, whatever the read answered.
				stillCurrent();
				this.logger.warn(`Signed in, but the organization could not be read from the API: ${errorMessage(error)}`);
			}
		}
		// What is held now: a sign-out or another sign-in while the organization was read wins.
		const current = await region.sessions.current();
		stillCurrent();
		if (!current) {
			throw new LoginError("cancelled", "The session ended while the sign-in was finishing.");
		}
		// Another sign-in that finished meanwhile may hold another organization.
		inOrganizationAsked(current);
		this.last = this.toSession(current);
		return this.last;
	}

	/**
	 * Signs out of the session `id` names; the session manager's event reports
	 * the removal. An id that is not the session held now, such as one of a
	 * region switched away from, removes nothing.
	 */
	async removeSession(id: string): Promise<void> {
		// The manager checks the id against the session it holds as it ends it; one of a region left is retired and ends nothing.
		const platform = this.region.platform;
		await this.region.sessions.signOut({ revoke: true, only: (session) => sessionId(session, platform) === id });
	}

	/**
	 * In an editor started with a WSO2 Cloud token the signed-in person is
	 * the token's claims, whatever session storage holds. Other extensions
	 * asking `vscode.authentication` get that session, read afresh each time
	 * since the token can be rotated in place.
	 */
	private async injectedSession(): Promise<vscode.AuthenticationSession | undefined> {
		if (this.region.tokenSource.kind !== "injected") {
			return undefined;
		}
		try {
			const claims = await this.region.tokenSource.getClaims();
			if (!claims) {
				return undefined;
			}
			// Read to tell a token that can no longer be used from one that can; it is not handed out.
			await this.region.tokenSource.getAccessToken();
			const org = orgOf(claims);
			const account = accountOf(claims);
			return {
				id: sessionId({ env: this.region.env.name, account, org }, this.region.platform),
				accessToken: this.deps.apiKeys.current(),
				account: { id: account.id, label: `${account.label} (${org.name})` },
				scopes: this.scopesOf(this.region.env.name, org.handle),
			};
		} catch (error) {
			this.logger.warn(`The editor's Choreo Cloud token could not be read: ${errorMessage(error)}`);
			return undefined;
		}
	}

	/** The stored session, with the platform's claims, for the host's own UI. */
	getStoredSession(): Promise<StoredSession | undefined> {
		return this.region.sessions.current();
	}

	/** Abandons a sign-in that waits for the browser. */
	cancelPendingLogin(): void {
		this.region.cancelLogin?.();
	}

	/** A stored session as VS Code shows and hands it out, with the key in place of its token. */
	toSession(session: StoredSession): vscode.AuthenticationSession {
		return {
			id: sessionId(session, this.region.platform),
			accessToken: this.deps.apiKeys.current(),
			account: { id: session.account.id, label: `${session.account.label} (${session.org.name})` },
			scopes: this.scopesOf(session.env, session.org.handle),
		};
	}

	/** The scopes a session of the region served carries. */
	private scopesOf(env: CloudEnvName, orgHandle: string): string[] {
		const platform = this.region.platform;
		return [scopeForEnv(env), scopeForOrg(orgHandle), ...(platform ? [scopeForPlatform(platform)] : [])];
	}

	/** Stops listening to the session manager. */
	dispose(): void {
		this.stopListening();
		this.emitter.dispose();
		this.refusedEmitter.dispose();
	}
}

/** Stable across refreshes: the platform when not the default one, the environment, the person and the organization. */
export function sessionId(session: Pick<StoredSession, "env" | "account" | "org">, platform?: string): string {
	const prefix = platform ? `${platform}|` : "";
	return createHash("sha256").update(`${prefix}${session.env}|${session.account.id}|${session.org.id}`).digest("hex").slice(0, 16);
}
