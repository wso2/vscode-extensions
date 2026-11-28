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

import { untilAborted } from "../abort";
import type { FetchLike } from "../api/http";
import type { CloudEnvironment } from "../config/environments";
import type { CloudErrorDetails, UnauthenticatedReason } from "../errors";
import { NetworkError, TimeoutError, UnauthenticatedError, UnavailableError, errorMessage, isCloudError, unauthenticatedMessage } from "../errors";
import type { Logger } from "../logger";
import { silentLogger } from "../logger";
import { discover } from "./discovery";
import { expiryOf, readClaims } from "./login-flow";
import type { TokenResponse } from "./token-endpoint";
import { OAuthError, refreshTokens, revokeToken } from "./token-endpoint";
import type { SessionChangeEvent, SessionStore, StoredSession } from "./types";

/** The tokens a refresh got, and the claims of its access token. */
export interface RefreshedTokens {
	tokens: TokenResponse;
	claims: StoredSession["claims"];
}

/**
 * A refresh that got a new refresh token and failed at a later step. The token is kept, since the provider may have
 * ended the one it replaces; `failure` is then handled as any failed refresh.
 */
export class RefreshInterruptedError extends Error {
	constructor(
		readonly refreshToken: string,
		readonly failure: unknown,
	) {
		super(errorMessage(failure));
		this.name = "RefreshInterruptedError";
	}
}

/**
 * How a session's tokens are refreshed and revoked. The default asks the
 * session's OpenID issuer; another identity provider supplies its own.
 */
export interface SessionRefresher {
	/**
	 * Finds what a refresh of `session` needs, such as the issuer's endpoints,
	 * and answers the refresh itself. A failure here is never a refusal: it
	 * keeps a session that has not expired. The refresh throws an
	 * {@link OAuthError} when the provider answers one, which ends the session
	 * when it is a refusal, and a {@link RefreshInterruptedError} when it fails
	 * after the provider gave a new refresh token.
	 */
	prepare(session: StoredSession): Promise<(refreshToken: string) => Promise<RefreshedTokens>>;
	/** Asks the provider to revoke the session's refresh token; best effort, it never throws. */
	revoke(session: StoredSession, signal?: AbortSignal): Promise<void>;
}

/** Refreshes and revokes against the session's issuer, found through OpenID discovery. */
export function oidcRefresher(fetch: FetchLike): SessionRefresher {
	return {
		async prepare(session) {
			const discovery = await discover(session.issuer, fetch);
			return async (refreshToken) => {
				const tokens = await refreshTokens({
					tokenEndpoint: discovery.token_endpoint,
					clientId: session.clientId,
					fetch,
					refreshToken,
					scope: session.tokens.scope,
				});
				return { tokens, claims: readClaims(tokens.access_token) };
			};
		},
		async revoke(session, signal) {
			if (!session.tokens.refreshToken) {
				return;
			}
			try {
				const discovery = await discover(session.issuer, fetch, { signal });
				if (discovery.revocation_endpoint) {
					await revokeToken({
						revocationEndpoint: discovery.revocation_endpoint,
						clientId: session.clientId,
						token: session.tokens.refreshToken,
						tokenTypeHint: "refresh_token",
						fetch,
						signal,
					});
				}
			} catch {
				// The session is gone locally either way.
			}
		},
	};
}

/** A token this close to expiry is refreshed before it is used. */
export const REFRESH_MARGIN_MS = 60_000;

/**
 * The token endpoint's answers that mean the refresh token is no good any
 * more (RFC 6749 §5.2). Anything else, an HTML 400 from a gateway or an
 * `invalid_scope` included, says nothing about the refresh token.
 */
const REFUSALS = new Set(["invalid_grant", "unauthorized_client"]);

/** Whether the issuer refused the refresh token, judged by the OAuth error code alone. */
export function isRefusal(error: OAuthError): boolean {
	return REFUSALS.has(error.error);
}

