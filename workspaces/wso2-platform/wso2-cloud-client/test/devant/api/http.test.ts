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
import type { CloudError } from "../../../src";
import { BadRequestError, PlanLimitError } from "../../../src";
import { getTestKey } from "../../../src/devant/api/apim";
import { DevantHttp, gql } from "../../../src/devant/api/http";
import { StaticTokenSource, fakeFetch } from "../../doubles";
import { rejection } from "../../support";
import { US } from "../fake-devant";
import { GRAPHQL, devantApi } from "./support";

describe("Devant HTTP", () => {
	it("takes a plan limit among a 200 answer's errors for a plan limit, and any other error for a refusal", async () => {
		const limit = devantApi([
			{
				match: GRAPHQL,
				body: { data: { createProject: null }, errors: [{ message: "too many", extensions: { additionalData: "PROJECT_LIMIT_EXCEEDED" } }] },
			},
		]);
		const refused = await rejection(limit.http.graphql("mutation { createProject }"));
		assert.ok(refused instanceof PlanLimitError);
		assert.match(String(refused), /too many/);

		const other = devantApi([{ match: GRAPHQL, body: { data: { projects: [] }, errors: [{ message: "no such field" }] } }]);
		const failure = await rejection(other.http.graphql("query { projects }"));
		assert.ok(failure instanceof BadRequestError && !(failure instanceof PlanLimitError), "data beside errors is not taken");
	});

	it("refuses an answer without data", async () => {
		const api = devantApi([{ match: GRAPHQL, body: { data: null } }]);
		assert.match(String(await rejection(api.http.graphql("query { projects }"))), /no data/);
	});

	it("writes a value into a query as a literal that cannot end it", () => {
		assert.equal(gql('a"b\\c'), '"a\\"b\\\\c"');
		assert.equal(gql("line\nbreak"), '"line\\nbreak"');
		assert.equal(gql(7), "7");
		assert.equal(gql(false), "false");
		assert.throws(() => gql(Number.NaN), /not a number a query can carry/);
		assert.throws(() => gql(Number.POSITIVE_INFINITY), /not a number a query can carry/);
	});

	it("reports a 401 of the API host as the session's end, and one of another host as that call's failure", async () => {
		const fake = fakeFetch([
			{ match: "GET /orgs", status: 401, body: { message: "expired" } },
			{ match: "POST /api/am/publisher/v2/apis/apim-1/generate-key", status: 401, body: { message: "not for you" } },
		]);
		const ended: string[] = [];
		const http = new DevantHttp({
			deployment: () => US,
			tokenSource: new StaticTokenSource("devant-token"),
			fetch: fake.fetch,
			onUnauthenticated: (error) => ended.push(error.code),
		});

		const upstream = (await rejection(getTestKey(http, { apimId: "apim-1", orgUuid: "u", orgId: "1", envName: "SANDBOX" }))) as CloudError;
		assert.equal(upstream.code, "unauthenticated");
		assert.deepEqual(ended, []);

		const own = (await rejection(http.rest("GET", "/orgs"))) as CloudError;
		assert.equal(own.code, "unauthenticated");
		assert.deepEqual(ended, ["unauthenticated"]);
	});
});
