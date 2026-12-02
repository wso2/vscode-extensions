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
import { trimBaseUrl } from "../config/environments";
import { NetworkError, fromHttpResponse } from "../errors";

/** How long one page of the organization list may take. */
const ORGANIZATIONS_TIMEOUT_MS = 30_000;
const PAGE_SIZE = 100;
/** Pages read at most; a read that stops here with more possibly left says so with `truncated`. */
const MAX_PAGES = 10;
const PATH = "/users/me/ous";

/** An organization the person can sign in to, as the identity provider lists it. */
export interface AccessibleOrganization {
	id: string;
	handle: string;
	name: string;
}

export interface AccessibleOrganizations {
	/** The id of the organization the token is for, when the identity provider names it. */
	current?: string;
	/** That organization and the others of the person beside it. */
	organizations: AccessibleOrganization[];
	/** Whether the read stopped at its page limit with more possibly left: the person may have more organizations. */
	truncated: boolean;
}

export interface ListOrganizationsOptions {
	issuer: string;
	/**
	 * The session's access token, sent to the identity provider that issued it and nowhere else. It is used as given:
	 * the caller takes it from its token source, which refreshes it, just before the call.
	 */
	accessToken: string;
	fetch: FetchLike;
	signal?: AbortSignal;
}

interface Page {
	current?: unknown;
	organizationUnits?: unknown;
	totalResults?: unknown;
}

function organizationOf(raw: unknown): AccessibleOrganization | undefined {
	const item = (raw ?? {}) as { id?: unknown; handle?: unknown; name?: unknown };
	if (typeof item.id !== "string" || !item.id || typeof item.handle !== "string" || !item.handle) {
		return undefined;
	}
	return { id: item.id, handle: item.handle, name: typeof item.name === "string" && item.name ? item.name : item.handle };
}

/** One page of the list; the timeout and the caller's cancellation cover the body as well as the headers. */
async function readPage(options: ListOrganizationsOptions, offset: number): Promise<Page> {
	const abort = linkAbort(options.signal, ORGANIZATIONS_TIMEOUT_MS);
	let response: Response;
	let text: string;
	try {
		response = await options.fetch(`${trimBaseUrl(options.issuer)}${PATH}?scope=siblings&limit=${PAGE_SIZE}&offset=${offset}`, {
			method: "GET",
			headers: { Accept: "application/json", Authorization: `Bearer ${options.accessToken}` },
			signal: abort.signal,
			// The token is not sent on to wherever a redirect points.
			redirect: "manual",
		});
		text = await response.text();
	} catch (error) {
		throw new NetworkError("The identity provider could not be reached to list the organizations.", { cause: error });
	} finally {
		abort.dispose();
	}
	let body: Page | undefined;
	try {
		body = text ? (JSON.parse(text) as Page) : undefined;
	} catch {
		body = undefined;
	}
	if (!response.ok) {
		throw fromHttpResponse(response.status, body, PATH, { statusText: response.statusText, serviceName: "The identity provider" });
	}
	// An answer that is not a list is a failure, not a person with no organizations.
	if (!Array.isArray(body?.organizationUnits)) {
		throw new NetworkError(`The identity provider answered ${PATH} with something other than a list of organizations.`, {
			status: response.status,
			path: PATH,
		});
	}
	return body;
}

/**
 * The organizations the signed-in person can work in: the one the token is for and those beside it, read from the
 * identity provider at `/users/me/ous`.
 */
export async function listAccessibleOrganizations(options: ListOrganizationsOptions): Promise<AccessibleOrganizations> {
	const organizations: AccessibleOrganization[] = [];
	let current: string | undefined;
	let truncated = false;
	for (let page = 0; page < MAX_PAGES; page++) {
		const body = await readPage(options, page * PAGE_SIZE);
		const listed = body.organizationUnits as unknown[];
		if (typeof body.current === "string" && body.current) {
			current = body.current;
		}
		for (const raw of listed) {
			const organization = organizationOf(raw);
			if (organization && !organizations.some((item) => item.id === organization.id)) {
				organizations.push(organization);
			}
		}
		// Without a total, a short page is the last one.
		const total = typeof body.totalResults === "number" ? body.totalResults : Number.POSITIVE_INFINITY;
		if (listed.length < PAGE_SIZE || (page + 1) * PAGE_SIZE >= total) {
			break;
		}
		truncated = page === MAX_PAGES - 1;
	}
	return { current, organizations, truncated };
}