/** What a refresh produced: the session to use, and the failure when its old token was kept because the issuer could not be reached. */
interface RefreshOutcome {
	session: StoredSession;
	failure?: unknown;
}

export interface SessionManagerDeps {
	env: CloudEnvironment;
	store: SessionStore;
	fetch: FetchLike;
	now?: () => Date;
	logger?: Logger;
	refreshMarginMs?: number;
	/** How tokens are refreshed and revoked; {@link oidcRefresher} when none is given. */
	refresher?: SessionRefresher;
	/** The service the session is for, as log lines and messages name it. */
	serviceName?: string;
}

/**
 * Holds the one session for an environment: loads it, hands out a fresh
 * access token, refreshes lazily and only once at a time, and ends it.
 *
 * Refreshing is single-flight: every caller that needs a token while one
 * refresh is in flight awaits that same refresh, including a caller whose
 * request just got a 401 and asked for `forceRefresh`. A refresh the issuer
 * refuses (`invalid_grant` and its kin) ends the session; one lost to the
 * network, or to an issuer that is down, keeps it, and the old token is
 * still handed out while it is not yet expired, except to a caller whose
 * request just got a 401 with it.
 *
 * The store is shared with other windows: a change one makes is picked up
 * here when the store reports it, and a refused refresh first checks
 * whether another window already rotated the refresh token.
 */
/**
 * Refreshes in flight in this window, by the refresh token they spend, across session managers: a manager built for a
 * region chosen again waits for the one its predecessor started, and stored, before it refreshes with the same token.
 * Settled whatever the refresh's outcome.
 */
const refreshesInFlight = new Map<string, Promise<void>>();

/** `session` with the tokens a refresh got. */
function withTokens(session: StoredSession, tokens: TokenResponse, claims: StoredSession["claims"], issuedAt: Date): StoredSession {
	return {
		...session,
		claims,
		tokens: {
			...session.tokens,
			accessToken: tokens.access_token,
			// A provider that rotates refresh tokens sends a new one; one that does not sends none.
			refreshToken: tokens.refresh_token ?? session.tokens.refreshToken,
			idToken: tokens.id_token ?? session.tokens.idToken,
			expiresAt: expiryOf(tokens.expires_in, claims, issuedAt),
			scope: tokens.scope ?? session.tokens.scope,
		},
	};
}

export class SessionManager {
	private readonly logger: Logger;
	private readonly refresher: SessionRefresher;
	private readonly service: string;
	private readonly margin: number;
	private readonly now: () => Date;
	private loaded = false;
	private session?: StoredSession;
	private refreshing?: { generation: number; promise: Promise<RefreshOutcome> };
	/** Bumped whenever the session is replaced or ended, so a refresh in flight for the old one is dropped. */
	private generation = 0;
	/** Set once the manager is disposed: a newer manager for the environment may hold a newer session, so this one writes nothing more. */
	private retired = false;
	private readonly listeners = new Set<(event: SessionChangeEvent) => void>();
	/** This manager's own writes to the store still in flight, and how many it has started, so a reload never takes an older value for a newer one. */
	private readonly pendingWrites = new Set<Promise<void>>();
	private writeCount = 0;
	private readonly unsubscribeStore?: () => void;

	constructor(private readonly deps: SessionManagerDeps) {
		this.logger = deps.logger ?? silentLogger;
		this.refresher = deps.refresher ?? oidcRefresher(deps.fetch);
		this.service = deps.serviceName ?? "Choreo Cloud";
		this.margin = deps.refreshMarginMs ?? REFRESH_MARGIN_MS;
		this.now = deps.now ?? (() => new Date());
		this.unsubscribeStore = deps.store.onDidChange?.((env) => {
			if (env === deps.env.name) {
				void this.reload();
			}
		});
	}

