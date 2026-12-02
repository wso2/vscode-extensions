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

import { linkAbort } from "../abort";
import type { FetchLike } from "../api/http";
import type { CloudEnvironment } from "../config/environments";
import { LoginError, errorMessage, isCloudError } from "../errors";
import type { PlatformClaims } from "../jwt";
import { decodeJwtPayload, missingPlatformClaims } from "../jwt";
import type { Logger } from "../logger";
import { silentLogger } from "../logger";
import type { CallbackReceiver } from "./callback/types";
import { discover } from "./discovery";
import { validateIdToken } from "./id-token";
import { buildAuthorizeUrl, challengeS256, createVerifier, randomUrlSafe } from "./pkce";
import type { TokenResponse } from "./token-endpoint";
import { OAuthError, exchangeCode } from "./token-endpoint";
import type { StoredSession, TokenSet } from "./types";
import { STORED_SESSION_VERSION, accountOf, orgOf } from "./types";

/**
 * The resource server WSO2 Cloud's permissions are declared on. Sent with the authorization
 * request, it makes ThunderID grant the permission scopes below that the person's roles hold, and
 * it becomes the token's audience, as for the WSO2 Cloud consoles.
 */
export const CLOUD_RESOURCE = "urn:wso2:cloud";

/**
 * The WSO2 Cloud permissions the Integration Platform API's routes check, as the Integration
 * Platform console requests them. ThunderID drops any the person's roles do not grant.
 */
export const PLATFORM_SCOPES: readonly string[] = [
	"cloud:organization:view",
	"cloud:environment:manage",
	"cloud:deployment-pipeline:manage",
	"cloud:resource-type:manage",
	"cloud:project:create",
	"cloud:project:read",
	"cloud:project:update",
	"cloud:project:delete",
	"cloud:secret:view",
	"cloud:secret:manage",
	"ipaas:environment:read",
	"ipaas:data-plane:read",
	"ipaas:deployment-pipeline:read",
	"ipaas:repository:read",
	"ipaas:repository:connect",
	"ipaas:integration:create",
	"ipaas:integration:read",
	"ipaas:integration:update",
	"ipaas:integration:delete",
	"ipaas:integration:build",
	"ipaas:integration:deploy",
	"ipaas:integration:execute",
	"ipaas:editor:use",
	"ipaas:config:read",
	"ipaas:endpoint:read",
	"ipaas:endpoint:update",
	"ipaas:endpoint:expose",
	"ipaas:endpoint:test",
	"ipaas:endpoint:api-key-manage",
	"ipaas:application:read",
	"ipaas:application:manage",
	"ipaas:alert-rule:read",
	"ipaas:observability:log-read",
	"ipaas:observability:metric-read",
	"ipaas:package-registry:read",
	"ipaas:package-registry:manage",
	// Agent Manager on WSO2 Cloud takes this token: the Integration Platform API creates AI agents with it, and Agent Builder calls Agent Manager through the host with it.
	"amp:org:view",
	"amp:project:read",
	"amp:project:create",
	"amp:agent:create",
	"amp:agent:read",
	"amp:agent:update",
	"amp:agent:delete",
	"amp:agent:build",
	"amp:agent:env-non-production",
	"amp:agent:env-production",
	"amp:agent:suspend",
	"amp:agent:api-key-manage",
	"amp:agent:token-manage",
	"amp:agent-identity:read",
	"amp:environment:read",
	"amp:deployment-pipeline:read",
	"amp:gateway:read",
	"amp:data-plane:read",
	"amp:git-secret:read",
	"amp:git-secret:create",
	"amp:llm-provider:read",
	"amp:llm-provider:connect",
	"amp:llm-proxy:read",
	"amp:llm-proxy:create",
	"amp:llm-proxy:update",
	"amp:llm-proxy:api-key-manage",
	"amp:mcp-server:read",
	"amp:mcp-server:create",
	"amp:mcp-server:update",
	"amp:mcp-server:connect",
	"amp:mcp-server:api-key-manage",
	"amp:scope:read",
	"amp:observability:trace-read",
	"amp:observability:log-read",
	"amp:observability:build-log-read",
	"amp:observability:metric-read",
];

/** The scopes a sign-in asks for: identity, a refresh token, the profile claims the UI shows, and the platform permissions. */
export const LOGIN_SCOPES: readonly string[] = ["openid", "offline_access", "profile", "email", ...PLATFORM_SCOPES];

