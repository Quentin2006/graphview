import { createModels } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { FileCredentialStore } from "./credentials.ts";

/** Real-provider Models wired to Graphview's own credential store only (never ~/.pi). */
export function createGraphviewModels(store = new FileCredentialStore()) {
  const models = createModels({ credentials: store });
  models.setProvider(anthropicProvider());
  return { models, store };
}