	/** The stored session, if any, without refreshing it. */
	async current(): Promise<StoredSession | undefined> {
		if (!this.loaded) {
			const generation = this.generation;
			const stored = await this.deps.store.load(this.deps.env.name);
			// A sign-in or sign-out while the store was read is newer than what it held.
			if (!this.loaded && generation === this.generation) {
				this.session = stored;
				this.loaded = true;
			}
		}
		return this.session;
	}

	/** Keeps a session a sign-in produced. The refresh token of a session it replaces is revoked, best effort. */
	async setSession(session: StoredSession): Promise<void> {
		const replaced = await this.current();
		if (this.retired) {
			throw new UnauthenticatedError("no_session", `The sign-in finished after its ${this.service} session manager was retired; it was not kept.`);
		}
		this.generation++;
		this.session = session;
		this.loaded = true;
		await this.persist(this.deps.store.save(session));
		this.emit({ reason: "signed-in" });
		if (replaced?.tokens.refreshToken && replaced.tokens.refreshToken !== session.tokens.refreshToken) {
			void this.revoke(replaced);
		}
	}

	/**
	 * Changes members of the stored session, such as the organization's uuid
	 * once read. Nothing changes, and the answer is undefined, when the session
	 * was replaced or ended while `change` was being decided.
	 */
	async update(change: (session: StoredSession) => StoredSession): Promise<StoredSession | undefined> {
		const generation = this.generation;
		const session = await this.current();
		if (!session || generation !== this.generation || this.retired) {
			return undefined;
		}
		this.session = change(session);
		await this.persist(this.deps.store.save(this.session));
		return this.session;
	}

	/** The generation of the session held now; a later sign-in or sign-out changes it. */
	get sessionGeneration(): number {
		return this.generation;
	}

	/** A token that is good for at least the refresh margin, refreshing when it is not. */
	async getAccessToken(options: { forceRefresh?: boolean; signal?: AbortSignal } = {}): Promise<string> {
		const session = await this.current();
		if (!session) {
			throw this.unauthenticated("no_session");
		}
		const fresh = this.isFresh(session) && !options.forceRefresh;
		if (fresh) {
			return session.tokens.accessToken;
		}
		const outcome = await this.refresh(session, options.signal);
		if (options.forceRefresh && outcome.failure !== undefined) {
			// The API just rejected the token that was kept: handing it out again would only be rejected again and
			// read as a sign-out, while all that failed is the issuer, for now.
			throw new UnavailableError(`The session's token was rejected and could not be refreshed right now: ${errorMessage(outcome.failure)}`, {
				reason: "refresh_unavailable",
				cause: outcome.failure,
			});
		}
		return outcome.session.tokens.accessToken;
	}

	/** Whether the session's token is good for at least the refresh margin. */
	isFresh(session: StoredSession): boolean {
		return Date.parse(session.tokens.expiresAt) - this.margin > this.now().getTime();
	}

	/** Whether the session's access token is past its expiry. */
	isExpired(session: StoredSession): boolean {
		return Date.parse(session.tokens.expiresAt) <= this.now().getTime();
	}

	/**
	 * Joins the refresh in flight, or starts one. The shared refresh runs with
	 * no caller's signal (the endpoints' own timeouts bound it), so one caller
	 * giving up does not fail it for the others; `signal` ends this caller's
	 * wait only.
	 */
	private refresh(session: StoredSession, signal?: AbortSignal): Promise<RefreshOutcome> {
		// A refresh started for a session that has since been replaced is not joined: it ends in no_session.
		if (!this.refreshing || this.refreshing.generation !== this.generation) {
			const entry = { generation: this.generation, promise: Promise.resolve<RefreshOutcome>({ session }) };
			entry.promise = this.refreshOnce(session).finally(() => {
				if (this.refreshing === entry) {
					this.refreshing = undefined;
				}
			});
			this.refreshing = entry;
		}
		return untilAborted(
			this.refreshing.promise,
			signal,
			() => new TimeoutError("Waiting for the session refresh was cancelled.", { reason: "cancelled", retryable: false }),
		);
	}

