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
			truncated: false,
		});
		assert.equal(http.requests.length, 1);
		assert.equal(http.requests[0].line, "GET /users/me/ous?scope=siblings&limit=100&offset=0");
		assert.equal(http.requests[0].headers.authorization, "Bearer token-1");
	});

	const page = (from: number, count: number) =>
		Array.from({ length: count }, (_, i) => ({ id: `ou-${from + i}`, handle: `org-${from + i}`, name: `Org ${from + i}` }));

	it("reads every page", async () => {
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

	it("reads on after a full page when the answer states no total", async () => {
		const http = fakeFetch([
			{
				match: /^GET \/users\/me\/ous/,
				respond: (request) => ({ body: { organizationUnits: Number(request.url.searchParams.get("offset")) === 0 ? page(0, 100) : page(100, 5) } }),
			},
		]);
		const listed = await listAccessibleOrganizations({ issuer, accessToken: "token-1", fetch: http.fetch });
		assert.equal(listed.organizations.length, 105);
		assert.equal(listed.current, undefined, "no current organization was named");
		assert.equal(listed.truncated, false);
	});

	it("says so when the person has more organizations than it reads", async () => {
		const http = fakeFetch([
			{
				match: /^GET \/users\/me\/ous/,
				respond: (request) => ({ body: { totalResults: 5000, organizationUnits: page(Number(request.url.searchParams.get("offset")), 100) } }),
			},
		]);
		const listed = await listAccessibleOrganizations({ issuer, accessToken: "token-1", fetch: http.fetch });
		assert.equal(http.requests.length, 10);
		assert.equal(listed.organizations.length, 1000);
		assert.equal(listed.truncated, true);
	});

	it("fails on an answer that is not a list, on any page", async () => {
		for (const body of ["<html>signed out</html>", { message: "ok" }]) {
			const first = fakeFetch([{ match: /^GET \/users\/me\/ous/, body }]);
			const error = (await rejection(listAccessibleOrganizations({ issuer, accessToken: "token-1", fetch: first.fetch }))) as CloudError;
			assert.equal(error.code, "network");
		}
		const second = fakeFetch([
			{
				match: /^GET \/users\/me\/ous/,
				respond: (request) =>
					Number(request.url.searchParams.get("offset")) === 0
						? { body: { totalResults: 130, organizationUnits: page(0, 100) } }
						: { body: "not json" },
			},
		]);
		await rejection(listAccessibleOrganizations({ issuer, accessToken: "token-1", fetch: second.fetch }));
	});

	it("keeps its time limit and the caller's cancellation while the body is read", async () => {
		const cancel = new AbortController();
		const stalled: typeof fetch = async (_input, init) => {
			// Headers arrived; the body never does, until the request is aborted.
			const text = () => new Promise<string>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
			return Object.assign(Object.create(Response.prototype), { ok: true, status: 200, statusText: "OK", text }) as Response;
		};
		const listing = rejection(listAccessibleOrganizations({ issuer, accessToken: "token-1", fetch: stalled, signal: cancel.signal }));
		setImmediate(() => cancel.abort());
		assert.equal(((await listing) as CloudError).code, "network");
	});
});
