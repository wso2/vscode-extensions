import assert from "node:assert/strict";
import { type CloudError, listAccessibleOrganizations } from "../../src";
import { fakeFetch } from "../doubles";
import { rejection } from "../support";

describe("listAccessibleOrganizations", () => {
	const issuer = "https://idp.example.invalid/";

	it("lists the person's organizations with the session's token, and names the current one", async () => {
		const http = fakeFetch([
			{
				match: /^GET \/users\/me\/ous/,
				body: {
					totalResults: 3,
					current: "ou-1",
					organizationUnits: [
						{ id: "ou-1", handle: "acme", name: "Acme", logoUrl: "https://example.invalid/a.png" },
						{ id: "ou-2", handle: "beta" },
						{ id: "ou-2", handle: "beta", name: "Listed twice" },
						{ handle: "no-id" },
					],
				},
			},
		]);
		const listed = await listAccessibleOrganizations({ issuer, accessToken: "token-1", fetch: http.fetch });
		assert.deepEqual(listed, {
			current: "ou-1",
			organizations: [
				{ id: "ou-1", handle: "acme", name: "Acme" },
				{ id: "ou-2", handle: "beta", name: "beta" },
			],
		});
		assert.equal(http.requests.length, 1);
		assert.equal(http.requests[0].line, "GET /users/me/ous?scope=siblings&limit=100&offset=0");
		assert.equal(http.requests[0].headers.authorization, "Bearer token-1");
	});

	it("reads every page", async () => {
		const page = (from: number, count: number) =>
			Array.from({ length: count }, (_, i) => ({ id: `ou-${from + i}`, handle: `org-${from + i}`, name: `Org ${from + i}` }));
		const http = fakeFetch([
			{
				match: /^GET \/users\/me\/ous/,
				respond: (request) => {
					const offset = Number(request.url.searchParams.get("offset"));
					return { body: { totalResults: 130, current: "ou-0", organizationUnits: offset === 0 ? page(0, 100) : page(100, 30) } };
				},
			},
		]);
		const listed = await listAccessibleOrganizations({ issuer, accessToken: "token-1", fetch: http.fetch });
		assert.equal(listed.organizations.length, 130);
		assert.deepEqual(
			http.requests.map((request) => request.url.searchParams.get("offset")),
			["0", "100"],
		);
	});

	it("reports a refusal as the error its status means", async () => {
		const http = fakeFetch([{ match: /^GET \/users\/me\/ous/, status: 403, body: { code: "AUTH-4030", message: "Forbidden" } }]);
		const error = (await rejection(listAccessibleOrganizations({ issuer, accessToken: "token-1", fetch: http.fetch }))) as CloudError;
		assert.equal(error.code, "forbidden");
		assert.ok(!error.message.includes("token-1"));
	});
});