	/** One refresh against the issuer. The result is merged onto the current session and kept only if the session was not replaced or ended meanwhile. */
	private async refreshOnce(session: StoredSession): Promise<RefreshOutcome> {
		if (this.retired) {
			throw this.unauthenticated("no_session");
		}
		const generation = this.generation;
		if (!session.tokens.refreshToken) {
			await this.expire("the session holds no refresh token");
			throw this.unauthenticated("session_expired");
		}
		const refreshToken = session.tokens.refreshToken;
		const earlier = refreshesInFlight.get(refreshToken);
		if (earlier) {
			// A manager this one replaced (a region left and chosen again) is refreshing with the same token, which the
			// issuer may already have rotated: what it stores is taken, rather than spending the token a second time.
			await earlier;
			const stored = await this.loadQuietly();
			if (generation !== this.generation) {
				throw this.unauthenticated("no_session");
			}
			if (stored && (stored.tokens.refreshToken !== refreshToken || stored.tokens.accessToken !== session.tokens.accessToken)) {
				if (!this.adopt(stored)) {
					throw this.unauthenticated("no_session");
				}
				return { session: stored };
			}
		}
		let settle: () => void = () => undefined;
		const settled = new Promise<void>((resolve) => {
			settle = resolve;
		});
		refreshesInFlight.set(refreshToken, settled);
		try {
			let refresh: (refreshToken: string) => Promise<RefreshedTokens>;
			try {
				refresh = await this.refresher.prepare(session);
			} catch (error) {
				return this.keepIfUnexpired(session, error, generation);
			}
			return await this.refreshWith(session, refreshToken, refresh, generation);
		} finally {
			if (refreshesInFlight.get(refreshToken) === settled) {
				refreshesInFlight.delete(refreshToken);
			}
			settle();
		}
	}

	/** The refresh itself, with the issuer's endpoints known; see {@link refreshOnce}. */
	private async refreshWith(
		session: StoredSession,
		refreshToken: string,
		refresh: (refreshToken: string) => Promise<RefreshedTokens>,
		generation: number,
	): Promise<RefreshOutcome> {
		try {
			const { tokens, claims } = await refresh(refreshToken);
			const issuedAt = this.now();
			if (this.retired) {
				// The issuer may have rotated away the refresh token the store still holds: the newer manager would refresh
				// with a dead one and end the session. The tokens are stored for it, unless the store moved on meanwhile.
				await this.storeForSuccessor(session, (stored) => withTokens(stored, tokens, claims, issuedAt));
				throw this.unauthenticated("no_session");
			}
			if (generation !== this.generation || !this.session) {
				// Signed out, or signed in as someone else, while this refresh ran: it is not kept.
				throw this.unauthenticated("no_session");
			}
			// The current session, not the one the refresh started from: an update made meanwhile (the org's uuid) stays.
			const refreshed = withTokens(this.session, tokens, claims, issuedAt);
			this.session = refreshed;
			await this.persist(this.deps.store.save(refreshed));
			this.logger.debug(`Refreshed the ${this.service} session`);
			this.emit({ reason: "refreshed" });
			return { session: refreshed };
		} catch (thrown) {
			const interrupted = thrown instanceof RefreshInterruptedError ? thrown : undefined;
			const held = interrupted ? await this.keepRefreshToken(session, interrupted.refreshToken, generation) : session;
			const error = interrupted ? interrupted.failure : thrown;
			if (generation !== this.generation) {
				throw error;
			}
			if (error instanceof OAuthError && isRefusal(error)) {
				// Another window may have refreshed first and rotated the refresh token this one held; its session is not over.
				const stored = await this.loadQuietly();
				if (generation !== this.generation) {
					throw error;
				}
				if (stored && stored.tokens.refreshToken !== held.tokens.refreshToken) {
					this.logger.debug(`Took the ${this.service} session another window refreshed`);
					const sameAccount = this.adopt(stored);
					if (!sameAccount) {
						// Another person or organization: a request made for the session before must not go out with its token.
						throw this.unauthenticated("no_session");
					}
					return { session: stored };
				}
				await this.expire(`the identity provider answered ${error.error}`);
				throw this.unauthenticated("session_expired", { apiError: error.error, apiMessage: error.errorDescription });
			}
			return this.keepIfUnexpired(held, error, generation);
		}
	}