/** The authorization-request members the flow sets itself; an extra parameter may not replace them. */
const FLOW_AUTH_PARAMS: readonly string[] = [
	"response_type",
	"client_id",
	"redirect_uri",
	"scope",
	"state",
	"nonce",
	"code_challenge",
	"code_challenge_method",
	"resource",
];

/** How long the browser is given before the sign-in is abandoned. */
export const LOGIN_TIMEOUT_MS = 5 * 60_000;

export interface LoginFlowDeps {
	env: CloudEnvironment;
	fetch: FetchLike;
	openBrowser: (url: string) => Promise<void>;
	receiver: CallbackReceiver;
	scopes?: readonly string[];
	now?: () => Date;
	logger?: Logger;
}

export interface LoginRunOptions {
	signal?: AbortSignal;
	timeoutMs?: number;
	/** Extra authorization-request members, such as one that forces organization re-selection. */
	extraAuthParams?: Record<string, string>;
	/** Signs in to this organization, by id: the identity provider reuses the browser's session where the person may sign in there. */
	organizationId?: string;
}

/**
 * An OAuth endpoint of one organization: `<base>/ou/<id>/oauth2/...` for `<base>/oauth2/...`. A sign-in started there
 * is for that organization, and its code is redeemed at the organization's token endpoint.
 */
export function organizationEndpoint(endpoint: string, organizationId: string): string {
	const url = new URL(endpoint);
	const index = url.pathname.indexOf("/oauth2/");
	if (index < 0 || !organizationId.trim()) {
		throw new LoginError("provider_error", "The identity provider's endpoint cannot be addressed for one organization.");
	}
	url.pathname = `${url.pathname.slice(0, index)}/ou/${encodeURIComponent(organizationId)}${url.pathname.slice(index)}`;
	return url.toString();
}

/**
 * One browser sign-in: discovery, PKCE, the browser, the callback, the token
 * endpoint, the ID-token checks, and the claims the platform needs. The
 * result is a session ready to store; the organization's uuid is filled in
 * later by whoever can call the API.
 */
export class LoginFlow {
	private readonly logger: Logger;
	/** The sign-in in progress, if any; `cancel()` ends it, and `settled` resolves once it has let go of the receiver. */
	private current?: { abort: () => void; cancelled: boolean; settled: Promise<void> };

	constructor(private readonly deps: LoginFlowDeps) {
		this.logger = deps.logger ?? silentLogger;
	}

