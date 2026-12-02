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
/** Pages read at most: a person in more organizations sees the first of them. */
const MAX_PAGES = 10;

/** An organization the person can sign in to, as the identity provider lists it. */
export interface AccessibleOrganization {
	id: string;
	handle: string;
	name: string;
}

export interface AccessibleOrganizations {
	/** The id of the organization the token is for. */
	current: string;
	/** That organization and the others of the person beside it. */
	organizations: AccessibleOrganization[];
}

export interface ListOrganizationsOptions {
	issuer: string;
	/** The session's access token, sent to the identity provider that issued it and nowhere else. */
	accessToken: string;
	fetch: FetchLike;
	signal?: AbortSignal;
}

function organizationOf(raw: unknown): AccessibleOrganization | undefined {
	const item = (raw ?? {}) as { id?: unknown; handle?: unknown; name?: unknown };
	if (typeof item.id !== "string" || !item.id || typeof item.handle !== "string" || !item.handle) {
		return undefined;
	}
	return { id: item.id, handle: item.handle, name: typeof item.name === "string" && item.name ? item.name : item.handle };
}

/**
 * The organizations the signed-in person can work in: the one the token is for and those beside it, read from the
 * identity provider at `/users/me/ous`.
 */
export async function listAccessibleOrganizations(options: ListOrganizationsOptions): Promise<AccessibleOrganizations> {
	const organizations: AccessibleOrganization[] = [];
	let current = "";
	for (let page = 0; page < MAX_PAGES; page++) {
		const path = `/users/me/ous?scope=siblings&limit=${PAGE_SIZE}&offset=${page * PAGE_SIZE}`;
		const abort = linkAbort(options.signal, ORGANIZATIONS_TIMEOUT_MS);
		let response: Response;
		try {
			response = await options.fetch(`${trimBaseUrl(options.issuer)}${path}`, {
				method: "GET",
				headers: { Accept: "application/json", Authorization: `Bearer ${options.accessToken}` },
				signal: abort.signal,
				// The token is not sent on to wherever a redirect points.
				redirect: "manual",
			});
		} catch (error) {
			throw new NetworkError("The identity provider could not be reached to list the organizations.", { cause: error });
		} finally {
			abort.dispose();
		}
		const body = (await response.json().catch((): undefined => undefined)) as
			| { current?: unknown; organizationUnits?: unknown; totalResults?: unknown }
			| undefined;
		if (!response.ok) {
			throw fromHttpResponse(response.status, body, "/users/me/ous", { statusText: response.statusText, serviceName: "The identity provider" });
		}
		const listed = Array.isArray(body?.organizationUnits) ? body.organizationUnits : [];
		if (typeof body?.current === "string") {
			current = body.current;
		}
		for (const raw of listed) {
			const organization = organizationOf(raw);
			if (organization && !organizations.some((item) => item.id === organization.id)) {
				organizations.push(organization);
			}
		}
		const total = typeof body?.totalResults === "number" ? body.totalResults : 0;
		if (listed.length < PAGE_SIZE || (page + 1) * PAGE_SIZE >= total) {
			break;
		}
	}
	return { current, organizations };
}
