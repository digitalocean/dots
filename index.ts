export { createDigitalOceanClient } from "./src/dots/digitalOceanClient.js";
export { DigitalOceanApiKeyAuthenticationProvider } from "./src/dots/DigitalOceanApiKeyAuthenticationProvider.js";
export {
    createDigitalOceanRequestAdapter,
    digitalOceanMiddlewares,
    type DigitalOceanRequestAdapterOptions,
} from "./src/dots/http/requestAdapter.js";
export * from "./src/dots/models/index.js";
export * from "./src/dots/streaming/index.js";
export * from "./src/dots/services/index.js";

/* postgen-inference exports */
export {
    createDigitalOceanInferenceClient,
    DEFAULT_INFERENCE_BASE_URL,
    INFERENCE_OPENAPI_PATHS,
} from "./src/inference-gen/index.js";
export {
    InferenceClient,
    SSEStream,
    type InferenceClientOptions,
    type InferenceStreamCallbacks,
} from "./src/inference-gen/InferenceClient.js";
export { default } from "./src/inference-gen/InferenceClient.js";