	/** Keeps the refresh token an interrupted refresh got, and answers the session holding it. */
	/** A refusal that names the service the session is of. */
	private unauthenticated(reason: UnauthenticatedReason, details?: CloudErrorDetails): UnauthenticatedError {
		return new UnauthenticatedError(reason, unauthenticatedMessage(reason, this.service), details);
	}

	private async keepRefreshToken(session: StoredSession, refreshToken: string, generation: number): Promise<StoredSession> {
		const withToken = (kept: StoredSession): StoredSession => ({ ...kept, tokens: { ...kept.tokens, refreshToken } });
		if (this.retired) {
			await this.storeForSuccessor(session, withToken);
			return session;
		}
		if (generation !== this.generation || !this.session) {
			return session;
		}
		this.session = withToken(this.session);
		try {
			await this.persist(this.deps.store.save(this.session));
		} catch (error) {
			this.logger.warn(`The ${this.service} session's new refresh token could not be stored: ${errorMessage(error)}`);
		}
		return this.session;
	}

	/**
	 * Stores what a refresh that finished after this manager was retired got, for the manager that follows, when the
	 * store still holds the refresh token the refresh started from; a session stored since is left as it is.
	 */
	private async storeForSuccessor(from: StoredSession, refresh: (stored: StoredSession) => StoredSession): Promise<void> {
		const stored = await this.loadQuietly();
		if (!stored || stored.tokens.refreshToken !== from.tokens.refreshToken) {
			return;
		}
		try {
			await this.deps.store.save(refresh(stored));
		} catch (error) {
			this.logger.warn(`The refreshed ${this.service} session could not be stored: ${errorMessage(error)}`);
		}
	}

	/** A refresh lost to the network, or to an issuer that is down, is not the end of the session. */
	private keepIfUnexpired(session: StoredSession, error: unknown, generation: number): RefreshOutcome {
		if (generation !== this.generation) {
			// Signed out, or signed in as someone else, while the refresh ran: the old token is not handed out.
			throw this.unauthenticated("no_session");
		}
		if (!this.isExpired(session)) {
			this.logger.warn(`Could not refresh the ${this.service} session (${errorMessage(error)}); using the current token while it lasts`);
			return { session, failure: error };
		}
		if (isCloudError(error)) {
			throw error;
		}
		throw new NetworkError("The identity provider could not be reached to refresh the session.", { cause: error });
	}

	/** Ends the session because the issuer will not refresh it, and says so. */
	private async expire(why: string): Promise<void> {
		this.logger.info(`The ${this.service} session has ended: ${why}`);
		this.generation++;
		this.session = undefined;
		await this.persist(this.deps.store.clear(this.deps.env.name));
		this.emit({ reason: "expired" });
	}

	/** The stored session, or undefined when the store cannot be read. */
	private async loadQuietly(): Promise<StoredSession | undefined> {
		try {
			return await this.deps.store.load(this.deps.env.name);
		} catch (error) {
			this.logger.warn(`The stored ${this.service} session could not be read: ${errorMessage(error)}`);
			return undefined;
		}
	}

	/** Takes a session another window stored as this one's: a refresh when it is the same person and organization, a new sign-in otherwise. Answers whether it was the same. */
	private adopt(stored: StoredSession): boolean {
		const current = this.session;
		const same = current !== undefined && current.account.id === stored.account.id && current.org.id === stored.org.id;
		if (!same) {
			this.generation++;
		}
		this.session = stored;
		this.loaded = true;
		this.emit({ reason: same ? "refreshed" : "signed-in" });
		return same;
	}

