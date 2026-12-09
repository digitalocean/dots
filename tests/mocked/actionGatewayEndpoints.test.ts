import nock from "nock";
import { FetchRequestAdapter } from "@microsoft/kiota-http-fetchlibrary";
import { createDigitalOceanClient } from "../../src/dots/digitalOceanClient.js";
import { DigitalOceanApiKeyAuthenticationProvider } from "../../src/dots/DigitalOceanApiKeyAuthenticationProvider.js";

const baseUrl = "https://api.digitalocean.com";
const ownerId = "2f8e1c3a-6b4d-4f7e-9a1c-5d3b7e9f1a2c";
const endpointId = "1b4d4e0f-9a7c-4d5b-8f3c-2a6e6e8f0a13";
const createdAt = "2026-10-15T14:00:00Z";
const adapter = new FetchRequestAdapter(new DigitalOceanApiKeyAuthenticationProvider("test-token"));
const client = createDigitalOceanClient(adapter);

const endpoint = {
    id: endpointId,
    name: "support-agent",
    actor_id: "alice",
    owning_user_id: ownerId,
    is_default: false,
    is_user_default: true,
    head_version: null,
    mcp_url: `https://actions.do-ai.run/mcp/endpoint/${endpointId}`,
    created_at: createdAt,
    updated_at: createdAt,
};

describe("Action Gateway endpoint administration", () => {
    afterEach(() => nock.cleanAll());

    it("sends owner and default filters on list and deserializes owner fields", async () => {
        nock(baseUrl)
            .get("/v2/action-gateway/endpoints")
            .query({ default_only: "true", owning_user_id: ownerId })
            .reply(200, { endpoints: [endpoint], next_page_token: "" });

        const response = await client.v2.actionGateway.endpoints.get({
            queryParameters: { defaultOnly: true, owningUserId: ownerId },
        });

        expect(response?.endpoints?.[0]).toMatchObject({
            id: endpointId,
            owningUserId: ownerId,
            isDefault: false,
            isUserDefault: true,
            createdAt: new Date(createdAt),
        });
    });

    it("sends the owner filter on search", async () => {
        nock(baseUrl)
            .get("/v2/action-gateway/endpoints/search")
            .query({ query: "support", owning_user_id: ownerId })
            .reply(200, { endpoints: [endpoint], next_page_token: "" });

        const response = await client.v2.actionGateway.endpoints.search.get({
            queryParameters: { query: "support", owningUserId: ownerId },
        });

        expect(response?.endpoints?.[0]).toMatchObject({
            owningUserId: ownerId,
            isDefault: false,
            isUserDefault: true,
        });
    });

    it("sends owner and default fields when creating an endpoint", async () => {
        nock(baseUrl)
            .post("/v2/action-gateway/endpoints", {
                is_default: true,
                owning_user_id: ownerId,
                version: {},
            })
            .query({})
            .reply(201, { endpoint, version: null });

        await client.v2.actionGateway.endpoints.post({
            isDefault: true,
            owningUserId: ownerId,
            version: {},
        });

        expect(nock.isDone()).toBe(true);
    });
});
