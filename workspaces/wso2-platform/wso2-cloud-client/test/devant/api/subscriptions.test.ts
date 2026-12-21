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
import { NotFoundError } from "../../../src";
import { DevantApiClient } from "../../../src/devant/api/client";
import { BILLING_USER_AGENT, DevantHttp } from "../../../src/devant/api/http";
import { getSubscriptions } from "../../../src/devant/api/subscriptions";
import { StaticTokenSource, fakeFetch } from "../../doubles";
import { rejection } from "../../support";
import { EU, ORGS, US } from "../fake-devant";
import { devantApi } from "./support";

const SUBSCRIPTIONS = "GET /api/organizations/uuid-acme/subscriptions";

describe("Devant subscriptions", () => {
	it("reads the organization's subscriptions from the billing service by its UUID", async () => {
		const api = devantApi([
			{
				match: SUBSCRIPTIONS,
				body: {
					count: 1,
					list: [{ subscriptionId: "s1", tierId: "free", supportPlanId: null, internal: "x" }],
					cloudType: "devant",
					emailType: "work",
				},
			},
		]);
		const answer = await getSubscriptions(api.http, { orgId: "101", cloudType: "devant" }, ORGS);
		assert.deepEqual(answer, { count: 1, list: [{ subscriptionId: "s1", tierId: "free" }], cloudType: "devant", emailType: "work" });
		const request = api.fake.last();
		assert.equal(request?.url.host, "subscriptions.wso2.com");
		assert.equal(request?.url.search, "?cloudType=devant&origin=choreo-console");
		assert.equal(request?.headers.authorization, "Bearer devant-token");
	});

	it("asks for Choreo's subscriptions when no cloud type is given, finding the organization through the organization service", async () => {
		const api = devantApi([
			{ match: "GET /orgs/1.0.0/orgs", body: ORGS },
			{ match: SUBSCRIPTIONS, body: { count: 0, list: null, cloudType: "choreo", emailType: "" } },
		]);
		assert.deepEqual(await getSubscriptions(api.http, { orgId: "101" }), { count: 0, list: [], cloudType: "choreo", emailType: "" });
		assert.equal(api.fake.calls("GET /orgs/1.0.0/orgs")[0]?.url.host, "apis.choreo.dev");
		assert.equal(api.fake.last()?.url.searchParams.get("cloudType"), "choreo");
	});

	it("asks the organization service when the session lists no organization, as when it is over", async () => {
		const api = devantApi([{ match: "GET /orgs/1.0.0/orgs", status: 401, body: { message: "expired" } }]);
		const client = new DevantApiClient(api.http, async () => []);
		assert.equal(((await rejection(client.getSubscriptions({ orgId: "101" }))) as CloudError).code, "unauthenticated");
	});

	it("calls the billing service as the Choreo CLI, which its Cloudflare lets through, and the API host as the editor", async () => {
		for (const deployment of [US, EU]) {
			const fake = fakeFetch([
				{ match: "GET /orgs/1.0.0/orgs", body: ORGS },
				{ match: SUBSCRIPTIONS, body: { count: 0, list: [], cloudType: "devant", emailType: "" } },
			]);
			const http = new DevantHttp({
				deployment: () => deployment,
				tokenSource: new StaticTokenSource("devant-token"),
				fetch: fake.fetch,
				userAgent: "wso2-integrator-vscode/5.1.1",
			});
			await getSubscriptions(http, { orgId: "101", cloudType: "devant" });
			const billing = fake.last();
			assert.equal(billing?.url.origin, deployment.billingUrl);
			assert.equal(billing?.headers["user-agent"], BILLING_USER_AGENT);
			assert.equal(fake.calls("GET /orgs/1.0.0/orgs")[0]?.headers["user-agent"], "wso2-integrator-vscode/5.1.1");
		}
	});

	it("calls the billing service as the Choreo CLI when the region changes during the call, and after", async () => {
		let deployment = US;
		const fake = fakeFetch([
			{ match: "GET /orgs/1.0.0/orgs", body: ORGS },
			{ match: SUBSCRIPTIONS, body: { count: 0, list: [], cloudType: "devant", emailType: "" } },
		]);
		const http = new DevantHttp({
			deployment: () => deployment,
			tokenSource: new StaticTokenSource("devant-token"),
			// The region changes while the organizations are read, after the call took the US billing host.
			fetch: async (input, init) => {
				if (String(input).includes("/orgs/1.0.0/orgs")) {
					deployment = EU;
				}
				return fake.fetch(input, init);
			},
			userAgent: "wso2-integrator-vscode/5.1.1",
		});
		await getSubscriptions(http, { orgId: "101", cloudType: "devant" });
		assert.equal(fake.last()?.url.origin, US.billingUrl);
		assert.equal(fake.last()?.headers["user-agent"], BILLING_USER_AGENT);
		deployment = US;
		await getSubscriptions(http, { orgId: "101", cloudType: "devant" }, ORGS);
		assert.equal(fake.last()?.url.origin, US.billingUrl);
		assert.equal(fake.last()?.headers["user-agent"], BILLING_USER_AGENT);
	});

	it("refuses an organization the person is not in", async () => {
		const api = devantApi();
		const error = await rejection(getSubscriptions(api.http, { orgId: "999" }, ORGS));
		assert.ok(error instanceof NotFoundError);
		assert.equal(api.fake.requests.length, 0);
	});
});