	/**
	 * Picks up what the store holds after it reported a change, which may be
	 * another window's sign-in, refresh or sign-out. A change this manager
	 * made itself finds the same tokens and changes nothing.
	 */
	private async reload(): Promise<void> {
		for (;;) {
			if (!this.loaded || this.retired) {
				// Nothing is cached yet; the first read will see the change.
				return;
			}
			// A write of this manager's own still in flight is newer than what the store would answer now.
			await Promise.allSettled([...this.pendingWrites]);
			const generation = this.generation;
			const writes = this.writeCount;
			let stored: StoredSession | undefined;
			try {
				stored = await this.deps.store.load(this.deps.env.name);
			} catch (error) {
				// Unreadable is not signed out: what is cached stays.
				this.logger.warn(`The stored ${this.service} session could not be read after it changed: ${errorMessage(error)}`);
				return;
			}
			if (generation !== this.generation || writes !== this.writeCount || this.pendingWrites.size > 0) {
				// Changed here while the store was read: read again once that is stored.
				continue;
			}
			const current = this.session;
			if (!stored) {
				if (current) {
					this.generation++;
					this.session = undefined;
					this.emit({ reason: "signed-out" });
				}
				return;
			}
			if (current && current.tokens.accessToken === stored.tokens.accessToken && current.tokens.refreshToken === stored.tokens.refreshToken) {
				// The same tokens: this manager's own write, or another window's change to something else, such as the org's uuid.
				this.session = stored;
				return;
			}
			this.adopt(stored);
			return;
		}
	}

	/** Runs one of this manager's own writes to the store, tracked so a reload waits for it. */
	private async persist(write: Promise<void>): Promise<void> {
		this.writeCount++;
		this.pendingWrites.add(write);
		try {
			await write;
		} finally {
			this.pendingWrites.delete(write);
		}
	}

	/**
	 * Ends the session, asking the issuer to revoke the refresh token first
	 * when it can. With `only`, the session held is ended only when `only`
	 * accepts it, checked with no wait before it is ended, so a sign-in that
	 * lands meanwhile is not the one ended.
	 */
	async signOut(options: { revoke?: boolean; signal?: AbortSignal; only?: (session: StoredSession) => boolean } = {}): Promise<void> {
		const session = await this.current();
		if (this.retired) {
			// What the store holds now may be a newer manager's sign-in.
			return;
		}
		if (options.only && !(session && options.only(session))) {
			return;
		}
		this.generation++;
		this.session = undefined;
		await this.persist(this.deps.store.clear(this.deps.env.name));
		if (session && options.revoke !== false) {
			await this.revoke(session, options.signal);
		}
		this.emit({ reason: "signed-out" });
	}

	/** Asks the provider to revoke a session's refresh token; best effort, it never throws. */
	private async revoke(session: StoredSession, signal?: AbortSignal): Promise<void> {
		try {
			await this.refresher.revoke(session, signal);
		} catch {
			// The session is gone locally either way.
		}
	}

	onDidChange(listener: (event: SessionChangeEvent) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	/**
	 * Retires the manager: it stops following the store's changes, and a
	 * refresh, sign-in or sign-out still in flight, or asked for later, neither
	 * saves nor clears the stored session, which a newer manager for the same
	 * environment may hold by then. One exception: a refresh in flight that
	 * succeeds is stored while the store still holds the refresh token it
	 * started from, since the issuer may have rotated that token away.
	 */
	dispose(): void {
		this.retired = true;
		this.generation++;
		this.unsubscribeStore?.();
	}

	/** Tells every listener; one that throws does not stop the others. */
	private emit(event: SessionChangeEvent): void {
		for (const listener of this.listeners) {
			try {
				listener(event);
			} catch (error) {
				this.logger.error("A session listener failed", error);
			}
		}
	}
}