	/** Runs one browser sign-in to a session ready to store. One at a time: a second run while one is waiting is refused, and one after a cancel waits for the cancelled run to let go of the receiver. */
	async run(options: LoginRunOptions = {}): Promise<StoredSession> {
		const { env, fetch, receiver } = this.deps;
		const now = this.deps.now ?? (() => new Date());
		// A replaced state or verifier would leave the callback unmatched, or the code unredeemable, until the sign-in times out.
		const owned = Object.keys(options.extraAuthParams ?? {}).filter((key) => FLOW_AUTH_PARAMS.includes(key));
		if (owned.length > 0) {
			throw new LoginError("provider_error", `The sign-in sets ${owned.join(", ")} itself; an extra authorization parameter cannot replace it.`);
		}
		if (this.current?.cancelled) {
			// A cancelled sign-in is still letting go of the receiver; this one waits for that.
			await this.current.settled;
		}
		if (this.current) {
			throw new LoginError("provider_error", "A sign-in is already in progress; cancel it first.");
		}
		const linked = linkAbort(options.signal, options.timeoutMs ?? LOGIN_TIMEOUT_MS);
		const controller = new AbortController();
		linked.signal.addEventListener("abort", () => controller.abort(), { once: true });
		let settle: () => void = () => undefined;
		const run = {
			abort: () => controller.abort(),
			cancelled: false,
			settled: new Promise<void>((resolve) => {
				settle = resolve;
			}),
		};
		this.current = run;
		try {
			const discovery = await discover(env.issuer, fetch, { signal: controller.signal });
			const forOrg = (endpoint: string) => (options.organizationId ? organizationEndpoint(endpoint, options.organizationId) : endpoint);
			await receiver.start?.();
			const verifier = createVerifier();
			const state = randomUrlSafe(16);
			const nonce = randomUrlSafe(16);
			const scopes = this.deps.scopes ?? LOGIN_SCOPES;
			const authorizeUrl = buildAuthorizeUrl({
				authorizationEndpoint: forOrg(discovery.authorization_endpoint),
				clientId: env.clientId,
				redirectUri: receiver.redirectUri,
				scopes,
				state,
				nonce,
				codeChallenge: challengeS256(verifier),
				// At authorization time only: ThunderID decides the granted scopes during sign-in and keeps the resource on the code.
				extra: { resource: CLOUD_RESOURCE, ...options.extraAuthParams },
			});
			this.logger.info(`Opening the browser to sign in at ${env.issuer}`);
			const waiting = receiver.waitForCode(state, controller.signal);
			// A cancel or timeout while the browser is still opening (VS Code may be asking whether to
			// open the link) ends the wait at once; racing also gives `waiting` a handler meanwhile.
			await Promise.race([this.deps.openBrowser(authorizeUrl), waiting.then(noop, noop)]);
			const code = await waiting;
			let tokens: TokenResponse;
			try {
				tokens = await exchangeCode({
					tokenEndpoint: forOrg(discovery.token_endpoint),
					clientId: env.clientId,
					fetch,
					code,
					redirectUri: receiver.redirectUri,
					codeVerifier: verifier,
					signal: controller.signal,
				});
			} catch (error) {
				if (error instanceof OAuthError) {
					throw new LoginError("token_endpoint_failed", `The identity provider refused the sign-in: ${error.message}`, error.details);
				}
				throw error;
			}
			if (tokens.id_token) {
				validateIdToken({ idToken: tokens.id_token, issuer: discovery.issuer, clientId: env.clientId, nonce, now: now() });
			} else if (scopes.includes("openid")) {
				// Without it the nonce, issuer and audience checks would be skipped for a sign-in that asked for them.
				throw new LoginError("token_endpoint_failed", "The identity provider answered the sign-in without the ID token it was asked for.");
			}
			const claims = readClaims(tokens.access_token);
			const issuedAt = now();
			const tokenSet: TokenSet = {
				accessToken: tokens.access_token,
				refreshToken: tokens.refresh_token,
				idToken: tokens.id_token,
				expiresAt: expiryOf(tokens.expires_in, claims, issuedAt),
				refreshExpiresAt: tokens.refresh_expires_in ? new Date(issuedAt.getTime() + tokens.refresh_expires_in * 1000).toISOString() : undefined,
				scope: tokens.scope ?? scopes.join(" "),
			};
			return {
				version: STORED_SESSION_VERSION,
				env: env.name,
				issuer: discovery.issuer,
				clientId: env.clientId,
				tokens: tokenSet,
				claims,
				org: orgOf(claims),
				account: accountOf(claims),
				obtainedVia: "browser",
				createdAt: issuedAt.toISOString(),
			};
		} catch (error) {
			if (controller.signal.aborted) {
				// The timer, the caller's signal or cancel() ended it; say which.
				if (linked.timedOut() && !run.cancelled) {
					throw new LoginError("timed_out", "The sign-in was not completed in time.");
				}
				throw new LoginError("cancelled", "The sign-in was cancelled.");
			}
			if (isCloudError(error)) {
				throw error;
			}
			throw new LoginError("provider_error", `The sign-in failed: ${errorMessage(error)}`, { cause: error });
		} finally {
			linked.dispose();
			receiver.dispose?.();
			if (this.current === run) {
				this.current = undefined;
			}
			settle();
		}
	}

	/** Abandons a sign-in that is waiting for the browser. */
	cancel(): void {
		if (this.current) {
			this.current.cancelled = true;
			this.current.abort();
		}
	}

	/** Whether a sign-in is in progress. */
	get running(): boolean {
		return this.current !== undefined;
	}
}

/** The claims the platform requires, from the access token; refuses one without them. */
export function readClaims(accessToken: string): PlatformClaims {
	const payload = decodeJwtPayload(accessToken);
	if (!payload) {
		throw new LoginError("claims_missing", "The access token the identity provider issued is not a JWT the platform can read.");
	}
	const missing = missingPlatformClaims(payload);
	if (missing.length > 0) {
		throw new LoginError("claims_missing", `The access token carries no ${missing.join(", ")}. Sign in again and choose an organization.`);
	}
	return payload as unknown as PlatformClaims;
}

/** When the access token expires: what the endpoint said, else the token's own `exp`. */
export function expiryOf(expiresIn: number | undefined, claims: Pick<PlatformClaims, "exp">, issuedAt: Date): string {
	if (typeof expiresIn === "number" && expiresIn > 0) {
		return new Date(issuedAt.getTime() + expiresIn * 1000).toISOString();
	}
	return new Date(claims.exp * 1000).toISOString();
}

function noop(): void {}
